// Traces: one piece of work followed across laptops. A message carries a trace id its sender signed (lib.signedTrace);
// replies stay in it, and so does whatever a laptop sends while it works on a message of that trace. What each laptop
// did about a message is one small record: which steps, how long each took and how it ended.
//
// Structure only. A record is checked here again with the same lists the laptop used (spans.js), and the row is built
// from what comes out of that check, so nothing a laptop sent is stored as it came. Who did it, on which laptop, about
// which message and in which trace come from the pass and the message, never from the record. Same rule as messages for
// reading: the two people in the conversation, and the team's owner.
import { v } from 'convex/values';
import type { Doc } from './_generated/dataModel';
import { mutation, query, type QueryCtx } from './_generated/server';
import { addUp } from './digest';
import { callerByPass, canRead, device, getSetting, isAdmin, log, refuse, requireLaptop, setSetting, threadKey, threadPeople, traceOf } from './lib';
import { checkRecord, isTrace, joinParts } from './spans';

const MAX_RECORD = 20_000; // characters, as it's sent
const HOUR = 3600_000;
const RECORDS_AN_HOUR = 600; // stored rows from one laptop
const MAX_MESSAGES = 100; // of one trace, on a page
const MAX_ROWS = 200; // stored rows, shared out evenly between who did the work and in which conversation
const FORGET = 500; // rows at a time
const MID = /^m_[0-9a-f]{24}$/;

const byMid = (ctx: QueryCtx, mid: string) =>
  ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', mid)).unique();
const threadOf = (m: Doc<'messages'>) => m.thread ?? threadKey(m.from, m.to);

type Me = { pid: string; role: string };
// PERMISSIONS HOOK: the only two checks of who may read what in this file. When convex/consent.ts is here, delete both
// and import { mayRead, ownerSeesRuns } from './consent' in their place; every call below already passes what they take.
// (Recording has no check: the person and whoever they talk with see a run either way. What changes is the owner's view.)
const mayRead = async (_ctx: QueryCtx, me: Me, thread: string): Promise<boolean> => canRead(me, thread);
const ownerSeesRuns = async (_ctx: QueryCtx, _me: Me, _run: { by: string; thread: string }): Promise<boolean> => true;

/**
 * What the caller may see of what laptops did, each answer looked up once:
 *   run(r)      this person's work in this conversation
 *   asOwner(by) what the owner sees of a person beyond what whoever asked them does: that a question was left on a card,
 *               or taken and not answered yet. Asked about no conversation, so one the owner is in doesn't make it a yes.
 */
function runReader(ctx: QueryCtx, me: Me) {
  const known = new Map<string, Promise<boolean>>();
  const once = (key: string, ask: () => Promise<boolean>) => {
    if (!known.has(key)) known.set(key, ask());
    return known.get(key)!;
  };
  return {
    run: (r: { by: string; thread: string }) => once(`${r.by} ${r.thread}`, async () => (await mayRead(ctx, me, r.thread)) && (await ownerSeesRuns(ctx, me, r))),
    asOwner: (by: string) => once(by, async () => me.role === 'owner' && (await ownerSeesRuns(ctx, me, { by, thread: '' }))),
  };
}

/** A person's laptops in the order they joined. The number one goes by ("Kabir’s laptop 2") is its place here, everywhere. */
const laptopsOf = (ctx: QueryCtx, pid: string) =>
  ctx.db.query('devices').withIndex('by_pid', q => q.eq('pid', pid)).filter(q => q.eq(q.field('kind'), 'laptop')).take(100);

// ---------- The team's switch ----------

type Switch = { on: boolean; at: number; by: string };
/** On until the owner turns it off. */
const teamSwitch = (ctx: QueryCtx) => getSetting<Switch | null>(ctx, 'traces', null);

/** Whether this team keeps traces, for every laptop to follow, and when the owner last changed it. */
export const team = query({
  args: { pass: v.string() },
  handler: async (ctx, { pass }) => {
    const c = await callerByPass(ctx, pass);
    if ('error' in c) return { status: c.error ?? 'no-pass', on: true, changed_at: null, by: null };
    const s = await teamSwitch(ctx);
    return { status: 'ok' as const, on: s?.on ?? true, changed_at: s?.at ?? null, by: s?.by ?? null };
  },
});

/** Turns traces off (or on again) for the whole team: the owner only. What was kept before goes when its messages do. */
export const setTeam = mutation({
  args: { pass: v.string(), on: v.boolean() },
  handler: async (ctx, a) => {
    const { person: me } = await requireLaptop(ctx, a.pass);
    if (me.role !== 'owner' || me.agentOf) throw refuse('forbidden', 'Only the team’s owner can turn traces on or off for everyone');
    const was = await teamSwitch(ctx);
    if ((was?.on ?? true) !== a.on) {
      await setSetting(ctx, 'traces', { on: a.on, at: Date.now(), by: me.pid } satisfies Switch);
      await log(ctx, me.pid, 'traces.switched', { on: a.on });
    }
    const s = await teamSwitch(ctx);
    return { on: s?.on ?? true, changed_at: s?.at ?? null, by: s?.by ?? null };
  },
});

/** A laptop's record of what it did about a message in a conversation of its person's. Sent again (a retry, or a piece
 * of work that has ended since), it takes the place of the one before. */
export const record = mutation({
  args: { pass: v.string(), mid: v.string(), record: v.string() },
  handler: async (ctx, a) => {
    const { person: me, device: laptop } = await requireLaptop(ctx, a.pass);
    const m = MID.test(a.mid) ? await byMid(ctx, a.mid) : null;
    // Not theirs and not there look the same.
    if (!m || m.system || (m.from !== me.pid && m.to !== me.pid)) throw refuse('not-found', 'No message of yours with that id');
    let sent: unknown = null;
    if (a.record.length <= MAX_RECORD)
      try {
        sent = JSON.parse(a.record);
      } catch {}
    const r = checkRecord(sent);
    if (!r) throw refuse('bad-request', 'That isn’t a record of work');
    // Off for the team: nothing is kept, whatever a laptop that hasn't heard sends. Not an error, or it would try again.
    if ((await teamSwitch(ctx))?.on === false) return { ok: true, kept: false };
    const now = Date.now();
    const trace = await traceOf(m);
    const others = await ctx.db.query('traceRuns').withIndex('by_trace', q => q.eq('trace', trace).eq('run', r.run)).first();
    if (others && (others.device !== laptop.did || others.mid !== m.mid)) throw refuse('bad-request', 'That isn’t a record of work');
    const was = await ctx.db
      .query('traceRuns')
      .withIndex('by_trace', q => q.eq('trace', trace).eq('run', r.run).eq('part', r.part))
      .unique();
    // One small counter row per laptop, like the one for messages.
    const start = Math.floor(now / HOUR) * HOUR;
    const key = `trace:${laptop.did}`;
    const used = await ctx.db.query('limits').withIndex('by_key', q => q.eq('key', key)).unique();
    const count = used && used.start === start ? used.count : 0;
    if (count >= RECORDS_AN_HOUR)
      throw refuse('limit', `One laptop can keep ${RECORDS_AN_HOUR} records an hour`, { retryAfter: start + HOUR - now });
    if (used) await ctx.db.patch('limits', used._id, { start, count: count + 1 });
    else await ctx.db.insert('limits', { key, start, count: 1 });
    // Work on a message can't have started before the message came.
    const at = Math.max(Math.floor(m._creationTime), now - r.age);
    const row = {
      trace,
      mid: m.mid,
      thread: threadOf(m),
      by: me.pid,
      device: laptop.did,
      run: r.run,
      part: r.part,
      at: was ? Math.min(was.at, at) : at,
      work: r.work,
      ms: r.ms ?? undefined,
      end: r.end,
      why: r.why ?? undefined,
      model: r.model ?? undefined,
      tokensIn: r.tokensIn ?? undefined,
      tokensOut: r.tokensOut ?? undefined,
      steps: JSON.stringify(r.steps),
      lost: r.lost,
    };
    if (was) await ctx.db.replace('traceRuns', was._id, row);
    else await ctx.db.insert('traceRuns', row);
    return { ok: true, kept: true };
  },
});

/** The trace an id names: a trace's own id, or the one a message is in, when the caller may read that message. */
async function find(ctx: QueryCtx, me: Me, id: string) {
  if (isTrace(id)) return { trace: id, asked: null };
  const m = MID.test(id) ? await byMid(ctx, id) : null;
  if (!m || m.system || !(await mayRead(ctx, me, threadOf(m)))) return null;
  return { trace: await traceOf(m), asked: m };
}

/**
 * One trace: its messages (who, what kind, when; never their words) and what each laptop did about them. Asked for by
 * the trace's id or any message in it. The caller gets what's in conversations they may read, and `more` is about those
 * only; a trace with nothing for them looks like one that doesn't exist.
 *
 * Anyone who has a trace's id can send in it, so what others put there never takes the place of what's the caller's: their
 * messages are found by person, and each person's work in each conversation has its own share of the page.
 */
export const one = query({
  args: { pass: v.string(), id: v.string() },
  handler: async (ctx, a) => {
    const none = <S extends string>(status: S) => ({ status, trace: null, messages: [], runs: [], laptops: {}, more: false, recording: true });
    const c = await callerByPass(ctx, a.pass);
    if ('error' in c) return none(c.error ?? 'no-pass');
    const me = c.person;
    const found = await find(ctx, me, a.id);
    if (!found) return none('not-found');
    const { trace, asked } = found;
    // The message asked about and its answer always show. Three past the page's end: with those two among them, one is
    // left that says there's more.
    const first = asked ? [asked.mid, ...(asked.answeredBy ? [asked.answeredBy] : [])] : [];
    const past = MAX_MESSAGES + 3;
    const links =
      me.role === 'owner'
        ? await ctx.db.query('traceLinks').withIndex('by_trace', q => q.eq('trace', trace)).take(2 * past)
        : await ctx.db.query('traceLinks').withIndex('by_person', q => q.eq('trace', trace).eq('person', me.pid)).take(past);
    const filed = [...new Set(links.map(l => l.mid))];
    const mids = new Set([...first, ...filed.slice(0, MAX_MESSAGES)]);
    const readable = async (mid: string) => {
      const m = await byMid(ctx, mid);
      return m && !m.system && (await mayRead(ctx, me, threadOf(m))) ? m : null;
    };
    const messages: Doc<'messages'>[] = [];
    for (const mid of mids) {
      const m = await readable(mid);
      if (m) messages.push(m);
    }
    let more = false;
    for (const mid of filed.slice(MAX_MESSAGES)) more ||= !mids.has(mid) && !!(await readable(mid));
    if (!messages.length) return none('not-found');
    // That a laptop took a question to answer is its person's to know (and the owner's) until there is an answer: they may
    // have it wait for their OK, and decide against it.
    const sees = runReader(ctx, me);
    const toldTook = new Set<string>();
    for (const m of messages)
      if (m.claimedBy && (m.to === me.pid || (m.answeredBy ? await sees.run({ by: m.to, thread: threadOf(m) }) : await sees.asOwner(m.to)))) toldTook.add(m.mid);
    const took = (m: Doc<'messages'>) => (toldTook.has(m.mid) ? { by: m.claimedBy!, at: m.claimedAt ?? m._creationTime } : null);
    messages.sort((x, y) => x._creationTime - y._creationTime);
    // Who did work, and in which conversation. A card says its person's agent didn't take the question: like `took`, that's
    // theirs to know, and the owner's.
    const lanes = [...new Set(messages.map(threadOf))].flatMap(thread => (threadPeople(thread) ?? []).map(by => ({ thread, by })));
    const share = Math.max(1, Math.floor(MAX_ROWS / lanes.length));
    const rows: Doc<'traceRuns'>[] = [];
    for (const { thread, by } of lanes) {
      if (!(await sees.run({ by, thread }))) continue;
      const theirs = ctx.db.query('traceRuns');
      const got =
        by === me.pid || (await sees.asOwner(by))
          ? await theirs.withIndex('by_person', q => q.eq('trace', trace).eq('by', by).eq('thread', thread)).take(share + 1)
          : [
              ...(await theirs.withIndex('by_person', q => q.eq('trace', trace).eq('by', by).eq('thread', thread).lt('work', 'card')).take(share + 1)),
              ...(await ctx.db.query('traceRuns').withIndex('by_person', q => q.eq('trace', trace).eq('by', by).eq('thread', thread).gt('work', 'card')).take(share + 1)),
            ];
      rows.push(...got.slice(0, share));
      more ||= got.length > share;
    }
    const runs = joinParts(rows);

    // Whose laptop each one is, and which of theirs (1, 2 ... in the order they joined). Its name was
    // typed by its person: only they, and the team's owner and admins, see it (as in `telepathy devices`).
    const seen: [string, number][] = [
      ...messages.map(m => [m.fromDevice, m._creationTime] as [string, number]),
      ...messages.map(took).filter(t => t !== null).map(t => [t.by, t.at] as [string, number]),
      ...runs.map(r => [r.device, r.at] as [string, number]),
    ];
    const laptops: Record<string, { person: string; n: number; label?: string }> = {};
    const joined = new Map<string, string[]>();
    for (const [did] of seen.sort((x, y) => x[1] - y[1])) {
      if (laptops[did]) continue;
      const d = await device(ctx, did);
      if (!d) continue;
      if (!joined.has(d.pid)) joined.set(d.pid, (await laptopsOf(ctx, d.pid)).map(x => x.did));
      laptops[did] = { person: d.pid, n: joined.get(d.pid)!.indexOf(did) + 1, ...(d.pid === me.pid || isAdmin(me) ? { label: d.label } : {}) };
    }
    return {
      status: 'ok' as const,
      trace,
      messages: messages.map(m => ({
        id: m.mid,
        thread: threadOf(m),
        kind: m.kind,
        from: m.from,
        to: m.to,
        from_device: m.fromDevice,
        reply_to: m.replyTo ?? null,
        at: Math.floor(m._creationTime),
        delivered_at: m.deliveredAt ?? null,
        claimed_by: took(m)?.by ?? null,
        claimed_at: took(m)?.at ?? null,
        answered_by: m.answeredBy ?? null,
      })),
      runs: runs.map(r => ({
        mid: r.mid,
        thread: r.thread,
        by: r.by,
        device: r.device,
        run: r.run,
        at: r.at,
        work: r.work,
        ms: r.ms ?? null,
        end: r.end,
        why: r.why ?? null,
        model: r.model ?? null,
        tokensIn: r.tokensIn ?? null,
        tokensOut: r.tokensOut ?? null,
        steps: r.steps as (string | number)[][],
        lost: r.lost,
      })),
      laptops,
      more,
      recording: (await teamSwitch(ctx))?.on ?? true,
    };
  },
});

/** Whose laptops worked in a trace, and in which conversations: each found by its own step through the index, however much
 * any of them did. */
async function* workIn(ctx: QueryCtx, trace: string) {
  const next = (after?: { by: string; thread: string }) => {
    const rows = ctx.db.query('traceRuns');
    return after === undefined
      ? rows.withIndex('by_person', q => q.eq('trace', trace)).first()
      : rows.withIndex('by_person', q => q.eq('trace', trace).eq('by', after.by).gt('thread', after.thread)).first();
  };
  for (let at = await next(); at; ) {
    const { by, thread } = at;
    yield { by, thread };
    at = (await next({ by, thread })) ?? (await ctx.db.query('traceRuns').withIndex('by_person', q => q.eq('trace', trace).gt('by', by)).first());
  }
}

/** Takes what my laptops recorded in a trace off the board; for the owner, what anyone's did. The messages stay. `more`: a
 * very long one, ask again for the rest. */
export const forget = mutation({
  args: { pass: v.string(), id: v.string() },
  handler: async (ctx, a) => {
    const { person: me } = await requireLaptop(ctx, a.pass);
    const found = await find(ctx, me, a.id);
    if (!found) throw refuse('not-found', 'No trace of yours with that id');
    const sees = runReader(ctx, me);
    let deleted = 0;
    for await (const { by, thread } of workIn(ctx, found.trace)) {
      if (by !== me.pid && !((await sees.asOwner(by)) && (await sees.run({ by, thread })))) continue;
      const rows = await ctx.db.query('traceRuns').withIndex('by_person', q => q.eq('trace', found.trace).eq('by', by).eq('thread', thread)).take(FORGET - deleted);
      for (const r of rows) await ctx.db.delete('traceRuns', r._id);
      deleted += rows.length;
      if (deleted === FORGET) break;
    }
    if (deleted) await log(ctx, me.pid, 'trace.forgotten', { trace: found.trace, deleted });
    return { ok: true, deleted, more: deleted === FORGET };
  },
});

// ---------- The owner's day ----------

const MAX_DAY = 26 * HOUR; // the day the clocks go back is 25 hours long
const MAX_DAY_ROWS = 1600; // a row is 8 KB at most, so 13 MB: inside what one query may read (16 MB)

/**
 * The newest records between two moments that the owner may see. Each person's are read apart, with an equal share first
 * and what's left going to whoever has more, so one busy agent's, or someone's the owner doesn't see, never take the
 * place of another's. `more`: someone they do see has older ones.
 */
async function dayRows(ctx: QueryCtx, me: Me, from: number, to: number) {
  const sees = runReader(ctx, me);
  const rows: Doc<'traceRuns'>[] = [];
  let left: { by: string; before: number; next?: Doc<'traceRuns'> }[] = (await ctx.db.query('people').take(1000)).map(p => ({ by: p.pid, before: to }));
  for (let round = 0; round < 2 && left.length; round++) {
    const share = Math.max(1, Math.floor(MAX_DAY_ROWS / 2 / left.length));
    const unfinished: typeof left = [];
    for (const { by, before } of left) {
      const got = await ctx.db
        .query('traceRuns')
        .withIndex('by_who', q => q.eq('by', by).gte('_creationTime', from).lt('_creationTime', before))
        .order('desc')
        .take(share + 1);
      for (const r of got.slice(0, share)) if (await sees.run(r)) rows.push(r);
      if (got.length > share) unfinished.push({ by, before: got[share - 1]._creationTime, next: got[share] });
    }
    left = unfinished;
  }
  let more = false;
  for (const { next } of left) more ||= !!next && (await sees.run(next));
  return { rows, more };
}

/**
 * What the team's laptops did between two moments, added up (digest.js), for the owner. A record counts on the day the
 * board got it: one from a laptop that was offline isn't missed. `laptops` says whose each is and which of theirs, in
 * the order they joined; the name someone typed for a laptop isn't here.
 */
export const day = query({
  // `fresh`: anything that changes, so the board answers and not the asking client's memory.
  args: { pass: v.string(), from: v.number(), to: v.number(), fresh: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const c = await callerByPass(ctx, a.pass);
    if ('error' in c) return { status: c.error ?? ('no-pass' as const) };
    const me = c.person;
    if (me.role !== 'owner' || me.agentOf) return { status: 'forbidden' as const };
    if (!(a.from < a.to && a.to - a.from <= MAX_DAY)) return { status: 'bad-request' as const };
    const { rows, more } = await dayRows(ctx, me, a.from, a.to);
    // A run's id is its laptop's own to choose: two laptops' never count as one.
    const sum = addUp(joinParts(rows.map(r => ({ ...r, run: `${r.device} ${r.run}` }))));
    const laptops: Record<string, { person: string; n: number; of: number }> = {};
    const named = new Map([...sum.failures, ...sum.slowest].map(x => [x.device, x.by]));
    for (const pid of new Set(named.values())) {
      const all = await laptopsOf(ctx, pid);
      const of = all.filter(d => d.status === 'active' || named.has(d.did)).length;
      all.forEach((d, i) => named.has(d.did) && (laptops[d.did] = { person: pid, n: i + 1, of }));
    }
    return { status: 'ok' as const, from: a.from, to: a.to, ...sum, laptops, more };
  },
});

/** One card a day for the owner, on whichever of their laptops asks first: true for that one. `day` is the date it's about. */
export const takeDay = mutation({
  args: { pass: v.string(), day: v.string() },
  handler: async (ctx, a) => {
    const { person: me } = await requireLaptop(ctx, a.pass);
    if (me.role !== 'owner' || me.agentOf) throw refuse('forbidden', 'Only the team’s owner gets this');
    const at = /^\d{4}-\d{2}-\d{2}$/.test(a.day) ? Date.parse(`${a.day}T00:00:00Z`) : NaN;
    // A laptop whose clock is far ahead can't use up the days to come.
    if (!(at < Date.now() + 14 * HOUR)) throw refuse('bad-request', 'Not a day that has been');
    if ((await getSetting<string>(ctx, 'trace_day', '')) >= a.day) return { mine: false };
    await setSetting(ctx, 'trace_day', a.day);
    return { mine: true };
  },
});
