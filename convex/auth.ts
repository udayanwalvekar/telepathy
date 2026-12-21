// Joining the team and signing in. A laptop proves it holds its key; the private key never comes here.
//
// Both are doors anyone can knock on without a pass, so each is an action that counts the knock first (convex/limits.ts)
// and then does the real work in one write (joinTx, signInTx). A refused join or sign-in still counts.
import { v } from 'convex/values';
import { internal } from './_generated/api';
import { action, internalMutation, internalQuery } from './_generated/server';
import { INVITE_MS, SKEW_MS, device, inboxCount, joinText, log, pairCode, passMsFor, refuse, sameName, sha256, signInText, useNonce, verifyEd, verifySig } from './lib';
import { slowDown } from './limits';

const fresh = (time: number) => Math.abs(Date.now() - time) <= SKEW_MS;
const hex = (n: number) => new RegExp(`^[0-9a-f]{${n}}$`);

/** Joins with an invite. Every new laptop waits for approval: the person approving checks the pairing code
 * matches what this laptop shows, so an invite that was forwarded or copied gets nobody in. Only the owner's
 * very first laptop, joining with the invite made by whoever deployed the project, is active at once. */
const joinArgs = {
  invite: v.string(),
  publicKey: v.string(),
  name: v.optional(v.string()),
  label: v.optional(v.string()),
  time: v.number(),
  proof: v.string(),
  pid: v.string(),
  did: v.string(),
};
type Joined = { pid: string; did: string; status: 'active' | 'pending'; name: string; role: string; pairCode: string };

export const join = action({
  args: joinArgs,
  handler: async (ctx, a): Promise<Joined> => {
    const real: string | null = await ctx.runQuery(internal.auth.realInvite, { invite: a.invite });
    const k = await ctx.runMutation(internal.limits.knock, real ? { door: 'join', subject: real } : { door: 'joinBad' });
    if (!k.ok) throw slowDown(k.retryAfter);
    return ctx.runMutation(internal.auth.joinTx, a);
  },
});

/** Whether an invite exists and is still usable (by its hash's first characters, for its own counter), or null. */
export const realInvite = internalQuery({
  args: { invite: v.string() },
  handler: async (ctx, { invite }) => {
    if (invite.length > 200) return null;
    const hash = await sha256(invite);
    const inv = await ctx.db.query('invites').withIndex('by_hash', q => q.eq('hash', hash)).unique();
    return inv && !inv.usedAt && inv.expiresAt > Date.now() ? hash.slice(0, 24) : null;
  },
});

export const joinTx = internalMutation({
  args: joinArgs,
  handler: async (ctx, a): Promise<Joined> => {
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
    // A laptop invite is for its person; an agent invite belongs to its person: either is no use once they're gone.
    const forPerson = inv.forPid ? await ctx.db.query('people').withIndex('by_pid', q => q.eq('pid', inv.forPid!)).unique() : null;
    if ((inv.kind === 'laptop' || inv.kind === 'agent') && (!forPerson || forPerson.removed))
      throw refuse('bad-invite', 'This invite is for someone no longer on the team');
    if (inv.kind === 'laptop') {
      pid = forPerson!.pid;
    } else {
      const name = (inv.name ?? a.name ?? '').trim();
      if (!name) throw refuse('bad-request', 'Say your name when you join');
      if (inv.kind === 'agent') {
        // An agent never takes a person's name (it's always shown with its person's, too).
        for (const p of await ctx.db.query('people').take(1000))
          if (!p.removed && !p.agentOf && sameName(name, p.name)) throw refuse('bad-request', `An agent can’t be called ${p.name}: that’s a person on the team`);
      }
      pid = a.pid;
      await ctx.db.insert('people', {
        pid,
        name,
        role: inv.role ?? 'member',
        group: inv.group,
        agentOf: inv.kind === 'agent' ? inv.forPid : undefined,
      });
    }
    const status: 'active' | 'pending' = inv.role === 'owner' && !inv.createdBy ? 'active' : 'pending';
    if (status === 'active') {
      const me = await ctx.db.query('people').withIndex('by_pid', q => q.eq('pid', pid)).unique();
      if (me) await ctx.db.patch('people', me._id, { approved: true });
    }
    await ctx.db.insert('devices', {
      did: a.did,
      pid,
      publicKey: a.publicKey,
      label: (a.label ?? '').slice(0, 80),
      kind: 'laptop',
      status,
      alg: 'ed25519',
      invitedBy: inv.createdBy,
      inviteKind: inv.kind,
      // A new laptop starts after what its person already has: its other laptops took the older messages.
      cursor: (await inboxCount(ctx, pid)).n,
    });
    await ctx.db.patch('invites', inv._id, { usedAt: Date.now() });
    await log(ctx, pid, 'device.joined', { did: a.did, status });
    const p = await ctx.db.query('people').withIndex('by_pid', q => q.eq('pid', pid)).unique();
    return { pid, did: a.did, status, name: p!.name, role: p!.role, pairCode: await pairCode(a.publicKey) };
  },
});

/** Signs in: the laptop (or browser) makes a random pass, sends only its hash, and signs that. A laptop's pass lasts
 * 12 hours, a browser's an hour. */
const signInArgs = { did: v.string(), passHash: v.string(), time: v.number(), nonce: v.string(), sig: v.string() };

export const signIn = action({
  args: signInArgs,
  handler: async (ctx, a): Promise<{ expiresAt: number }> => {
    const real: boolean = await ctx.runQuery(internal.auth.signedByLaptop, a);
    const k = await ctx.runMutation(internal.limits.knock, real ? { door: 'signIn', subject: a.did } : { door: 'signInBad' });
    if (!k.ok) throw slowDown(k.retryAfter);
    return ctx.runMutation(internal.auth.signInTx, a);
  },
});

/** Whether a sign-in was really signed by that laptop's key (only it can knock on its own counter). */
export const signedByLaptop = internalQuery({
  args: signInArgs,
  handler: async (ctx, a) => {
    if (!/^[0-9a-f]{64}$/.test(a.passHash) || !fresh(a.time)) return false;
    const d = await device(ctx, a.did);
    return !!d && (await verifySig(d.alg, d.publicKey, signInText(a.did, a.passHash, a.time, a.nonce), a.sig));
  },
});

export const signInTx = internalMutation({
  args: signInArgs,
  handler: async (ctx, a) => {
    if (!hex(64).test(a.passHash)) throw refuse('bad-request', 'A pass hash is 64 hex characters');
    const d = await device(ctx, a.did);
    if (!d) throw refuse('no-device', 'This laptop isn’t on the team');
    if (!(await verifySig(d.alg, d.publicKey, signInText(a.did, a.passHash, a.time, a.nonce), a.sig)))
      throw refuse('bad-proof', 'The proof doesn’t match this laptop');
    if (!fresh(a.time)) throw refuse('stale', 'This sign-in is too old, or the laptop’s clock is off');
    if (d.status === 'removed') throw refuse('cut-off', 'This laptop has been cut off from the team');
    if (d.status !== 'active') throw refuse('pending', 'This laptop is waiting for approval');
    await useNonce(ctx, a.nonce);
    const expiresAt = Date.now() + passMsFor(d.kind);
    await ctx.db.insert('sessions', { hash: a.passHash, did: d.did, pid: d.pid, expiresAt });
    // The pass ends exactly on time: its row goes, so a live line using it hears at once and the laptop renews.
    await ctx.scheduler.runAt(expiresAt, internal.auth.expire, { hash: a.passHash });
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

export const expire = internalMutation({
  args: { hash: v.string() },
  handler: async (ctx, { hash }) => {
    const s = await ctx.db.query('sessions').withIndex('by_hash', q => q.eq('hash', hash)).unique();
    if (s) await ctx.db.delete('sessions', s._id);
  },
});
