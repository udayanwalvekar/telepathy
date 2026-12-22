// Runs: while Code Red is on, a task a teammate sends can be done by its person's laptop by itself, with no chat open.
// This is the board's side of one: who may start it, how long it may go on, and how it ended. The laptop does the work
// (src/runner.js); nothing here starts anything on it.
//
//   running     the laptop is doing it, and the board said yes less than a lease ago        (start, renew)
//   stopping    told to stop; the laptop hasn't said yet that nothing of it is left         (an off, or a refused renew)
//   done, blocked, failed   its result went back to the sender                              (messages.send, `ends`)
//   stopped     it was stopped, and the laptop saw that nothing of it is left               (ended, gone)
//   unknown     nobody knows how it ended, or whether all of it ended                       (check; ended, not gone)
//
//   - A run goes only on the board's own yes, for one lease at a time. A laptop that hears nothing has no yes.
//   - Starting is one write: every check, the one taker (the task itself, as in tasks.take) and the run.
//   - An off marks every run of its activation `stopping` in the same write as the off (stopRuns, from codeRed's flip),
//     and a run's result is sent in the same write that looks at the switch (endRun, from tasks.endByReply). So nothing
//     a run says goes out after an off, however close together the two arrive.
//   - Once a run isn't `running`, nothing makes it run again. A lease that lapsed is the end of it too.
//   - Only the laptop that started a run can renew it, end it or give it back.
//   - No one's words are kept here.
import { v } from 'convex/values';
import { internal } from './_generated/api';
import type { Doc } from './_generated/dataModel';
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { current } from './codeRed';
import { mayRun } from './consent';
import { SKEW_MS, callerByPass, device as deviceById, getSetting, person, refuse, requireLaptop } from './lib';
import { DEFAULT_RULES, refusal, type Rules } from './rules';
import { closeAsk, stateOf, tasksFromRefusal } from './tasks';

export const LEASE_MS = 20_000; // one yes lasts this long; the laptop asks again every few seconds
export const RUN_MS = 2 * 3600_000; // no run goes on for longer than this
export const AT_ONCE = 2; // runs one laptop may have at the same time
export const AN_HOUR = 10; // runs one laptop may start in an hour
export const TASK_AGE_MS = 86_400_000; // a task older than this waits for its person instead
const HOUR_MS = 3600_000;
const LOST_MS = 60_000; // a lease lapsed for this long with no end said: nobody knows how the run ended
const GRACE_MS = 5000; // a result already on its way when its lease lapsed still counts

/** Test boards (TELEPATHY_ALLOW_RESET=1) may shorten a time, to prove things end. */
const testMs = (name: string, real: number) => (process.env.TELEPATHY_ALLOW_RESET === '1' && process.env[name] ? Number(process.env[name]) : real);
/** The lease, and the waits measured against it: all shortened together on a test board. */
const leased = (ms: number) => Math.round((ms * testMs('TELEPATHY_LEASE_MS', LEASE_MS)) / LEASE_MS);

type Run = Doc<'runs'>;
type Task = Doc<'messages'>;
type Why = NonNullable<Run['why']>;
const WHYS: readonly Why[] = ['code-red-off', 'cancelled', 'person', 'lease', 'time', 'helper-stopped', 'not-agreed', 'team-off', 'run-lost', 'other'];

/** A run's id, as laptops make them. A task's `chat` that looks like one is a run, never a chat a person has open. */
export const isRun = (s: string | undefined) => !!s && /^r_[0-9a-f]{24}$/.test(s);
/** Going, as far as the board knows: it counts towards its laptop's limit, and an end can still be said for it. */
const isLive = (r: Run) => r.state === 'running' || r.state === 'stopping';

const byRid = (ctx: QueryCtx, rid: string) => ctx.db.query('runs').withIndex('by_rid', q => q.eq('rid', rid)).unique();
const taskById = (ctx: QueryCtx, mid: string) => ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', mid)).unique();
/** The task is still this run's: nobody cancelled it, ended it or took it since. */
const hasTask = (r: Run, m: Task | null): m is Task => m?.taskHow === 'laptop' && m.taskBy === r.did && m.taskChat === r.rid;

/** Why a run can't go on, or null while it can. A renewal asks, and so does a start sent twice. */
async function whyNot(ctx: QueryCtx, run: Run, now: number): Promise<Why | null> {
  if (run.state !== 'running') return run.why ?? 'other';
  const red = await current(ctx);
  if (!red?.on || red.activation !== run.activation) return 'code-red-off';
  const m = await taskById(ctx, run.mid);
  if (m?.taskState === 'cancelled') return 'cancelled';
  if (!hasTask(run, m) || m.taskState !== 'running') return 'other';
  if (now >= run.leaseUntil) return 'lease';
  if (now >= run.startedAt + RUN_MS) return 'time';
  const no = await mayRun(ctx, { from: m.from, to: m.to });
  // The team's switch or their own: they're told which.
  if (no) return no.why === 'team-off' ? 'team-off' : 'not-agreed';
  return null;
}

/** Whether whoever sent a task may still have it done by itself: on the team, from a laptop that is too, and still
 * allowed by the team's rules and by its person's own list. They're looked at again here because a task can wait for a
 * day. To yourself: no rule or list counts, but a laptop of yours that was cut off can't start anything. */
async function senderMay(ctx: QueryCtx, m: Task, me: Doc<'people'>) {
  const from = await person(ctx, m.from);
  if (!from || from.removed || !from.approved) return false;
  const laptop = await deviceById(ctx, m.fromDevice);
  if (!laptop || laptop.pid !== from.pid || laptop.status !== 'active') return false;
  if (from.pid === me.pid) return true;
  return !refusal(await getSetting<Rules>(ctx, 'rules', DEFAULT_RULES), from, me, 'task') && !tasksFromRefusal(from, me);
}

type No = { ok: false; why: string; state?: string; retry_ms?: number };
type Started = { ok: true; lease_ms: number; run_ms: number; activation: string } | No;

/**
 * A laptop asks to do a task by itself. Yes, and the task is taken and the run made, all in this one write; or no, with
 * why in a fixed word. The same run asking again (its first answer got lost) hears the same yes while it's still going.
 */
export const start = mutation({
  args: { pass: v.string(), id: v.string(), rid: v.string(), at: v.number() },
  handler: async (ctx, a): Promise<Started> => {
    const { person: me, device } = await requireLaptop(ctx, a.pass);
    if (!isRun(a.rid)) throw refuse('bad-request', 'A run needs an id made by its laptop');
    const now = Date.now();
    // One that waited in a laptop that was offline or asleep starts nothing.
    if (Math.abs(now - a.at) > SKEW_MS) throw refuse('stale', 'That was asked more than a minute ago, or this laptop’s clock is off. Nothing started.');
    const no = (why: string, more: { state?: string; retry_ms?: number } = {}): No => ({ ok: false, why, ...more });
    const yes = (activation: string): Started => ({ ok: true, lease_ms: leased(LEASE_MS), run_ms: RUN_MS, activation });

    const red = await current(ctx);
    if (!red?.on) return no('code-red-off');
    const m = await taskById(ctx, a.id);
    if (!m || m.kind !== 'task' || m.to !== me.pid) return no('not-found');
    const state = stateOf(m);

    const before = await byRid(ctx, a.rid);
    if (before) {
      if (before.did !== device.did || before.mid !== m.mid) throw refuse('exists', 'Another run has this id');
      if (await whyNot(ctx, before, now)) return no('ended', { state });
      await ctx.db.patch('runs', before._id, { leaseUntil: now + leased(LEASE_MS), renewedAt: now });
      return yes(before.activation);
    }

    if (state === 'running') return no(m.taskBy === device.did ? 'another-chat' : 'other-laptop', { state });
    if (state !== 'waiting') return no('ended', { state });
    // Switching Code Red on never sets off what was sent before it. `_creationTime` is when the board got the task;
    // taskAt isn't (a task given back gets a new one), and sentAt is the sender's word.
    if (m._creationTime <= red.changedAt) return no('before-code-red');
    if (now - m._creationTime > testMs('TELEPATHY_TASK_AGE_MS', TASK_AGE_MS)) return no('too-old');
    if (!(await senderMay(ctx, m, me))) return no('sender');
    const consent = await mayRun(ctx, { from: m.from, to: m.to });
    if (consent) return no(consent.why);

    // This laptop's own limits, by its own rows. One still stopping counts: its work may still be there.
    let live = 0;
    for (const s of ['running', 'stopping'] as const)
      live += (await ctx.db.query('runs').withIndex('by_did_state', q => q.eq('did', device.did).eq('state', s)).take(AT_ONCE)).length;
    if (live >= AT_ONCE) return no('busy');
    const lately = await ctx.db
      .query('runs')
      .withIndex('by_did_startedAt', q => q.eq('did', device.did).gt('startedAt', now - HOUR_MS))
      .order('desc')
      .take(AN_HOUR);
    if (lately.length >= AN_HOUR) return no('limit', { retry_ms: lately[AN_HOUR - 1].startedAt + HOUR_MS - now });

    await ctx.db.patch('messages', m._id, { taskState: 'running', taskHow: 'laptop', taskAt: now, taskBy: device.did, taskChat: a.rid, taskWhy: undefined });
    const leaseUntil = now + leased(LEASE_MS);
    await ctx.db.insert('runs', {
      rid: a.rid,
      mid: m.mid,
      from: m.from,
      pid: me.pid,
      did: device.did,
      activation: red.activation,
      state: 'running',
      startedAt: now,
      leaseUntil,
      renewedAt: now,
    });
    await ctx.scheduler.runAt(leaseUntil + leased(LOST_MS), internal.runs.check, { rid: a.rid });
    return yes(red.activation);
  },
});

/** A run, asked about by the laptop that started it. Anyone else's, and their person's other laptops', isn't there. */
async function myRun(ctx: MutationCtx, pass: string, rid: string) {
  const { device } = await requireLaptop(ctx, pass);
  const run = await byRid(ctx, rid);
  if (!run || run.did !== device.did) throw refuse('not-found', 'No run of this laptop’s with that id');
  return run;
}

/** The laptop asks to go on, every few seconds: yes for one more lease, or no, and why. After a no, it stays no. */
export const renew = mutation({
  args: { pass: v.string(), rid: v.string() },
  handler: async (ctx, a) => {
    const run = await myRun(ctx, a.pass, a.rid);
    const now = Date.now();
    const why = await whyNot(ctx, run, now);
    if (why) {
      // Kept, so the reason going away again can't bring the run back. A lapsed lease can't be renewed anyway, and a
      // result already on its way still has its few seconds.
      if (run.state === 'running' && why !== 'lease') await ctx.db.patch('runs', run._id, { state: 'stopping', why });
      return { ok: false as const, why };
    }
    await ctx.db.patch('runs', run._id, { leaseUntil: now + leased(LEASE_MS), renewedAt: now });
    return { ok: true as const, lease_ms: leased(LEASE_MS) };
  },
});

/** A run is over with no result sent. Its task ends too, unless it isn't the run's any more (its sender cancelled it, or
 * its person took it). Said again, or later than the board gave up on it, it settles what nobody knew. */
async function endWithout(ctx: MutationCtx, run: Run, gone: boolean, why: Why) {
  const now = Date.now();
  const state = gone ? ('stopped' as const) : ('unknown' as const);
  await ctx.db.patch('runs', run._id, { state, why, endedAt: now });
  const m = await taskById(ctx, run.mid);
  if (hasTask(run, m) && (m.taskState === 'running' || (gone && m.taskState === 'unknown')))
    await ctx.db.patch('messages', m._id, {
      taskState: gone ? 'failed' : 'unknown',
      taskWhy: gone ? 'stopped' : 'run-lost',
      taskAt: now,
      ...(await closeAsk(ctx, m)),
    });
  return state;
}

/**
 * The laptop says a run is over and sent no result. `gone`: it looked, and nothing the run started is left. `why` is one
 * of the fixed words; any other is kept as 'other'. Safe to send twice, and it settles a run the board had given up on.
 */
export const ended = mutation({
  args: { pass: v.string(), rid: v.string(), gone: v.boolean(), why: v.string() },
  handler: async (ctx, a) => {
    const run = await myRun(ctx, a.pass, a.rid);
    if (!isLive(run) && !(run.state === 'unknown' && a.gone)) return { ok: true as const, state: run.state };
    // Why the board told it to stop comes before what the laptop makes of it.
    const why = (run.state === 'stopping' ? run.why : undefined) ?? WHYS.find(w => w === a.why) ?? 'other';
    return { ok: true as const, state: await endWithout(ctx, run, a.gone, why) };
  },
});

/** The laptop got a yes but never started the run: it's as if it had never asked, and the task waits again. */
export const giveBack = mutation({
  args: { pass: v.string(), rid: v.string() },
  handler: async (ctx, a) => {
    const run = await myRun(ctx, a.pass, a.rid);
    if (!isLive(run)) return { ok: false as const, state: run.state };
    const m = await taskById(ctx, run.mid);
    if (hasTask(run, m) && m.taskState === 'running')
      await ctx.db.patch('messages', m._id, { taskState: 'waiting', taskAt: Date.now(), taskBy: undefined, taskChat: undefined, taskHow: undefined, taskWhy: undefined });
    await ctx.db.delete('runs', run._id);
    return { ok: true as const };
  },
});

/**
 * A run's result is about to go to the sender (messages.send, through tasks.endByReply): the run ends with it, in that
 * same write. Refused unless the run is still going under the Code Red that's on and its person still lets tasks run, and
 * then nothing is sent at all. `rid` is null for a run that no longer has the task.
 */
export async function endRun(ctx: MutationCtx, rid: string | null, state: 'done' | 'blocked' | 'failed') {
  const run = rid ? await byRid(ctx, rid) : null;
  const red = await current(ctx);
  const now = Date.now();
  const m = run && (await taskById(ctx, run.mid));
  if (run?.state !== 'running' || !red?.on || red.activation !== run.activation || now > run.leaseUntil + leased(GRACE_MS) || !m || (await mayRun(ctx, m)))
    // Why goes with it, so the card on that laptop says who stopped it.
    throw refuse('stopped', 'Not sent: this run was stopped, and nothing it says goes out after that.', { why: (run && (await whyNot(ctx, run, now))) ?? 'other' });
  await ctx.db.patch('runs', run._id, { state, endedAt: now });
}

/** Code Red is going off (codeRed's flip, before the off is written): every run it let start is told to stop. */
export async function stopRuns(ctx: MutationCtx, activation: string) {
  for (const r of await ctx.db
    .query('runs')
    .withIndex('by_activation_state', q => q.eq('activation', activation).eq('state', 'running'))
    .take(4000)) // far more than a team has; one left out would still be refused by its next renewal, and its result too
    await ctx.db.patch('runs', r._id, { state: 'stopping', why: 'code-red-off' });
}

/** Set when a run starts, and again for as long as its lease is alive: a laptop that went quiet, with no end said a minute
 * after its lease lapsed, leaves nobody knowing how the run ended. The sender hears that, and its person can take it. */
export const check = internalMutation({
  args: { rid: v.string() },
  handler: async (ctx, { rid }): Promise<void> => {
    const run = await byRid(ctx, rid);
    if (!run || !isLive(run)) return;
    const at = run.leaseUntil + leased(LOST_MS);
    if (Date.now() < at) await ctx.scheduler.runAt(at, internal.runs.check, { rid });
    else await endWithout(ctx, run, false, 'run-lost');
  },
});

/** What my laptops ran by themselves, newest first. `here`: on the laptop asking. */
export const list = query({
  args: { pass: v.string(), limit: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const c = await callerByPass(ctx, a.pass);
    if ('error' in c) return { status: c.error, runs: [] };
    const n = Math.min(Math.max(1, Math.floor(a.limit ?? 30)), 100);
    const rows = await ctx.db.query('runs').withIndex('by_pid_startedAt', q => q.eq('pid', c.person.pid)).order('desc').take(n);
    return {
      status: 'ok' as const,
      runs: rows.map(r => ({
        rid: r.rid,
        mid: r.mid,
        from: r.from,
        state: r.state,
        why: r.why ?? null,
        started_at: r.startedAt,
        ended_at: r.endedAt ?? null,
        here: r.did === c.device.did,
      })),
    };
  },
});
