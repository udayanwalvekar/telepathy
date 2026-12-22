// Messages and the live line. Every message carries its sender laptop's own proof over who sent it, from which laptop,
// to whom and what it says, so the receiving laptop checks it against the key it pinned for that laptop without trusting
// this project: neither the owner nor Convex can change a message, relabel its sender or hand it to someone else
// unseen. What they could do is add a laptop under someone's name; the receiving laptop shows a laptop it hasn't seen
// before as a new laptop, and its answerer won't answer from it until the person trusts it.
import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import type { Id } from './_generated/dataModel';
import type { MutationCtx } from './_generated/server';
import { MAX_TEXT, SKEW_MS, callerByPass, getSetting, inboxCount, log, messageText, person, refuse, requireLaptop, threadKey, verifyEd } from './lib';
import { DEFAULT_RULES, refusal, type Rules } from './rules';

const kind = v.union(v.literal('note'), v.literal('question'), v.literal('task'), v.literal('result'));

const view = (m: {
  mid: string;
  from: string;
  fromDevice: string;
  to: string;
  kind: string;
  text: string;
  replyTo?: string;
  sentAt: number;
  sig: string;
  system?: 'joined';
}) => ({
  id: m.mid,
  from: m.from,
  from_device: m.fromDevice,
  to: m.to,
  kind: m.kind,
  text: m.text,
  reply_to: m.replyTo ?? null,
  sent_at: m.sentAt,
  sig: m.sig,
  ...(m.system ? { system: m.system } : {}),
});

export const send = mutation({
  args: {
    pass: v.string(),
    mid: v.string(),
    to: v.string(),
    kind,
    text: v.string(),
    replyTo: v.optional(v.string()),
    sentAt: v.number(),
    sig: v.string(),
  },
  handler: async (ctx, a) => {
    const { device, person: me } = await requireLaptop(ctx, a.pass);
    if (!/^m_[0-9a-f]{24}$/.test(a.mid)) throw refuse('bad-request', 'A message needs an id made by its sender');
    if (!a.text.trim() || a.text.length > MAX_TEXT) throw refuse('bad-request', `A message needs text, up to ${MAX_TEXT} characters`);
    if (Math.abs(Date.now() - a.sentAt) > SKEW_MS) throw refuse('stale', 'A message must be sent when it’s signed');
    const to = await person(ctx, a.to);
    // Someone whose first laptop hasn't been approved yet isn't on the team yet.
    if (!to || to.removed || !to.approved) throw refuse('no-person', 'Nobody on the team with that id');
    const signed = messageText({ ...a, from: me.pid, fromDevice: device.did });
    if (!(await verifyEd(device.publicKey, signed, a.sig)))
      throw refuse('bad-proof', 'The message’s own proof doesn’t match the laptop');
    const rules = await getSetting<Rules>(ctx, 'rules', DEFAULT_RULES);
    const why = refusal(rules, me, to, a.kind);
    if (why) {
      await log(ctx, me.pid, 'message.refused', { to: to.pid, kind: a.kind, why });
      throw refuse('rules', why);
    }
    const limit = rules.limits?.messages_per_hour;
    if (limit) {
      // One small counter row per sender and hour (not a read of the hour's messages): the free plan's reads stay lean.
      const start = Math.floor(Date.now() / 3600_000) * 3600_000;
      const key = `send:${me.pid}`;
      const row = await ctx.db.query('limits').withIndex('by_key', q => q.eq('key', key)).unique();
      const count = row && row.start === start ? row.count : 0;
      if (count >= limit) throw refuse('limit', `The team's limit is ${limit} messages an hour from one person`);
      if (row) await ctx.db.patch('limits', row._id, { start, count: count + 1 });
      else await ctx.db.insert('limits', { key, start, count: 1 });
    }
    let parent = null;
    if (a.replyTo) {
      parent = await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', a.replyTo!)).unique();
      const pair = [me.pid, to.pid];
      if (!parent || !pair.includes(parent.from) || !pair.includes(parent.to))
        throw refuse('bad-request', 'A reply must answer a message between the same two people');
    }
    if (await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', a.mid)).unique())
      throw refuse('exists', 'A message with this id was already sent');
    const row = { mid: a.mid, from: me.pid, fromDevice: device.did, to: to.pid, kind: a.kind, text: a.text, replyTo: a.replyTo, sentAt: a.sentAt, sig: a.sig };
    await deliver(ctx, row, parent?.open && parent.to === me.pid ? parent : null);
    await log(ctx, me.pid, 'message.sent', { mid: a.mid, to: to.pid, kind: a.kind });
    return view(row);
  },
});

type Row = { mid: string; from: string; fromDevice: string; to: string; kind: 'note' | 'question' | 'task' | 'result'; text: string; replyTo?: string; sentAt: number; sig: string; system?: 'joined' };

/** Files a message in its conversation and in its recipient's inbox (its place, rseq), so every laptop of theirs is
 * sent it. Used by send and by the board's own lines (auth.joinTx). */
export async function deliver(ctx: MutationCtx, row: Row, answers: { _id: Id<'messages'> } | null = null) {
  const place = await toThread(ctx, row, answers);
  const box = await inboxCount(ctx, row.to);
  const rseq = box.n + 1;
  if (box.row) await ctx.db.patch('inboxes', box.row._id, { n: rseq });
  else await ctx.db.insert('inboxes', { pid: row.to, n: rseq });
  await ctx.db.insert('messages', { ...row, ...place, rseq });
}

/** First non-empty line of a message, short, for the board's list. */
const previewOf = (text: string) => {
  const line = text.split('\n').find(l => l.trim()) ?? '';
  const t = line.trim().replace(/\s+/g, ' ');
  return t.length > 160 ? t.slice(0, 159) + '…' : t;
};

/** Files a new message in its conversation: its place (seq), its number among the messages to `to` (nth), and
 * whether it waits for an answer. A reply from the person a question or task went to closes it. Both writes go to
 * the conversation's one row, so two messages at once can't get the same place (Convex retries the loser). */
async function toThread(
  ctx: MutationCtx,
  m: { mid: string; from: string; to: string; kind: string; text: string },
  answers: { _id: Id<'messages'> } | null,
) {
  const key = threadKey(m.from, m.to);
  const [a] = key.split('|');
  const t = await ctx.db.query('threads').withIndex('by_key', q => q.eq('key', key)).unique();
  const now = Date.now();
  const toA = m.to === a;
  const asks = m.kind === 'question' || m.kind === 'task';
  const base = t ?? { nA: 0, nB: 0, seenA: 0, seenB: 0, openA: 0, openB: 0, lastSeq: 0 };
  const seq = base.lastSeq + 1;
  const nA = base.nA + (toA ? 1 : 0);
  const nB = base.nB + (toA ? 0 : 1);
  let openA = base.openA + (asks && toA ? 1 : 0);
  let openB = base.openB + (asks && !toA ? 1 : 0);
  if (answers) {
    await ctx.db.patch('messages', answers._id, { open: false, answeredAt: now, answeredBy: m.mid });
    // The one answering is `from`: their side's count of open asks goes down.
    if (m.from === a) openA = Math.max(0, openA - 1);
    else openB = Math.max(0, openB - 1);
  }
  const row = {
    lastAt: now,
    lastSeq: seq,
    lastMid: m.mid,
    lastFrom: m.from,
    lastKind: m.kind,
    preview: previewOf(m.text),
    nA,
    nB,
    openA,
    openB,
  };
  if (t) await ctx.db.patch('threads', t._id, row);
  else await ctx.db.insert('threads', { key, a, b: key.split('|')[1], seenA: 0, seenB: 0, ...row });
  return { thread: key, seq, nth: toA ? nA : nB, ...(asks ? { open: true } : {}) };
}

/** The live line: messages to me that this laptop hasn't taken yet, oldest first. Each of my laptops has its own
 * place, so every one of them gets every message. A live view of this re-runs when one arrives, and also when my pass
 * or laptop changes, so a cut-off laptop hears it at once. */
export const pending = query({
  args: { pass: v.string() },
  handler: async (ctx, { pass }) => {
    const c = await callerByPass(ctx, pass);
    if ('error' in c) return { status: c.error, messages: [] };
    const rows = await ctx.db
      .query('messages')
      .withIndex('by_to_rseq', q => q.eq('to', c.person.pid).gt('rseq', c.device.cursor ?? 0))
      .take(50);
    return { status: 'ok' as const, messages: rows.map(view) };
  },
});

/** This laptop has the message (and every one before it): they stop being sent to this laptop. Other laptops of the
 * same person still get them. */
export const ack = mutation({
  args: { pass: v.string(), id: v.string() },
  handler: async (ctx, { pass, id }) => {
    // Only a laptop takes delivery: opening the board in a browser never marks a note as on your laptop.
    const { person: me, device } = await requireLaptop(ctx, pass);
    const m = await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', id)).unique();
    if (!m || m.to !== me.pid || m.rseq === undefined) return { ok: false };
    if (m.rseq > (device.cursor ?? 0)) await ctx.db.patch('devices', device._id, { cursor: m.rseq });
    if (!m.deliveredAt) await ctx.db.patch('messages', m._id, { deliveredAt: Date.now() });
    return { ok: true };
  },
});

const CLAIM_MS = 15 * 60_000; // a laptop that took a question and went quiet for this long lets another try

/** One laptop answers each question: the first of its person's laptops to claim it. Two laptops never both answer. */
export const claimAnswer = mutation({
  args: { pass: v.string(), id: v.string() },
  handler: async (ctx, { pass, id }) => {
    const { person: me, device } = await requireLaptop(ctx, pass);
    const m = await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', id)).unique();
    if (!m || m.to !== me.pid || m.kind !== 'question') return { ok: false, why: 'not-found' as const };
    const now = Date.now();
    if (m.claimedBy && m.claimedBy !== device.did && (m.claimedAt ?? 0) > now - CLAIM_MS)
      return { ok: false, why: 'taken' as const };
    await ctx.db.patch('messages', m._id, { claimedBy: device.did, claimedAt: now });
    return { ok: true };
  },
});

/** One conversation between me and another person, a page at a time, oldest first. */
export const between = query({
  args: { pass: v.string(), with: v.string(), before: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const c = await callerByPass(ctx, a.pass);
    if ('error' in c) return { status: c.error, messages: [], more: false };
    const me = c.person.pid;
    const page = async (from: string, to: string) =>
      ctx.db
        .query('messages')
        .withIndex('by_pair', q => {
          const r = q.eq('from', from).eq('to', to);
          return a.before ? r.lt('sentAt', a.before) : r;
        })
        .order('desc')
        .take(51);
    const rows = [...(await page(me, a.with)), ...(await page(a.with, me))].sort((x, y) => y.sentAt - x.sentAt);
    const more = rows.length > 50;
    return { status: 'ok' as const, messages: rows.slice(0, 50).reverse().map(view), more };
  },
});
