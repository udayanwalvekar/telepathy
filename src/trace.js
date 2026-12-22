// Traces: a record of what this laptop did about a message, so a team can follow one piece of work from the ask to the
// answer. It holds steps, times and how each ended, and never any words: the only things that can be in one are the
// fixed lists, whole numbers and hex ids of convex/spans.js, which the board checks again.
//
//   - Only work Telepathy itself does is recorded: an answer (src/answerer.js), a question or task shown as a card
//     (src/line.js), and a run it starts. A person's own chat is never recorded.
//   - Nothing is recorded until the person has been told (TRACE_NOTICE), nor while they have it off
//     (`telepathy trace off`) or the owner has it off for the whole team: ~/.telepathy/traces.json.
//   - A record waits in ~/.telepathy/traces, one small file per 100 steps, until the board has it; then the file goes.
//     The board away, it's tried again; after 7 days, or past 500 files, the oldest go unsent.
//   - A trace never gets in the way of the work: every call here catches its own faults, and nothing waits for a record
//     to be sent.
//
// For whatever starts a run (the answerer now):
//   const run = tracer.start({ mid, trace, work: 'run' });      // the message it's for, and that message's trace
//   env.TRACEPARENT = run.traceparent;                          // what the run sends joins the same trace
//   run.follow(event);                                          // each event of `claude -p --output-format stream-json`
//   const s = run.step('tool', { tool: 'Bash' }); s.end('ok');  // or a step of your own
//   run.finish('ok');                                           // or 'error', 'timeout' ... with { why }
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ENDS, MAX_PARTS, STEPS, STEPS_A_PART, WHYS, WORK, checkRecord, isSpan, isTrace, modelWord, readTraceparent, toolWord } from '../convex/spans.js';
import { derivedTrace } from './crypto.js';
import { ancestors } from './grants.js';

export const TRACE_NOTICE =
  'Telepathy now keeps a trace of the work it does for you: each step, how long it took, how it ended, which Claude it used and how many tokens. Never any words. The teammate in that conversation can see it, and so can your team’s owner, unless you said no to that. Turn it off with: telepathy trace off';

const KEEP_FILES = 500;
const KEEP_MS = 7 * 86_400_000;
const MID = /^m_[0-9a-f]{24}$/;
const FILE = /^([0-9a-f]{16})\.(\d{1,3})\.json$/;
// What the answerer's reader calls a refusal (src/reader.js); its other failures are a file that isn't there or too big.
const REFUSED = new Set(['never-read', 'outside', 'dot-dot', 'bad-path', 'limit']);

const readJson = f => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};
const writePrivate = (f, data) => {
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, f);
};
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
/** Runs something that must never get in the way: a fault in a trace is a missing trace, nothing more. */
const quietly = (fn, otherwise) => {
  try {
    return fn();
  } catch {
    return otherwise;
  }
};

// ---------- On, off, and told ----------

const stateFile = home => path.join(home, 'traces.json');
const outDir = home => path.join(home, 'traces');

/** { on: not turned off here, team: not turned off for the whole team, as this laptop last heard, told: when the person
 * was told (or null), recording: all three }. */
export function traceState(home) {
  const s = readJson(stateFile(home)) ?? {};
  const on = s.off !== true;
  const team = s.team !== false;
  const told = Number.isFinite(s.told) ? s.told : null;
  return { on, team, told, recording: on && team && told !== null };
}
const allowed = home => {
  const { on, team } = traceState(home);
  return on && team;
};

/** The person has seen TRACE_NOTICE: recording may start. */
export function markTold(home, now = Date.now()) {
  const s = readJson(stateFile(home)) ?? {};
  if (!Number.isFinite(s.told)) writePrivate(stateFile(home), { ...s, told: now });
}

const deleteWaiting = home => [outDir(home), turnDir(home)].forEach(dir => fs.rmSync(dir, { recursive: true, force: true }));

/** Turns traces on or off on this laptop. Off also deletes every record still waiting to go, and which chat turn is which.
 * Someone who turns it on knows about it: they count as told. */
export function setTrace(home, on, now = Date.now()) {
  const { told, team } = traceState(home);
  // While the owner has them off for the team, there's nothing to be told yet: that comes when they're on again.
  const knows = told ?? (on && team ? now : null);
  writePrivate(stateFile(home), { ...(on ? {} : { off: true }), ...(knows !== null ? { told: knows } : {}), ...(team ? {} : { team: false }) });
  if (!on) deleteWaiting(home);
  return traceState(home);
}

/** What the board said about the team's own switch. Off: this laptop keeps nothing, and what waited to go is deleted. */
export function heardTeam(home, on) {
  const { team, ...s } = readJson(stateFile(home)) ?? {};
  if ((team !== false) !== on) writePrivate(stateFile(home), on ? s : { ...s, team: false });
  if (!on) deleteWaiting(home);
}

// ---------- The sender's turn ----------

const turnDir = home => path.join(home, 'turns');

/** A turn starts in a chat (its Claude Code process): what Claude sends in it shares one trace. The id is made here and
 * says nothing about the chat; it goes nowhere unless a message is sent. While this laptop keeps no traces, nothing says
 * which messages one turn sent either. */
export function keepTurn(home, pid) {
  if (!traceState(home).recording) return;
  const dir = turnDir(home);
  writePrivate(path.join(dir, `${Number(pid)}.json`), { trace: randomBytes(16).toString('hex'), at: Date.now() });
  for (const f of fs.readdirSync(dir)) if (/^\d+\.json$/.test(f) && !alive(parseInt(f, 10))) fs.rmSync(path.join(dir, f), { force: true });
}

/** The trace a message sent by this command belongs to: the run it's in (TRACEPARENT), else the turn of the chat it's in,
 * else null: the message starts its own, as every one does while this laptop keeps no traces. */
export function traceForSend(home, env = process.env, parents) {
  if (!traceState(home).recording) return null;
  const run = readTraceparent(env.TRACEPARENT);
  if (run) return run.trace;
  return quietly(() => {
    const turns = new Set(fs.readdirSync(turnDir(home)));
    if (!turns.size) return null;
    for (const p of parents ?? ancestors()) {
      if (!turns.has(`${p}.json`)) continue;
      const t = readJson(path.join(turnDir(home), `${p}.json`));
      if (isTrace(t?.trace)) return t.trace;
    }
    return null;
  }, null);
}

// ---------- Recording ----------

const NO_STEP = { n: 0, end() {} };

/**
 * One piece of work on this laptop about one message. Made by Tracer.start. Its steps are kept in memory and in its files;
 * a run of more than 100 steps goes up in parts as it goes, unless it's held (`hold`), when nothing goes before finish.
 */
export class TraceRun {
  constructor(tracer, { mid, trace, work, since, hold, onlySent, on }) {
    const id = randomBytes(8).toString('hex');
    Object.assign(this, { tracer, mid, work, since, hold, onlySent, on, id, trace });
    /** For the run's environment: what it sends joins the trace of the message it's for. */
    this.traceparent = `00-${trace}-${id}-01`;
    this.count = 0; // steps so far
    this.parts = [[]]; // rows, as convex/spans.js checkStep lays them out
    this.first = 0; // the part parts[0] is
    this.lost = 0;
    this.open = new Set();
    this.model = null;
    this.talks = new Map(); // follow(): one per conversation, the run's own ('') and each helper agent's
  }

  get part() {
    return this.first + this.parts.length - 1;
  }

  now() {
    return Math.max(0, this.tracer.now() - this.since);
  }

  /** Starts a step: `tool` is a tool's name (only its word is kept), `inside` a step this one is part of, `at` when it
   * started (a time) if that wasn't now. Returns { end(how) }; how is one of convex/spans.js ENDS. */
  step(kind, { tool, inside, at } = {}) {
    if (!this.on || this.finished) return NO_STEP;
    return quietly(() => {
      const from = at === undefined ? this.now() : Math.max(0, Math.round(at - this.since));
      const row = [++this.count, inside?.n ?? 0, STEPS.includes(kind) ? kind : 'other', kind === 'tool' ? toolWord(tool) : 0, from, -1, 'open'];
      const s = {
        n: row[0],
        row,
        end: (how = 'ok') =>
          quietly(() => {
            if (!this.open.delete(s)) return;
            row[5] = Math.max(0, this.now() - from);
            row[6] = ENDS.includes(how) ? how : 'error';
            this.keep(row);
          }),
      };
      this.open.add(s);
      if (kind === 'start') this.starting = s;
      return s;
    }, NO_STEP);
  }

  /** A step that ended goes in the current part, on disk too; a full part is sealed and the next begins. */
  keep(row) {
    if (this.finished) return;
    if (this.parts.at(-1).length >= STEPS_A_PART) {
      if (this.part + 1 >= MAX_PARTS) return void this.lost++;
      this.save({ sealed: true });
      this.parts.push([]);
      if (!this.hold) {
        // Gone up already, so not kept here either.
        this.parts.shift();
        this.first++;
        void this.tracer.flush();
      }
    }
    this.parts.at(-1).push(row);
    this.save();
  }

  /** One event of Claude Code's stream (stream-json): its thinking and its tools become steps. Reads names, ids and
   * how a call ended; nothing it says. */
  follow(ev) {
    if (!this.on || this.finished) return;
    quietly(() => {
      if (ev?.type === 'system' && ev.subtype === 'init') {
        this.starting?.end('ok');
        this.model ??= modelWord(ev.model);
        return this.think('');
      }
      const talk = ev?.parent_tool_use_id ?? '';
      if (ev?.type === 'assistant') {
        const t = this.think(talk);
        this.thought(t);
        for (const c of ev.message?.content ?? [])
          if (c?.type === 'tool_use' && !t.tools.has(c.id)) t.tools.set(c.id, this.step('tool', { tool: c.name, inside: t.inside }));
      } else if (ev?.type === 'user') {
        const t = this.talks.get(talk);
        let back = false;
        for (const c of Array.isArray(ev.message?.content) ? ev.message.content : []) {
          const s = c?.type === 'tool_result' ? t?.tools.get(c.tool_use_id) : null;
          if (!s || !this.open.has(s)) continue;
          back = true;
          this.talks.get(c.tool_use_id)?.step?.end('ok'); // a helper agent's own talk ends with its call
          this.talks.delete(c.tool_use_id);
          s.end(c.is_error ? 'error' : 'ok');
        }
        if (back && !t.step && ![...t.tools.values()].some(s => this.open.has(s))) this.think(talk, true);
      } else if (ev?.type === 'result') {
        for (const t of this.talks.values()) {
          t.step?.end(ev.is_error ? 'error' : 'ok');
          t.step = t.done = null;
        }
        for (const d of ev.permission_denials ?? []) for (const t of this.talks.values()) this.mark(t.tools.get(d?.tool_use_id), 'refused');
        const u = ev.usage;
        if (u) {
          this.tokensIn = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
          this.tokensOut = u.output_tokens ?? 0;
        }
        this.save();
      }
    });
  }

  /** The conversation `key` (a helper agent's is its call's id), thinking from now if it isn't already (`again`: its tools
   * came back). */
  think(key, again = false) {
    let t = this.talks.get(key);
    if (!t) {
      const parent = key ? [...this.talks.values()].map(x => x.tools.get(key)).find(Boolean) : undefined;
      this.talks.set(key, (t = { inside: parent, tools: new Map(), step: null, done: null }));
      again = true;
    }
    if (again) {
      t.step = this.step('think', { inside: t.inside });
      t.done = null;
    }
    return t;
  }

  /** Something it thought of arrived. One thought can arrive in pieces: the step runs until the last. */
  thought(t) {
    if (t.step) {
      t.step.end('ok');
      t.done = t.step;
      t.step = null;
    } else if (t.done?.row) t.done.row[5] = Math.max(0, this.now() - t.done.row[4]);
  }

  /** How a step that already ended turned out, learned later. */
  mark(s, end) {
    if (s?.row) s.row[6] = end;
  }

  /** The reader's own log of this run (src/reader.js): which of its failed calls it refused, for the steps that match. */
  readerLog(lines) {
    if (!this.on || this.finished) return;
    quietly(() => {
      const failed = lines.filter(l => l && !l.ok);
      for (const row of this.parts.flat().sort((a, b) => a[0] - b[0])) {
        if (row[2] !== 'tool' || row[6] !== 'error') continue;
        const i = failed.findIndex(l => l.tool === row[3]);
        if (i >= 0 && REFUSED.has(failed.splice(i, 1)[0].why)) row[6] = 'refused';
      }
    });
  }

  file(part = this.part) {
    return path.join(this.tracer.dir, `${this.id}.${part}.json`);
  }

  /** The current part as it stands, on disk. `ready` once it may go up. */
  save({ sealed = false, part = this.part } = {}) {
    if (!allowed(this.tracer.home)) return this.drop(); // turned off while it ran
    const last = part === this.part && !sealed;
    writePrivate(this.file(part), {
      mid: this.mid,
      trace: this.trace,
      run: this.id,
      part,
      work: this.work,
      since: this.since,
      pid: process.pid,
      hold: this.hold,
      ...(this.onlySent ? { onlySent: true } : {}),
      ready: !last || !!this.finished,
      count: this.count,
      ms: last ? (this.ms ?? null) : null,
      end: last ? (this.ended ?? 'open') : 'open',
      why: last ? (this.why ?? null) : null,
      model: this.model,
      tokensIn: last ? (this.tokensIn ?? null) : null,
      tokensOut: last ? (this.tokensOut ?? null) : null,
      steps: [...(this.parts[part - this.first] ?? [])].sort((a, b) => a[0] - b[0]),
      lost: last ? this.lost : 0,
      ...(this.waiting ? { waiting: true } : {}),
    });
  }

  /** It waits for its person (a draft): kept on this laptop, whatever happens to this program, until Tracer.resume. */
  wait() {
    if (!this.on || this.finished) return;
    quietly(() => {
      this.hold = this.waiting = true;
      for (let p = this.first; p <= this.part; p++) this.save({ part: p });
    });
  }

  /** The work ended. `why` is one of convex/spans.js WHYS, never an error's text. The record goes up by itself. */
  finish(end = 'ok', { why, model, tokensIn, tokensOut } = {}) {
    if (!this.on || this.finished) return;
    quietly(() => {
      for (const s of [...this.open]) s.end(end === 'ok' ? 'ok' : end === 'timeout' ? 'timeout' : 'stopped');
      this.ended = ENDS.includes(end) ? end : 'error';
      this.why = this.ended === 'ok' || !why ? null : WHYS.includes(why) ? why : 'other';
      this.ms = this.now();
      if (model) this.model = modelWord(model);
      if (tokensIn !== undefined) this.tokensIn = tokensIn;
      if (tokensOut !== undefined) this.tokensOut = tokensOut;
      this.finished = true;
      if (!allowed(this.tracer.home) || (this.onlySent && this.ended !== 'ok')) return this.remove();
      this.hold = this.waiting = false;
      for (let p = this.first; p <= this.part; p++) this.save({ part: p });
      void this.tracer.flush();
    });
  }

  /** Nothing of it goes up (a draft its person didn't send). */
  drop() {
    if (!this.on) return;
    this.finished = true;
    quietly(() => this.remove());
  }

  remove() {
    for (let p = 0; p <= this.part; p++) fs.rmSync(this.file(p), { force: true });
  }
}

/** This laptop's records: started here, kept in ~/.telepathy/traces, sent to the board (`backend.recordTrace`). */
export class Tracer {
  constructor({ home, backend, now = Date.now }) {
    Object.assign(this, { home, backend, now });
    this.dir = outDir(home);
  }

  /**
   * Work begins on message `mid` of trace `trace` (what arrived with the message). `work` is one of convex/spans.js WORK;
   * `since` when it began, if that wasn't now; `hold` keeps all of it here until it ends, `onlySent` too: only a run that
   * ended 'ok' ever goes up (its person says yes before anything leaves). Always returns a run with a
   * traceparent; when nothing may be recorded, that's all it does.
   */
  start({ mid, trace, work = 'run', since, hold = false, onlySent = false }) {
    const now = this.now();
    const on = quietly(() => MID.test(mid) && traceState(this.home).recording, false);
    const run = new TraceRun(this, {
      mid,
      trace: isTrace(trace) ? trace : derivedTrace(mid),
      work: WORK.includes(work) ? work : 'other',
      since: Number.isFinite(since) && since <= now ? since : now,
      hold: hold || onlySent,
      onlySent,
      on,
    });
    if (on) quietly(() => run.save());
    return run;
  }

  /** A run that waited for its person (TraceRun.wait), in whatever program picks it up. Null when it's gone. */
  resume(id) {
    if (!isSpan(id)) return null;
    return quietly(() => {
      const files = this.files().filter(f => f.run === id).sort((a, b) => a.part - b.part);
      const last = readJson(files.at(-1)?.path);
      if (!last) return null;
      const run = new TraceRun(this, { mid: last.mid, trace: last.trace, work: last.work, since: last.since, hold: true, onlySent: last.onlySent === true, on: true });
      Object.assign(run, { id, traceparent: `00-${last.trace}-${id}-01`, count: last.count, model: last.model, tokensIn: last.tokensIn, tokensOut: last.tokensOut, lost: last.lost, waiting: true });
      run.parts = files.map(f => readJson(f.path)?.steps ?? []);
      run.first = files[0].part;
      return run;
    }, null);
  }

  files() {
    let names = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {}
    const out = [];
    for (const name of names) {
      const m = FILE.exec(name);
      if (!m) continue;
      const f = path.join(this.dir, name);
      try {
        out.push({ path: f, run: m[1], part: Number(m[2]), at: fs.statSync(f).mtimeMs });
      } catch {}
    }
    return out.sort((a, b) => a.at - b.at || a.part - b.part);
  }

  /** Records whose program stopped in the middle (it crashed, the laptop restarted): closed as that, and sent. */
  recover() {
    quietly(() => {
      for (const f of this.files()) {
        const r = readJson(f.path);
        if (!r) fs.rmSync(f.path, { force: true });
        else if (r.waiting || (r.ready && !r.hold) || r.pid === process.pid || alive(r.pid)) continue;
        else if (r.onlySent) fs.rmSync(f.path, { force: true });
        else
          writePrivate(f.path, { ...r, hold: false, ready: true, ...(r.ready ? {} : { end: 'stopped', why: 'helper-stopped', ms: Math.max(0, Math.round(f.at - r.since)) }) });
      }
    });
  }

  /** Sends what's ready, oldest first. The board away or saying slow down: the rest waits for the next time. Refused for
   * good, or a board from before traces: that record goes. Never throws. */
  async flush() {
    if (!this.backend?.recordTrace || this.notBefore > this.now()) return;
    // With the connection down, a call would wait inside Convex's client, and the record's age with it: it goes later.
    if (this.backend.connected?.() === false) return;
    if (this.flushing) return void (this.again = true);
    this.flushing = true;
    try {
      do {
        this.again = false;
        const files = this.files();
        if (!files.length) break;
        if (!allowed(this.home)) {
          fs.rmSync(this.dir, { recursive: true, force: true });
          break;
        }
        const old = this.now() - KEEP_MS;
        const extra = files.length - KEEP_FILES;
        for (const [i, f] of files.entries()) {
          if (i < extra || f.at < old) {
            fs.rmSync(f.path, { force: true });
            continue;
          }
          const r = readJson(f.path);
          if (!r?.ready || r.hold) continue;
          const record = checkRecord({ ...r, age: Math.max(0, Math.round(this.now() - r.since)) });
          if (record && MID.test(r.mid)) {
            try {
              await this.backend.recordTrace(r.mid, record);
            } catch (e) {
              if (e?.code === 'limit') this.notBefore = this.now() + (e.retryAfter ?? 5 * 60_000);
              if (!['not-found', 'bad-request', 'exists', 'forbidden', 'old-board'].includes(e?.code) && !/could not find/i.test(String(e?.message ?? ''))) return;
            }
          }
          fs.rmSync(f.path, { force: true });
        }
      } while (this.again);
    } catch {
    } finally {
      this.flushing = false;
    }
  }
}
