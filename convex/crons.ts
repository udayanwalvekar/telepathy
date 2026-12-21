// Housekeeping: expired passes end (so a live line on one hears it), old one-time numbers and board links go,
// browsers that waited too long for approval give up, and messages older than the team's retention are trimmed
// (keeps a small team inside Convex's free plan).
import { cronJobs } from 'convex/server';
import { internal } from './_generated/api';
import { internalMutation } from './_generated/server';
import { getSetting } from './lib';
import { DEFAULT_RULES, type Rules } from './rules';

export const sweep = internalMutation({
  args: {},
  handler: async ctx => {
    const now = Date.now();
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
    const days = (await getSetting<Rules>(ctx, 'rules', DEFAULT_RULES)).limits?.retention_days ?? 90;
    const old = await ctx.db
      .query('messages')
      .withIndex('by_creation_time', q => q.lt('_creationTime', now - days * 86_400_000))
      .take(500);
    for (const m of old) await ctx.db.delete('messages', m._id);
  },
});

const crons = cronJobs();
crons.interval('sweep', { minutes: 10 }, internal.crons.sweep, {});
export default crons;
