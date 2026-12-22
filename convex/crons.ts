// Housekeeping: expired passes end (so a live line on one hears it), old one-time numbers, board links and invites go,
// browsers that waited too long for approval give up, and messages and log rows older than the team's retention are
// trimmed, along with what they left in their conversation (keeps a small team inside Convex's free plan).
import { cronJobs } from 'convex/server';
import { v } from 'convex/values';
import { internal } from './_generated/api';
import type { Doc } from './_generated/dataModel';
import { internalMutation, type MutationCtx } from './_generated/server';
import { getSetting } from './lib';
import { DEFAULT_RULES, type Rules } from './rules';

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
    // Invites a week past their day (used or not): only the laptops they let in stay. Until then someone holding one is
    // still told it was used or ran out, and whom to ask.
    for (const i of await ctx.db.query('invites').withIndex('by_expiresAt', q => q.lt('expiresAt', now - 7 * 86_400_000)).take(500))
      await ctx.db.delete('invites', i._id);
    const days = (await getSetting<Rules>(ctx, 'rules', DEFAULT_RULES)).limits?.retention_days ?? 90;
    const cut = now - days * 86_400_000;
    // The log keeps what happened for as long as the messages are kept.
    for (const l of await ctx.db.query('log').withIndex('by_creation_time', q => q.lt('_creationTime', cut)).take(500))
      await ctx.db.delete('log', l._id);
    const old = await ctx.db.query('messages').withIndex('by_creation_time', q => q.lt('_creationTime', cut)).take(500);
    for (const m of old) {
      await ctx.db.delete('messages', m._id);
      await forget(ctx, m);
    }
  },
});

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
