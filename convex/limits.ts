// Rate limits on the three doors anyone on the internet can knock on without a pass: joining with an invite, signing
// in with a laptop's (or browser's) key, and redeeming a one-time board link.
//
// Each door is an action: it looks (read-only) at whether the knock could be real, counts it in its own small write,
// then runs the real work. The count is committed even when the work then refuses (a wrong invite, a bad proof), which
// a count inside the same write couldn't be: Convex undoes a refused write, counter and all. Fixed windows; rows exist
// only for real invites, laptops and links plus one per kind of junk, and the sweep clears old ones.
import { ConvexError, v } from 'convex/values';
import { internalMutation } from './_generated/server';

type Rule = { key: string; max: number; ms: number };
const MINUTE = 60_000;
export type Door = 'join' | 'joinBad' | 'signIn' | 'signInBad' | 'redeem' | 'redeemBad' | 'stopKey' | 'stopKeyBad';

/**
 * The limits for each door. Each door first checks, read-only, whether the knock could be real (an invite that exists
 * and is unused, a laptop whose key signed it, a link that exists): real-looking knocks and junk go into different
 * counters, so a flood of junk never turns away a real teammate, and junk only ever adds to one shared counter (no new
 * row per made-up id). `subject` is the real invite, laptop or link a knock is about.
 */
export function rulesFor(door: Door, subject?: string): Rule[] {
  switch (door) {
    case 'join': // a real, unused invite: whoever holds it gets a few tries (a bad proof doesn't use it up)
      return [
        { key: 'join', max: 60, ms: MINUTE },
        ...(subject ? [{ key: `join:${subject}`, max: 5, ms: 10 * MINUTE }] : []),
      ];
    case 'joinBad':
      return [
        { key: 'join:bad', max: 30, ms: MINUTE },
        { key: 'join:bad:hour', max: 300, ms: 60 * MINUTE },
      ];
    case 'signIn': // a laptop's own key signed it: only that laptop can knock here
      return subject ? [{ key: `signIn:${subject}`, max: 60, ms: MINUTE }] : [];
    case 'signInBad':
      return [{ key: 'signIn:bad', max: 300, ms: MINUTE }];
    case 'redeem': // a real, unused board link: 5 tries, then it's spent for a while
      return [
        { key: 'redeem', max: 60, ms: MINUTE },
        ...(subject ? [{ key: `redeem:${subject}`, max: 5, ms: 5 * MINUTE }] : []),
      ];
    case 'redeemBad':
      return [{ key: 'redeem:bad', max: 30, ms: MINUTE }];
    case 'stopKey': // a real stop-only key while Code Red is off, or a late off (looks while it's on, and the off that stops it, never count)
      return subject ? [{ key: `stopKey:${subject}`, max: 30, ms: MINUTE }] : [];
    case 'stopKeyBad':
      return [{ key: 'stopKey:bad', max: 30, ms: MINUTE }];
  }
}

/** Counts one knock at a door. Over the limit: nothing is counted and the caller is told how long to wait. */
export const knock = internalMutation({
  args: {
    door: v.union(
      v.literal('join'),
      v.literal('joinBad'),
      v.literal('signIn'),
      v.literal('signInBad'),
      v.literal('redeem'),
      v.literal('redeemBad'),
      v.literal('stopKey'),
      v.literal('stopKeyBad'),
    ),
    subject: v.optional(v.string()),
  },
  handler: async (ctx, { door, subject }) => {
    const now = Date.now();
    const rows = [];
    for (const r of rulesFor(door, subject?.slice(0, 80))) {
      const start = Math.floor(now / r.ms) * r.ms;
      const row = await ctx.db
        .query('limits')
        .withIndex('by_key', q => q.eq('key', r.key))
        .unique();
      const count = row && row.start === start ? row.count : 0;
      if (count >= r.max) return { ok: false as const, retryAfter: start + r.ms - now };
      rows.push({ r, row, start, count });
    }
    for (const { r, row, start, count } of rows) {
      if (row) await ctx.db.patch('limits', row._id, { start, count: count + 1 });
      else await ctx.db.insert('limits', { key: r.key, start, count: 1 });
    }
    return { ok: true as const, retryAfter: 0 };
  },
});

export const slowDown = (retryAfter: number) =>
  new ConvexError({
    code: 'slow-down',
    message: `Too many tries just now. Try again in ${Math.max(1, Math.ceil(retryAfter / 1000))} seconds.`,
    retryAfter: Math.max(1000, Math.ceil(retryAfter)),
  });
