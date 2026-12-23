// Settling something: one person's agent asks a teammate's agent, reads the answer and asks again, until it's settled or
// it can't be. This is the board's part: who is in a talk, how many questions it has had, and whether it's over.
//
//   - Only the laptop that started a talk asks in it (messages.send counts each question here). The other side only
//     answers, and an answer never sets off another, so two agents can't go on for ever.
//   - The team's own number (rules.limits.talk_questions) caps the questions, and another (talks_per_day) how many one
//     person starts in a day. Zero in either: nobody's agent settles anything.
//   - An agent answers in one only from a laptop that knows what it is (messages.claimAnswer): never agreeing for its
//     person is what the laptop tells it. On an older one the question is its person's.
//   - Either of the two can stop it. A talk nobody touched for a day is over too.
//   - What the person told their agent isn't here: it stays on their laptop. The board has the messages, like any others.
import { v } from 'convex/values';
import type { Doc } from './_generated/dataModel';
import { mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { callerByPass, getSetting, log, person, refuse, requireLaptop } from './lib';
import { DEFAULT_RULES, refusal, type Rules } from './rules';

export const TALK_QUESTIONS = 6; // when the team hasn't said
// Each one is up to six questions, so up to six runs of a Claude on the other side and a few more on this one, and nobody
// presses anything in between. Ten is a busy day for a person who asks for each one, and stops a confused agent at sixty.
export const TALKS_A_DAY = 10; // when the team hasn't said
export const TALK_IDLE_MS = 24 * 3600_000;
const DAY = 24 * 3600_000;
const HEARD = 50; // the newest talks a laptop is told of when they're stopped
const OPEN_AT_ONCE = 3; // talks one person's agents have going at a time
const TID = /^t_[0-9a-f]{24}$/;

type Talk = Doc<'talks'>;
export type TalkEnd = 'settled' | 'not-settled';

export const talkById = (ctx: QueryCtx, tid: string) => ctx.db.query('talks').withIndex('by_tid', q => q.eq('tid', tid)).unique();
/** Where it stands: an open one nobody touched for a day has run out. */
export const talkState = (t: Talk, now = Date.now()) => (t.state === 'open' && t.lastAt < now - TALK_IDLE_MS ? ('expired' as const) : t.state);
export const talkLimit = (rules: Rules) => rules.limits?.talk_questions ?? TALK_QUESTIONS;

const ENDED = {
  settled: 'This talk is over: it was settled',
  'not-settled': 'This talk is over: it wasn’t settled',
  stopped: 'This talk was stopped',
  expired: 'This talk is over: nothing was said in it for a day',
};
const over = (t: Talk, now = Date.now()) => {
  const s = talkState(t, now);
  return s === 'open' ? null : refuse('talk-ended', ENDED[s], { state: s });
};

const view = (t: Talk, now = Date.now()) => ({
  id: t.tid,
  from: t.from,
  to: t.to,
  did: t.did,
  state: talkState(t, now),
  turns: t.turns,
  max: t.max,
  at: t.at,
  last_at: t.lastAt,
  ended_at: t.endedAt ?? null,
  ended_by: t.endedBy ?? null,
});

/** Opens a talk. Nothing is sent by this: the first question comes after, from the same laptop. */
export const start = mutation({
  args: { pass: v.string(), tid: v.string(), to: v.string() },
  handler: async (ctx, a) => {
    const { person: me, device } = await requireLaptop(ctx, a.pass);
    if (!TID.test(a.tid)) throw refuse('bad-request', 'A talk needs an id made by the laptop that starts it');
    if (await talkById(ctx, a.tid)) throw refuse('exists', 'That talk was already started');
    const to = await person(ctx, a.to);
    if (!to || to.removed || !to.approved) throw refuse('no-person', 'Nobody on the team with that id');
    if (to.pid === me.pid) throw refuse('bad-request', 'Settle something with someone else, or with an agent of yours');
    const rules = await getSetting<Rules>(ctx, 'rules', DEFAULT_RULES);
    const max = talkLimit(rules);
    const day = rules.limits?.talks_per_day ?? TALKS_A_DAY;
    if (!max || !day) throw refuse('talk-off', 'Your team doesn’t let agents settle things by themselves. The owner or an admin can change that.');
    const no = refusal(rules, me, to, 'question');
    if (no) throw refuse('rules', no);
    const now = Date.now();
    // Open ones were touched within a day, but may have started long before: the last hundred cover that.
    const mine = await ctx.db.query('talks').withIndex('by_from', q => q.eq('from', me.pid)).order('desc').take(100);
    if (mine.filter(t => talkState(t, now) === 'open').length >= OPEN_AT_ONCE)
      throw refuse('talk-busy', `Your agent is settling ${OPEN_AT_ONCE} things already. Wait for one to end, or stop one: telepathy talks`);
    const counted = me.agentOf ?? me.pid;
    const today = await ctx.db.query('talks').withIndex('by_counted', q => q.eq('counted', counted).gt('at', now - DAY)).order('desc').take(day);
    if (today.length >= day)
      throw refuse('talk-day', `Not started: that’s ${day} in a day, the team’s limit for one person`, { next_at: today[day - 1].at + DAY });
    await ctx.db.insert('talks', { tid: a.tid, from: me.pid, counted, to: to.pid, did: device.did, state: 'open', turns: 0, max, at: now, lastAt: now });
    await log(ctx, me.pid, 'talk.started', { tid: a.tid, to: to.pid });
    return { ok: true, max };
  },
});

/**
 * What messages.send does with a message that says it's part of a talk, before the message is kept. A question is counted;
 * a note that says how it ended ends it, in the same write. Refused: anyone but the laptop that started it, a talk that's
 * over, and one question more than the team allows.
 */
export async function inTalk(
  ctx: MutationCtx,
  a: { id: string; ends?: TalkEnd },
  m: { from: string; did: string; to: string; kind: string },
  now = Date.now(),
): Promise<void> {
  const t = TID.test(a.id) ? await talkById(ctx, a.id) : null;
  if (!t || t.from !== m.from || t.to !== m.to || t.did !== m.did) throw refuse('no-talk', 'No talk of this laptop’s with that id');
  const no = over(t, now);
  if (no) throw no;
  if (m.kind === 'question' && !a.ends) {
    // The team's number now, if it went down since this started.
    const max = Math.min(t.max, talkLimit(await getSetting<Rules>(ctx, 'rules', DEFAULT_RULES)));
    if (t.turns >= max) throw refuse('talk-limit', `That’s all the questions a talk may have on this team (${max})`);
    return void (await ctx.db.patch('talks', t._id, { turns: t.turns + 1, lastAt: now }));
  }
  if (m.kind === 'note' && a.ends) {
    await ctx.db.patch('talks', t._id, { state: a.ends, endedAt: now, endedBy: m.from, lastAt: now });
    return void (await log(ctx, m.from, 'talk.ended', { tid: t.tid, state: a.ends }));
  }
  throw refuse('bad-request', 'A talk has questions, and one note that says how it ended');
}

/** An answer to a question in a talk belongs to it, whoever wrote it and however old their laptop. One that comes after
 * the talk is over still goes (a person's own reply always does), and changes nothing here. */
export async function answered(ctx: MutationCtx, tid: string, now = Date.now()) {
  const t = await talkById(ctx, tid);
  if (t && talkState(t, now) === 'open') await ctx.db.patch('talks', t._id, { lastAt: now });
}

/** Whether a question may still be answered by an agent: null while its talk goes on (or it's in none), else how it ended. */
export async function talkOver(ctx: QueryCtx, tid: string | undefined) {
  if (!tid) return null;
  const t = await talkById(ctx, tid);
  if (!t) return 'stopped' as const;
  const s = talkState(t);
  return s === 'open' ? null : s;
}

/** What a message says about its talk, for the two laptops: which one, whose laptop asks in it, whether it's still going,
 * and how it ended if this is the note that says so. */
export async function talkOf(ctx: QueryCtx, m: { talk?: string; talkEnds?: TalkEnd }) {
  if (!m.talk) return {};
  const t = await talkById(ctx, m.talk);
  return { talk: { id: m.talk, did: t?.did ?? null, open: !!t && talkState(t) === 'open', ...(m.talkEnds ? { ends: m.talkEnds } : {}) } };
}

/** Stops a talk: either of the two may, from any laptop of theirs. Saying it twice is fine. */
export const stop = mutation({
  args: { pass: v.string(), id: v.string() },
  handler: async (ctx, { pass, id }) => {
    const { person: me } = await requireLaptop(ctx, pass);
    const t = await talkById(ctx, id);
    if (!t || (t.from !== me.pid && t.to !== me.pid)) throw refuse('not-found', 'No talk of yours with that id');
    const now = Date.now();
    if (talkState(t, now) !== 'open') return { ok: true, first: false, talk: view(t, now) };
    await ctx.db.patch('talks', t._id, { state: 'stopped', endedAt: now, endedBy: me.pid });
    await log(ctx, me.pid, 'talk.ended', { tid: t.tid, state: 'stopped' });
    return { ok: true, first: true, talk: view((await ctx.db.get('talks', t._id))!, now) };
  },
});

/** A talk and what was said in it, oldest first: the two people in it only. The laptop checks each message's own proof. */
export const one = query({
  args: { pass: v.string(), id: v.string(), fresh: v.optional(v.number()) }, // `fresh`: asked again, not remembered (it runs out by the clock)
  handler: async (ctx, { pass, id }) => {
    const c = await callerByPass(ctx, pass);
    if ('error' in c) return { status: c.error };
    const t = await talkById(ctx, id);
    if (!t || (t.from !== c.person.pid && t.to !== c.person.pid)) throw refuse('not-found', 'No talk of yours with that id');
    // At most the team's questions, an answer or two to each, and the end.
    const rows = await ctx.db.query('messages').withIndex('by_talk', q => q.eq('talk', id)).take(200);
    return {
      status: 'ok' as const,
      talk: view(t),
      messages: rows.map(m => ({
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
      })),
    };
  },
});

/** My talks, the newest first: ones I started and ones a teammate started with me. No words. */
export const list = query({
  args: { pass: v.string(), fresh: v.optional(v.number()) },
  handler: async (ctx, { pass }) => {
    const c = await callerByPass(ctx, pass);
    if ('error' in c) return { status: c.error };
    const me = c.person.pid;
    const [a, b] = [
      await ctx.db.query('talks').withIndex('by_from', q => q.eq('from', me)).order('desc').take(20),
      await ctx.db.query('talks').withIndex('by_to', q => q.eq('to', me)).order('desc').take(20),
    ];
    const now = Date.now();
    return { status: 'ok' as const, talks: [...a, ...b].sort((x, y) => y.at - x.at).slice(0, 20).map(t => view(t, now)) };
  },
});

/** Live: my talks somebody stopped, so a laptop hears at once. What waits for its person in one goes away, and the agent that
 * asks in it stops. One that ended any other way says so in a message. */
export const stopped = query({
  args: { pass: v.string() },
  handler: async (ctx, { pass }) => {
    const c = await callerByPass(ctx, pass);
    if ('error' in c) return { status: c.error };
    const me = c.person.pid;
    const [a, b] = [
      await ctx.db.query('talks').withIndex('by_from', q => q.eq('from', me)).order('desc').take(HEARD),
      await ctx.db.query('talks').withIndex('by_to', q => q.eq('to', me)).order('desc').take(HEARD),
    ];
    return { status: 'ok' as const, ids: [...a, ...b].filter(t => t.state === 'stopped').map(t => t.tid) };
  },
});
