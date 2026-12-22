// Tasks as records. A task is a message of kind 'task' that carries its own state on the board, and every
// change of state is one write here, in the same transaction as whatever caused it:
//
//   waiting     sent; nobody has it yet                         (send)
//   running     one chat of its person has it, or their laptop  (take: Ask Claude, or the command; runs.start: while
//               is doing it by itself                            Code Red is on)
//   done        its person replied, or said it's done           (a reply to it, in send; ends: 'done')
//   blocked     its person said it can't go on, and why         (ends: 'blocked', the reply says why)
//   failed      its person said it didn't finish, and why       (ends: 'failed'), or their laptop was stopped (runs.ended)
//   cancelled   its sender called it off                        (cancel)
//   unknown     taken, then nothing heard for a day             (the sweep; a late end still settles it), or nobody knows
//                                                               how the laptop's run ended (runs.check)
//   expired     nobody took it within three days                (the sweep)
//
// One taker: a task goes to one chat of one laptop. Ask Claude reserves it (take) before the task reaches Claude and
// gives it back if Claude couldn't take it (release); a reply reserves and ends it in one write. Whoever loses is told
// why in fixed words ('other-laptop', 'another-chat', 'ended'), which the laptop says in plain words. A laptop doing a
// task by itself takes it the same way (convex/runs.ts, the only place that can), its run's id standing in for the chat.
// What it couldn't finish, its person can still take.
//
// Each person may say who can give them tasks (tasksFrom), on top of the team's rules. Tasks to yourself always go.
import { v } from 'convex/values';
import type { Doc } from './_generated/dataModel';
import { mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { reader } from './consent';
import { callerByPass, getSetting, log, person, refuse, requireLaptop, setSetting, threadKey } from './lib';
import { endRun, isRun } from './runs';

export const TASK_WAIT_MS = 3 * 86_400_000; // waiting this long with nobody taking it: expired
export const TASK_RUN_MS = 86_400_000; // taken, then nothing heard for this long: unknown
const ENDED = ['done', 'blocked', 'failed', 'cancelled', 'unknown', 'expired'];
// An end its person writes can still settle a task the board ended for want of news: unknown, and expired (an older
// laptop never takes a task on the board, so "nobody took it" may not be true).
const SETTLED = ['done', 'blocked', 'failed', 'cancelled'];

type Message = Doc<'messages'>;
type Person = Doc<'people'>;
type Device = Doc<'devices'>;

/** A task's state as the board keeps it. Tasks sent before records existed have none: waiting until answered, then replied. */
export const stateOf = (m: Message) => m.taskState ?? (m.open ? 'waiting' : 'done');

/** A task's record as laptops and the board page see it. The laptop and chat that have it are never in it. */
export const taskView = (m: Message) =>
  m.kind !== 'task'
    ? null
    : {
        state: stateOf(m),
        at: m.taskAt ?? m.answeredAt ?? m.sentAt,
        how: m.taskHow ?? (!m.taskState && !m.open ? ('reply' as const) : null),
        why: m.taskWhy ?? null,
        result: m.taskResult ?? (!m.taskState ? (m.answeredBy ?? null) : null),
      };

const matches = (entry: string, from: Person) =>
  entry === '*' || entry === from.pid || (entry.startsWith('group:') && !!from.group && from.group === entry.slice(6));

/** Why `from` may not give `to` a task, by `to`'s own list, or null. The team's rules are checked as well, elsewhere. */
export function tasksFromRefusal(from: Person, to: Person): string | null {
  if (from.pid === to.pid || !to.tasksFrom) return null;
  if (to.tasksFrom.some(e => matches(e, from))) return null;
  return `${to.name} doesn’t take tasks from you. Send it as a note, or ask them to add you.`;
}

/** The record a new task starts with. */
export const newTask = (now: number) => ({ taskState: 'waiting' as const, taskAt: now });

/** A question or task no longer waits on its person: off their "waiting for you" count. */
export async function closeAsk(ctx: MutationCtx, m: Message) {
  if (!m.open) return {};
  const t = m.thread ? await ctx.db.query('threads').withIndex('by_key', q => q.eq('key', m.thread!)).unique() : null;
  if (t) {
    const toA = m.to === t.a;
    await ctx.db.patch('threads', t._id, toA ? { openA: Math.max(0, t.openA - 1) } : { openB: Math.max(0, t.openB - 1) });
  }
  return { open: false };
}

/**
 * A reply from a task's person to it (in send, the same write as the reply): it reserves and ends the task. `ends`
 * says how ('done', 'blocked', 'failed'); a reply with none is the person answering it themselves (done, by reply).
 * Refused, with why, when another laptop or another chat of theirs has it. A reply to a task that has ended is only words,
 * unless it says how it ended, which is refused; a late end does settle a task nobody heard about (unknown).
 *
 * While a laptop does the task by itself, only that run's result ends it, and only while the run may still go on
 * (endRun): anything else a run sends is refused whole, so nothing of it goes out after an off.
 */
export async function endByReply(
  ctx: MutationCtx,
  task: Message,
  a: { device: Device; chat?: string; ends?: 'done' | 'blocked' | 'failed'; mid: string; takeOver?: string },
) {
  const state = stateOf(task);
  const fromRun = isRun(a.chat);
  const onLaptop = state === 'running' && task.taskHow === 'laptop';
  if (SETTLED.includes(state)) {
    if (a.ends || fromRun) throw refuse('ended', 'This task has ended already', { state });
    return;
  }
  if (state === 'running' && task.taskBy && task.taskBy !== a.device.did)
    throw refuse('taken', 'Your other laptop already has this task', { why: 'other-laptop' });
  // A reply that names no chat could be the run's own, sent around the switch: while a laptop has the task, it's refused.
  // A run is never taken over: its person stops it first.
  if (onLaptop && task.taskChat !== a.chat) throw refuse('taken', 'Your laptop is doing this task by itself right now', { why: 'another-chat' });
  // Another chat on this same laptop: refused, naming it to this laptop, unless the laptop checked that exactly that
  // chat is gone (takeOver names it). One that took it over since is still there: refused, naming it.
  if (state === 'running' && a.chat && task.taskChat && task.taskChat !== a.chat && a.takeOver !== task.taskChat)
    throw refuse('taken', 'Another chat of yours already has this task', { why: 'another-chat', holder: task.taskChat });
  if (fromRun) {
    if (!a.ends) throw refuse('bad-request', 'A run’s result says how the task ended');
    await endRun(ctx, onLaptop ? a.chat! : null, a.ends);
  }
  const how = a.ends ? (state === 'running' ? task.taskHow : undefined) ?? ('command' as const) : ('reply' as const);
  await ctx.db.patch('messages', task._id, {
    taskState: a.ends ?? 'done',
    taskHow: how,
    taskAt: Date.now(),
    taskBy: a.device.did,
    taskChat: a.chat,
    taskResult: a.mid,
    taskWhy: undefined,
  });
}

async function myTask(ctx: QueryCtx, id: string, pid: string, side: 'to' | 'from') {
  const m = await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', id)).unique();
  if (!m || m.kind !== 'task' || m[side] !== pid) throw refuse('not-found', 'No task of yours with that id');
  return m;
}

const chatArg = v.optional(v.string());
/** A chat's name on the board is the laptop's own short word for it ("chat-<its Claude Code process>"). */
export function checkChat(chat?: string) {
  if (chat !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(chat)) throw refuse('bad-request', 'A chat’s name is up to 64 letters, digits, - or _');
}

/**
 * One chat takes a task (Ask Claude, or `telepathy task take`), before it reaches Claude: the board's one taker. The
 * same chat asking again keeps it. Another laptop or chat of theirs, or an end, and it's refused with why. A task their
 * laptop tried by itself and couldn't finish is still theirs to take, like a waiting one.
 */
export const take = mutation({
  // takeOver: the chat of this laptop's that this laptop checked is gone (closed, or restarted as a new process). The
  // task is taken over only if that very chat still has it. Another laptop's hold is never taken over.
  args: { pass: v.string(), id: v.string(), how: v.union(v.literal('claude'), v.literal('command')), chat: chatArg, takeOver: chatArg },
  handler: async (ctx, a) => {
    const { person: me, device } = await requireLaptop(ctx, a.pass);
    checkChat(a.chat);
    checkChat(a.takeOver);
    const m = await myTask(ctx, a.id, me.pid, 'to');
    const state = stateOf(m);
    if (state === 'running') {
      if (m.taskBy === device.did && (m.taskChat ?? null) === (a.chat ?? null)) return { ok: true as const, state };
      if (m.taskBy !== device.did) return { ok: false as const, why: 'other-laptop', state, how: m.taskHow };
      // Never from a run, whatever the laptop says: its person stops it first.
      if (m.taskHow === 'laptop') return { ok: false as const, why: 'another-chat', state, how: m.taskHow };
      // The same laptop: which chat has it is said only to this laptop, so it can tell whether that chat is still open.
      if (!a.takeOver || a.takeOver !== m.taskChat) return { ok: false as const, why: 'another-chat', state, how: m.taskHow, holder: m.taskChat ?? null };
      await ctx.db.patch('messages', m._id, { taskHow: a.how, taskAt: Date.now(), taskChat: a.chat });
      return { ok: true as const, state };
    }
    const unfinished = m.taskHow === 'laptop' && ['blocked', 'failed', 'unknown'].includes(state);
    if (state !== 'waiting' && !unfinished) return { ok: false as const, why: 'ended', state };
    await ctx.db.patch('messages', m._id, {
      taskState: 'running',
      taskHow: a.how,
      taskAt: Date.now(),
      taskBy: device.did,
      taskChat: a.chat,
      // What the laptop's own try left: this one ends with its own.
      taskWhy: undefined,
      taskResult: undefined,
    });
    return { ok: true as const, state: 'running' as const };
  },
});

/** The chat that took a task gives it back (Claude couldn't take it): it waits again. Only that chat, before any end. */
export const release = mutation({
  args: { pass: v.string(), id: v.string(), chat: chatArg },
  handler: async (ctx, a) => {
    const { person: me, device } = await requireLaptop(ctx, a.pass);
    checkChat(a.chat);
    const m = await myTask(ctx, a.id, me.pid, 'to');
    if (stateOf(m) !== 'running' || m.taskBy !== device.did || (m.taskChat ?? null) !== (a.chat ?? null)) return { ok: false };
    await ctx.db.patch('messages', m._id, { taskState: 'waiting', taskAt: Date.now(), taskBy: undefined, taskChat: undefined, taskHow: undefined });
    return { ok: true };
  },
});

/** Its sender calls a task off, before it has ended. Its person stops seeing it as waiting for them, and a laptop doing it
 * by itself is told to stop at its next renewal (runs.renew). */
export const cancel = mutation({
  args: { pass: v.string(), id: v.string() },
  handler: async (ctx, a) => {
    const { person: me } = await requireLaptop(ctx, a.pass);
    const m = await myTask(ctx, a.id, me.pid, 'from');
    const state = stateOf(m);
    if (ENDED.includes(state)) return { ok: false, state };
    await ctx.db.patch('messages', m._id, { taskState: 'cancelled', taskAt: Date.now(), taskWhy: undefined, ...(await closeAsk(ctx, m)) });
    await log(ctx, me.pid, 'task.cancelled', { mid: m.mid });
    return { ok: true, state: 'cancelled' };
  },
});

const row = (m: Message) => ({
  id: m.mid,
  from: m.from,
  to: m.to,
  text: m.text,
  sent_at: m.sentAt,
  thread: m.thread ?? null,
  task: taskView(m)!,
});

/**
 * Tasks I sent or got, newest first ("what happened to my task?"), or with one person. `everyone`: the whole team's,
 * for the owner only.
 */
export const list = query({
  args: { pass: v.string(), with: v.optional(v.string()), everyone: v.optional(v.boolean()), limit: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const c = await callerByPass(ctx, a.pass);
    if ('error' in c) return { status: c.error, tasks: [] };
    const n = Math.min(Math.max(1, Math.floor(a.limit ?? 30)), 100);
    let rows: Message[];
    if (a.everyone) {
      if (c.person.role !== 'owner') return { status: 'forbidden' as const, tasks: [] };
      // The owner sees only conversations they may read (consent.ts). Read on until the page is full, so what's left out
      // never hides an older task.
      const mayRead = reader(ctx, c.person);
      rows = [];
      let looked = 0;
      for await (const m of ctx.db.query('messages').withIndex('by_kind', q => q.eq('kind', 'task')).order('desc')) {
        if ((!a.with || m.from === a.with || m.to === a.with) && (await mayRead(m.thread ?? threadKey(m.from, m.to)))) rows.push(m);
        if (rows.length >= n || ++looked >= 1000) break;
      }
    } else {
      const me = c.person.pid;
      const w = a.with;
      // With one person: their conversation's own messages, so an older task to them isn't hidden behind newer ones.
      const sent = w
        ? (await ctx.db.query('messages').withIndex('by_pair', q => q.eq('from', me).eq('to', w)).order('desc').take(n * 4)).filter(m => m.kind === 'task')
        : await ctx.db.query('messages').withIndex('by_from_kind', q => q.eq('from', me).eq('kind', 'task')).order('desc').take(n);
      const got = w
        ? (await ctx.db.query('messages').withIndex('by_pair', q => q.eq('from', w).eq('to', me)).order('desc').take(n * 4)).filter(m => m.kind === 'task')
        : await ctx.db.query('messages').withIndex('by_to_kind', q => q.eq('to', me).eq('kind', 'task')).order('desc').take(n);
      const seen = new Set<string>();
      rows = [...sent, ...got].filter(m => (seen.has(m.mid) ? false : (seen.add(m.mid), true)));
    }
    rows.sort((x, y) => y.sentAt - x.sentAt);
    return { status: 'ok' as const, tasks: rows.slice(0, n).map(row) };
  },
});

/**
 * Live: tasks I sent or got whose state changed after `since` (the board's clock), oldest first. `here` says whether
 * the laptop asking is the one that has it, so a person's other laptops can drop its card.
 */
export const updates = query({
  args: { pass: v.string(), since: v.number() },
  handler: async (ctx, a) => {
    const c = await callerByPass(ctx, a.pass);
    if ('error' in c) return { status: c.error, tasks: [], last: a.since, more: false };
    const me = c.person.pid;
    const sent = await ctx.db.query('messages').withIndex('by_from_taskAt', q => q.eq('from', me).gt('taskAt', a.since)).take(50);
    const got = await ctx.db.query('messages').withIndex('by_to_taskAt', q => q.eq('to', me).gt('taskAt', a.since)).take(50);
    const seen = new Set<string>();
    const rows = [...sent, ...got]
      .filter(m => m.kind === 'task' && (seen.has(m.mid) ? false : (seen.add(m.mid), true)))
      .sort((x, y) => (x.taskAt ?? 0) - (y.taskAt ?? 0));
    // When either list is full, only what's certain is given: up to the older of the two lists' last times.
    const full = [sent, got].filter(l => l.length === 50).map(l => l[l.length - 1].taskAt ?? 0);
    const upTo = full.length ? Math.min(...full) : Infinity;
    const kept = rows.filter(m => (m.taskAt ?? 0) <= upTo);
    return {
      status: 'ok' as const,
      // `chat`: which chat of this laptop's has it, said only to that laptop (so a cancel can reach that chat).
      tasks: kept.map(m => ({
        id: m.mid,
        from: m.from,
        to: m.to,
        here: m.taskBy === c.device.did,
        ...(m.taskBy === c.device.did && m.taskChat ? { chat: m.taskChat } : {}),
        ...taskView(m)!,
      })),
      // When a list was full, the next read starts just before its last time, so a change at that same moment isn't
      // skipped (the laptop drops what it already had).
      last: full.length ? Math.max(a.since, upTo - 1) : kept.length ? (kept[kept.length - 1].taskAt ?? a.since) : a.since,
      more: full.length > 0,
    };
  },
});

/** Who may give me tasks: null for anyone the team's rules allow; else "*", people's ids and "group:<name>". */
export const setTasksFrom = mutation({
  args: { pass: v.string(), list: v.union(v.null(), v.array(v.string())) },
  handler: async (ctx, a) => {
    const { person: me } = await requireLaptop(ctx, a.pass);
    if (me.agentOf) throw refuse('forbidden', 'An agent can’t change who may give it tasks: the team’s rules decide');
    if (a.list) {
      if (a.list.length > 100) throw refuse('bad-request', 'Up to 100 people and groups');
      for (const e of a.list) {
        if (e === '*' || (e.startsWith('group:') && e.length > 6 && e.length <= 86)) continue;
        const p = await person(ctx, e);
        if (!p || p.removed || !p.approved) throw refuse('bad-request', 'Name people on the team, groups or everyone');
      }
    }
    await ctx.db.patch('people', me._id, { tasksFrom: a.list ?? undefined });
    return { ok: true, tasks_from: a.list };
  },
});

/** The sweep's part (crons.ts): tasks nobody took expire, and tasks taken with no end heard become unknown. Each
 * change is its own small write, and its sender hears it like any other. */
export async function settleTasks(ctx: MutationCtx, now: number) {
  // Each row gets its own time (now, now + 1, ...), so a sender's live read never has two changes at one moment.
  let at = now;
  for (const m of await ctx.db
    .query('messages')
    .withIndex('by_taskState', q => q.eq('taskState', 'waiting').lt('taskAt', now - TASK_WAIT_MS))
    .take(200)) {
    // Handed to Claude by a laptop too old to take tasks on the board: someone did take it, so it's "not sure how it
    // ended", never "nobody took it".
    const end = m.seenHow === 'claude' ? ({ taskState: 'unknown', taskWhy: 'no-end-heard' } as const) : ({ taskState: 'expired', taskWhy: 'nobody-took-it' } as const);
    await ctx.db.patch('messages', m._id, { ...end, taskAt: at++, ...(await closeAsk(ctx, m)) });
  }
  for (const m of await ctx.db
    .query('messages')
    .withIndex('by_taskState', q => q.eq('taskState', 'running').lt('taskAt', now - TASK_RUN_MS))
    .take(200))
    await ctx.db.patch('messages', m._id, { taskState: 'unknown', taskWhy: 'no-end-heard', taskAt: at++, ...(await closeAsk(ctx, m)) });
  // Tasks sent before records existed get one too, so they reach an end like any other: waiting from now, or answered. Once
  // none is left, this is never looked at again (it would read every task each time).
  if (!(await getSetting<boolean>(ctx, 'tasks_recorded', false))) {
    const old = await ctx.db
      .query('messages')
      .withIndex('by_kind', q => q.eq('kind', 'task'))
      .filter(q => q.eq(q.field('taskState'), undefined))
      .take(100);
    for (const m of old)
      await ctx.db.patch('messages', m._id, m.open ? { taskState: 'waiting', taskAt: at++ } : { taskState: 'done', taskHow: 'reply', taskAt: m.answeredAt ?? m.sentAt, taskResult: m.answeredBy });
    if (old.length < 100) await setSetting(ctx, 'tasks_recorded', true);
  }
}

