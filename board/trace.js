// A trace on the board, worked out without a page: what the board says about it (traces:one) becomes rows, each with
// its words and its place in time. board/app.js only draws them, and the tests read them as they are.
//
// Rows go in the order things happened: a message, the moment it reached the laptop, what the laptop did about it with
// its steps, the reply. When nothing happens for five minutes or more, the time after it starts a scale of its own, so
// a laptop that was asleep for a night doesn't squeeze eight seconds of work into a dot.
import { TASK_ENDED, taskStands } from '../plugin/hooks/tasks.js';
import { endWords, span, stepWords, timeline, whyWords } from '../convex/spans.js';

export const QUIET_MS = 5 * 60_000; // nothing for this long starts a new stretch of time
export const GOING_MS = 5 * 60_000; // work not heard of for this long isn't called "going" any more
export const FOLD_STEPS = 8; // a longer run shows this many steps, then "Show N more steps"

const count = (n, word) => `${n.toLocaleString('en-GB')} ${word}${n === 1 ? '' : 's'}`;
/** A length of time on the page: seconds under a minute ("0.4 s"), then as the command says it ("3 min 5 s"). */
export const lasted = ms => (ms < 50 ? 'under 0.1 s' : ms < 59_950 ? `${(ms / 1000).toFixed(1)} s` : span(ms));
const MODEL = { opus: 'Claude Opus', sonnet: 'Claude Sonnet', haiku: 'Claude Haiku', fable: 'Claude Fable' };

/**
 * How the reader would name people and laptops. `me`: the reader's id; `name(id)`: a person's name as the page says it
 * elsewhere (an agent with its person); `laptops`: the board's list of the laptops in this trace.
 */
export function namer({ me, name, laptops = {} }) {
  const many = {};
  for (const l of Object.values(laptops)) many[l.person] = (many[l.person] ?? 0) + 1;
  // "Studio Mac’s": an agent's person is named where the agent does something, not in every "whose".
  const whose = id => (id === me ? 'your' : `${name(id).replace(/ \([^()]*\)$/, '')}’s`);
  return {
    who: id => (id === me ? 'You' : name(id)),
    whom: (id, from) => (id !== me ? (id === from ? 'another of their laptops' : name(id)) : id === from ? 'yourself' : 'you'),
    whose,
    laptop: (did, person) => {
      const l = laptops[did];
      if (l?.label) return l.label;
      return `${whose(l?.person ?? person)} laptop${l && many[l.person] > 1 ? ` ${l.n}` : ''}`;
    },
  };
}

const kindOf = m => ({ question: 'question', task: 'task', result: 'answer' })[m.kind] ?? (m.reply_to ? 'reply' : 'note');

/** What the trace is of, for the page's title: "Kabir’s question". */
export const titleOf = (view, say) => {
  const first = view.messages[0];
  const words = `${say.whose(first.from)} ${kindOf(first)}`;
  return words[0].toUpperCase() + words.slice(1);
};

/** What came of what was asked, for the line under the title; a trace of anything else says how long it all took. */
function outcomeOf(view, works, total, live, say) {
  const ask = view.messages[0];
  const task = ask.kind === 'task';
  if (!task && ask.kind !== 'question') return total ? `${lasted(total)} ${live ? 'so far' : 'from start to end'}` : null;
  const last = works.filter(w => w.mid === ask.id && w.work !== 'card').at(-1);
  const going = last?.state === 'going';
  // The board's own word for how a task stands, as the conversation says it: "Stopped before it finished", "Blocked".
  // First of all: a task its person couldn't finish was answered too.
  if (ask.task && ask.task.state !== 'done') return going && !TASK_ENDED.includes(ask.task.state) ? 'Still going' : taskStands(ask.task, say.who(ask.to));
  if (ask.answered_by) {
    const answer = view.messages.find(m => m.id === ask.answered_by);
    return `${task ? 'Done' : 'Answered'}${answer ? ` in ${lasted(answer.at - ask.at)}` : ''}`;
  }
  if (going) return task ? 'Still going' : 'Still answering';
  if (ask.task) return taskStands(ask.task, say.who(ask.to)); // done, with no result sent
  if (last?.bad) return task ? 'Didn’t finish' : 'Didn’t answer';
  return task ? 'No result yet' : 'No answer yet';
}

/** Why there are no steps to show, when no laptop has worked on it (a card left for its person isn't work). */
function nothingWords(view, say) {
  const m = view.messages[0];
  if (m.answered_by || TASK_ENDED.includes(m.task?.state) || view.messages.some(x => x.reply_to === m.id)) return 'No steps to show for this one.';
  if (view.recording === false) return 'Traces are off for the whole team, so there are no steps to show.';
  const laptop = `${say.whose(m.to)} laptop`;
  return m.delivered_at ? `It reached ${laptop}. No steps there yet.` : `It hasn’t reached ${laptop} yet. The steps show here once it does.`;
}

function messageWords(m, parent, say) {
  const whom = say.whom(m.to, m.from);
  if (m.kind === 'question') return `${say.who(m.from)} asked ${whom} a question`;
  if (m.kind === 'task') return `${say.who(m.from)} gave ${whom} a task`;
  if (parent?.kind === 'question') return `${say.who(m.from)} answered ${whom}`;
  if (m.kind === 'result') return `${say.who(m.from)} sent ${whom} the result`;
  return m.reply_to ? `${say.who(m.from)} replied to ${whom}` : `${say.who(m.from)} sent ${whom} a note`;
}

/**
 * Where a piece of work stands: done, going, silent (it never said it ended), unrecorded (answered, with no steps), or
 * taken: a laptop took the question and that's all the board knows. An answer's record only comes once the answer has
 * gone, so a laptop still answering, a draft waiting for its person and a laptop that stopped all look the same here.
 */
function standing(r, heard, answered, now) {
  if (r.end !== 'open') return 'done';
  if (r.unrecorded) return answered ? 'unrecorded' : 'taken';
  return now - heard < GOING_MS ? 'going' : 'silent';
}

function workWords(r, state, say) {
  const on = say.laptop(r.device, r.by);
  const whose = say.whose(r.by);
  // A card is made when the message reaches the laptop, whether or not its person is there to see it.
  if (r.work === 'card') return { title: `Left for ${say.whom(r.by)}`, detail: [`on ${on}`] };
  const doing = r.work === 'answer' ? ['Answered', 'Answering', 'Didn’t answer'] : r.work === 'run' ? ['Did the task', 'Doing the task', 'Didn’t finish the task'] : r.work === 'settle' ? ['Read the answer', 'Reading the answer', 'Didn’t get through the answer'] : ['Worked on it', 'Working on it', 'Didn’t finish'];
  if (state === 'going') return { title: `${doing[1]} on ${on}`, detail: ['Still going'] };
  if (state === 'taken') return { title: `Took the question on ${on}`, detail: [`Nothing more heard yet. It may be waiting for ${whose} OK.`] };
  if (state === 'silent') return { title: `Started on ${on}`, detail: ['Nothing heard since'], since: true };
  if (state === 'unrecorded') return { title: `${doing[0]} on ${on}`, detail: ['No steps recorded'] };
  const detail = [
    r.model ? (MODEL[r.model] ?? 'Claude') : null,
    r.tokensIn != null || r.tokensOut != null ? count((r.tokensIn ?? 0) + (r.tokensOut ?? 0), 'token') : null,
    r.lost ? `${count(r.lost, 'step')} left out` : null,
  ].filter(Boolean);
  if (r.end === 'ok') return { title: `${doing[0]} on ${on}`, detail };
  return { title: `${doing[2]} on ${on}`, warn: whyWords(r.why ?? (r.end === 'timeout' ? 'timeout' : r.end === 'stopped' ? 'stopped' : 'other'), whose), detail };
}

/** How deep each step sits: 0 for a step of the work itself, 1 for one inside another. */
function depths(steps) {
  const d = new Map([[0, -1]]);
  for (const s of steps) d.set(s.n, Math.min(3, (d.get(s.inside) ?? -1) + 1));
  return d;
}

/**
 * The rows of a trace, in stretches of time. `unfolded`: the runs whose steps are all shown; `now`: this moment.
 * Each row has x and w, its place and length as a share (0 to 100) of its stretch; `unmarked`: it has no place in it.
 */
export function layout(view, { now = Date.now(), unfolded = new Set(), say }) {
  const t = timeline(view);
  const byId = new Map(view.messages.map(m => [m.id, m]));
  const things = [];
  const works = [];
  let live = false;
  for (const i of t.items) {
    if (i.type === 'message') {
      const m = i.message;
      // Said once: with nothing else to show, the line under the rows says it (nothingWords).
      const missing = m.delivered_at || t.items.length === 1 ? null : `not yet on ${say.whose(m.to)} laptop`;
      things.push({ rank: 0, at: m.at, end: m.at, rows: [{ type: 'message', key: `m:${m.id}`, id: m.id, thread: m.thread, start: m.at, end: m.at, title: messageWords(m, byId.get(m.reply_to), say), detail: [`from ${say.laptop(m.from_device, m.from)}`, missing].filter(Boolean) }] });
      if (m.delivered_at) {
        // It had reached the laptop by the time the laptop started on it, whatever the two clocks say.
        const began = t.items.filter(x => x.type === 'work' && x.work.mid === m.id).map(x => x.at);
        const reached = Math.max(m.at, Math.min(m.delivered_at, ...began));
        things.push({ rank: 1, at: reached, end: reached, since: m.at, rows: [{ type: 'reached', key: `r:${m.id}`, start: m.at, end: reached, title: `Reached ${say.whose(m.to)} laptop`, detail: [], took: reached - m.at, unmarked: reached - m.at >= QUIET_MS }] });
      }
      continue;
    }
    const r = i.work;
    const heard = Math.max(i.at + (r.ms ?? 0), ...i.steps.map(s => i.at + s.at + (s.ms ?? 0)));
    const state = standing(r, heard, !!byId.get(r.mid)?.answered_by, now);
    const going = state === 'going';
    live ||= going;
    const failed = !['ok', 'open'].includes(r.end);
    works.push({ mid: r.mid, work: r.work, state, bad: failed });
    const end = going ? Math.max(now, heard) : heard;
    const words = workWords(r, state, say);
    if (words.since) words.since = heard;
    const key = `w:${r.run ?? `${r.mid}:${r.device}`}`;
    const point = r.work === 'card' || state === 'unrecorded' || state === 'taken' || (state === 'silent' && end === i.at);
    const rows = [{ type: 'work', key, state, start: i.at, end, ...words, took: point ? null : end - i.at, bad: failed }];
    const fold = i.steps.length > FOLD_STEPS + 2;
    const shown = fold && !unfolded.has(key) ? i.steps.slice(0, FOLD_STEPS) : i.steps;
    const depth = depths(i.steps);
    for (const s of shown) {
      const start = i.at + s.at;
      const undone = s.end === 'open';
      const stop = s.ms !== null ? start + s.ms : undone && going ? Math.max(start, end) : start;
      const bad = endWords(s.end);
      rows.push({
        type: 'step',
        key: `${key}:${s.n}`,
        depth: depth.get(s.n),
        start,
        end: stop,
        title: stepWords(s, say.whose(r.by)),
        detail: undone && going ? ['still going'] : [],
        warn: bad,
        took: s.ms ?? (undone && going ? stop - start : null),
        // Red only inside work that didn’t end well: a read that wasn’t allowed on the way to an answer is no failure.
        bad: !!bad && failed,
        quiet: !!bad && !failed,
      });
    }
    if (fold) {
      const rest = i.steps.slice(FOLD_STEPS);
      const wrong = rest.filter(s => endWords(s.end)).length;
      rows.push({
        type: 'more',
        key: `${key}:more`,
        run: key,
        open: unfolded.has(key),
        title: unfolded.has(key) ? 'Show fewer steps' : `Show ${count(rest.length, 'more step')}${wrong ? `, ${wrong} of them didn’t go well` : ''}`,
      });
    }
    things.push({ rank: 2, at: i.at, end, rows });
  }
  things.sort((a, b) => a.at - b.at || a.rank - b.rank);

  const stretches = [];
  let s = null;
  for (const x of things) {
    if (!s || x.at - s.end >= QUIET_MS) stretches.push((s = { start: x.at, end: x.at, gap: s ? x.at - s.end : null, rows: [] }));
    s.end = Math.max(s.end, x.end);
    s.rows.push(...x.rows);
  }
  for (const st of stretches) {
    st.total = st.end - st.start;
    const share = at => (st.total ? Math.min(100, Math.max(0, ((at - st.start) / st.total) * 100)) : 0);
    for (const r of st.rows) {
      if (r.type === 'more') continue;
      // What took long before this stretch (a laptop that was away) shows as the moment it ended; its row says how long.
      const from = share(r.start);
      Object.assign(r, { x: from, w: Math.max(0, share(r.end) - from), in: Math.max(0, r.start - st.start) });
      if (r.start < st.start) Object.assign(r, { x: share(r.end), w: 0, in: r.end - st.start });
    }
  }
  const first = things[0]?.at ?? 0;
  const total = Math.max(0, ...things.map(x => x.end)) - first;
  return {
    stretches,
    start: first,
    total,
    live,
    outcome: outcomeOf(view, works, total, live, say),
    nothing: works.some(w => w.work !== 'card') ? null : nothingWords(view, say),
    more: !!view.more,
  };
}
