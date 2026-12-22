// The owner's day of traces, in words: `telepathy trace today` (or yesterday), and the one card a day the owner gets in
// Claude Code (src/line.js). The board adds a day up (convex/digest.js); the day is the one on this laptop's clock, and the
// day before comes along so what's new stands out. Like every trace: who, which laptop, which step, how long, how it
// ended, and never a word anyone wrote.
import { addUp, anyWork, changes } from '../convex/digest.js';
import { endWords, span, stepWords, whyWords } from '../convex/spans.js';
import { cleanName } from '../plugin/hooks/core.js';

export const CARD_FROM_HOUR = 8; // yesterday's card waits for the morning, so working late doesn't bring it at midnight

const at = (d, days, clock = false) =>
  new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, ...(clock ? [d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()] : [])).getTime();
const two = n => String(n).padStart(2, '0');

/**
 * The two stretches of time to add up. Today: since midnight, next to yesterday up to the same time, so a morning isn't
 * held against a whole day. Yesterday: all of it, next to all of the day before.
 */
export function dayTimes(word, now = Date.now()) {
  const d = new Date(now);
  const first = new Date(at(d, word === 'today' ? 0 : -1));
  const date = `${first.getFullYear()}-${two(first.getMonth() + 1)}-${two(first.getDate())}`;
  return word === 'today'
    ? { word, date, from: at(d, 0), to: now, before: { from: at(d, -1), to: at(d, -1, true) } }
    : { word, date, from: at(d, -1), to: at(d, 0), before: { from: at(d, -2), to: at(d, -1) } };
}

/** The day and the one before it, from the board: { ...times, day, was }. Throws what the board said when it won't. */
export async function readDay(ask, word, now = Date.now()) {
  const t = dayTimes(word, now);
  // At the stroke of midnight there's nothing to add up yet.
  const add = async (from, to) => (from < to ? await ask(from, to) : { ...addUp([]), laptops: {}, more: false });
  const [day, was] = await Promise.all([add(t.from, t.to), add(t.before.from, t.before.to)]);
  return { ...t, day, was };
}

const many = (n, one, more = `${one}s`) => `${Number(n).toLocaleString('en-GB')} ${n === 1 ? one : more}`;
const list = xs => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
const times = n => (n === 2 ? 'twice' : `${n} times`);
const lower = s => s[0].toLowerCase() + s.slice(1);

/** Names for a day: `name(id)` for people, a laptop by whose it is ("Kabir’s laptop 2" when they have more than one). */
function sayer({ day, was }, { me = null, name }) {
  const whose = id => (id === me ? 'your' : `${cleanName(name(id))}’s`);
  return {
    whose,
    laptop: x => {
      const l = day.laptops[x.device] ?? was.laptops[x.device];
      return `${whose(x.by)} laptop${l && l.of > 1 ? ` ${l.n}` : ''}`;
    },
  };
}
const DIDNT = { answer: 'an answer', run: 'a task', other: 'other work' };

/** One way work didn't finish: what went wrong, on whose laptop, and how often. `inside` a sentence it starts small,
 * except a name. */
const failWords = (f, say, inside = false) => {
  const whose = say.whose(f.by);
  const laptop = say.laptop(f);
  const why = whyWords(f.why, whose);
  const words = f.why === 'no-login' ? why : f.why === 'helper-stopped' ? why.replace('that laptop', laptop) : `${why} on ${laptop}`;
  const named = (f.why === 'no-login' && whose !== 'your') || /^(Claude|Telepathy)\b/.test(why);
  return `${inside && !named ? lower(words) : words}${f.n > 1 ? `, ${times(f.n)}` : ''}`;
};
const stepLine = (s, say) => `${stepWords(s, say.whose(s.by))}, on ${say.laptop(s)}`;
const doneWords = d => list([...(d.answered ? [`${many(d.answered, 'question')} answered`] : []), ...(d.ran ? [`${many(d.ran, 'task')} done`] : []), ...(d.other ? [`${many(d.other, 'other piece', 'other pieces')} of work done`] : [])]);
const timeWords = t => `A typical ${t.work === 'answer' ? 'answer' : 'task'} took ${span(t.ms)}, ${t.ms > t.was ? 'up' : 'down'} from ${span(t.was)}.`;

/** The day as an agent reads it: the board's numbers, with names, and fixed words for each step and reason. */
export function dayFacts(r, name) {
  const say = sayer(r, { name });
  const c = changes(r.day, r.was);
  const fail = f => ({ words: failWords({ ...f, n: 1 }, say), work: f.work, why: f.why, by: f.by, by_name: cleanName(name(f.by)), laptop: say.laptop(f), times: f.n, last_trace: f.trace });
  const { day } = r;
  return {
    day: r.date,
    since: r.from,
    until: r.to,
    answered: day.answered,
    tasks_done: day.ran,
    other_done: day.other,
    still_going: day.going,
    didnt_finish: day.failed,
    failures: day.failures.map(fail),
    slowest_steps: day.slowest.map(s => ({ words: stepWords(s, say.whose(s.by)), ms: s.ms, laptop: say.laptop(s), by: s.by, by_name: cleanName(name(s.by)), trace: s.trace })),
    steps_that_failed: day.steps_failed.map(s => ({ words: stepWords(s), end: s.end, end_words: endWords(s.end), times: s.n })),
    typical_answer_ms: day.typical_answer_ms,
    typical_task_ms: day.typical_run_ms,
    tokens: day.tokens,
    since_the_day_before: c && {
      new_failures: c.new.map(fail),
      gone_failures: c.gone.map(fail),
      times: c.times.map(t => ({ work: t.work === 'run' ? 'task' : t.work, ms: t.ms, was_ms: t.was })),
      answered: r.was.answered,
      tasks_done: r.was.ran,
      didnt_finish: r.was.failed,
    },
    more: !!day.more,
  };
}

const PLAIN = { dim: t => t, bold: t => t, amber: t => t };
const dateWords = ms => new Date(ms).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });

/** The day as a person reads it in a terminal. */
export function dayText(r, { name, me = null, ui = PLAIN } = {}) {
  const say = sayer(r, { me, name });
  const { day, was } = r;
  const today = r.word === 'today';
  const out = [ui.bold(`${today ? 'Today' : 'Yesterday'}, ${dateWords(r.from)}`)];
  if (!anyWork(day)) {
    out.push(`Nobody’s agent did any work ${today ? 'yet today' : 'that day'}, or their traces are off.`);
    return out.join('\n');
  }
  const done = doneWords(day);
  out.push(`${done ? `${done}. ` : ''}${day.failed ? `${day.failed} didn’t finish.` : 'Nothing failed.'}${day.going ? ` ${day.going} still going${today ? '' : ' at midnight'}.` : ''}`);
  const part = (title, rows) => rows.length && out.push('', ui.bold(title), ...rows);
  part('What didn’t finish', day.failures.flatMap(f => [ui.amber(`  ${DIDNT[f.work] ? `${cap(DIDNT[f.work])}: ` : ''}${failWords(f, say, true)}`), ui.dim(`    telepathy trace ${f.trace}`)]));
  part('Slowest steps', day.slowest.flatMap(s => [`  ${span(s.ms).padStart(9)}  ${stepLine(s, say)}`, ui.dim(`             telepathy trace ${s.trace}`)]));
  part('Steps that failed on the way', day.steps_failed.map(s => `  ${stepWords(s)}: ${endWords(s.end)}${s.n > 1 ? `, ${times(s.n)}` : ''}`));
  const c = changes(day, was);
  const by = today ? 'yesterday by this time' : 'the day before';
  part(
    `Compared with ${by}`,
    c === null
      ? [`  Nothing to compare with: no work ${by}.`]
      : [
          `  ${doneWords(was) || 'Nothing done'} then, and ${was.failed ? `${was.failed} didn’t finish` : 'nothing failed'}.`,
          ...c.new.map(f => ui.amber(`  New: ${failWords({ ...f, n: 1 }, say, true)}`)),
          ...c.gone.map(f => `  Gone: ${failWords({ ...f, n: 1 }, say, true)}`),
          ...c.times.map(t => `  ${timeWords(t)}`),
        ],
  );
  if (day.more) out.push('', ui.dim('A very busy day: only its latest 2,000 records are counted.'));
  return out.join('\n');
}
const cap = s => s[0].toUpperCase() + s.slice(1);

/** The owner's card about yesterday, a few short sentences: what didn't finish first, then what's slow. */
export function dayCard(r, { name, me = null }) {
  const say = sayer(r, { me, name });
  const { day, was } = r;
  const c = changes(day, was);
  const did = list([
    ...(day.answered ? [`answered ${many(day.answered, 'question')}`] : []),
    ...(day.ran ? [`did ${many(day.ran, 'task')}`] : []),
    ...(day.other ? [`did ${many(day.other, 'other piece', 'other pieces')} of work`] : []),
  ]);
  const slow = day.slowest[0];
  const more = day.failures.length - 2;
  return [
    did ? `Yesterday your team’s agents ${did}.` : `Yesterday your team’s agents finished nothing.`,
    day.failed ? `${day.failed} didn’t finish.` : did ? 'Nothing failed.' : `${day.going} still going at midnight.`,
    ...day.failures.slice(0, 2).map(f => (c?.new.includes(f) ? `New: ${failWords(f, say, true)}.` : `${failWords(f, say)}.`)),
    ...(more > 0 ? [`And ${many(more, 'other problem')}.`] : []),
    ...(c?.times ?? []).filter(t => t.ms > t.was).map(timeWords),
    ...(slow ? [`Slowest step: ${lower(stepWords(slow, say.whose(slow.by)))}, ${span(slow.ms)}, on ${say.laptop(slow)}.`] : []),
    'To see it all, ask your Claude, or run: telepathy trace yesterday',
  ].join(' ');
}
