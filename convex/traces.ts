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
import { callerByPass, canRead, device, isAdmin, log, refuse, requireLaptop, threadKey, threadPeople, traceOf } from './lib';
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
    return { ok: true };
  },
});

/** The trace an id names: a trace's own id, or the one a message is in, when the caller may read that message. */
async function find(ctx: QueryCtx, me: { pid: string; role: string }, id: string) {
  if (isTrace(id)) return { trace: id, asked: null };
  const m = MID.test(id) ? await byMid(ctx, id) : null;
  if (!m || m.system || !canRead(me, threadOf(m))) return null;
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
    const none = <S extends string>(status: S) => ({ status, trace: null, messages: [], runs: [], laptops: {}, more: false });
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
      return m && !m.system && canRead(me, threadOf(m)) ? m : null;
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
    const took = (m: Doc<'messages'>) => (m.claimedBy && (m.answeredBy || m.to === me.pid || me.role === 'owner') ? { by: m.claimedBy, at: m.claimedAt ?? m._creationTime } : null);
    messages.sort((x, y) => x._creationTime - y._creationTime);
    // Who did work, and in which conversation. A card says its person's agent didn't take the question: like `took`, that's
    // theirs to know, and the owner's.
    const lanes = [...new Set(messages.map(threadOf))].flatMap(thread => (threadPeople(thread) ?? []).map(by => ({ thread, by })));
    const share = Math.max(1, Math.floor(MAX_ROWS / lanes.length));
    const rows: Doc<'traceRuns'>[] = [];
    for (const { thread, by } of lanes) {
      const theirs = ctx.db.query('traceRuns');
      const got =
        by === me.pid || me.role === 'owner'
          ? await theirs.withIndex('by_person', q => q.eq('trace', trace).eq('by', by).eq('thread', thread)).take(share + 1)
          : [
              ...(await theirs.withIndex('by_person', q => q.eq('trace', trace).eq('by', by).eq('thread', thread).lt('work', 'card')).take(share + 1)),
              ...(await ctx.db.query('traceRuns').withIndex('by_person', q => q.eq('trace', trace).eq('by', by).eq('thread', thread).gt('work', 'card')).take(share + 1)),
            ];
      rows.push(...got.slice(0, share));
      more ||= got.length > share;
    }
    const runs = joinParts(rows);

    // Whose laptop each one is, and which of theirs in this trace (1, 2 ... in the order they came in). Its name was
    // typed by its person: only they, and the team's owner and admins, see it (as in `telepathy devices`).
    const seen: [string, number][] = [
      ...messages.map(m => [m.fromDevice, m._creationTime] as [string, number]),
      ...messages.map(took).filter(t => t !== null).map(t => [t.by, t.at] as [string, number]),
      ...runs.map(r => [r.device, r.at] as [string, number]),
    ];
    const laptops: Record<string, { person: string; n: number; label?: string }> = {};
    const count: Record<string, number> = {};
    for (const [did] of seen.sort((x, y) => x[1] - y[1])) {
      if (laptops[did]) continue;
      const d = await device(ctx, did);
      if (!d) continue;
      count[d.pid] = (count[d.pid] ?? 0) + 1;
      laptops[did] = { person: d.pid, n: count[d.pid], ...(d.pid === me.pid || isAdmin(me) ? { label: d.label } : {}) };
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
    };
  },
});

/** Takes what my laptops recorded in a trace off the board; for the owner, what anyone's did. The messages stay. `more`: a
 * very long one, ask again for the rest. */
export const forget = mutation({
  args: { pass: v.string(), id: v.string() },
  handler: async (ctx, a) => {
    const { person: me } = await requireLaptop(ctx, a.pass);
    const found = await find(ctx, me, a.id);
    if (!found) throw refuse('not-found', 'No trace of yours with that id');
    const rows =
      me.role === 'owner'
        ? await ctx.db.query('traceRuns').withIndex('by_trace', q => q.eq('trace', found.trace)).take(FORGET)
        : await ctx.db.query('traceRuns').withIndex('by_person', q => q.eq('trace', found.trace).eq('by', me.pid)).take(FORGET);
    for (const r of rows) await ctx.db.delete('traceRuns', r._id);
    const deleted = rows.length;
    if (deleted) await log(ctx, me.pid, 'trace.forgotten', { trace: found.trace, deleted });
    return { ok: true, deleted, more: deleted === FORGET };
  },
});
