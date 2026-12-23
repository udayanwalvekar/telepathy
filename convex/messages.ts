// Messages and the live line. Every message carries its sender laptop's own proof over who sent it, from which laptop,
// to whom and what it says, so the receiving laptop checks it against the key it pinned for that laptop without trusting
// this project: neither the owner nor Convex can change a message, relabel its sender or hand it to someone else
// unseen. What they could do is add a laptop under someone's name; the receiving laptop shows a laptop it hasn't seen
// before as a new laptop, and its answerer won't answer from it until the person trusts it.
import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import type { MutationCtx } from './_generated/server';
import { MAX_TEXT, SKEW_MS, callerByPass, getSetting, inboxCount, log, messageText, person, refuse, requireLaptop, signedTrace, threadKey, traceOf, verifyEd } from './lib';
import { allows, mayTask, seesReceipts, whyOff } from './consent';
import { DEFAULT_RULES, refusal, type Rules } from './rules';
import { looksSecret } from './secrets';
import { takeHeadsUp } from './speakUp';
import { answered, inTalk, talkOf, talkOver } from './talks';
import { checkChat, endByReply, newTask, tasksFromRefusal } from './tasks';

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
  system?: 'joined' | 'permissions' | 'projects';
  trace?: string;
  headsUp?: true;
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
  trace: m.trace ?? null,
  ...(m.system ? { system: m.system } : {}),
  ...(m.headsUp ? { heads_up: true } : {}),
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
    // The traceparent this message's id was made from (lib.signedTrace). Laptops older than traces send none.
    trace: v.optional(v.string()),
    // A reply to a task its person got: the chat it's sent from, and how the task ended (else the reply
    // itself ends it, as answered). See tasks.ts.
    chat: v.optional(v.string()),
    ends: v.optional(v.union(v.literal('done'), v.literal('blocked'), v.literal('failed'))),
    // The chat of this laptop's that it checked is gone: the task is taken over if that chat still has it (tasks.ts).
    takeOver: v.optional(v.string()),
    // A heads-up this person's agent gives by itself: it has limits of its own (speakUp.ts).
    // It says which of the team's listed projects it's about.
    headsUp: v.optional(v.object({ project: v.string() })),
    // Part of a talk this laptop started: a question in it, or the note that says how it ended (talks.ts).
    talk: v.optional(v.object({ id: v.string(), ends: v.optional(v.union(v.literal('settled'), v.literal('not-settled'))) })),
  },
  handler: async (ctx, a) => {
    const { device, person: me } = await requireLaptop(ctx, a.pass);
    if (!/^m_[0-9a-f]{24}$/.test(a.mid)) throw refuse('bad-request', 'A message needs an id made by its sender');
    const mine = a.trace === undefined ? null : await signedTrace(a.mid, a.trace);
    if (a.trace !== undefined && !mine) throw refuse('bad-request', 'A message’s id must be made from its trace');
    if (!a.text.trim() || a.text.length > MAX_TEXT) throw refuse('bad-request', `A message needs text, up to ${MAX_TEXT} characters`);
    if (Math.abs(Date.now() - a.sentAt) > SKEW_MS) throw refuse('stale', 'A message must be sent when it’s signed');
    // A message stays on the board, where the team's owner can read it: never a key, a token or a password.
    const secret = looksSecret(a.text);
    if (secret)
      throw refuse(
        'secret',
        `Not sent: it looks like it has a secret in it (${secret}). Messages stay on the team’s board, where the owner can read them. Share keys and passwords another way.`,
        { secret },
      );
    const to = await person(ctx, a.to);
    // Someone whose first laptop hasn't been approved yet isn't on the team yet.
    if (!to || to.removed || !to.approved) throw refuse('no-person', 'Nobody on the team with that id');
    const signed = messageText({ ...a, from: me.pid, fromDevice: device.did });
    if (!(await verifyEd(device.publicKey, signed, a.sig)))
      throw refuse('bad-proof', 'The message’s own proof doesn’t match the laptop');
    const rules = await getSetting<Rules>(ctx, 'rules', DEFAULT_RULES);
    // A task to yourself, and its result, always go (background work for your own laptop); other people's lists of who
    // may give them tasks are theirs to keep.
    const self = to.pid === me.pid && (a.kind === 'task' || a.kind === 'result') && me.role !== 'guest';
    const why = self ? null : (refusal(rules, me, to, a.kind) ?? (a.kind === 'task' ? tasksFromRefusal(me, to) : null));
    if (why) {
      await log(ctx, me.pid, 'message.refused', { to: to.pid, kind: a.kind, why });
      throw refuse('rules', why);
    }
    // The person it's to may not take tasks from teammates at all (consent.ts).
    const no = a.kind === 'task' ? await mayTask(ctx, me, to) : null;
    if (no) throw refuse('not-agreed', no);
    if (a.headsUp) await takeHeadsUp(ctx, me, to, a, a.headsUp.project);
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
    // A reply from a task's person ends the task in this same write (or is refused: another laptop or chat has it).
    const endsTask = parent?.kind === 'task' && parent.to === me.pid;
    if (a.ends && !endsTask) throw refuse('bad-request', 'Only a reply to a task you got can say how it ended');
    checkChat(a.chat);
    checkChat(a.takeOver);
    if (endsTask) await endByReply(ctx, parent!, { device, chat: a.chat, ends: a.ends, mid: a.mid, takeOver: a.takeOver });
    if (a.talk) await inTalk(ctx, a.talk, { from: me.pid, did: device.did, to: to.pid, kind: a.kind });
    // An answer to a question in a talk is in that talk, also from a laptop that knows nothing of talks.
    const talk = a.talk?.id ?? (parent?.kind === 'question' && parent.to === me.pid && (a.kind === 'result' || a.kind === 'note') ? parent.talk : undefined);
    if (talk && !a.talk) await answered(ctx, talk);
    // A reply stays in its parent's trace, whatever it was signed with. Any other message starts the one it names, or
    // one worked out from its id.
    const trace = parent ? await traceOf(parent) : (mine ?? (await traceOf({ mid: a.mid })));
    const row = {
      mid: a.mid,
      from: me.pid,
      fromDevice: device.did,
      to: to.pid,
      kind: a.kind,
      text: a.text,
      replyTo: a.replyTo,
      sentAt: a.sentAt,
      sig: a.sig,
      trace: mine === trace ? a.trace : trace,
      ...(a.kind === 'task' ? newTask(Date.now()) : {}),
      ...(a.headsUp ? { headsUp: true as const } : {}),
      ...(talk ? { talk, ...(a.talk?.ends ? { talkEnds: a.talk.ends } : {}) } : {}),
    };
    await deliver(ctx, row, parent?.open && parent.to === me.pid ? parent : null);
    await toTrace(ctx, trace, row);
    // The message it answers is from before traces: it joins its own trace now.
    if (parent && !parent.trace) {
      await ctx.db.patch('messages', parent._id, { trace });
      await toTrace(ctx, trace, parent);
    }
    await log(ctx, me.pid, 'message.sent', { mid: a.mid, to: to.pid, kind: a.kind, trace });
    return view(row);
  },
});

type Row = { mid: string; from: string; fromDevice: string; to: string; kind: 'note' | 'question' | 'task' | 'result'; text: string; replyTo?: string; sentAt: number; sig: string; system?: 'joined' | 'permissions' | 'projects'; trace?: string };

/** Files a message in its trace, for each of its two people. */
async function toTrace(ctx: MutationCtx, trace: string, m: { mid: string; from: string; to: string }) {
  for (const person of new Set([m.from, m.to])) await ctx.db.insert('traceLinks', { trace, person, mid: m.mid });
}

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
  m: { mid: string; from: string; to: string; kind: string; text: string; system?: string },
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
    lastKind: m.system ?? m.kind, // a line the board wrote goes by which one it is: it isn't its sender's note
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
    // A task carries `tasks: true`: this board keeps task records, so a laptop can say what a reply does to it.
    return { status: 'ok' as const, messages: await Promise.all(rows.map(async m => ({ ...view(m), ...(m.kind === 'task' ? { tasks: true } : {}), ...(await talkOf(ctx, m)) }))) };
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

/** One laptop answers each question: the first of its person's laptops to claim it. Two laptops never both answer.
 * Someone who doesn't let their agent answer by itself gets drafts only: a laptop that says it will wait for its
 * person's Send (`draft`) may still take the question; one that doesn't say (older than this) is refused, and shows it
 * as a card.
 * `talks`: this laptop knows what a talk is (its agent agrees to nothing for its person, and stops when the talk does).
 * One that doesn't say so doesn't answer in one by itself: the same refusal, the same card, and its person can. */
export const claimAnswer = mutation({
  args: { pass: v.string(), id: v.string(), draft: v.optional(v.boolean()), talks: v.optional(v.boolean()) },
  handler: async (ctx, { pass, id, draft, talks }) => {
    const { person: me, device } = await requireLaptop(ctx, pass);
    const m = await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', id)).unique();
    if (!m || m.to !== me.pid || m.kind !== 'question') return { ok: false, why: 'not-found' as const };
    // Its talk was stopped, or is over: no agent answers it any more. (A person still can.) One that waited a day is a
    // question its person never saw: refused in words, which older laptops too turn into a card.
    const ended = await talkOver(ctx, m.talk);
    if (ended === 'expired') throw refuse('not-agreed', 'Their agent waited a day for this and has stopped asking, so it’s yours to answer');
    if (ended) return { ok: false, why: 'talk-ended' as const };
    if (m.talk && !talks)
      throw refuse('not-agreed', 'Their agent is settling something with you, and this laptop has an older Telepathy whose agent can’t take part in that, so this one waits for you');
    const off = draft ? null : await whyOff(ctx, me.pid, 'answers');
    if (off)
      throw refuse(
        'not-agreed',
        {
          'team-off': 'Your team doesn’t let agents answer by themselves, so this one waits for you',
          'not-asked': 'You haven’t said yet whether your agent may answer by itself, so this one waits for you',
          'not-agreed': 'You don’t let your agent answer by itself, so this one waits for you',
        }[off],
      );
    const now = Date.now();
    if (m.claimedBy && m.claimedBy !== device.did && (m.claimedAt ?? 0) > now - CLAIM_MS)
      return { ok: false, why: 'taken' as const };
    await ctx.db.patch('messages', m._id, { claimedBy: device.did, claimedAt: now });
    return { ok: true };
  },
});

const how = v.union(v.literal('read'), v.literal('replied'), v.literal('claude'));

/**
 * Its person dealt with a message in Claude: read it (Read on its card), replied (Reply) or handed it to Claude (Ask
 * Claude). That's what "seen" means on Telepathy; opening the board marks nothing. The first time only: it stops
 * counting as new on the board and the sender hears it (receipts). A line the board wrote is marked too, so it stops
 * counting as new, but tells no one. Only the person it's to, from a laptop.
 */
export const seen = mutation({
  args: { pass: v.string(), id: v.string(), how },
  handler: async (ctx, a) => {
    const { person: me } = await requireLaptop(ctx, a.pass);
    const m = await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', a.id)).unique();
    if (!m || m.to !== me.pid) throw refuse('not-found', 'No message to you with that id');
    if (m.seenAt) return { ok: true, first: false };
    // Read while they don't allow read receipts: its sender isn't told, not even if they allow them later.
    const quiet = !(await seesReceipts(ctx, me.pid));
    await ctx.db.patch('messages', m._id, { seenAt: Date.now(), seenHow: a.how, ...(quiet ? { seenQuiet: true } : {}) });
    const t = m.thread ? await ctx.db.query('threads').withIndex('by_key', q => q.eq('key', m.thread!)).unique() : null;
    if (t) {
      const isA = t.a === me.pid;
      const n = isA ? t.nA : t.nB;
      const was = isA ? t.seenA : t.seenB;
      await ctx.db.patch('threads', t._id, isA ? { seenA: Math.min(n, was + 1) } : { seenB: Math.min(n, was + 1) });
    }
    return { ok: true, first: true };
  },
});

/**
 * Live: the sender's receipts. My messages to someone else that their person first dealt with after `since` (a time
 * on the board's clock), oldest first, 50 at most (`more` says there are others after them). The laptop keeps the time
 * of the last one it took and asks again from there.
 */
export const receipts = query({
  args: { pass: v.string(), since: v.number() },
  handler: async (ctx, a) => {
    const c = await callerByPass(ctx, a.pass);
    if ('error' in c) return { status: c.error, receipts: [], last: a.since, more: false };
    const out: { id: string; to: string; kind: Doc<'messages'>['kind']; how: 'read' | 'replied' | 'claude'; at: number }[] = [];
    const tells = new Map<string, boolean>();
    let last = a.since;
    let looked = 0;
    let more = false;
    for await (const m of ctx.db
      .query('messages')
      .withIndex('by_from_seenAt', q => q.eq('from', c.person.pid).gt('seenAt', a.since))) {
      if (!tells.has(m.to)) tells.set(m.to, await seesReceipts(ctx, m.to));
      const hidden = m.to !== m.from && !!m.seenHow && (m.seenQuiet || !tells.get(m.to));
      if (!hidden) {
        last = m.seenAt!;
        if (!m.system && m.to !== m.from && m.seenHow) out.push({ id: m.mid, to: m.to, kind: m.kind, how: m.seenHow, at: m.seenAt!, ...(m.headsUp ? { heads_up: true } : {}) });
      }
      if (out.length === 50 || ++looked === 200) {
        more = true;
        if (last === a.since) last = m.seenAt!; // 200 in a row left out: on from here, or this would never end
        break;
      }
    }
    // `last` never moves for one that's left out: that alone would say when someone read it.
    return { status: 'ok' as const, receipts: out, last, more };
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
    const rows = [...(await page(me, a.with)), ...(a.with === me ? [] : await page(a.with, me))].sort((x, y) => y.sentAt - x.sentAt);
    const more = rows.length > 50;
    return { status: 'ok' as const, messages: rows.slice(0, 50).reverse().map(view), more };
  },
});
