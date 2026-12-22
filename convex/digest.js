// A day of the team's traces, added up: what didn't finish, the slowest steps, the steps that failed on the way, and how
// long a typical answer took. Made on the board from the records (convex/traces.ts `day`), compared and put into words on
// the owner's laptop (src/trace-day.js). Plain JavaScript with no imports, like spans.js, so both run this same file.
//
// Structure only, like the records it reads: numbers, ids, and words from the lists in spans.js.

const MOST_FAILED = 20; // different ways work didn't finish, most often first
const MOST_SLOW = 5;
const MOST_STEPS = 5;
const ENOUGH = 3; // fewer pieces of work than this say nothing about what's typical

const middle = ns => {
  const s = [...ns].sort((a, b) => a - b);
  return s.length ? Math.round((s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2) : null;
};
/** Why a piece of work didn't finish, as one word: its own reason, or how it ended. */
const reason = r => r.why ?? (r.end === 'timeout' || r.end === 'stopped' ? r.end : 'other');
/** The same thing going wrong: this laptop, this kind of work, this reason. */
export const failureKey = f => `${f.device}|${f.work}|${f.why}`;
const mostFirst = (a, b) => b.n - a.n || b.at - a.at;

/**
 * `runs`: pieces of work, put together (spans.js joinParts). A card left for its person isn't work a laptop did, and
 * work nobody has heard end yet isn't counted as done or as failed. How long someone took to press Send isn't the
 * agent's time, so it's in neither the slowest steps nor what's typical.
 */
export function addUp(runs) {
  const work = runs.filter(r => r.work !== 'card');
  const ended = work.filter(r => r.end !== 'open');
  const bad = ended.filter(r => r.end !== 'ok');
  const done = kind => ended.filter(r => r.end === 'ok' && (kind === 'other' ? !['answer', 'run'].includes(r.work) : r.work === kind));
  const waited = r => r.steps.reduce((ms, s) => ms + (s[2] === 'approve' && s[5] > 0 ? s[5] : 0), 0);
  const typical = kind => {
    const took = done(kind).filter(r => r.ms != null).map(r => Math.max(0, r.ms - waited(r)));
    return took.length >= ENOUGH ? middle(took) : null;
  };

  const failed = new Map();
  for (const r of bad) {
    const f = { device: r.device, by: r.by, work: r.work, why: reason(r) };
    const had = failed.get(failureKey(f));
    if (!had) failed.set(failureKey(f), { ...f, n: 1, at: r.at, trace: r.trace });
    else Object.assign(had, { n: had.n + 1 }, r.at > had.at ? { at: r.at, trace: r.trace } : {});
  }

  // The slowest time of each kind of step on each laptop, so one long run, or one slow laptop, doesn't fill the list.
  const slow = new Map();
  for (const r of work)
    for (const [, , step, tool, , ms, end] of r.steps) {
      const key = `${step} ${tool} ${r.device}`;
      if (step !== 'approve' && ms >= 0 && ms > (slow.get(key)?.ms ?? -1)) slow.set(key, { step, tool: tool || null, ms, end, device: r.device, by: r.by, work: r.work, trace: r.trace });
    }

  const steps = new Map();
  for (const r of work)
    for (const [, , step, tool, , , end] of r.steps) {
      if (end === 'ok' || end === 'open') continue;
      const key = `${step}|${tool}|${end}`;
      const had = steps.get(key) ?? { step, tool: tool || null, end, n: 0 };
      had.n++;
      steps.set(key, had);
    }

  return {
    answered: done('answer').length,
    ran: done('run').length,
    other: done('other').length,
    going: work.length - ended.length,
    failed: bad.length,
    failures: [...failed.values()].sort(mostFirst).slice(0, MOST_FAILED),
    slowest: [...slow.values()].sort((a, b) => b.ms - a.ms).slice(0, MOST_SLOW),
    steps_failed: [...steps.values()].sort((a, b) => b.n - a.n).slice(0, MOST_STEPS),
    typical_answer_ms: typical('answer'),
    typical_run_ms: typical('run'),
    tokens: work.reduce((n, r) => n + (r.tokensIn ?? 0) + (r.tokensOut ?? 0), 0),
  };
}

/** Whether laptops did anything that day. */
export const anyWork = d => d.answered + d.ran + d.other + d.failed + d.going > 0;

/**
 * What changed from one day to the next: which failures are new and which have gone, by what went wrong and where (how
 * many there were says more about how much was asked), and a typical time that's clearly longer or shorter. Null when
 * there was nothing the day before to compare with.
 */
export function changes(day, before) {
  if (!anyWork(before)) return null;
  const had = new Set(before.failures.map(failureKey));
  const has = new Set(day.failures.map(failureKey));
  const time = (work, ms, was) => (ms != null && was != null && Math.abs(ms - was) >= 2000 && Math.max(ms, was) >= Math.min(ms, was) * 1.5 ? [{ work, ms, was }] : []);
  return {
    new: day.failures.filter(f => !had.has(failureKey(f))),
    gone: before.failures.filter(f => !has.has(failureKey(f))),
    times: [...time('answer', day.typical_answer_ms, before.typical_answer_ms), ...time('run', day.typical_run_ms, before.typical_run_ms)],
  };
}
