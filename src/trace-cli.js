// `telepathy trace`: one piece of work followed from the ask to the answer, across laptops, in a terminal or for an agent
// (--json). Who, which laptop, which step, how long, how it ended: a trace holds no words (convex/spans.js), so none are
// printed. Names go through cleanName like everywhere else; what someone typed as their laptop's name is never printed
// ("Kabir’s laptop"), because an agent may be reading.
import { cleanName } from '../plugin/hooks/core.js';
import { taskStands } from '../plugin/hooks/tasks.js';
import { endWords, isTrace, span, stepWords, timeline, whyWords } from '../convex/spans.js';
import { TRACE_NOTICE, heardTeam, markTold, setTrace, traceState } from './trace.js';
import { dayFacts, dayText, readDay } from './trace-day.js';

const MID = /^m_[0-9a-f]{24}$/;
export const isTraceRef = id => MID.test(id ?? '') || isTrace(id);
const MAX_ROWS = 60; // steps printed under one piece of work; --json has them all

/** The line people are told before anything is recorded, once: null when they've been told, or switched traces off. Only
 * for a caller that prints it where the person reads (a terminal they're watching, never an agent's output): asking for
 * it counts as told. Everyone else sees it on a card in Claude Code (src/line.js). */
export function traceNotice(home) {
  const s = traceState(home);
  if (!s.on || !s.team || s.told) return null;
  markTold(home);
  return TRACE_NOTICE;
}

/** Asks the board whether the team keeps traces at all, before anyone is told that they do. No answer in a few seconds
 * changes nothing. */
export async function askTeam(c, home, ms = 4000) {
  let timer;
  try {
    const s = await Promise.race([c.traceTeam(), new Promise(r => (timer = setTimeout(r, ms)))]);
    if (s) heardTeam(home, s.on !== false);
  } catch {
  } finally {
    clearTimeout(timer);
  }
}

// The same event reads the same here and on the board page (board/trace.js, which isn't part of the installed command, so
// the words are written in both; test/trace-cli.test.js holds them together).
const GOING_MS = 5 * 60_000; // work not heard of for this long isn't called "going" any more
const MODEL = { opus: 'Claude Opus', sonnet: 'Claude Sonnet', haiku: 'Claude Haiku', fable: 'Claude Fable' };
const DOING = { answer: ['Answered', 'Answering', 'Didn’t answer'], run: ['Did the task', 'Doing the task', 'Didn’t finish the task'], settle: ['Read the answer', 'Reading the answer', 'Didn’t get through the answer'] };
const num = n => Number(n).toLocaleString('en-GB');

/** How people and laptops are named: `me` (the reader) as you, everyone else by `name(id)`, a laptop always by whose it
 * is ("Kabir’s laptop", and "Kabir’s laptop 2" when two of theirs are in the trace). */
export function sayer(view, { me = null, name }) {
  const many = {};
  for (const l of Object.values(view.laptops ?? {})) many[l.person] = (many[l.person] ?? 0) + 1;
  const whose = id => (id === me ? 'your' : `${name(id).replace(/ \([^()]*\)$/, '')}’s`); // "Alfred’s laptop", as on the board page
  return {
    who: id => (id === me ? 'You' : name(id)),
    whom: (id, from) => (id !== me ? (id === from ? 'another of their laptops' : name(id)) : id === from ? 'yourself' : 'you'),
    whose,
    laptop: (did, person) => {
      const l = view.laptops?.[did];
      return `${whose(l?.person ?? person)} laptop${l && many[l.person] > 1 ? ` ${l.n}` : ''}`;
    },
  };
}

/** What a message was, in words: who sent what to whom. */
function messageWords(m, parent, say) {
  const whom = say.whom(m.to, m.from);
  if (m.kind === 'question') return `${say.who(m.from)} asked ${whom} a question`;
  if (m.kind === 'task') return `${say.who(m.from)} gave ${whom} a task`;
  if (parent?.kind === 'question') return `${say.who(m.from)} answered ${whom}`;
  if (m.kind === 'result') return `${say.who(m.from)} sent ${whom} the result`;
  return m.reply_to ? `${say.who(m.from)} replied to ${whom}` : `${say.who(m.from)} sent ${whom} a note`;
}

/**
 * What a laptop did, in words: a title, the facts under it, and what went wrong. A laptop that took a question and sent
 * no record since is a gap and said as one, never as a failure: an answer waiting for its person's OK looks the same.
 */
function workWords(w, { heard, answered, now }, say) {
  const on = say.laptop(w.device, w.by);
  const whose = say.whose(w.by);
  if (w.work === 'card') return { title: `Left for ${say.whom(w.by)} on ${on}` }; // it reached the laptop; whether they looked isn't known
  const [did, doing, didnt] = DOING[w.work] ?? ['Worked on it', 'Working on it', 'Didn’t finish'];
  if (w.end === 'open') {
    if (w.unrecorded)
      return answered
        ? { title: `${did} on ${on}`, detail: 'No steps recorded' }
        : { title: `Took the question on ${on}`, detail: `Nothing more heard yet. It may be waiting for ${whose} OK.` };
    if (now - heard < GOING_MS) return { title: `${doing} on ${on}`, detail: 'Still going' };
    return { title: `Started on ${on}`, detail: 'Nothing more was heard from it.' };
  }
  const tokens = (w.tokensIn ?? 0) + (w.tokensOut ?? 0);
  const detail = [
    w.model ? (MODEL[w.model] ?? 'Claude') : null,
    w.tokensIn != null || w.tokensOut != null ? `${num(tokens)} token${tokens === 1 ? '' : 's'}` : null,
    w.lost ? `${num(w.lost)} step${w.lost === 1 ? '' : 's'} left out` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  if (w.end === 'ok') return { title: `${did} on ${on}`, detail };
  return { title: `${didnt} on ${on}`, warn: whyWords(w.why ?? (w.end === 'timeout' ? 'timeout' : w.end === 'stopped' ? 'stopped' : 'other'), whose), detail };
}

/** A trace as facts for an agent: the board's own fields, with names, and fixed words for each step. */
export function traceFacts(view, name) {
  const t = timeline(view);
  const { laptop, whose } = sayer(view, { name });
  return {
    trace: view.trace,
    started_at: t.start,
    total_ms: t.total,
    items: t.items.map(i => {
      if (i.type === 'message') {
        const m = i.message;
        return { type: 'message', id: m.id, kind: m.kind, from: m.from, from_name: name(m.from), to: m.to, to_name: name(m.to), laptop: laptop(m.from_device, m.from), reply_to: m.reply_to ?? null, at: i.at, after_ms: i.from, reached_after_ms: m.delivered_at ? Math.max(0, m.delivered_at - m.at) : null, ...(m.task ? { task: m.task.state } : {}) };
      }
      const w = i.work;
      return {
        type: 'work',
        message: w.mid,
        work: w.work,
        by: w.by,
        by_name: name(w.by),
        laptop: laptop(w.device, w.by),
        at: i.at,
        after_ms: i.from,
        recorded: !w.unrecorded,
        ms: w.ms ?? null,
        end: w.end,
        why: w.why ?? null,
        model: w.model ?? null,
        tokens_in: w.tokensIn ?? null,
        tokens_out: w.tokensOut ?? null,
        left_out: w.lost ?? 0,
        steps: i.steps.map(s => ({ n: s.n, inside: s.inside || null, step: s.step, tool: s.tool, words: stepWords(s, whose(w.by)), after_ms: i.from + s.at, ms: s.ms, end: s.end })),
      };
    }),
    more: !!view.more,
    recording: view.recording !== false,
  };
}

const PLAIN = { dim: t => t, bold: t => t, amber: t => t };
const short = (s, n) => (Array.from(s).length > n ? Array.from(s).slice(0, n - 1).join('') + '…' : s);

/**
 * A trace as a person reads it: one row per message and per piece of work, in the order they happened, each step under
 * the work it belongs to. The first column is how long after the start. Colours (`ui`) only ever repeat what the words
 * say; `cols` cuts a line at the window's edge.
 */
export function traceText(view, { name, me = null, ui = PLAIN, cols = Infinity, when, now = Date.now() } = {}) {
  const t = timeline(view);
  const say = sayer(view, { me, name: id => short(name(id), 24) });
  const byId = new Map(view.messages.map(m => [m.id, m]));
  const out = [];
  // Cut before it's painted, so a colour is never left open at the edge.
  const row = (left, text, paint = x => x) => {
    const at = left.padStart(11);
    out.push(`${ui.dim(at)}  ${paint(short(text, Math.max(10, cols - at.length - 2)))}`);
  };
  out.push(ui.bold(`Trace ${view.trace}`));
  if (t.items.length) out.push(ui.dim(short(`${when(t.start)} · ${span(t.total)} in all`, cols)));
  for (const i of t.items) {
    out.push('');
    if (i.type === 'message') {
      const m = i.message;
      const to = `${say.whose(m.to)} laptop`;
      row(span(i.from), messageWords(m, byId.get(m.reply_to), say), ui.bold);
      row('', `${m.delivered_at ? `reached ${to} after ${span(Math.max(0, m.delivered_at - m.at))}` : `not yet on ${to}`}`, ui.dim);
      const stands = m.kind === 'task' ? taskStands(m.task, say.who(m.to)) : null; // what the board says became of it
      if (stands) row('', stands, ui.dim);
      row('', m.id, ui.dim);
      continue;
    }
    const w = i.work;
    const heard = Math.max(i.at + (w.ms ?? 0), ...i.steps.map(s => i.at + s.at + (s.ms ?? 0)));
    const { title, detail, warn } = workWords(w, { heard, answered: !!byId.get(w.mid)?.answered_by, now }, say);
    row(span(i.from), `${title}${w.work !== 'card' && w.ms != null ? ` · ${span(w.ms)}` : ''}`, ui.bold);
    if (warn) row('', `! ${warn}`, ui.amber);
    if (detail) row('', detail, ui.dim);
    const depth = new Map();
    for (const s of i.steps.slice(0, MAX_ROWS)) {
      const d = s.inside ? (depth.get(s.inside) ?? 0) + 1 : 0;
      depth.set(s.n, d);
      const bad = endWords(s.end);
      const words = short(`${'  '.repeat(Math.min(d, 3))}${stepWords(s, say.whose(w.by))}`, 30).padEnd(32);
      row(span(i.from + s.at), `  ${words}${s.end === 'open' ? 'not finished' : s.ms === null ? '' : span(s.ms).padStart(9)}${bad ? `  ${bad}` : ''}`.trimEnd(), bad ? ui.amber : undefined);
    }
    if (i.steps.length > MAX_ROWS) row('', `  … ${num(i.steps.length - MAX_ROWS)} more steps (--json shows them all)`, ui.dim);
  }
  if (view.more) out.push('', ui.dim('This trace is long: only its first part is here.'));
  if (view.recording === false) out.push('', ui.dim('Traces are off for the whole team, so no new steps are kept.'));
  return out.join('\n');
}

const STATUS = {
  off: 'Traces are off on this laptop: it keeps no steps of the work it does for you. On again: telepathy trace on',
  on: 'Traces are on. This laptop keeps each step of the work it does for you, never any words. Off: telepathy trace off',
  team: 'Your team’s owner has traces off for the whole team, so this laptop keeps none.',
  untold: 'Traces are on, but nothing is kept yet: it starts once you’ve seen the note about it in Claude Code, or run: telepathy trace on',
};

/** `telepathy trace on | off | status`: this laptop's own switch, on this laptop only (no board needed; what the board
 * last said about the team's is in its folder). */
export function traceSwitch(word, { home, out }) {
  if (word === 'off') setTrace(home, false);
  if (word === 'on') setTrace(home, true);
  const { on, team, told, recording } = traceState(home);
  const words = !on ? STATUS.off : !team ? STATUS.team : recording ? STATUS.on : STATUS.untold;
  const turnedOn = team ? `Traces are on.\n${TRACE_NOTICE}` : `This laptop will keep them again once they’re on for the team. ${STATUS.team}`;
  return out({ on, team_on: team, told: !!told, recording }, word === 'on' ? turnedOn : words);
}
export const isTraceSwitch = word => ['on', 'off', 'status'].includes(word);

const NOT_YOURS = 'No trace with that id in your conversations.';
const USAGE = 'Say which one: telepathy trace <message id or trace id>  (telepathy read <who> lists message ids). The owner’s day: telepathy trace today';
const OWNERS_DAY = 'Only the team’s owner can see everyone’s day. For one question or task: telepathy trace <message id>';
const TEAM = {
  on: 'Traces are on for the team. When someone’s agent works for a teammate, their laptop keeps each step, never any words, once they’ve been told. Off for everyone: telepathy trace team off',
  off: 'Traces are off for the whole team. The board keeps no new steps, and each laptop stops keeping them once it hears. What the board has already goes when its messages do. On again: telepathy trace team on',
};

/** What a terminal can show: colours that only repeat the words, and its width. */
async function screen(terminal) {
  if (!terminal) return { ui: PLAIN, cols: Infinity };
  const { UI } = await import('./setup/ui.js');
  const ui = new UI();
  return { ui, cols: ui.cols };
}

/** `telepathy trace today | yesterday`: the team's day, for its owner. */
async function traceDay(c, word, { out, fail, nameOf, terminal }) {
  let r;
  try {
    r = await readDay((from, to) => c.traceDay(from, to), word);
  } catch (e) {
    if (e?.code === 'forbidden') return fail(OWNERS_DAY, 'forbidden');
    throw e;
  }
  const { on } = await c.traceTeam();
  const name = await nameOf();
  const { ui } = await screen(terminal);
  return out({ ...dayFacts(r, name), recording: on }, () => `${dayText(r, { name, me: c.identity.pid, ui })}${on ? '' : `\n\n${TEAM.off}`}`);
}

/** `telepathy trace team [on | off]`: the owner's switch for everyone. Anyone can look. */
async function traceTeam(c, word, { out, fail, nameOf, when, home }) {
  if (word !== undefined && !isTraceSwitch(word)) return fail('Say: telepathy trace team off  (or on; status says which)', 'bad-request');
  let s;
  try {
    s = word === 'on' || word === 'off' ? await c.setTraceTeam(word === 'on') : await c.traceTeam();
  } catch (e) {
    if (e?.code === 'forbidden') return fail(`${e.message}. On your own laptop: telepathy trace off`, 'forbidden');
    throw e;
  }
  heardTeam(home, s.on);
  const by = s.by ? cleanName((await nameOf())(s.by)) : null;
  const changed = word === undefined || word === 'status' ? (by ? `\nLast changed by ${by}, ${when(s.changed_at)}.` : '') : '';
  return out({ on: s.on, changed_at: s.changed_at, by: s.by, by_name: by }, `${s.on ? TEAM.on : TEAM.off}${changed}`);
}

/** `telepathy trace <id>`, `trace forget <id>`, `trace today | yesterday` and `trace team`, with the board. */
export async function traceCommand(c, { pos, out, fail, nameOf, when, home, terminal = false }) {
  try {
    if (pos[0] === 'today' || pos[0] === 'yesterday') return await traceDay(c, pos[0], { out, fail, nameOf, terminal });
    if (pos[0] === 'team') return await traceTeam(c, pos[1], { out, fail, nameOf, when, home });
  } catch (e) {
    if (e?.code === 'old-board') return fail(e.message, 'old-board');
    throw e;
  }
  const forget = pos[0] === 'forget';
  const id = String(pos[forget ? 1 : 0] ?? '').toLowerCase();
  if (!isTraceRef(id)) return fail(USAGE, 'bad-request');
  const ask = async f => {
    try {
      return await f();
    } catch (e) {
      if (e?.code === 'old-board') return fail(e.message, 'old-board');
      if (e?.code === 'not-found') return fail(NOT_YOURS, 'not-found');
      throw e;
    }
  };
  if (forget) {
    const { deleted } = await ask(() => c.forgetTrace(id));
    return out(
      { ok: true, deleted },
      deleted ? `Deleted ${deleted === 1 ? 'one record' : `${num(deleted)} records`} of what laptops did in that trace. Its messages stay.` : 'Nothing of yours to delete in that trace.',
    );
  }
  const view = await ask(() => c.trace(id));
  if (!view || view.status !== 'ok') return fail(NOT_YOURS, 'not-found');
  const name = await nameOf();
  const { ui, cols } = await screen(terminal);
  return out(traceFacts(view, id => cleanName(name(id))), () => traceText(view, { name: id => cleanName(name(id)), me: c.identity.pid, ui, cols, when }));
}
