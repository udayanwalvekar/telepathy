// The board in a browser: the one-time link that opens it, its sign-in, and what it reads.
//
// The person's laptop makes a one-time link (five minutes; the token sits in the link's fragment, so no server log
// ever holds it) and opens it in their browser. The browser makes its own key and redeems the token: that's the
// sign-in, with no code to check (since 0.1.2). The browser then signs in like a laptop (a pass of an hour, renewed
// while the page is open) and can be cut off like one.
//
// Reading is lean, because Convex's free plan allows 1 GB of reads a month for the whole team:
//   threads / history   one page at a time, read once
//   changes / tail      the live parts: only conversations changed since the page loaded, and only messages
//                       after the last one on screen, so a new note costs a handful of reads, never the history
//   waiting             questions and tasks to you with no answer yet (live)
import { v } from 'convex/values';
import type { Doc } from './_generated/dataModel';
import { internal } from './_generated/api';
import { action, internalMutation, internalQuery, mutation, query, type QueryCtx } from './_generated/server';
import { slowDown } from './limits';
import { taskView } from './tasks';
import { mayRead, reader, seesReceipts } from './consent';
import {
  LINK_MS,
  SKEW_MS,
  boardText,
  callerByPass,
  cleanText,
  device,
  endPasses,
  getSetting,
  log,
  pairCode,
  person,
  refuse,
  requireCaller,
  requireLaptop,
  sha256,
  threadPeople,
  verifySig,
  waitText,
} from './lib';

const alg = v.union(v.literal('ed25519'), v.literal('p256'));
const scope = v.union(v.literal('mine'), v.literal('team'));
const PAGE = 40; // conversations a page
const MSG_PAGE = 30; // messages a page
const LIVE_MAX = 50; // conversations the live list holds before the page moves its window on
const TAIL_MAX = 100; // messages the live tail holds before the page moves its window on

// ---------- Signing in ----------

/** Makes a one-time link that opens this person's board in a browser. The token is made on the laptop; only its
 * hash comes here. Only a laptop can make one: a browser can't hand itself a second browser. */
export const makeLink = mutation({
  args: { pass: v.string(), hash: v.string() },
  handler: async (ctx, a) => {
    const { person: me, device: d } = await requireLaptop(ctx, a.pass);
    if (!/^[0-9a-f]{64}$/.test(a.hash)) throw refuse('bad-request', 'A link’s hash is 64 hex characters');
    if (await ctx.db.query('boardLinks').withIndex('by_hash', q => q.eq('hash', a.hash)).unique())
      throw refuse('exists', 'That link was already made');
    const expiresAt = Date.now() + LINK_MS;
    await ctx.db.insert('boardLinks', { hash: a.hash, pid: me.pid, madeBy: d.did, expiresAt });
    await log(ctx, me.pid, 'board.link', { did: d.did });
    return { expiresAt, site: process.env.CONVEX_SITE_URL ?? null };
  },
});

/** The browser redeems its link with its own new key, and is in: a browser of the link's person. The link came from
 * that person's own laptop, which opened it, so it's the proof. A link works once, for five minutes. */
const redeemArgs = {
  token: v.string(),
  publicKey: v.string(),
  alg,
  did: v.string(),
  label: v.optional(v.string()),
  time: v.number(),
  proof: v.string(),
};
type Redeemed = { did: string; name: string; status: 'active' };

/** What became of a link this person made: not opened yet, or opened (approved). A browser left waiting from before
 * 0.1.2 shows as waiting, with its pairing code. */
export const linkState = query({
  args: { pass: v.string(), hash: v.string() },
  handler: async (ctx, a) => {
    const c = await callerByPass(ctx, a.pass);
    if ('error' in c) return { status: c.error };
    const ok = 'ok' as const;
    const link = await ctx.db.query('boardLinks').withIndex('by_hash', q => q.eq('hash', a.hash)).unique();
    if (!link || link.pid !== c.person.pid) return { status: ok, state: 'unknown' as const };
    if (!link.browser) return { status: ok, state: 'unused' as const, expiresAt: link.expiresAt };
    const d = await device(ctx, link.browser);
    if (!d) return { status: ok, state: 'unknown' as const };
    if (d.status === 'active') return { status: ok, state: 'approved' as const, did: d.did };
    if (d.status === 'removed') return { status: ok, state: 'gone' as const, did: d.did };
    return { status: ok, state: 'waiting' as const, did: d.did, pairCode: await pairCode(d.publicKey), label: d.label };
  },
});

// Anyone can knock on this door without a pass: each try is counted first (convex/limits.ts), for this link and for
// everyone, and a refused try still counts.
export const redeem = action({
  args: redeemArgs,
  handler: async (ctx, a): Promise<Redeemed> => {
    const real: string | null = await ctx.runQuery(internal.board.realLink, { token: a.token });
    const k = await ctx.runMutation(internal.limits.knock, real ? { door: 'redeem', subject: real } : { door: 'redeemBad' });
    if (!k.ok) throw slowDown(k.retryAfter);
    return ctx.runMutation(internal.board.redeemTx, a);
  },
});

/** Whether a board link exists and is still usable (by its hash's first characters, for its own counter), or null. */
export const realLink = internalQuery({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    if (token.length > 200) return null;
    const hash = await sha256(token);
    const link = await ctx.db.query('boardLinks').withIndex('by_hash', q => q.eq('hash', hash)).unique();
    return link && !link.usedAt && link.expiresAt > Date.now() ? hash.slice(0, 24) : null;
  },
});

export const redeemTx = internalMutation({
  args: redeemArgs,
  handler: async (ctx, a): Promise<Redeemed> => {
    if (a.token.length > 200 || a.publicKey.length > 400) throw refuse('bad-request', 'That doesn’t look like a board link');
    if (!/^d_[0-9a-f]{24}$/.test(a.did)) throw refuse('bad-request', 'Bad id');
    if (Math.abs(Date.now() - a.time) > SKEW_MS) throw refuse('stale', 'This browser’s clock is off, or the request is old');
    if (!(await verifySig(a.alg, a.publicKey, boardText(a.token, a.publicKey, a.alg, a.time), a.proof)))
      throw refuse('bad-proof', 'The proof doesn’t match the key');
    const hash = await sha256(a.token);
    const link = await ctx.db.query('boardLinks').withIndex('by_hash', q => q.eq('hash', hash)).unique();
    if (!link || link.usedAt || link.expiresAt < Date.now())
      throw refuse('bad-link', 'This link has been used or has expired');
    const p = await person(ctx, link.pid);
    if (!p || p.removed) throw refuse('bad-link', 'This link is for someone no longer on the team');
    if ((await device(ctx, a.did)) || (await ctx.db.query('devices').withIndex('by_publicKey', q => q.eq('publicKey', a.publicKey)).unique()))
      throw refuse('exists', 'This browser is already on the team');
    // A link made by a laptop that has since been cut off opens nothing.
    const maker = await device(ctx, link.madeBy);
    if (!maker || maker.status !== 'active') throw refuse('bad-link', 'This link came from a laptop that has been cut off');
    await ctx.db.insert('devices', {
      did: a.did,
      pid: link.pid,
      publicKey: a.publicKey,
      label: cleanText(a.label ?? '') || 'Browser',
      kind: 'browser',
      status: 'active',
      approvedBy: link.pid,
      alg: a.alg,
    });
    await ctx.db.patch('boardLinks', link._id, { usedAt: Date.now(), browser: a.did });
    await log(ctx, link.pid, 'board.redeemed', { did: a.did });
    return { did: a.did, name: p.name, status: 'active' };
  },
});

/** A browser or a laptop asks whether it's in (since 0.1.2 nothing new waits; older laptops still ask). It proves it holds its key,
 * and learns nothing but its own status. Live: it hears the approval the moment it happens. */
export const pairing = query({
  args: { did: v.string(), sig: v.string() },
  handler: async (ctx, a) => {
    const d = await device(ctx, a.did);
    if (!d || !(await verifySig(d.alg, d.publicKey, waitText(a.did), a.sig))) return { status: 'unknown' as const };
    if (d.status === 'active') return { status: 'active' as const };
    if (d.status === 'removed') return { status: d.approvedBy ? ('cut-off' as const) : ('not-approved' as const) };
    return { status: 'pending' as const, pairCode: await pairCode(d.publicKey), until: d.until ?? 0 };
  },
});

/** Signs this browser out: it's cut off like a lost laptop, and its key is no use again. */
export const signOut = mutation({
  args: { pass: v.string() },
  handler: async (ctx, { pass }) => {
    const { device: d, person: me } = await requireCaller(ctx, pass);
    if (d.kind !== 'browser') throw refuse('forbidden', 'Signing out is for the board in a browser');
    await ctx.db.patch('devices', d._id, { status: 'removed' });
    await endPasses(ctx, d.did);
    await log(ctx, me.pid, 'device.removed', { did: d.did, by: 'itself' });
    return { ok: true };
  },
});

// ---------- Reading ----------

type Thread = Doc<'threads'>;
type Message = Doc<'messages'>;

/** A conversation as the board shows it. `unseen` and `waiting` are about the reader, so they're 0 on a
 * conversation the owner reads without being in it. */
const threadView = (t: Thread, me: string) => {
  const side = t.a === me ? 'A' : t.b === me ? 'B' : null;
  return {
    key: t.key,
    a: t.a,
    b: t.b,
    last_at: t.lastAt,
    last_seq: t.lastSeq,
    last_id: t.lastMid,
    last_from: t.lastFrom,
    last_kind: t.lastKind,
    preview: t.preview,
    received: side === 'A' ? t.nA : side === 'B' ? t.nB : 0,
    unseen: side === 'A' ? Math.max(0, t.nA - t.seenA) : side === 'B' ? Math.max(0, t.nB - t.seenB) : 0,
    waiting: side === 'A' ? t.openA : side === 'B' ? t.openB : 0,
  };
};

// The sender's laptop and proof ride along, so a laptop reading history checks each message itself (the board page
// in a browser is served by this project, so it doesn't).
const messageView = (m: Message, tellsSeen = true) => ({
  id: m.mid,
  thread: m.thread ?? null,
  seq: m.seq ?? 0,
  nth: m.nth ?? 0,
  from: m.from,
  from_device: m.fromDevice,
  sig: m.sig,
  to: m.to,
  kind: m.kind,
  text: m.text,
  reply_to: m.replyTo ?? null,
  sent_at: m.sentAt,
  delivered_at: m.deliveredAt ?? null,
  open: m.open === true,
  answered_at: m.answeredAt ?? null,
  answered_by: m.answeredBy ?? null,
  trace: m.trace ?? null,
  // When its person first dealt with it in Claude, and how (read, replied, claude): the board's one meaning of seen.
  // Left out for everyone else when that person doesn't allow read receipts (messageViews).
  seen_at: tellsSeen ? (m.seenAt ?? null) : null,
  seen_how: tellsSeen ? (m.seenHow ?? null) : null,
  // A task's record (tasks.ts): its state in the board's own words, never the laptop or chat that has it.
  ...(m.kind === 'task' ? { task: taskView(m) } : {}),
  // A line the board wrote itself ("Riya Sen joined from …"), not a message from anyone.
  ...(m.system ? { system: m.system } : {}),
  // Their agent sent it by itself: nobody asked for it.
  ...(m.headsUp ? { heads_up: true } : {}),
});

/** Messages as `me` sees them: whether someone has read one shows only when that someone allows it. */
async function messageViews(ctx: QueryCtx, me: { pid: string }, rows: Message[]) {
  const tells = new Map<string, boolean>([[me.pid, true]]);
  for (const m of rows) if (m.seenAt && !tells.has(m.to)) tells.set(m.to, await seesReceipts(ctx, m.to));
  return rows.map(m => messageView(m, m.to === me.pid || (!m.seenQuiet && (tells.get(m.to) ?? true))));
}

const SCAN_MAX = 1000; // conversations the owner's list looks through for one page

/** My conversations (or, for the owner, everyone's whose two people let the owner read them), newest first, within a
 * window of lastAt. */
async function listThreads(
  ctx: QueryCtx,
  me: { pid: string; role: string },
  which: 'mine' | 'team',
  range: { before?: number; since?: number },
  n: number,
): Promise<Thread[] | null> {
  const { before, since } = range;
  if (which === 'team') {
    if (me.role !== 'owner') return null;
    const mayRead = reader(ctx, me);
    const out: Thread[] = [];
    let seen = 0;
    // A page is always full while there are more, however many conversations are left out of it.
    for await (const t of ctx.db
      .query('threads')
      .withIndex('by_lastAt', q => (since !== undefined ? q.gte('lastAt', since) : before !== undefined ? q.lt('lastAt', before) : q))
      .order('desc')) {
      if (await mayRead(t.key)) out.push(t);
      if (out.length >= n || ++seen >= SCAN_MAX) break;
    }
    return out;
  }
  const asA = await ctx.db
    .query('threads')
    .withIndex('by_a', q => {
      const r = q.eq('a', me.pid);
      return since !== undefined ? r.gte('lastAt', since) : before !== undefined ? r.lt('lastAt', before) : r;
    })
    .order('desc')
    .take(n);
  const asB = await ctx.db
    .query('threads')
    .withIndex('by_b', q => {
      const r = q.eq('b', me.pid);
      return since !== undefined ? r.gte('lastAt', since) : before !== undefined ? r.lt('lastAt', before) : r;
    })
    .order('desc')
    .take(n);
  const seen = new Set<string>();
  return [...asA, ...asB]
    .filter(t => (seen.has(t.key) ? false : (seen.add(t.key), true)))
    .sort((x, y) => y.lastAt - x.lastAt)
    .slice(0, n);
}

/** Who I am, who's on the team (names for the list), and the team's name. */
export const start = query({
  args: { pass: v.string() },
  handler: async (ctx, { pass }) => {
    const c = await callerByPass(ctx, pass);
    if ('error' in c) return { status: c.error };
    // Someone whose first laptop still waits for approval isn't on the team yet.
    const people = (await ctx.db.query('people').take(1000)).filter(p => p.approved);
    return {
      status: 'ok' as const,
      me: { id: c.person.pid, name: c.person.name, role: c.person.role, agent_of: c.person.agentOf ?? null },
      device: { id: c.device.did, kind: c.device.kind, label: c.device.label },
      people: people.map(p => ({ id: p.pid, name: p.name, role: p.role, group: p.group ?? null, agent_of: p.agentOf ?? null, left: !!p.removed })),
      team: await getSetting<string | null>(ctx, 'team_name', null),
    };
  },
});

/** One page of conversations, newest first. `team` is the owner's view of everyone's. */
export const threads = query({
  args: { pass: v.string(), scope, before: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const c = await callerByPass(ctx, a.pass);
    if ('error' in c) return { status: c.error, threads: [], more: false };
    const rows = await listThreads(ctx, c.person, a.scope, { before: a.before }, PAGE + 1);
    if (!rows) return { status: 'forbidden' as const, threads: [], more: false };
    return { status: 'ok' as const, threads: rows.slice(0, PAGE).map(t => threadView(t, c.person.pid)), more: rows.length > PAGE };
  },
});

/** Live: conversations that changed since `since`. The page loads a page once, then listens only for what changes
 * after it, so a new note re-reads one conversation's row, not the list. */
export const changes = query({
  args: { pass: v.string(), scope, since: v.number() },
  handler: async (ctx, a) => {
    const c = await callerByPass(ctx, a.pass);
    if ('error' in c) return { status: c.error, threads: [], full: false };
    const rows = await listThreads(ctx, c.person, a.scope, { since: a.since }, LIVE_MAX);
    if (!rows) return { status: 'forbidden' as const, threads: [], full: false };
    return { status: 'ok' as const, threads: rows.map(t => threadView(t, c.person.pid)), full: rows.length >= LIVE_MAX };
  },
});

/** Live: questions and tasks to me that I haven't answered, oldest first. */
export const waiting = query({
  args: { pass: v.string() },
  handler: async (ctx, { pass }) => {
    const c = await callerByPass(ctx, pass);
    if ('error' in c) return { status: c.error, items: [], more: false };
    const rows = await ctx.db
      .query('messages')
      .withIndex('by_to_open', q => q.eq('to', c.person.pid).eq('open', true))
      .take(21);
    return {
      status: 'ok' as const,
      items: rows.slice(0, 20).map(m => ({ id: m.mid, thread: m.thread ?? null, seq: m.seq ?? 0, from: m.from, kind: m.kind, text: m.text.slice(0, 300), sent_at: m.sentAt })),
      more: rows.length > 20,
    };
  },
});

/** One page of a conversation, older than `before` (a place in it), oldest first. */
export const history = query({
  args: { pass: v.string(), thread: v.string(), before: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const c = await callerByPass(ctx, a.pass);
    if ('error' in c) return { status: c.error, messages: [], more: false };
    if (!(await mayRead(ctx, c.person, a.thread))) return { status: 'forbidden' as const, messages: [], more: false };
    const rows = await ctx.db
      .query('messages')
      .withIndex('by_thread_seq', q => (a.before !== undefined ? q.eq('thread', a.thread).lt('seq', a.before) : q.eq('thread', a.thread)))
      .order('desc')
      .take(MSG_PAGE + 1);
    return { status: 'ok' as const, messages: await messageViews(ctx, c.person, rows.slice(0, MSG_PAGE).reverse()), more: rows.length > MSG_PAGE };
  },
});

/** Live: a conversation's messages from place `from` on. The page asks from just after the last message it has
 * (or from the oldest one still on its way to a laptop, so that one's state changes live too). */
export const tail = query({
  args: { pass: v.string(), thread: v.string(), from: v.number() },
  handler: async (ctx, a) => {
    const c = await callerByPass(ctx, a.pass);
    if ('error' in c) return { status: c.error, messages: [], cut: false };
    if (!(await mayRead(ctx, c.person, a.thread))) return { status: 'forbidden' as const, messages: [], cut: false };
    const rows = await ctx.db
      .query('messages')
      .withIndex('by_thread_seq', q => q.eq('thread', a.thread).gte('seq', a.from))
      .take(TAIL_MAX + 1);
    return { status: 'ok' as const, messages: await messageViews(ctx, c.person, rows.slice(0, TAIL_MAX)), cut: rows.length > TAIL_MAX };
  },
});

/** One message by its id: the one a reply answers, when it's older than what's on screen. */
export const one = query({
  args: { pass: v.string(), id: v.string() },
  handler: async (ctx, a) => {
    const c = await callerByPass(ctx, a.pass);
    if ('error' in c) return { status: c.error, message: null };
    const m = await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', a.id)).unique();
    // Someone else's message and a message that doesn't exist look the same.
    if (!m || !m.thread || !(await mayRead(ctx, c.person, m.thread))) return { status: 'not-found' as const, message: null };
    return { status: 'ok' as const, message: (await messageViews(ctx, c.person, [m]))[0] };
  },
});

/**
 * Board pages from before 0.1.3 call this while a conversation is on screen. Since 0.1.3 looking at the board marks
 * nothing: a note counts as seen once its person deals with it in Claude (messages.seen). This only answers how many of
 * the messages to me in a conversation are seen, and changes nothing.
 */
export const markSeen = mutation({
  args: { pass: v.string(), thread: v.string(), upTo: v.number() },
  handler: async (ctx, a) => {
    const { person: me } = await requireCaller(ctx, a.pass);
    const two = threadPeople(a.thread);
    if (!two || !two.includes(me.pid)) throw refuse('forbidden', 'You can only mark your own conversations as seen');
    const t = await ctx.db.query('threads').withIndex('by_key', q => q.eq('key', a.thread)).unique();
    if (!t) return { ok: false, seen: 0 };
    return { ok: true, seen: t.a === me.pid ? t.seenA : t.seenB };
  },
});
