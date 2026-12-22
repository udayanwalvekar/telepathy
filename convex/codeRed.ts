// Code Red: the team's one switch. While it's on, agents may do work for each other by themselves; switching it off is
// how the team gets its laptops back. This is the switch; what runs on it is in convex/runs.ts.
//
//   - One row. Every laptop follows it live (`live`), so a change reaches all of them at once.
//   - More people can stop it than start it. On: the team's owner, with their Touch ID each time. A laptop's pass isn't
//     enough, because every program on the owner's Mac can use it, their agents too. Off: the owner, anyone the owner put
//     on the off list, and a stop-only key the owner made for another tool. Lists and keys are rows the owner edits,
//     never names in this code.
//   - Every change has a version, a time on the board's own clock (always later than the change before) and, each time
//     it goes on, a new activation. An off names the activation it means to end, so one that arrives late, after a
//     newer on, changes nothing. An on names the version it saw and is good for a minute, so one that waited in a
//     laptop that was offline can't switch it back on after someone's off.
//   - A run carries the activation it started under, starts only for work sent after `changedAt`, and goes on only while
//     the switch is on with that same activation. `flip` is the one place the switch changes, so ending an activation
//     and marking its runs as stopping is one write.
import { v } from 'convex/values';
import { internal } from './_generated/api';
import type { Doc } from './_generated/dataModel';
import type { ActionCtx, MutationCtx, QueryCtx } from './_generated/server';
import { httpAction, internalMutation, internalQuery, mutation, query } from './_generated/server';
import { SKEW_MS, callerByPass, cleanText, codeRedOnText, getSetting, log, person, refuse, requireLaptop, sha256, verifySig } from './lib';
import { stopRuns } from './runs';

const MAX_KEYS = 20;
/** The switch's row. A run reads it in the same write that starts or renews it: on, and still the run's activation. */
export const current = (ctx: QueryCtx) => ctx.db.query('codeRed').first();

/** The switch as everyone on the team may see it. Version 0: it has never been on. */
async function view(ctx: QueryCtx, row: Doc<'codeRed'> | null) {
  const by = row?.changedBy ? await person(ctx, row.changedBy) : null;
  return {
    on: row?.on ?? false,
    version: row?.version ?? 0,
    activation: row?.activation ?? null,
    changed_at: row?.changedAt ?? 0,
    changed_by: by ? { id: by.pid, name: by.name } : null,
    changed_by_key: row?.changedByKey ?? null,
  };
}

/** This board, as the owner's Touch ID signs for it: a yes for one team's board is no use on another's. */
const thisBoard = () => (process.env.CONVEX_CLOUD_URL ?? '').replace(/\/+$/, '');
const onKey = (ctx: QueryCtx) => ctx.db.query('codeRedTouch').first();

type Person = { pid: string; role: string; agentOf?: string };
const isOwner = (p: Person) => p.role === 'owner' && !p.agentOf;
const listed = (ctx: QueryCtx, pid: string) => ctx.db.query('codeRedOff').withIndex('by_pid', q => q.eq('pid', pid)).unique();
const maySwitchOff = async (ctx: QueryCtx, p: Person) => isOwner(p) || !!(await listed(ctx, p.pid));

async function requireOwner(ctx: MutationCtx, pass: string, message: string) {
  const c = await requireLaptop(ctx, pass);
  if (!isOwner(c.person)) throw refuse('forbidden', message);
  return c;
}

/** Changes the switch. Everything that ends or starts an activation belongs here, in this one write. */
async function flip(ctx: MutationCtx, row: Doc<'codeRed'> | null, on: boolean, who: { by?: string; key?: string }) {
  const at = Math.max(Date.now(), (row?.changedAt ?? 0) + 1);
  const version = (row?.version ?? 0) + 1;
  const activation = on || !row ? 'cr_' + (await sha256(`TP-CODE-RED-1\n${version}\n${at}\n${Math.random()}`)).slice(0, 24) : row.activation;
  const next = {
    on,
    version,
    activation,
    changedAt: at,
    changedBy: who.by,
    changedByKey: who.key,
    changes: [{ on, at, ...who }, ...(row?.changes ?? [])].slice(0, 20),
  };
  // An off: every run it let start is told to stop, in this same write.
  if (!on && row) await stopRuns(ctx, row.activation);
  if (row) await ctx.db.replace('codeRed', row._id, next);
  else await ctx.db.insert('codeRed', next);
  await log(ctx, who.by, on ? 'code-red.on' : 'code-red.off', { version, activation, ...(who.key ? { key: who.key } : {}) });
}

/** Ends the activation an off names. Off already, or a newer one is on: nothing changes, and the state says which. */
async function end(ctx: MutationCtx, activation: string, who: { by?: string; key?: string }) {
  const row = await current(ctx);
  const changed = !!row?.on && row.activation === activation;
  if (changed) await flip(ctx, row, false, who);
  return { changed, state: await view(ctx, await current(ctx)) };
}

/** Live: the switch, for every laptop to follow. A pass that isn't good says so and says nothing about the switch. */
export const live = query({
  // `fresh`: a page back online asks with a new number, so what it hears is the board's answer from now, not its own copy.
  args: { pass: v.string(), fresh: v.optional(v.number()) },
  handler: async (ctx, { pass }) => {
    const c = await callerByPass(ctx, pass);
    if ('error' in c) return { status: c.error };
    return { status: 'ok' as const, state: await view(ctx, await current(ctx)) };
  },
});

/**
 * The switch and what's known around it. Everyone: its state, and who can switch it off. Whoever can switch it off: how
 * many laptops have said they heard the last change. The owner: which laptops, the off list, the keys, the last changes,
 * and what switching it on takes (`on_with`: whose key, and what it signs for). `fresh`, any new number, makes a laptop ask the board again: Convex's client otherwise answers from what it
 * already holds, which may be old if its connection died without a word.
 */
export const status = query({
  args: { pass: v.string(), fresh: v.optional(v.number()) },
  handler: async (ctx, { pass }) => {
    const c = await callerByPass(ctx, pass);
    if ('error' in c) return { status: c.error };
    const row = await current(ctx);
    const owner = isOwner(c.person);
    const off = await maySwitchOff(ctx, c.person);
    const people = (await ctx.db.query('people').take(1000)).filter(p => p.approved && !p.removed);
    const byId = new Map(people.map(p => [p.pid, p]));
    const list = (await ctx.db.query('codeRedOff').take(1000)).filter(r => byId.has(r.pid));
    const base = {
      status: 'ok' as const,
      state: await view(ctx, row),
      may: { on: owner && c.device.kind !== 'browser', off: off && c.device.kind !== 'browser' },
      can_switch_off: [...people.filter(isOwner), ...list.map(r => byId.get(r.pid)!)].map(p => ({ id: p.pid, name: p.name })),
    };
    if (!off) return base;
    const laptops = [];
    for (const d of await ctx.db.query('devices').withIndex('by_status', q => q.eq('status', 'active')).take(5000)) {
      if (d.kind === 'browser' || !byId.has(d.pid)) continue;
      const h = row ? await ctx.db.query('codeRedHeard').withIndex('by_did', q => q.eq('did', d.did)).unique() : null;
      const heard = !!h && h.version === row!.version;
      laptops.push({ id: d.did, person_id: d.pid, heard, heard_at: heard ? h.at : null });
    }
    const counts = { laptops_heard: laptops.filter(l => l.heard).length, laptops_total: laptops.length };
    if (!owner) return { ...base, ...counts };
    const names = async (pid?: string) => (pid ? ((await person(ctx, pid))?.name ?? null) : null);
    const touch = await onKey(ctx);
    return {
      ...base,
      ...counts,
      on_with: {
        board: thisBoard(),
        team: await getSetting<string | null>(ctx, 'team_name', null),
        key: touch ? { public_key: touch.publicKey, label: touch.label, at: touch.at } : null,
      },
      laptops,
      off_list: list.map(r => ({ id: r.pid, name: byId.get(r.pid)!.name, added_at: r.at })),
      keys: (await ctx.db.query('codeRedKeys').take(MAX_KEYS)).map(k => ({ id: k.kid, name: k.name, made_at: k.at, used_at: k.usedAt ?? null })),
      changes: await Promise.all((row?.changes ?? []).map(async x => ({ on: x.on, at: x.at, by: await names(x.by), key: x.key ?? null }))),
    };
  },
});

/**
 * On: the owner, with their Touch ID. `seen` is the version they saw, `at` when they agreed (their Mac's clock), and
 * `sig` signs both, with the activation they saw and this board. So a yes is good once: any change uses it up.
 */
export const on = mutation({
  args: { pass: v.string(), seen: v.number(), at: v.number(), sig: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const c = await requireOwner(ctx, a.pass, 'Only the team’s owner can switch Code Red on.');
    const noTouch = () => refuse('touch-id', 'Nothing changed. Switching Code Red on takes the owner’s Touch ID, and today’s Telepathy on their Mac.');
    if (!a.sig) throw noTouch(); // a laptop from before this rule, or a program with the owner's pass
    const row = await current(ctx);
    if (row?.on) return { status: 'ok' as const, changed: false, state: await view(ctx, row) };
    if (Math.abs(Date.now() - a.at) > SKEW_MS) throw refuse('stale', 'That was asked more than a minute ago, or this laptop’s clock is off. Code Red stays off.');
    if (a.seen !== (row?.version ?? 0)) throw refuse('changed', 'Code Red changed while you were asking. It’s off now: say it again if you still want it on.');
    const touch = await onKey(ctx);
    if (!touch || !(await verifySig('p256', touch.publicKey, codeRedOnText(thisBoard(), a.seen, row?.activation ?? null, a.at), a.sig))) throw noTouch();
    await flip(ctx, row, true, { by: c.person.pid });
    return { status: 'ok' as const, changed: true, state: await view(ctx, await current(ctx)) };
  },
});

/**
 * The key that switches it on, from setup on the owner's Mac. Internal: only the deployment's own key can call this, so
 * a program that has just the owner's pass can't put a key of its own here. It never replaces one.
 */
export const setOnKey = internalMutation({
  args: { public_key: v.string(), label: v.string() },
  handler: async (ctx, a) => {
    if (!/^[A-Za-z0-9+/]{120,130}={0,2}$/.test(a.public_key)) throw refuse('bad-request', 'That isn’t a Touch ID key');
    const was = await onKey(ctx);
    if (was && was.publicKey !== a.public_key) throw refuse('exists', `Code Red already has a Touch ID key, made on ${was.label}.`);
    if (was) return { changed: false };
    const label = cleanText(a.label) || 'a Mac';
    await ctx.db.insert('codeRedTouch', { publicKey: a.public_key, label, at: Date.now() });
    await log(ctx, undefined, 'code-red.on-key', { label });
    return { changed: true };
  },
});

/** Off: the owner, or someone on the off list. `activation` is the one they mean to stop. */
export const off = mutation({
  args: { pass: v.string(), activation: v.string() },
  handler: async (ctx, a) => {
    const c = await requireLaptop(ctx, a.pass);
    if (!(await maySwitchOff(ctx, c.person)))
      throw refuse('forbidden', 'Only the team’s owner, and the people the owner put on the off list, can switch Code Red off.');
    return { status: 'ok' as const, ...(await end(ctx, a.activation, { by: c.person.pid })) };
  },
});

/** A laptop says it heard a change. The board counts these; it never takes silence for a yes. */
export const heard = mutation({
  args: { pass: v.string(), version: v.number() },
  handler: async (ctx, a) => {
    const c = await requireLaptop(ctx, a.pass);
    const row = await current(ctx);
    if (!row || a.version !== row.version) return { status: 'ok' as const, counted: false };
    const mine = await ctx.db.query('codeRedHeard').withIndex('by_did', q => q.eq('did', c.device.did)).unique();
    if (mine?.version !== a.version) {
      const next = { did: c.device.did, version: a.version, at: Date.now() };
      if (mine) await ctx.db.replace('codeRedHeard', mine._id, next);
      else await ctx.db.insert('codeRedHeard', next);
    }
    return { status: 'ok' as const, counted: true };
  },
});

// ---------- What the owner keeps: the off list and the stop-only keys ----------

export const setOffList = mutation({
  args: { pass: v.string(), id: v.string(), listed: v.boolean() },
  handler: async (ctx, a) => {
    const c = await requireOwner(ctx, a.pass, 'Only the team’s owner decides who can switch Code Red off.');
    const p = await person(ctx, a.id);
    const row = await listed(ctx, a.id);
    if (a.listed) {
      if (!p || p.removed || !p.approved) throw refuse('no-person', 'Nobody on the team with that id');
      if (isOwner(p)) return { status: 'ok' as const, changed: false };
      if (!row) await ctx.db.insert('codeRedOff', { pid: a.id, at: Date.now() });
    } else if (row) await ctx.db.delete('codeRedOff', row._id);
    const changed = a.listed ? !row : !!row;
    if (changed) await log(ctx, c.person.pid, 'code-red.off-list', { id: a.id, listed: a.listed });
    return { status: 'ok' as const, changed };
  },
});

export const addKey = mutation({
  args: { pass: v.string(), hash: v.string(), name: v.string() },
  handler: async (ctx, a) => {
    const c = await requireOwner(ctx, a.pass, 'Only the team’s owner can make a key that stops Code Red.');
    if (!/^[0-9a-f]{64}$/.test(a.hash)) throw refuse('bad-request', 'A key is kept by its hash');
    const name = cleanText(a.name, 40);
    if (!name) throw refuse('bad-request', 'Say which tool the key is for');
    const keys = await ctx.db.query('codeRedKeys').take(MAX_KEYS);
    if (keys.some(k => k.name.toLowerCase() === name.toLowerCase())) throw refuse('exists', `There’s already a key called ${name}. Remove it first, or pick another name.`);
    if (keys.length >= MAX_KEYS) throw refuse('bad-request', `A team can have ${MAX_KEYS} of these keys. Remove one first.`);
    const kid = a.hash.slice(0, 12);
    await ctx.db.insert('codeRedKeys', { kid, hash: a.hash, name, at: Date.now() });
    await log(ctx, c.person.pid, 'code-red.key', { kid, name });
    return { status: 'ok' as const, id: kid, name };
  },
});

export const removeKey = mutation({
  args: { pass: v.string(), id: v.string() },
  handler: async (ctx, a) => {
    const c = await requireOwner(ctx, a.pass, 'Only the team’s owner can remove a key.');
    const key = (await ctx.db.query('codeRedKeys').take(MAX_KEYS)).find(k => k.kid === a.id);
    if (!key) throw refuse('not-found', 'No key with that id');
    await ctx.db.delete('codeRedKeys', key._id);
    await log(ctx, c.person.pid, 'code-red.key-removed', { kid: key.kid, name: key.name });
    return { status: 'ok' as const, name: key.name };
  },
});

// ---------- The stop-only key's door ----------
// Anyone on the internet can knock here, so each knock is counted first (convex/limits.ts): junk in one counter, a real
// key in its own. While it's on, a real key's looks and the off that stops it are never counted or turned away: no
// amount of looking keeps the tool from finding out what to stop, or from stopping it.

export const byKey = internalQuery({
  args: { hash: v.string(), activation: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const key = await ctx.db.query('codeRedKeys').withIndex('by_hash', q => q.eq('hash', a.hash)).unique();
    if (!key) return null;
    const row = await current(ctx);
    return { kid: key.kid, free: !!row?.on && (a.activation === undefined || a.activation === row.activation) };
  },
});

/** What a real key asked for: a look, or (with an activation) an off. There is nothing else it can do. */
export const useKey = internalMutation({
  args: { hash: v.string(), activation: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const key = await ctx.db.query('codeRedKeys').withIndex('by_hash', q => q.eq('hash', a.hash)).unique();
    if (!key) return null; // removed since
    // Looks save this once a minute at most: many at once would otherwise trip over each other, and over the off.
    if (a.activation !== undefined || Date.now() - (key.usedAt ?? 0) > 60_000) await ctx.db.patch('codeRedKeys', key._id, { usedAt: Date.now() });
    const { changed, state } =
      a.activation === undefined ? { changed: false, state: await view(ctx, await current(ctx)) } : await end(ctx, a.activation, { key: key.name });
    return { changed, on: state.on, activation: state.activation, changed_at: state.changed_at };
  },
});

const answer = (status: number, body: object, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers },
  });

async function atTheDoor(ctx: ActionCtx, req: Request, activation?: string): Promise<Response> {
  const key = /^Bearer (tps_[0-9a-f]{32})$/.exec(req.headers.get('authorization') ?? '')?.[1];
  const hash = key ? await sha256(key) : '';
  const found: { kid: string; free: boolean } | null = key ? await ctx.runQuery(internal.codeRed.byKey, { hash, activation }) : null;
  if (!found?.free) {
    const k = await ctx.runMutation(internal.limits.knock, found ? { door: 'stopKey', subject: found.kid } : { door: 'stopKeyBad' });
    if (!k.ok) return answer(429, { error: 'slow-down', message: 'Too many tries just now.' }, { 'retry-after': String(Math.max(1, Math.ceil(k.retryAfter / 1000))) });
  }
  const r: { changed: boolean; on: boolean; activation: string | null; changed_at: number } | null = found
    ? await ctx.runMutation(internal.codeRed.useKey, { hash, activation })
    : null;
  if (!r) return answer(401, { error: 'bad-key', message: 'This isn’t a key this team made, or it was removed.' });
  // An off that left it on didn't do what the tool wanted, so it never looks like a success.
  if (activation !== undefined && r.on)
    return answer(409, { error: 'newer-on', message: 'Nothing changed: Code Red was switched on again after the one you named. Look again, then switch that one off.', ...r });
  return answer(200, r);
}

export const keyLook = httpAction((ctx, req) => atTheDoor(ctx, req));

export const keyOff = httpAction(async (ctx, req) => {
  let activation: unknown;
  try {
    const body = await req.text();
    if (body.length <= 1000) activation = JSON.parse(body)?.activation;
  } catch {}
  if (typeof activation !== 'string' || !/^cr_[0-9a-f]{24}$/.test(activation))
    return answer(400, { error: 'bad-request', message: 'Nothing changed. Look first (GET /code-red), then send {"activation": "..."} with the activation it gave you.' });
  return atTheDoor(ctx, req, activation);
});
