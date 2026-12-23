// One shape for the record a laptop keeps of what it did about a message: written by the laptop (src/trace.js), checked
// again by the board before anything is stored (convex/traces.ts), and read by the board page and `telepathy trace`.
// Plain JavaScript with no imports, so all of them run this same file and the lists below can't drift apart.
//
// Structure only. Every field is a word from a list in this file, a whole number, or an id made of hex digits. There is
// no field a question, an answer, a file name, a command or an error's text could go in: a word that isn't on its list
// becomes "other", and anything else is left out and counted (`lost`).

export const RECORD_VERSION = 1;

/** What a laptop did about a message: answered it (the answerer), ran it (a task's run), or left it for its person as a card. */
export const WORK = ['answer', 'run', 'card', 'other', 'settle'];
/** The steps inside it. */
export const STEPS = ['wait', 'start', 'think', 'tool', 'approve', 'send', 'other'];
/** How a step, or the whole of it, ended. "open": it hasn't, or nobody heard it end. */
export const ENDS = ['ok', 'error', 'refused', 'stopped', 'timeout', 'open'];
/** Why it didn't end well, in fixed words: never an error's own text. */
export const WHYS = ['no-login', 'claude', 'timeout', 'stopped', 'helper-stopped', 'locks', 'other'];
export const MODELS = ['opus', 'sonnet', 'haiku', 'fable', 'other'];
/** The tools with a name of their own here: the answerer's reader, and Claude Code's. An add-on's or a connector's tool
 * is "connector", whatever it's called: its name was chosen by someone. */
export const TOOLS = [
  'list', 'read', 'search',
  'Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Agent', 'Skill',
  'TodoWrite', 'connector', 'other',
];

export const STEPS_A_PART = 100; // steps in one stored row; a longer run goes on in the next
export const MAX_PARTS = 100;
const MAX_MS = 90 * 86_400_000;
const MAX_COUNT = 1_000_000_000;

const HEX16 = /^[0-9a-f]{16}$/;
const HEX32 = /^[0-9a-f]{32}$/;
export const isTrace = t => typeof t === 'string' && HEX32.test(t) && !/^0+$/.test(t);
export const isSpan = s => typeof s === 'string' && HEX16.test(s) && !/^0+$/.test(s);

/** A traceparent (the W3C format: version, trace id, span id, flags) taken apart, or null when it isn't one. */
export function readTraceparent(tp) {
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(typeof tp === 'string' ? tp : '');
  return m && isTrace(m[1]) && isSpan(m[2]) ? { trace: m[1], span: m[2] } : null;
}

const word = (list, w) => (list.includes(w) ? w : 'other');
const whole = (n, max) => (Number.isInteger(n) && n >= 0 && n <= max ? n : null);

/** The word a tool goes by in a record. */
export function toolWord(name) {
  const n = String(name ?? '');
  const own = /^mcp__telepathy-reader__(list|read|search)$/.exec(n);
  if (own) return own[1];
  if (n === 'Task') return 'Agent';
  if (n.startsWith('mcp__')) return 'connector';
  return ['list', 'read', 'search', 'connector'].includes(n) ? 'other' : word(TOOLS, n);
}

/** The model's family, or null when none was named. */
export function modelWord(name) {
  if (!name) return null;
  return MODELS.find(m => m !== 'other' && String(name).toLowerCase().includes(m)) ?? 'other';
}

/**
 * One step as it travels and is stored: [number, the step it's inside (0: none), step, tool or 0, when it started (ms
 * after the work did), how long it took or -1, how it ended]. Null when it isn't one.
 */
export function checkStep(s) {
  if (!Array.isArray(s) || s.length < 7) return null;
  const [n, inside, step, tool, at, ms, end] = s;
  if (whole(n, MAX_COUNT) === null || n < 1 || whole(inside, MAX_COUNT) === null || inside >= n) return null;
  if (whole(at, MAX_MS) === null || typeof step !== 'string' || !ENDS.includes(end)) return null;
  const kind = word(STEPS, step);
  return [n, inside, kind, kind === 'tool' ? word(TOOLS, tool) : 0, at, whole(ms, MAX_MS) ?? -1, end];
}

/**
 * A record from a laptop, checked: only what this file knows comes out, built afresh (nothing of what came in is kept
 * as it came). Null when it isn't a record at all.
 */
export function checkRecord(r) {
  if (!r || typeof r !== 'object' || !isSpan(r.run)) return null;
  if (whole(r.part, MAX_PARTS - 1) === null || whole(r.age, MAX_MS) === null || !ENDS.includes(r.end)) return null;
  const given = Array.isArray(r.steps) ? r.steps : [];
  const steps = given.slice(0, STEPS_A_PART).map(checkStep).filter(Boolean);
  return {
    run: r.run,
    part: r.part,
    age: r.age,
    work: word(WORK, r.work),
    ms: whole(r.ms, MAX_MS),
    end: r.end,
    why: r.why ? word(WHYS, r.why) : null,
    model: r.model ? word(MODELS, r.model) : null,
    tokensIn: whole(r.tokensIn, MAX_COUNT),
    tokensOut: whole(r.tokensOut, MAX_COUNT),
    steps,
    lost: Math.min(MAX_COUNT, (whole(r.lost, MAX_COUNT) ?? 0) + given.length - steps.length),
  };
}

/** The parts of each piece of work put back together: its steps in order, and how it stood in its last part. */
export function joinParts(rows) {
  const runs = new Map();
  for (const r of [...rows].sort((a, b) => a.part - b.part)) {
    const had = runs.get(r.run);
    const steps = (typeof r.steps === 'string' ? JSON.parse(r.steps) : r.steps) ?? [];
    runs.set(r.run, { ...r, at: had ? Math.min(had.at, r.at) : r.at, steps: [...(had?.steps ?? []), ...steps].sort((a, b) => a[0] - b[0]), lost: (had?.lost ?? 0) + (r.lost ?? 0) });
  }
  return [...runs.values()].map(({ part, ...r }) => r).sort((a, b) => a.at - b.at);
}

// ---------- Reading one ----------

const TOOL_WORDS = {
  list: 'Looked in a folder',
  read: 'Read a file',
  search: 'Searched the files',
  Bash: 'Ran a command',
  Read: 'Read a file',
  Edit: 'Changed a file',
  Write: 'Wrote a file',
  NotebookEdit: 'Changed a notebook',
  Glob: 'Looked for files',
  Grep: 'Searched the files',
  WebFetch: 'Opened a web page',
  WebSearch: 'Searched the web',
  Agent: 'Ran a helper agent',
  Skill: 'Used a skill',
  TodoWrite: 'Updated its list',
  connector: 'Used a connector',
  other: 'Used another tool',
};
const STEP_WORDS = {
  wait: 'Waited its turn',
  start: 'Started Claude',
  think: 'Thought',
  send: 'Sent the answer',
  other: 'Another step',
};
/** A step in plain words. `whose`: the person whose laptop it is, as the reader would say it ("Meera’s", "your"). */
export const stepWords = (s, whose = 'their') =>
  s.step === 'tool' ? (TOOL_WORDS[s.tool] ?? TOOL_WORDS.other) : s.step === 'approve' ? `Waited for ${whose} OK` : (STEP_WORDS[s.step] ?? STEP_WORDS.other);

/** How a step that didn't go well ended, in a word or two; null when it's fine or still going. */
export const endWords = end => ({ error: 'failed', refused: 'not allowed', stopped: 'stopped', timeout: 'out of time' })[end] ?? null;

const WHY_WORDS = {
  claude: 'Claude didn’t answer',
  timeout: 'It ran out of time',
  stopped: 'It was stopped before it finished',
  'helper-stopped': 'Telepathy stopped on that laptop before it finished',
  locks: 'Stopped for safety: its limits weren’t all in place',
  other: 'Something went wrong',
};
export const whyWords = (why, whose = 'their') =>
  !why ? null : why === 'no-login' ? `${whose[0].toUpperCase()}${whose.slice(1)} answerer isn’t signed in to Claude` : (WHY_WORDS[why] ?? WHY_WORDS.other);

/** A length of time as people read it: 340 ms, 4.2 s, 3 min 5 s, 2 h 10 min. */
export function span(ms) {
  if (!(ms >= 0)) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  if (s < 3600) return `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`;
  const m = Math.round(s / 60);
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}

/**
 * What the board says about a trace (convex/traces.ts `one`), laid out in the order it happened: each message, and each
 * laptop's work with its steps. Times are the board's clock; `from` counts from the start of the trace. A question some
 * laptop took to answer but never sent a record for shows as work with no steps, so a gap is seen and not guessed at.
 */
export function timeline(view) {
  const items = view.messages.map(m => ({ type: 'message', at: m.at, message: m }));
  for (const r of view.runs)
    items.push({
      type: 'work',
      at: r.at,
      work: r,
      steps: r.steps.map(([n, inside, step, tool, at, ms, end]) => ({ n, inside, step, tool: tool || null, at, ms: ms < 0 ? null : ms, end })),
    });
  for (const m of view.messages)
    if (m.claimed_by && !view.runs.some(r => r.mid === m.id && r.device === m.claimed_by && r.work !== 'card'))
      items.push({ type: 'work', at: m.claimed_at, steps: [], work: { mid: m.id, work: 'answer', by: m.to, device: m.claimed_by, at: m.claimed_at, ms: null, end: 'open', unrecorded: true } });
  // Two things at the same moment: the message first, then the work it caused.
  items.sort((a, b) => a.at - b.at || (a.type === 'message' ? -1 : 1));
  const start = items.length ? items[0].at : 0;
  const ends = items.map(i => i.at + (i.type === 'work' ? (i.work.ms ?? 0) : 0));
  for (const i of items) i.from = i.at - start;
  return { start, total: Math.max(0, ...ends.map(e => e - start)), items };
}
