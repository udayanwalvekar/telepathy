// Joining the team and signing in. A laptop proves it holds its key; the private key never comes here.
import { v } from 'convex/values';
import { internalMutation, mutation } from './_generated/server';
import { INVITE_MS, PASS_MS, SKEW_MS, device, joinText, log, refuse, sha256, signInText, useNonce, verifyEd } from './lib';

const fresh = (time: number) => Math.abs(Date.now() - time) <= SKEW_MS;
const hex = (n: number) => new RegExp(`^[0-9a-f]{${n}}$`);

/** Joins with an invite. A new person's first laptop is active at once (whoever invited them approved them);
 * another laptop of someone already on the team waits for the owner or an admin. */
export const join = mutation({
  args: {
    invite: v.string(),
    publicKey: v.string(),
    name: v.optional(v.string()),
    label: v.optional(v.string()),
    time: v.number(),
    proof: v.string(),
    pid: v.string(),
    did: v.string(),
  },
  handler: async (ctx, a) => {
    if (!fresh(a.time)) throw refuse('stale', 'This join is too old, or the laptop’s clock is off');
    if (!(await verifyEd(a.publicKey, joinText(a.invite, a.publicKey, a.time), a.proof)))
      throw refuse('bad-proof', 'The proof doesn’t match the key');
    if (!/^p_[0-9a-f]{24}$/.test(a.pid) || !/^d_[0-9a-f]{24}$/.test(a.did)) throw refuse('bad-request', 'Bad ids');
    const hash = await sha256(a.invite);
    const inv = await ctx.db.query('invites').withIndex('by_hash', q => q.eq('hash', hash)).unique();
    if (!inv || inv.usedAt || inv.expiresAt < Date.now()) throw refuse('bad-invite', 'This invite is used, expired or wrong');
    if (await ctx.db.query('devices').withIndex('by_publicKey', q => q.eq('publicKey', a.publicKey)).unique())
      throw refuse('exists', 'This laptop is already on the team');
    if (await device(ctx, a.did)) throw refuse('exists', 'That laptop id is taken');

    let pid: string;
    let status: 'active' | 'pending';
    if (inv.kind === 'laptop') {
      const owner = inv.forPid ? await ctx.db.query('people').withIndex('by_pid', q => q.eq('pid', inv.forPid!)).unique() : null;
      if (!owner || owner.removed) throw refuse('bad-invite', 'This invite is for someone no longer on the team');
      pid = owner.pid;
      status = 'pending';
    } else {
      const name = (inv.name ?? a.name ?? '').trim();
      if (!name) throw refuse('bad-request', 'Say your name when you join');
      pid = a.pid;
      await ctx.db.insert('people', {
        pid,
        name,
        role: inv.role ?? 'member',
        group: inv.group,
        agentOf: inv.kind === 'agent' ? inv.forPid : undefined,
      });
      status = 'active';
    }
    await ctx.db.insert('devices', {
      did: a.did,
      pid,
      publicKey: a.publicKey,
      label: (a.label ?? '').slice(0, 80),
      kind: 'laptop',
      status,
    });
    await ctx.db.patch('invites', inv._id, { usedAt: Date.now() });
    await log(ctx, pid, 'device.joined', { did: a.did, status });
    const p = await ctx.db.query('people').withIndex('by_pid', q => q.eq('pid', pid)).unique();
    return { pid, did: a.did, status, name: p!.name, role: p!.role };
  },
});

/** Signs in: the laptop makes a random pass, sends only its hash, and signs that. The pass lasts 12 hours. */
export const signIn = mutation({
  args: { did: v.string(), passHash: v.string(), time: v.number(), nonce: v.string(), sig: v.string() },
  handler: async (ctx, a) => {
    if (!hex(64).test(a.passHash)) throw refuse('bad-request', 'A pass hash is 64 hex characters');
    const d = await device(ctx, a.did);
    if (!d) throw refuse('no-device', 'This laptop isn’t on the team');
    if (!(await verifyEd(d.publicKey, signInText(a.did, a.passHash, a.time, a.nonce), a.sig)))
      throw refuse('bad-proof', 'The proof doesn’t match this laptop');
    if (!fresh(a.time)) throw refuse('stale', 'This sign-in is too old, or the laptop’s clock is off');
    if (d.status === 'removed') throw refuse('cut-off', 'This laptop has been cut off from the team');
    if (d.status !== 'active') throw refuse('pending', 'This laptop is waiting for the owner’s approval');
    await useNonce(ctx, a.nonce);
    const expiresAt = Date.now() + PASS_MS;
    await ctx.db.insert('sessions', { hash: a.passHash, did: d.did, pid: d.pid, expiresAt });
    return { expiresAt };
  },
});

/** The owner's first invite, made by whoever deployed the project (only an admin key can call this). */
export const ownerInvite = internalMutation({
  args: { hash: v.string() },
  handler: async (ctx, { hash }) => {
    if (!hex(64).test(hash)) throw refuse('bad-request', 'An invite hash is 64 hex characters');
    const owner = await ctx.db.query('people').filter(q => q.eq(q.field('role'), 'owner')).first();
    if (owner && !owner.removed) throw refuse('exists', 'This team already has an owner');
    await ctx.db.insert('invites', { hash, kind: 'person', role: 'owner', expiresAt: Date.now() + INVITE_MS });
    return { ok: true };
  },
});
