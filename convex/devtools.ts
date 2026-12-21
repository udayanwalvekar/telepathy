// For Telepathy's own tests: wipes the board and makes a fresh owner invite. Only an admin key can call it,
// and only on a deployment where TELEPATHY_ALLOW_RESET is set to 1. A team's real project never sets it.
import { v } from 'convex/values';
import { internalMutation } from './_generated/server';
import { INVITE_MS, refuse } from './lib';

const TABLES = ['people', 'devices', 'sessions', 'invites', 'messages', 'nonces', 'settings', 'log'] as const;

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
