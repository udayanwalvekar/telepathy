// The team: who is on it, invites, laptops, rules, guidelines and goals.
import { v } from 'convex/values';
import { mutation, query } from './_generated/server';
import { INVITE_MS, LEGACY_INVITE_MS, NEW_LAPTOP_MS, SKEW_MS, VOUCH_GRACE_MS, callerByPass, cleanText, device, endPasses, getSetting, isAdmin, log, pairCode, person, refuse, requireLaptop, sameName, setSetting, verifyEd, vouchText } from './lib';
import { cleanEmail } from './permissions';
import { DEFAULT_RULES, checkRules, type Rules } from './rules';

const role = v.union(v.literal('admin'), v.literal('member'), v.literal('guest'));
const pub = (p: { pid: string; name: string; role: string; group?: string; agentOf?: string }) => ({
  id: p.pid,
  name: p.name,
  role: p.role,
  group: p.group ?? null,
  agent_of: p.agentOf ?? null,
});

export const me = query({
  args: { pass: v.string() },
  handler: async (ctx, { pass }) => {
    const c = await callerByPass(ctx, pass);
    if ('error' in c) return { status: c.error };
    return {
      status: 'ok' as const,
      person: { ...pub(c.person), tasks_from: c.person.tasksFrom ?? null },
      device: { id: c.device.did, label: c.device.label },
    };
  },
});

/** Everyone on the team and each laptop's public key, so every laptop can check every message itself. */
export const people = query({
  args: { pass: v.string() },
  handler: async (ctx, { pass }) => {
    const c = await callerByPass(ctx, pass);
    if ('error' in c) return { status: c.error, people: [], devices: [] };
    // Only people let in: someone whose first laptop still waits for approval isn't on the team yet.
    const people = (await ctx.db.query('people').take(1000)).filter(p => p.approved);
    const known = new Set(people.map(p => p.pid));
    // Browsers only read, so laptops never need their keys to check a message.
    const devices = (await ctx.db.query('devices').take(5000)).filter(
      d => d.status !== 'pending' && d.kind !== 'browser' && known.has(d.pid),
    );
    return {
      status: 'ok' as const,
      people: people.filter(p => !p.removed).map(pub),
      devices: devices.map(d => ({
        id: d.did,
        person_id: d.pid,
        public_key: d.publicKey,
        status: d.status,
        // Another laptop of theirs vouched for this one: each laptop checks it against the key it pinned for that one.
        ...(d.vouch ? { vouch: d.vouch } : {}),
      })),
    };
  },
});

/** Makes an invite. The code is made on the inviter's laptop; only its hash comes here. An invite a 0.1.2 laptop makes
 * (`instant`) is the key: the laptop that uses it first is in at once, so it works once, for a day. One from an older
 * laptop keeps the old terms its maker was told: seven days, and its laptop waits for its code to be approved. A laptop
 * invite may carry this laptop's vouch for the laptop that joins with it (lib.vouchText), which teammates' laptops check
 * for themselves. */
export const invite = mutation({
  args: {
    pass: v.string(),
    hash: v.string(),
    kind: v.union(v.literal('person'), v.literal('laptop'), v.literal('agent')),
    name: v.optional(v.string()),
    role: v.optional(role),
    group: v.optional(v.string()),
    email: v.optional(v.string()),
    vouch: v.optional(v.object({ key: v.string(), until: v.number(), sig: v.string() })),
    instant: v.optional(v.boolean()),
    // An invite of mine this one replaces (setup, for a line that may still work): it stops working in this same write.
    replaces: v.optional(v.string()),
  },
  handler: async (ctx, a) => {
    const { person: me, device: mine } = await requireLaptop(ctx, a.pass);
    if (!/^[0-9a-f]{64}$/.test(a.hash)) throw refuse('bad-request', 'An invite hash is 64 hex characters');
    if (a.name !== undefined) a.name = cleanText(a.name);
    if (await ctx.db.query('invites').withIndex('by_hash', q => q.eq('hash', a.hash)).unique())
      throw refuse('exists', 'That invite was already made');
    const instant = a.instant === true;
    const expiresAt = Date.now() + (instant ? INVITE_MS : LEGACY_INVITE_MS);
    const madeByDevice = mine.did;
    if (a.vouch && (a.kind !== 'laptop' || !instant)) throw refuse('bad-request', 'Only an invite for another laptop of yours carries a vouch');
    if (a.kind === 'laptop') {
      if (me.role === 'guest' || me.agentOf) throw refuse('forbidden', 'Guests and agents can’t add laptops');
      let vouch;
      if (a.vouch) {
        const { key, until, sig } = a.vouch;
        if (key.length > 200 || sig.length > 200 || !(until > Date.now()) || until > expiresAt + VOUCH_GRACE_MS + SKEW_MS)
          throw refuse('bad-request', 'That vouch isn’t one this laptop could have made');
        if (!(await verifyEd(mine.publicKey, vouchText(me.pid, key, until), sig)))
          throw refuse('bad-proof', 'The vouch’s proof doesn’t match this laptop');
        vouch = { key, until, sig };
      }
      await ctx.db.insert('invites', { hash: a.hash, kind: 'laptop', forPid: me.pid, createdBy: me.pid, madeByDevice, vouch, instant, expiresAt });
    } else if (a.kind === 'agent') {
      // Your own agent: it joins as a member that belongs to you.
      if (me.role === 'guest' || me.agentOf) throw refuse('forbidden', 'Guests and agents can’t add agents');
      const name = (a.name ?? '').trim();
      if (!name || name.length > 80) throw refuse('bad-request', 'Name the agent');
      // An agent never takes a person's name: it would read as that person.
      for (const p of await ctx.db.query('people').take(1000))
        if (!p.removed && !p.agentOf && sameName(name, p.name)) throw refuse('bad-request', `An agent can’t be called ${p.name}: that’s a person on the team`);
      await ctx.db.insert('invites', { hash: a.hash, kind: 'agent', name, role: 'member', group: me.group, forPid: me.pid, createdBy: me.pid, madeByDevice, instant, expiresAt });
    } else {
      if (!isAdmin(me)) throw refuse('forbidden', 'Only the owner or an admin can invite people');
      if (a.role === 'admin' && me.role !== 'owner') throw refuse('forbidden', 'Only the owner can make admins');
      if (!a.name) throw refuse('bad-request', 'Say who the invite is for');
      const email = a.email === undefined ? undefined : cleanEmail(a.email);
      if (email === null) throw refuse('bad-request', 'That doesn’t look like an email address');
      await ctx.db.insert('invites', { hash: a.hash, kind: 'person', name: a.name, role: a.role ?? 'member', group: a.group, email, createdBy: me.pid, madeByDevice, instant, expiresAt });
    }
    if (a.replaces) {
      const old = await ctx.db.query('invites').withIndex('by_hash', q => q.eq('hash', a.replaces!)).unique();
      if (!old || old.createdBy !== me.pid) throw refuse('not-found', 'No invite of yours to replace');
      if (!old.usedAt && old.expiresAt > Date.now()) await ctx.db.patch('invites', old._id, { expiresAt: Date.now() - 1 });
    }
    await log(ctx, me.pid, 'invite.created', { kind: a.kind, name: a.name, role: a.role, group: a.group, instant, replaces: !!a.replaces });
    return { expiresAt, instant };
  },
});

/** Where invites this person made stand, by their hashes: unused (until when), used, expired, or unknown. Setup asks
 * before it shows a saved invite line again. */
export const inviteStates = query({
  args: { pass: v.string(), hashes: v.array(v.string()) },
  handler: async (ctx, a) => {
    const c = await callerByPass(ctx, a.pass);
    if ('error' in c) return { status: c.error, invites: {} };
    // Asked in batches: more than 100 at once is refused, never cut short (a missing answer would read as unknown).
    if (a.hashes.length > 100) return { status: 'too-many' as const, invites: {} };
    const now = Date.now();
    const out: Record<string, { state: 'unused' | 'used' | 'expired' | 'unknown'; expiresAt?: number; instant?: boolean; waiting?: boolean }> = {};
    for (const h of a.hashes) {
      const i = /^[0-9a-f]{64}$/.test(h) ? await ctx.db.query('invites').withIndex('by_hash', q => q.eq('hash', h)).unique() : null;
      if (!i || i.createdBy !== c.person.pid) {
        out[h] = { state: 'unknown' };
        continue;
      }
      // Used, but its laptop still waits for its code to be approved (an invite from before 0.1.2).
      let waiting = false;
      if (i.usedAt) {
        const d = i.usedBy ? await device(ctx, i.usedBy) : null;
        if (d) waiting = d.status === 'pending';
        else if (i.kind === 'person' && i.name)
          waiting = (await ctx.db.query('people').take(1000)).some(p => !p.removed && !p.approved && p.name === i.name);
      }
      out[h] = { state: i.usedAt ? 'used' : i.expiresAt <= now ? 'expired' : 'unused', expiresAt: i.expiresAt, instant: i.instant === true, ...(waiting ? { waiting } : {}) };
    }
    return { status: 'ok' as const, invites: out };
  },
});

/** Laptops: the owner and admins see all; everyone else sees their own and their agents'. Each shows the pairing
 * code its own screen showed when it joined. */
export const devices = query({
  args: { pass: v.string() },
  handler: async (ctx, { pass }) => {
    const c = await callerByPass(ctx, pass);
    if ('error' in c) return { status: c.error, devices: [] };
    let all;
    if (isAdmin(c.person)) all = await ctx.db.query('devices').take(5000);
    else {
      const mine = [c.person.pid];
      for (const a of await ctx.db.query('people').withIndex('by_agentOf', q => q.eq('agentOf', c.person.pid)).take(100)) mine.push(a.pid);
      all = [];
      for (const pid of mine) all.push(...(await ctx.db.query('devices').withIndex('by_pid', q => q.eq('pid', pid)).take(100)));
    }
    const out = [];
    for (const d of all) {
      const p = await person(ctx, d.pid);
      out.push({
        id: d.did,
        kind: d.kind,
        label: d.label,
        status: d.status,
        person: p?.name ?? '',
        agent: !!p?.agentOf,
        pairCode: await pairCode(d.publicKey),
        joined_at: d._creationTime,
        // The laptop that vouched for this one, if any, and the laptop whose invite added it (vouched or not): cutting
        // that one off names this one too.
        vouched_by: d.vouch?.by ?? null,
        added_by: d.addedBy ?? d.vouch?.by ?? null,
      });
    }
    return { status: 'ok' as const, devices: out };
  },
});

/**
 * Approves a waiting laptop, by its id or its pairing code. Since 0.1.2 nothing new waits (an invite or a board link
 * lets its laptop or browser in at once); this is for one that joined before the board was updated. Who may, by what
 * the laptop joined with:
 *   another laptop of yours           only you (nobody else saw its screen; an admin can't add a laptop to your name)
 *   your agent                        only you
 *   a new person                      whoever invited them, or an admin
 *   a board in a browser              only its own person
 * Agents never approve anything, and only the owner approves anything of the owner's.
 */
export const approve = mutation({
  args: { pass: v.string(), id: v.string() },
  handler: async (ctx, { pass, id }) => {
    const { person: me } = await requireLaptop(ctx, pass);
    if (me.agentOf) throw refuse('forbidden', 'An agent can’t approve laptops');
    let d = await device(ctx, id);
    if (!d && /^\d{3}-\d{3}$/.test(id)) {
      const waiting = await ctx.db.query('devices').withIndex('by_status', q => q.eq('status', 'pending')).take(1000);
      const hits = [];
      for (const w of waiting) if ((await pairCode(w.publicKey)) === id) hits.push(w);
      if (hits.length > 1) throw refuse('ambiguous', 'Two laptops show that code: approve by id');
      d = hits[0] ?? null;
    }
    // A browser that waited too long gives up: an old code can't be approved later by mistake.
    if (d && d.kind === 'browser' && (d.until ?? 0) < Date.now()) d = null;
    if (!d || d.status !== 'pending') throw refuse('not-found', 'No laptop waiting with that id or code');
    const owner = await person(ctx, d.pid);
    if (!owner || owner.removed) throw refuse('not-found', 'No laptop waiting with that id or code');
    const mine = d.pid === me.pid || owner.agentOf === me.pid;
    let ok: boolean;
    let who: string;
    if (d.kind === 'browser') {
      // Nobody else sees the code on that browser's screen.
      ok = mine;
      who = `Only ${owner.name} can approve their own browser`;
    } else if (owner.role === 'owner') {
      ok = me.pid === owner.pid;
      who = 'Only the owner approves the owner’s laptops';
    } else if (owner.agentOf || d.inviteKind === 'agent') {
      ok = owner.agentOf === me.pid;
      who = 'Only the person an agent belongs to can approve it';
    } else if (d.inviteKind === 'laptop' || owner.approved) {
      // Another laptop of someone already on the team: theirs alone.
      ok = d.pid === me.pid;
      who = `Only ${owner.name} can approve another laptop of theirs`;
    } else {
      // A new person: whoever invited them, or an admin.
      ok = (d.invitedBy !== undefined && d.invitedBy === me.pid) || isAdmin(me);
      who = 'Only whoever invited them, or the owner or an admin, can approve someone new';
    }
    if (!ok) throw refuse('forbidden', who);
    await ctx.db.patch('devices', d._id, { status: 'active', approvedBy: me.pid });
    if (!owner.approved) await ctx.db.patch('people', owner._id, { approved: true });
    await log(ctx, me.pid, 'device.approved', { did: d.did, kind: d.kind });
    return { ok: true, person: owner.name, kind: d.kind };
  },
});

/** Cuts a laptop off at once: its passes end, so its live line hears it and stops. */
export const removeDevice = mutation({
  args: { pass: v.string(), id: v.string() },
  handler: async (ctx, { pass, id }) => {
    const { person: me, device: caller } = await requireLaptop(ctx, pass);
    const d = await device(ctx, id);
    if (!d || d.status === 'removed') throw refuse('not-found', 'No such laptop');
    const whose = await person(ctx, d.pid);
    // A laptop of yours that joined less than a day ago can't cut off your older ones: if a stolen invite let someone in
    // as you, your older laptops still cut theirs off at once, and it can't lock you out first.
    const joined = (x: { joinedAt?: number; _creationTime: number }) => x.joinedAt ?? x._creationTime;
    if (d.pid === me.pid && d.did !== caller.did && joined(d) < joined(caller) && Date.now() - joined(caller) < NEW_LAPTOP_MS) {
      const hours = Math.max(1, Math.ceil((joined(caller) + NEW_LAPTOP_MS - Date.now()) / 3600_000));
      throw refuse(
        'too-new',
        `This laptop joined less than a day ago, so it can’t cut off your older laptops for another ${hours} hour${hours === 1 ? '' : 's'}. Your older laptops can cut this one off at once.`,
      );
    }
    // Yours and your agents' are yours to cut off; an admin may cut off anyone's but the owner's.
    const mine = d.pid === me.pid || (!!whose?.agentOf && whose.agentOf === me.pid);
    if (!mine && whose?.role === 'owner') throw refuse('forbidden', 'Only the owner can cut off the owner’s laptops');
    if (!mine && !isAdmin(me)) throw refuse('forbidden', 'You can only cut off your own laptops and your agents’');
    await ctx.db.patch('devices', d._id, { status: 'removed' });
    await endPasses(ctx, d.did);
    await log(ctx, me.pid, 'device.removed', { did: id });
    return { ok: true };
  },
});

/** Removes a person: every laptop of theirs, and every agent that belongs to them, is cut off at once. */
export const removePerson = mutation({
  args: { pass: v.string(), id: v.string() },
  handler: async (ctx, { pass, id }) => {
    const { person: me } = await requireLaptop(ctx, pass);
    if (!isAdmin(me)) throw refuse('forbidden', 'Only the owner or an admin can remove people');
    const p = await person(ctx, id);
    if (!p || p.removed) throw refuse('not-found', 'Nobody on the team with that id');
    if (p.role === 'owner') throw refuse('forbidden', 'The owner can’t be removed');
    const agents = await ctx.db.query('people').withIndex('by_agentOf', q => q.eq('agentOf', p.pid)).take(100);
    for (const who of [p, ...agents]) {
      await ctx.db.patch('people', who._id, { removed: true });
      for (const d of await ctx.db.query('devices').withIndex('by_pid', q => q.eq('pid', who.pid)).take(100)) {
        await ctx.db.patch('devices', d._id, { status: 'removed' });
        await endPasses(ctx, d.did);
      }
    }
    await log(ctx, me.pid, 'person.removed', { pid: id, agents: agents.map(x => x.pid) });
    return { ok: true };
  },
});

/** This laptop says how its agent signs in to Claude: one word, and nothing else is taken. Kept once a day at most while
 * it stays the same. */
export const sayLogin = mutation({
  args: { pass: v.string(), how: v.union(v.literal('ccd'), v.literal('claude'), v.literal('saved'), v.literal('command'), v.literal('none')) },
  handler: async (ctx, { pass, how }) => {
    const c = await requireLaptop(ctx, pass);
    const next = { did: c.device.did, how, at: Date.now() };
    const had = await ctx.db.query('agentLogins').withIndex('by_did', q => q.eq('did', c.device.did)).unique();
    if (!had) await ctx.db.insert('agentLogins', next);
    else if (had.how !== how || next.at - had.at > 86_400_000) await ctx.db.replace('agentLogins', had._id, next);
    return { status: 'ok' as const };
  },
});

/** A word this old isn't taken for what's true now: a laptop in use says it again every day. */
const LOGIN_STALE_MS = 14 * 86_400_000;

/** For the owner: each person on the team, and what their laptops said (null: nothing, or long ago). An agent added by itself (not a person's own
 * laptop) isn't listed. */
export const logins = query({
  args: { pass: v.string() },
  handler: async (ctx, { pass }) => {
    const c = await callerByPass(ctx, pass);
    if ('error' in c) return { status: c.error, people: [] };
    if (c.person.role !== 'owner' || c.person.agentOf) throw refuse('forbidden', 'Only the team’s owner sees how each agent signs in.');
    const people = (await ctx.db.query('people').take(1000)).filter(p => p.approved && !p.removed && !p.agentOf);
    const since = Date.now() - LOGIN_STALE_MS;
    // Read in one go: a big team would run out of reads one laptop at a time.
    const words = new Map((await ctx.db.query('agentLogins').order('desc').take(5000)).map(w => [w.did, w.at > since ? w.how : null]));
    const out = [];
    for (const p of people) {
      const laptops = (await ctx.db.query('devices').withIndex('by_pid', q => q.eq('pid', p.pid)).take(100)).filter(d => d.status === 'active' && d.kind === 'laptop');
      out.push({ id: p.pid, said: laptops.map(d => words.get(d.did) ?? null) });
    }
    return { status: 'ok' as const, people: out };
  },
});

export const getSettings = query({
  args: { pass: v.string() },
  handler: async (ctx, { pass }) => {
    const c = await callerByPass(ctx, pass);
    if ('error' in c) return { status: c.error };
    return {
      status: 'ok' as const,
      rules: await getSetting<Rules>(ctx, 'rules', DEFAULT_RULES),
      guidelines: await getSetting<string>(ctx, 'guidelines', ''),
      goals: await getSetting<string[]>(ctx, 'goals', []),
      team: await getSetting<string | null>(ctx, 'team_name', null),
      starting_point: await getSetting<string | null>(ctx, 'starting_point', null),
    };
  },
});

/** Rules, guidelines and goals: the owner or an admin changes them. */
export const setSettings = mutation({
  args: {
    pass: v.string(),
    rules: v.optional(v.string()),
    guidelines: v.optional(v.string()),
    goals: v.optional(v.array(v.string())),
    team: v.optional(v.string()),
    startingPoint: v.optional(v.string()),
  },
  handler: async (ctx, a) => {
    const { person: me } = await requireLaptop(ctx, a.pass);
    if (!isAdmin(me) || me.agentOf) throw refuse('forbidden', 'Only the owner or an admin can change the team’s rules');
    if (a.rules !== undefined) {
      let rules: unknown;
      try {
        rules = JSON.parse(a.rules);
      } catch {
        throw refuse('bad-request', 'Rules must be valid JSON');
      }
      const why = checkRules(rules);
      if (why) throw refuse('bad-request', why);
      await setSetting(ctx, 'rules', rules);
    }
    if (a.guidelines !== undefined) {
      if (a.guidelines.length > 8000) throw refuse('bad-request', 'Guidelines can be up to 8,000 characters');
      await setSetting(ctx, 'guidelines', a.guidelines);
    }
    if (a.goals !== undefined) {
      if (a.goals.length > 20 || a.goals.some(g => g.length > 300)) throw refuse('bad-request', 'Up to 20 goals, 300 characters each');
      await setSetting(ctx, 'goals', a.goals);
    }
    if (a.team !== undefined) {
      const name = a.team.trim().replace(/\s+/g, ' ');
      if (!name || name.length > 80) throw refuse('bad-request', 'A team name is 1 to 80 characters');
      await setSetting(ctx, 'team_name', name);
    }
    if (a.startingPoint !== undefined) {
      if (!/^[a-z-]{1,40}$/.test(a.startingPoint)) throw refuse('bad-request', 'Not a starting point');
      await setSetting(ctx, 'starting_point', a.startingPoint);
    }
    await log(ctx, me.pid, 'settings.changed', {
      rules: a.rules !== undefined,
      guidelines: a.guidelines !== undefined,
      goals: a.goals !== undefined,
      team: a.team !== undefined,
      startingPoint: a.startingPoint,
    });
    return { ok: true };
  },
});
