// Shared checks for every Telepathy function. Anyone on the internet can call a Convex project's public
// functions, so each one starts by finding who is calling from their pass, and refuses everything else.
import { ConvexError } from 'convex/values';
import type { MutationCtx, QueryCtx } from './_generated/server';
import { isTrace, readTraceparent } from './spans';

export const SKEW_MS = 60_000; // a signed request older or newer than this is refused
export const PASS_MS = 12 * 3600_000; // a pass lasts 12 hours, then the laptop signs in again
export const BROWSER_PASS_MS = 60 * 60_000; // a browser's pass lasts an hour; the open board renews it
/** How long a pass lasts for this kind of device. Test boards (TELEPATHY_ALLOW_RESET=1) may shorten both, to
 * prove they end and renew. */
export const passMsFor = (kind: 'laptop' | 'browser') =>
  process.env.TELEPATHY_ALLOW_RESET === '1' && process.env.TELEPATHY_PASS_MS
    ? Number(process.env.TELEPATHY_PASS_MS)
    : kind === 'browser'
      ? BROWSER_PASS_MS
      : PASS_MS;
export const LINK_MS = 5 * 60_000; // a link that opens the board works once, for five minutes
// An invite made by a 0.1.2 laptop is the key: whoever uses it first is in. So it works once, for one day.
export const INVITE_MS = 24 * 3600_000;
// An invite made before 0.1.2, or by a laptop older than that, keeps its old terms: seven days, and the laptop that
// uses it waits until its pairing code is approved (what its maker was told).
export const LEGACY_INVITE_MS = 7 * 24 * 3600_000;
// How long after its invite a vouch still lets a teammate's laptop trust the new laptop by itself (one that first sees
// it later shows it as a new laptop): long enough for a teammate who's away for a few days.
export const VOUCH_GRACE_MS = 7 * 24 * 3600_000;
// A laptop that joined less than this long ago can't cut off its own person's older laptops (theirs can cut it off).
export const NEW_LAPTOP_MS = 24 * 3600_000;
export const MAX_TEXT = 20_000;

/** A name or a laptop's label as people typed it, made safe to show: one line, no hidden or control characters
 * (zero-width, direction marks, line breaks), at most `max` characters. */
export const cleanText = (s: string, max = 80) =>
  String(s ?? '')
    .normalize('NFKC')
    // Invisible ones (zero-width, direction marks and overrides) go; line breaks and control characters become spaces.
    .replace(/[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();

export const refuse = (code: string, message: string, more: Record<string, string | number> = {}) =>
  new ConvexError({ ...more, code, message });

const bytes = (b64: string) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

/** Ed25519, checked in Convex's own runtime (no library). */
export async function verifyEd(publicKey: string, text: string, sig: string): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey('spki', bytes(publicKey), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, bytes(sig), new TextEncoder().encode(text));
  } catch {
    return false;
  }
}

export type Alg = 'ed25519' | 'p256';

/** A device's proof, by the kind of key it has: Ed25519 (laptops, most browsers) or ECDSA P-256 (older browsers). */
export async function verifySig(alg: Alg | undefined, publicKey: string, text: string, sig: string): Promise<boolean> {
  if (!alg || alg === 'ed25519') return verifyEd(publicKey, text, sig);
  try {
    const key = await crypto.subtle.importKey('spki', bytes(publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, bytes(sig), new TextEncoder().encode(text));
  } catch {
    return false;
  }
}

/** What the owner's Touch ID signs to switch Code Red on: this board, and its switch exactly as it was seen. The same
 * text as src/crypto.js and src/touch-id.swift. */
export const codeRedOnText = (board: string, version: number, activation: string | null, at: number) =>
  ['TP-CODE-RED-ON-1', board, String(version), activation ?? '', String(at)].join('\n');

/** What the owner's Touch ID signs to put a project on the team's list, or take it off (speakUp.ts). The same text as
 * src/crypto.js and src/touch-id.swift. */
export const projectText = (board: string, listed: boolean, project: string, at: number) =>
  ['TP-PROJECT-1', board, listed ? 'add' : 'remove', project, String(at)].join('\n');

/** This board, as the owner's Touch ID signs for it: a yes for one team's board is no use on another's. */
export const thisBoard = () => (process.env.CONVEX_CLOUD_URL ?? '').replace(/\/+$/, '');
/** The owner's Touch ID key, put here by setup with the deployment's own key (codeRed.setOnKey). */
export const touchKey = (ctx: QueryCtx) => ctx.db.query('codeRedTouch').first();

/** The pairing code both screens show for a new laptop: six digits from its public key. The person approving
 * checks it matches what the new laptop shows, so a forwarded invite gets nobody in. */
export async function pairCode(publicKey: string): Promise<string> {
  const h = await sha256('TP-PAIR-1\n' + publicKey);
  const n = parseInt(h.slice(0, 8), 16) % 1_000_000;
  const d = String(n).padStart(6, '0');
  return `${d.slice(0, 3)}-${d.slice(3)}`;
}

export async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, '0')).join('');
}

// The texts each proof covers. The laptop side (src/crypto.js) builds the same text, field for field.
export const joinText = (invite: string, publicKey: string, time: number) =>
  ['TP-JOIN-1', invite, publicKey, String(time)].join('\n');
export const signInText = (did: string, passHash: string, time: number, nonce: string) =>
  ['TP-SIGNIN-1', did, passHash, String(time), nonce].join('\n');
export const boardText = (token: string, publicKey: string, alg: string, time: number) =>
  ['TP-BOARD-1', token, publicKey, alg, String(time)].join('\n');
export const waitText = (did: string) => ['TP-WAIT-1', did].join('\n');
// A laptop vouches for the next laptop of its person. When it makes the invite, it makes a second secret that rides in
// the invite line after the link (never in the link, so neither this project nor its invite page ever sees it) and a
// one-time key from that secret, and signs "this key's laptop is mine" (vouchText). The new laptop signs its own key
// with that one-time key when it joins (vouchedText). Only the one-time key's public half comes here. Teammates' laptops
// check both signatures against the key they pinned for the old laptop, so this project can't add a laptop to someone's
// name and have it trusted.
export const vouchText = (pid: string, vouchKey: string, until: number) => ['TP-VOUCH-1', pid, vouchKey, String(until)].join('\n');
export const vouchedText = (did: string, publicKey: string, vouchKey: string) => ['TP-VOUCH-2', did, publicKey, vouchKey].join('\n');
// A message's proof covers who sent it (the person and their laptop) and who it's for, so the team's project can't
// relabel a message as someone else's or hand one person's message to another.
export const messageText = (m: {
  mid: string;
  from: string;
  fromDevice: string;
  to: string;
  kind: string;
  text: string;
  replyTo?: string | null;
  sentAt: number;
}) => JSON.stringify(['TP-MSG-2', m.mid, m.from, m.fromDevice, m.to, m.kind, m.text, m.replyTo ?? null, m.sentAt]);

/**
 * The trace a message's sender signed: its id is made from its traceparent, and the message's proof covers the id, so
 * nobody can pass another trace off as the one its sender signed (and laptops that know nothing of traces check the
 * message as they always did). Null when the two don't belong together.
 */
export async function signedTrace(mid: string, traceparent: string): Promise<string | null> {
  const t = readTraceparent(traceparent);
  return t && mid === 'm_' + (await sha256('TP-TRACE-1\n' + traceparent)).slice(0, 24) ? t.trace : null;
}
/** The trace a stored message belongs to: the one it was filed under (signed, or its parent's), or, for a message from
 * before traces, one worked out from its id. The laptop works it out the same way (src/crypto.js traceOf). */
export async function traceOf(m: { mid: string; trace?: string }): Promise<string> {
  if (m.trace) return readTraceparent(m.trace)?.trace ?? (isTrace(m.trace) ? m.trace : traceOf({ mid: m.mid }));
  return (await sha256('TP-TRACE-0\n' + m.mid)).slice(0, 32);
}

export const person = (ctx: QueryCtx, pid: string) =>
  ctx.db.query('people').withIndex('by_pid', q => q.eq('pid', pid)).unique();
export const device = (ctx: QueryCtx, did: string) =>
  ctx.db.query('devices').withIndex('by_did', q => q.eq('did', did)).unique();

const WHY: Record<string, string> = {
  'no-pass': 'This pass isn’t valid. Sign in again.',
  'cut-off': 'This laptop has been cut off from the team.',
  pending: 'This laptop is waiting for approval.',
};

/** For writes a browser may not make: the board in a browser only reads (and marks what its person has seen). */
export async function requireLaptop(ctx: MutationCtx, pass: string) {
  const c = await requireCaller(ctx, pass);
  if (c.device.kind === 'browser') throw refuse('read-only', 'The board in a browser only reads. Do this from your laptop.');
  return c;
}

/** A conversation between two people is "a|b", their ids in sorted order. */
export const threadKey = (x: string, y: string) => (x < y ? `${x}|${y}` : `${y}|${x}`);
const PID = 'p_[0-9a-f]{24}';
const KEY = new RegExp(`^(${PID})\\|(${PID})$`);
/** The two people in a conversation, or null when the key isn't one. */
export function threadPeople(key: string): [string, string] | null {
  const m = KEY.exec(key);
  return m && m[1] <= m[2] ? [m[1], m[2]] : null;
}

async function resolve(ctx: QueryCtx, s: { did: string; pid: string; expiresAt: number } | null) {
  if (!s) return { error: 'no-pass' as const };
  const d = await device(ctx, s.did);
  if (!d || d.status === 'removed') return { error: 'cut-off' as const };
  if (d.status !== 'active') return { error: 'pending' as const };
  const p = await person(ctx, s.pid);
  if (!p || p.removed) return { error: 'cut-off' as const };
  return { session: s, device: d, person: p };
}

/** Who holds this pass, or why nobody does. Reads the pass, the laptop and the person, so a live view re-runs
 * the moment any of them changes: cutting a laptop off ends its live line at once. A pass past its time is refused
 * on every read too, not only once the scheduled delete has run (a live view still open hears that delete). */
export async function callerByPass(ctx: QueryCtx, pass: string) {
  const hash = await sha256(pass);
  const s = await ctx.db.query('sessions').withIndex('by_hash', q => q.eq('hash', hash)).unique();
  if (s && s.expiresAt <= Date.now()) return { error: 'no-pass' as const };
  return resolve(ctx, s);
}

/** For writes: the caller, with the pass's expiry checked too (writes may read the clock; live views may not). */
export async function requireCaller(ctx: MutationCtx, pass: string) {
  const c = await callerByPass(ctx, pass);
  if ('error' in c) throw refuse(c.error ?? 'no-pass', WHY[c.error ?? 'no-pass']);
  if (c.session.expiresAt < Date.now()) throw refuse('no-pass', 'This pass has expired. Sign in again.');
  return c;
}

/** A one-time number may be used once. Writes run one after another, so two can't both get through. */
export async function useNonce(ctx: MutationCtx, nonce: string) {
  if (!/^[0-9a-f]{32}$/.test(nonce)) throw refuse('bad-request', 'A one-time number must be 32 hex characters');
  const seen = await ctx.db.query('nonces').withIndex('by_nonce', q => q.eq('nonce', nonce)).unique();
  if (seen) throw refuse('replay', 'This request was already sent once');
  await ctx.db.insert('nonces', { nonce, at: Date.now() });
}

/** Ends every pass a device holds: any live view using one hears it at once. */
export async function endPasses(ctx: MutationCtx, did: string) {
  for (const s of await ctx.db.query('sessions').withIndex('by_did', q => q.eq('did', did)).take(1000))
    await ctx.db.delete('sessions', s._id);
}

export const isAdmin = (p: { role: string; agentOf?: string }) => !p.agentOf && (p.role === 'owner' || p.role === 'admin');

/** The place the next message to this person gets (1, 2, 3...), and its counter row. */
export async function inboxCount(ctx: QueryCtx, pid: string) {
  const row = await ctx.db.query('inboxes').withIndex('by_pid', q => q.eq('pid', pid)).unique();
  return { row, n: row?.n ?? 0 };
}

/** A name as another person would mix it up with: one line, spaces squeezed, any case. */
export const sameName = (a: string, b: string) => {
  const n = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  const x = n(a);
  const y = n(b);
  return x === y || x === y.split(' ')[0] || x.split(' ')[0] === y;
};

export async function log(ctx: MutationCtx, actor: string | undefined, event: string, data: object = {}) {
  await ctx.db.insert('log', { actor, event, data: JSON.stringify(data) });
}

export async function getSetting<T>(ctx: QueryCtx, key: string, fallback: T): Promise<T> {
  const row = await ctx.db.query('settings').withIndex('by_key', q => q.eq('key', key)).unique();
  return row ? (JSON.parse(row.value) as T) : fallback;
}
export async function setSetting(ctx: MutationCtx, key: string, value: unknown) {
  const row = await ctx.db.query('settings').withIndex('by_key', q => q.eq('key', key)).unique();
  if (row) await ctx.db.patch('settings', row._id, { value: JSON.stringify(value) });
  else await ctx.db.insert('settings', { key, value: JSON.stringify(value) });
}
