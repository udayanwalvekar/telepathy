// Messages and the live line. Every message carries its sender laptop's own proof, so the receiving laptop can
// check it without trusting this project: neither the owner nor Convex can forge or change one unseen.
import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import { MAX_TEXT, SKEW_MS, callerByPass, getSetting, log, messageText, person, refuse, requireCaller, verifyEd } from './lib';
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
    const { device, person: me } = await requireCaller(ctx, a.pass);
    if (!/^m_[0-9a-f]{24}$/.test(a.mid)) throw refuse('bad-request', 'A message needs an id made by its sender');
    if (!a.text.trim() || a.text.length > MAX_TEXT) throw refuse('bad-request', `A message needs text, up to ${MAX_TEXT} characters`);
    if (Math.abs(Date.now() - a.sentAt) > SKEW_MS) throw refuse('stale', 'A message must be sent when it’s signed');
    const to = await person(ctx, a.to);
    if (!to || to.removed) throw refuse('no-person', 'Nobody on the team with that id');
    const signed = messageText({ ...a, fromDevice: device.did });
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
      const recent = await ctx.db
        .query('messages')
        .withIndex('by_from_sentAt', q => q.eq('from', me.pid).gt('sentAt', Date.now() - 3600_000))
        .take(limit);
      if (recent.length >= limit) throw refuse('limit', `The team's limit is ${limit} messages an hour from one person`);
    }
    if (a.replyTo) {
      const parent = await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', a.replyTo!)).unique();
      const pair = [me.pid, to.pid];
      if (!parent || !pair.includes(parent.from) || !pair.includes(parent.to))
        throw refuse('bad-request', 'A reply must answer a message between the same two people');
    }
    if (await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', a.mid)).unique())
      throw refuse('exists', 'A message with this id was already sent');
    const row = { mid: a.mid, from: me.pid, fromDevice: device.did, to: to.pid, kind: a.kind, text: a.text, replyTo: a.replyTo, sentAt: a.sentAt, sig: a.sig };
    await ctx.db.insert('messages', row);
    await log(ctx, me.pid, 'message.sent', { mid: a.mid, to: to.pid, kind: a.kind });
    return view(row);
  },
});

/** The live line: messages to me not yet acknowledged, oldest first. A live view of this re-runs when one
 * arrives, and also when my pass or laptop changes, so a cut-off laptop hears it at once. */
export const pending = query({
  args: { pass: v.string() },
  handler: async (ctx, { pass }) => {
    const c = await callerByPass(ctx, pass);
    if ('error' in c) return { status: c.error, messages: [] };
    const rows = await ctx.db
      .query('messages')
      .withIndex('by_to_delivered', q => q.eq('to', c.person.pid).eq('deliveredAt', undefined))
      .take(50);
    return { status: 'ok' as const, messages: rows.map(view) };
  },
});

/** A laptop has the message: it stops being sent again. */
export const ack = mutation({
  args: { pass: v.string(), id: v.string() },
  handler: async (ctx, { pass, id }) => {
    const { person: me } = await requireCaller(ctx, pass);
    const m = await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', id)).unique();
    if (!m || m.to !== me.pid) return { ok: false };
    if (!m.deliveredAt) await ctx.db.patch('messages', m._id, { deliveredAt: Date.now() });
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
