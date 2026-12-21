// For Telepathy's own tests: wipes the board and makes a fresh owner invite. Only an admin key can call it,
// and only on a deployment where TELEPATHY_ALLOW_RESET is set to 1. A team's real project never sets it.
import { v } from 'convex/values';
import { internalMutation } from './_generated/server';
import { INVITE_MS, refuse } from './lib';

const TABLES = ['people', 'devices', 'sessions', 'invites', 'messages', 'threads', 'boardLinks', 'nonces', 'settings', 'log', 'limits'] as const;

export const reset = internalMutation({
  args: { ownerInviteHash: v.string() },
  handler: async (ctx, { ownerInviteHash }) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Reset is switched off on this deployment');
    for (const t of TABLES) for (const row of await ctx.db.query(t).take(10_000)) await ctx.db.delete(t, row._id);
    await ctx.db.insert('invites', { hash: ownerInviteHash, kind: 'person', role: 'owner', expiresAt: Date.now() + INVITE_MS });
    return { ok: true };
  },
});

/** Tests change a stored message to prove the receiving laptop catches it. */
export const tamper = internalMutation({
  args: { mid: v.string(), text: v.string() },
  handler: async (ctx, { mid, text }) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const m = await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', mid)).unique();
    if (m) await ctx.db.patch('messages', m._id, { text });
  },
});

/** Tests age a board link or a waiting browser to prove an old one is refused. */
export const age = internalMutation({
  args: { link: v.optional(v.string()), did: v.optional(v.string()), ms: v.number() },
  handler: async (ctx, a) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    if (a.link) {
      const l = await ctx.db.query('boardLinks').withIndex('by_hash', q => q.eq('hash', a.link!)).unique();
      if (l) await ctx.db.patch('boardLinks', l._id, { expiresAt: l.expiresAt - a.ms });
    }
    if (a.did) {
      const d = await ctx.db.query('devices').withIndex('by_did', q => q.eq('did', a.did!)).unique();
      if (d?.until) await ctx.db.patch('devices', d._id, { until: d.until - a.ms });
    }
    return {};
  },
});

/** The demo board (scripts/board-demo.js) moves a message back in time, so screenshots show real days. Its proof
 * no longer matches; that's fine on a test board, and the board's own checks never read it. */
export const backdate = internalMutation({
  args: { mid: v.string(), ms: v.number(), delivered: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const m = await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', a.mid)).unique();
    if (!m) return;
    const sentAt = m.sentAt - a.ms;
    await ctx.db.patch('messages', m._id, {
      sentAt,
      ...(a.delivered ? { deliveredAt: sentAt + 40_000 } : m.deliveredAt ? { deliveredAt: m.deliveredAt - a.ms } : {}),
    });
    if (m.replyTo) {
      const p = await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', m.replyTo!)).unique();
      if (p?.answeredBy === m.mid) await ctx.db.patch('messages', p._id, { answeredAt: sentAt });
    }
    const t = m.thread ? await ctx.db.query('threads').withIndex('by_key', q => q.eq('key', m.thread!)).unique() : null;
    if (t && t.lastMid === m.mid) await ctx.db.patch('threads', t._id, { lastAt: sentAt });
  },
});

/** The demo board names its team. */
export const nameTeam = internalMutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const row = await ctx.db.query('settings').withIndex('by_key', q => q.eq('key', 'team_name')).unique();
    if (row) await ctx.db.patch('settings', row._id, { value: JSON.stringify(name) });
    else await ctx.db.insert('settings', { key: 'team_name', value: JSON.stringify(name) });
  },
});

/** Tests knock on the doors until they're turned away, then open them again for the next test. */
export const clearLimits = internalMutation({
  args: {},
  handler: async ctx => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    for (const row of await ctx.db.query('limits').take(10_000)) await ctx.db.delete('limits', row._id);
  },
});
