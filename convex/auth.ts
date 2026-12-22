// Joining the team and signing in. A laptop proves it holds its key; the private key never comes here.
//
// Both are doors anyone can knock on without a pass, so each is an action that counts the knock first (convex/limits.ts)
// and then does the real work in one write (joinTx, signInTx). A refused join or sign-in still counts.
import { v } from 'convex/values';
import { internal } from './_generated/api';
import { action, internalMutation, internalQuery } from './_generated/server';
import { INVITE_MS, SKEW_MS, cleanText, device, inboxCount, joinText, log, pairCode, passMsFor, person, refuse, sameName, sha256, signInText, useNonce, verifyEd, verifySig, vouchedText } from './lib';
import { newConsent } from './consent';
import { deliver } from './messages';
import { slowDown } from './limits';

const fresh = (time: number) => Math.abs(Date.now() - time) <= SKEW_MS;
const hex = (n: number) => new RegExp(`^[0-9a-f]{${n}}$`);

/** Joins with an invite. An invite a 0.1.2 laptop made is the key (his words, 22 Dec 2026: "Can the link go from
 * anywhere? I can copy paste it, send it via email, send it via anything."): the laptop that uses it first is in at
 * once, with no code to check. So it works once, for a day, and dies with the laptop that made it. In the same write,
 * the board tells whoever made it, in a line of its own ("Riya Sen joined from Riya's MacBook Air"): no program of the
 * joiner's can skip it and no rule blocks it. Someone who finds theirs already used is told so, and whoever invited them
 * can remove whoever got in. An invite made before 0.1.2 (or by an older laptop) keeps its old terms: its laptop waits
 * until its pairing code is approved, so nothing its maker sent under "a forwarded invite gets nobody in" lets anyone
 * in now. The owner's very first laptop, joining with the invite made by whoever deployed the project, is in at once. */
const joinArgs = {
  invite: v.string(),
  publicKey: v.string(),
  name: v.optional(v.string()),
  label: v.optional(v.string()),
  time: v.number(),
  proof: v.string(),
  pid: v.string(),
  did: v.string(),
  // For a laptop invite: this laptop's key, signed with the one-time key its person's other laptop vouched for.
  vouchProof: v.optional(v.string()),
  // This laptop can ask its person what they let the team do (consent.ts).
  asks: v.optional(v.boolean()),
};
type Joined = {
  pid: string;
  did: string;
  status: 'active' | 'pending';
  name: string;
  role: string;
  pairCode: string;
  inviteKind: 'person' | 'laptop' | 'agent';
  invitedBy: { id: string; name: string } | null;
  vouched: boolean;
  told: boolean;
};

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
    if (!inv) throw refuse('bad-invite', 'This invite isn’t one this team made. Check you pasted the whole line.', { why: 'unknown' });
    // Whoever holds the code may know who sent it: a used or old invite names them, so the person knows whom to ask.
    const maker = inv.createdBy ? await person(ctx, inv.createdBy) : null;
    const ask = maker && !maker.removed ? `Ask ${maker.name} for a new one.` : 'Ask for a new one.';
    if (inv.usedAt) throw refuse('bad-invite', `This invite was already used. ${ask}`, { why: 'used' });
    if (inv.expiresAt < Date.now()) throw refuse('bad-invite', `This invite ran out: each one works for a day. ${ask}`, { why: 'expired' });
    if (inv.madeByDevice) {
      const from = await device(ctx, inv.madeByDevice);
      if (!from || from.status === 'removed')
        throw refuse('bad-invite', `This invite came from a laptop that has since been cut off. ${ask}`, { why: 'cut-off' });
    }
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
      const name = cleanText(inv.name ?? a.name ?? '');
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
      // What they let the team do starts here (consent.ts). A laptop that can ask its person says so (`asks`); one older
      // than that joins on the old terms, and its person is asked once it's updated.
      if (inv.kind === 'person') await ctx.db.insert('consents', newConsent(pid, inv.email, a.asks ? 'waiting' : 'before'));
    }
    const bootstrap = inv.role === 'owner' && !inv.createdBy;
    const status: 'active' | 'pending' = bootstrap || inv.instant === true ? 'active' : 'pending';
    const me = await ctx.db.query('people').withIndex('by_pid', q => q.eq('pid', pid)).unique();
    if (status === 'active' && me && !me.approved) await ctx.db.patch('people', me._id, { approved: true });
    // Another laptop of someone's: kept with the vouch its old laptop made, if the new one proved it holds that key.
    let vouch;
    if (inv.kind === 'laptop' && inv.instant && inv.vouch && inv.madeByDevice && a.vouchProof !== undefined) {
      if (!(await verifyEd(inv.vouch.key, vouchedText(a.did, a.publicKey, inv.vouch.key), a.vouchProof)))
        throw refuse('bad-proof', 'This laptop’s vouch doesn’t match the invite');
      vouch = { by: inv.madeByDevice, ...inv.vouch, proof: a.vouchProof };
    }
    // The board's own line to whoever made the invite, written with the admission itself. For another laptop of
    // someone's it goes to their own laptops, and it's filed before this laptop's place, so the new one doesn't get it.
    let told = false;
    if (status === 'active' && maker && !maker.removed && inv.createdBy) {
      // The label is the joiner's own words: kept clean here, and laptops show it only where a teammate's words are
      // safe (their board page, or read with --text); elsewhere they say fixed words.
      const where = cleanText(a.label ?? '');
      const who = cleanText(me?.name ?? '');
      const text =
        inv.kind === 'laptop'
          ? `${where ? `“${where}”` : 'A new laptop'} joined as another laptop of yours`
          : `${who} joined from ${where || 'a laptop'}`;
      const now = Date.now();
      await deliver(ctx, {
        mid: 'm_' + (await sha256('TP-JOINED-1\n' + a.did)).slice(0, 24),
        from: pid,
        fromDevice: a.did,
        to: inv.kind === 'laptop' ? pid : maker.pid,
        kind: 'note',
        text,
        sentAt: now,
        sig: '',
        system: 'joined',
      });
      told = true;
    }
    await ctx.db.insert('devices', {
      did: a.did,
      pid,
      publicKey: a.publicKey,
      label: cleanText(a.label ?? ''),
      kind: 'laptop',
      status,
      alg: 'ed25519',
      approvedBy: inv.createdBy ?? pid,
      invitedBy: inv.createdBy,
      inviteKind: inv.kind,
      vouch,
      joinedAt: Date.now(),
      ...(inv.kind === 'laptop' && inv.madeByDevice ? { addedBy: inv.madeByDevice } : {}),
      // A new laptop starts after what its person already has: its other laptops took the older messages.
      cursor: (await inboxCount(ctx, pid)).n,
    });
    await ctx.db.patch('invites', inv._id, { usedAt: Date.now(), usedBy: a.did });
    await log(ctx, pid, 'device.joined', { did: a.did, status, kind: inv.kind, by: inv.createdBy });
    const p = await ctx.db.query('people').withIndex('by_pid', q => q.eq('pid', pid)).unique();
    return {
      pid,
      did: a.did,
      status,
      name: p!.name,
      role: p!.role,
      pairCode: await pairCode(a.publicKey),
      inviteKind: inv.kind,
      invitedBy: maker && !maker.removed ? { id: maker.pid, name: maker.name } : null,
      vouched: !!vouch,
      told,
    };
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
