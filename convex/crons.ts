// Housekeeping: expired passes end (so a live line on one hears it), old one-time numbers, board links and invites go,
// browsers that waited too long for approval give up, and messages, traces and log rows older than the team's retention
// are trimmed, along with what they left in their conversation (keeps a small team inside Convex's free plan).
import { cronJobs } from 'convex/server';
import { v } from 'convex/values';
import { internal } from './_generated/api';
import type { Doc } from './_generated/dataModel';
import { internalMutation, type MutationCtx } from './_generated/server';
import { getSetting, setSetting } from './lib';
import { DEFAULT_RULES, type Rules } from './rules';
import { settleTasks } from './tasks';

export const sweep = internalMutation({
  // `now` only on a test board (TELEPATHY_ALLOW_RESET=1): it plays the sweep months from now.
  args: { now: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const now = a.now !== undefined && process.env.TELEPATHY_ALLOW_RESET === '1' ? a.now : Date.now();
    for (const s of await ctx.db.query('sessions').withIndex('by_expiresAt', q => q.lt('expiresAt', now)).take(500))
      await ctx.db.delete('sessions', s._id);
    for (const n of await ctx.db.query('nonces').withIndex('by_at', q => q.lt('at', now - 5 * 60_000)).take(1000))
      await ctx.db.delete('nonces', n._id);
    for (const l of await ctx.db.query('boardLinks').withIndex('by_expiresAt', q => q.lt('expiresAt', now - 3600_000)).take(500))
      await ctx.db.delete('boardLinks', l._id);
    for (const d of await ctx.db.query('devices').withIndex('by_status', q => q.eq('status', 'pending')).take(500))
      if (d.kind === 'browser' && (d.until ?? 0) < now) await ctx.db.patch('devices', d._id, { status: 'removed' });
    for (const l of await ctx.db.query('limits').withIndex('by_start', q => q.lt('start', now - 2 * 3600_000)).take(500))
      await ctx.db.delete('limits', l._id);
    for (const h of await ctx.db.query('headsUps').withIndex('by_at', q => q.lt('at', now - 86_400_000)).take(500))
      await ctx.db.delete('headsUps', h._id);
    // Invites a week past their day (used or not): only the laptops they let in stay. Until then someone holding one is
    // still told it was used or ran out, and whom to ask.
    for (const i of await ctx.db.query('invites').withIndex('by_expiresAt', q => q.lt('expiresAt', now - 7 * 86_400_000)).take(500))
      await ctx.db.delete('invites', i._id);
    await backfillSeen(ctx, now);
    await settleTasks(ctx, now);
    const days = (await getSetting<Rules>(ctx, 'rules', DEFAULT_RULES)).limits?.retention_days ?? 90;
    const cut = now - days * 86_400_000;
    // The log keeps what happened for as long as the messages are kept.
    for (const l of await ctx.db.query('log').withIndex('by_creation_time', q => q.lt('_creationTime', cut)).take(500))
      await ctx.db.delete('log', l._id);
    // Traces go with the messages they're about.
    for (const l of await ctx.db.query('traceLinks').withIndex('by_creation_time', q => q.lt('_creationTime', cut)).take(1000))
      await ctx.db.delete('traceLinks', l._id);
    for (const r of await ctx.db.query('traceRuns').withIndex('by_creation_time', q => q.lt('_creationTime', cut)).take(500))
      await ctx.db.delete('traceRuns', r._id);
    // Tasks laptops ran by themselves: a week. How each ended stays with its task.
    for (const r of await ctx.db.query('runs').withIndex('by_creation_time', q => q.lt('_creationTime', now - 7 * 86_400_000)).take(500))
      await ctx.db.delete('runs', r._id);
    // Talks go with the messages in them.
    for (const t of await ctx.db.query('talks').withIndex('by_lastAt', q => q.lt('lastAt', cut)).take(500)) await ctx.db.delete('talks', t._id);
    const old = await ctx.db.query('messages').withIndex('by_creation_time', q => q.lt('_creationTime', cut)).take(500);
    for (const m of old) {
      await ctx.db.delete('messages', m._id);
      await forget(ctx, m);
    }
  },
});

/**
 * Once, after "seen" came to mean dealt with in Claude: a conversation's seen count from before held how many of its
 * person's messages had been opened on the board, the first ones in order. Those messages get a seen time with no "how"
 * (no receipt, no "read it" line), and each count becomes exactly the number of messages with a seen time, so "new"
 * never drifts. Counts already raised since by dealing with a message in Claude are taken off first. A few
 * conversations a sweep, until every one is done.
 */
async function backfillSeen(ctx: MutationCtx, now: number) {
  if (await getSetting<boolean>(ctx, 'seen_backfilled', false)) return;
  const after = await getSetting<number>(ctx, 'seen_backfill_after', 0);
  const threads = await ctx.db.query('threads').withIndex('by_creation_time', q => q.gt('_creationTime', after)).take(20);
  for (const t of threads) {
    const msgs = await ctx.db.query('messages').withIndex('by_thread_seq', q => q.eq('thread', t.key)).take(5000);
    const counts: number[] = [];
    for (const [side, was] of [
      [t.a, t.seenA],
      [t.b, t.seenB],
    ] as const) {
      const mine = msgs.filter(m => m.to === side).sort((x, y) => (x.nth ?? 0) - (y.nth ?? 0));
      const marked = mine.filter(m => m.seenAt).length;
      const opened = Math.max(0, was - marked); // the old count, without what was dealt with since
      let n = marked;
      for (const m of mine)
        if (!m.seenAt && (m.nth ?? 0) <= opened) {
          await ctx.db.patch('messages', m._id, { seenAt: now });
          n++;
        }
      counts.push(n);
    }
    await ctx.db.patch('threads', t._id, { seenA: counts[0], seenB: counts[1] });
  }
  if (threads.length < 20) await setSetting(ctx, 'seen_backfilled', true);
  else await setSetting(ctx, 'seen_backfill_after', threads[threads.length - 1]._creationTime);
}

/** A message that's gone leaves nothing behind in its conversation: a question nobody answered stops counting as
 * waiting, and a conversation whose last message went (so every message in it went: they go oldest first) goes too,
 * preview and all. */
async function forget(ctx: MutationCtx, m: Doc<'messages'>) {
  if (!m.thread) return;
  const t = await ctx.db.query('threads').withIndex('by_key', q => q.eq('key', m.thread!)).unique();
  if (!t) return;
  if (t.lastMid === m.mid) {
    const left = await ctx.db.query('messages').withIndex('by_thread_seq', q => q.eq('thread', m.thread!)).first();
    if (!left) return ctx.db.delete('threads', t._id);
  }
  if (m.open) {
    const toA = m.to === t.a;
    await ctx.db.patch('threads', t._id, toA ? { openA: Math.max(0, t.openA - 1) } : { openB: Math.max(0, t.openB - 1) });
  }
}

const crons = cronJobs();
crons.interval('sweep', { minutes: 10 }, internal.crons.sweep, {});
export default crons;
