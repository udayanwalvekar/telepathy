// The runner: while the team's Code Red is on, a task a teammate sends runs by itself on this laptop, with no chat open.
// It lives in the laptop's one helper (src/daemon.js). A run works as the person, with their own access, like a chat
// they started themselves; what it may not touch is in src/run-claude.js.
//
//   - Only on a laptop that was turned on (`telepathy runs on`), on a Mac with its person's Touch ID: a settings file that
//     only says "on" doesn't count (readConfig). Never by itself, never for a whole person.
//   - A task starts only when all of these hold: Code Red is on, as heard live; the sender's proof checks out and their
//     laptop is one this laptop trusts; this laptop has a Claude login (saved, ccd's or Claude Code's own); and the board says yes in one write
//     (convex/runs.ts): the switch, the sender, one taker, two at once, ten an hour. Anything else and it's a card,
//     as it always was, and the card says why.
//   - A run goes on only while the board keeps saying so. Its lease lasts 20 seconds and is renewed every 3; the board's
//     own answer is the only thing that renews it. A board that can't be reached is no lease.
//   - Off means off: the switch is heard live, and the lease is the backstop. Either way the run, and everything it
//     started, is ended by its guard (src/run-guard.js), a program of its own that also ends it if this helper dies.
//     If the guard dies, this helper does it.
//   - "Stopped" is said only once nothing of the run was left. Anything less is "not sure".
//   - What it found goes back as an ordinary signed reply that ends the task in the same write, and the board refuses it
//     after an off. It's kept nowhere else.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanName } from '../plugin/hooks/core.js';
import { RUN_HELD, RUN_HELD_UNKNOWN, accountEmails, heldFor } from './account-email.js';
import { PassedOver, accountIn, accountStopped, ccdEnv, ranOut } from './ccd.js';
import { cantSignIn, ccdHere, ccdSoon, mayUseUsual, personEnv, taskLogin, tidyChecks, USUAL_LOGIN } from './claude-login.js';
import { LOGIN_DEAD } from './claude-words.js';
import { readLocks, savedLogin, usesSavedLogin } from './locks.js';
import { isRunning, startTime } from './proc.js';
import { RENEW_MS as LOGIN_MS, renewalLock, renewing } from './renewal.js';
import { hiddenError } from './client.js';
import { checkRunStart, outcome, prepareRun, removeRunFolder, resultText } from './run-claude.js';
import { sweep } from './run-guard.js';
import { saidYes } from './touch-id.js';

const GUARD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'run-guard.js');
export const RENEW_MS = 3000;
export const AT_ONCE = 2; // the board's limits too (convex/runs.ts); kept here so they hold with the board away
export const AN_HOUR = 10;
const HOUR = 3600_000;
const KEEP_MS = 7 * 24 * HOUR; // how long this laptop's records of runs stay
const ANSWER_MS = 15_000; // how long the board gets to say whether a run may start
const END_MS = 20_000; // how long a guard gets to say how a run ended: it gives up looking after 15 s. While it lets Claude renew the person's login first, it goes on by itself
const SWITCH_MS = 20_000; // how long a task waits for the first word on Code Red before it's a card
const MID = /^m_[0-9a-f]{24}$/;
const RID = /^r_[0-9a-f]{24}$/;
const LIVE = ['starting', 'running', 'stopping'];

const readJson = f => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};
const writePrivate = (f, data) => {
  const tmp = `${f}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, f);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
/** Time since a moment, by whichever clock moved further: the steady one stands still while a Mac sleeps. */
const moment = () => ({ steady: performance.now(), wall: Date.now() });
const since = m => Math.max(performance.now() - m.steady, Date.now() - m.wall);

export const runsDir = home => path.join(home, 'runs');
const configFile = home => path.join(runsDir(home), 'config.json');
/**
 * Whether this laptop runs tasks: { on, paused, tools, path }, where `tools` names the person's own MCP servers a run may
 * use. No file, or one that can't be read: it doesn't. On a Mac "on" counts only with the person's Touch ID over this
 * laptop and these tools (`yes`), so writing "on", or one more tool, into the file does nothing. Linux has no such check.
 */
export function readConfig(home, { platform = process.platform } = {}) {
  const c = readJson(configFile(home));
  const tools = Array.isArray(c?.tools) ? c.tools.filter(t => typeof t === 'string') : [];
  const yes = c?.yes ?? null;
  const on = c?.on === true && (platform !== 'darwin' || saidYes(yes, { did: readJson(path.join(home, 'identity.json'))?.did ?? '', tools }));
  return { version: 1, on, paused: c?.paused === true, tools, yes, path: typeof c?.path === 'string' ? c.path : null, at: c?.at ?? null };
}
export function writeConfig(home, config) {
  fs.mkdirSync(runsDir(home), { recursive: true, mode: 0o700 });
  writePrivate(configFile(home), { ...readConfig(home), ...config, version: 1 });
}
/** This laptop's records of its runs, newest first. No words of anyone's are in them. */
export function runRecords(home) {
  let names = [];
  try {
    names = fs.readdirSync(runsDir(home));
  } catch {}
  return names
    .filter(n => /^r_[0-9a-f]{24}\.json$/.test(n))
    .map(n => readJson(path.join(runsDir(home), n)))
    .filter(r => r && RID.test(r.rid ?? ''))
    .sort((a, b) => (b.started_at ?? 0) - (a.started_at ?? 0));
}
/** Starts in the last hour, and when the next one is free. */
export function hourOf(records, now = Date.now()) {
  const at = records.map(r => r.started_at).filter(t => t > now - HOUR).sort((a, b) => a - b);
  return { left: Math.max(0, AN_HOUR - at.length), next_at: at.length >= AN_HOUR ? at[at.length - AN_HOUR] + HOUR : null };
}

/** Why a task is a card and didn't run, in plain words. `code-red-off` and a laptop that isn't turned on say nothing: a
 * card is what a task is then. */
export const WHY_NOT = {
  'no-login': 'Code Red is on, but this laptop has no Claude login a task can use, so it didn’t run. In a terminal, sign Claude Code in (claude auth login), or save a login just for this (telepathy locks login).',
  'own-command': 'Code Red is on, but you chose your own command for Claude (telepathy locks claude), and tasks don’t use it, so it didn’t run. Save a login for tasks (telepathy locks login), or go back to plain Claude (telepathy locks claude default).',
  'old-claude': 'Code Red is on, but Claude Code here is too old for a task to use its login, so it didn’t run. In a terminal, run: claude update',
  'claude-silent': 'Code Red is on, but Claude Code here didn’t say how it signs in, so it didn’t run. See what this says in a terminal: claude auth status',
  'used-up': 'Code Red is on, but your Claude account has no usage left right now, so it didn’t run.',
  'no-room': 'Code Red is on, but ccd couldn’t give it a Claude account with room, so it didn’t run.',
  'new-laptop': 'Code Red is on, but this came from a laptop of theirs that yours doesn’t trust yet, so it didn’t run.',
  unverified: 'Code Red is on, but this task’s proof didn’t check out, so it didn’t run.',
  paused: 'Code Red is on, but you paused tasks on this laptop, so it didn’t run.',
  busy: 'It waits its turn: two tasks are running on this laptop. It starts by itself when one ends.',
  limit: 'It waits its turn: this laptop started ten tasks in the last hour. It starts by itself when the next one is free.',
  'before-code-red': 'It was sent before Code Red went on, so it didn’t run by itself.',
  'too-old': 'It’s more than a day old, so it didn’t run by itself.',
  sender: 'Code Red is on, but they may not give you tasks right now, so it didn’t run.',
  'ask-first': 'Code Red is on, but you approve things first on this laptop, so it waits for you.',
  'not-agreed': 'Code Red is on, but you chose not to let tasks run by themselves, so it waits for you.',
  'team-off': 'Code Red is on, but your team doesn’t let tasks run by themselves, so it waits for you.',
  'not-asked': 'Code Red is on, but you haven’t said yet whether tasks may run by themselves, so it waits for you. To answer, tell Claude “change my permissions”.',
  'old-board': 'Your team’s board can’t run tasks yet. That comes when its owner updates Telepathy.',
  'board-error': 'Code Red is on, but your team’s board couldn’t start this, so it waits for you. If the board is older than this Telepathy, its owner updates it with: telepathy setup',
  'no-switch': 'This laptop couldn’t hear whether Code Red is on, so it didn’t run.',
  'cannot-start': 'Your laptop took it but couldn’t start Claude for it, so it waits for you.',
  'login-ended': 'Code Red is on, but this laptop’s own Claude login has stopped working, so it didn’t run. Run `telepathy locks login` again.',
  'no-answer': 'Your team’s board didn’t answer, so it didn’t run.',
};
const TURN = new Set(['busy', 'limit']); // these wait for their turn; everything else is a card for good
const NEVER = new Set(['cannot-start', 'login-ended', 'no-login', 'claude-silent', 'used-up', 'no-room']); // taken, but Claude never did anything
const GONE = new Set(['other-laptop', 'another-chat', 'ended', 'not-found']); // someone has it, or it's over: no card from here

/** Why a run stopped before it finished, for the card it leaves. */
const STOPPED = {
  'code-red-off': 'Code Red went off',
  cancelled: 'its sender called it off',
  person: 'you stopped it',
  lease: 'your laptop lost touch with the team’s board',
  time: 'it ran for two hours, the longest a task may',
  'helper-stopped': 'Telepathy’s helper stopped',
  'not-agreed': 'you turned tasks that run by themselves off',
  'team-off': 'your team turned tasks that run by themselves off',
  'cannot-look': 'your laptop couldn’t see what it was running',
};

export class Runner {
  constructor({
    home,
    backend,
    tracer,
    owner = backend?.me ?? 'you',
    onCard = () => {}, // (m, note?, tried): show this task as a card; note: why, in plain words; tried: it ran here
    onStart = () => {}, // (mid): it runs now, so its card (if it had one) goes
    onChange = () => {},
    userHome = os.homedir(),
    command = ['claude'],
    ccd = soon => (soon ? ccdSoon : ccdHere)(readLocks(home).locks, { ...process.env, HOME: userHome, PATH: readConfig(home).path ?? process.env.PATH }, { ms: 3000 }), // ccd's full path, or null; `soon`: as a promise
    ccdStartMs = 60_000, // how long ccd, or a Claude on this laptop's own login, may take to start
    usual = () => taskLogin(command, this.usualEnv(), { soon: true }), // whether this laptop's Claude Code login works for a task (src/claude-login.js)
    onRanOut = () => {}, // the person's one Claude account had no usage left for a task
    model,
    extraEnv = {}, // tests only: a stand-in model's address
    allowApiKey = false, // tests only: the stand-in's made-up key
    prepare = prepareRun,
    allowed = () => null, // why this person or their team lets no task run by itself (a WHY_NOT code), for the status; the board decides
    byItself = () => ({ auto: true }), // whether the person asked to approve this sender's tasks first (permissions)
    renewMs = RENEW_MS,
    endMs = END_MS,
    tickMs = 1000,
    log = () => {},
  }) {
    Object.assign(this, { home, backend, tracer, owner, onCard, onStart, onChange, userHome, command, ccd, ccdStartMs, usual, onRanOut, model, extraEnv, allowApiKey, prepare, allowed, byItself, renewMs, log });
    this.dir = runsDir(home);
    this.queueDir = path.join(this.dir, 'queue');
    this.runs = new Map(); // rid -> what runs here now
    this.usedUp = new PassedOver(); // ccd accounts that turned out to be used up (src/ccd.js)
    this.starting = new Set(); // task ids being started
    this.rids = new Map(); // task id -> the id its run will have, so asking the board again asks for the same run
    this.carded = new Set(); // tasks waiting their turn whose card is already up
    this.switch = undefined; // Code Red as last heard; undefined: not heard yet
    Object.assign(this, { tickMs, endMs });
  }

  // ---------- What it's doing ----------

  /** True from before a run starts until its end has been told (or kept to tell): nothing may replace this program. */
  get working() {
    return this.runs.size > 0 || this.starting.size > 0 || !!this.recovering;
  }
  /** Turned on, this laptop's helper stays when the last chat closes: tasks come with no chat open. */
  get staysUp() {
    return readConfig(this.home).on;
  }

  status() {
    const c = readConfig(this.home);
    const hour = hourOf(runRecords(this.home));
    const off = this.switch && !this.switch.on;
    const code = !c.on
      ? 'not-on'
      : c.paused
        ? 'paused'
        : this.allowed()
          ? this.allowed()
          : this.loginProblem()
            ? this.loginProblem()
            : !this.switch
              ? 'no-switch'
              : off
                ? 'code-red-off'
                : this.oldBoard > Date.now()
                  ? 'old-board'
                  : this.runs.size >= AT_ONCE
                    ? 'busy'
                    : !hour.left
                      ? 'limit'
                      : null;
    return {
      on: c.on,
      paused: c.paused,
      code_red: this.switch ? (this.switch.on ? 'on' : 'off') : 'unknown',
      running: [...this.runs.values()].map(r => ({ rid: r.rec.rid, mid: r.rec.mid, from_name: r.rec.from_name, state: r.rec.state, started_at: r.rec.started_at })),
      waiting: this.queued().length - this.runs.size,
      starts_left: hour.left,
      next_at: hour.next_at,
      why_not: code ? { code, words: WHY_NOT[code] ?? null } : null,
    };
  }

  save(rec) {
    try {
      writePrivate(path.join(this.dir, `${rec.rid}.json`), rec);
    } catch (e) {
      this.log(`run ${rec.rid}: its record couldn’t be kept (${e.code ?? 'error'})`);
    }
  }

  // ---------- Its life in the helper ----------

  start() {
    for (const d of [this.dir, this.queueDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    this.prune();
    tidyChecks();
    this.heardBy = Date.now() + SWITCH_MS;
    // Only a run that was left makes the helper busy with settling it.
    const left = runRecords(this.home).filter(r => LIVE.includes(r.state));
    if (readConfig(this.home).on) void this.lookLogin(); // so the first task doesn't wait for ccd to say its version
    if (left.length)
      this.recovering = this.recover(left).finally(() => {
        this.recovering = null;
        void this.pump();
      });
    else void this.tellEnds();
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.timer.unref?.();
    return this;
  }

  /** Records a week old go. */
  prune() {
    this.pruned = Date.now();
    for (const r of runRecords(this.home))
      if ((r.ended_at ?? r.started_at ?? 0) < Date.now() - KEEP_MS && !LIVE.includes(r.state))
        for (const f of [`${r.rid}.json`, `${r.rid}.end.json`]) fs.rmSync(path.join(this.dir, f), { force: true });
  }

  tick() {
    if (Date.now() - this.pruned > HOUR) this.prune();
    // Turned off by a command that couldn't reach this helper: the file says so all the same.
    if (this.runs.size && !readConfig(this.home).on) void this.stopRuns();
    if (this.queued().length > this.runs.size) void this.pump();
    if (this.untold && Date.now() >= this.untold) void this.tellEnds();
  }

  /** The helper is stopping: nothing new starts. */
  quiesce() {
    this.quiet = true;
  }

  /** Ends what runs and says how it ended. Resolves once nothing is left, or it's kept as not sure. */
  async close() {
    this.quiet = true;
    clearInterval(this.timer);
    const until = Date.now() + this.endMs;
    for (const r of this.runs.values()) this.stop(r, 'helper-stopped');
    while (this.working && Date.now() < until) await sleep(50);
  }

  /** Whether a run here has a Claude login: the one saved for it, else the person's ccd accounts, else this laptop's Claude
   * Code login. Whether that last one works is asked when a task starts (begin). */
  hasLogin() {
    return this.allowApiKey || !!savedLogin(this.home) || !!this.ccd() || mayUseUsual(readLocks(this.home).locks);
  }
  /** Why no task can sign in here, as far as was last heard: a WHY_NOT code, or null. */
  loginProblem() {
    if (!this.hasLogin()) return 'own-command';
    return this.cantUse && !savedLogin(this.home) && !this.ccd() ? this.cantUse : null;
  }
  /** What this laptop's Claude Code login is asked with: a run's own PATH and home, nothing of this helper's chat. */
  usualEnv() {
    return { ...process.env, HOME: this.userHome, PATH: readConfig(this.home).path ?? process.env.PATH, ...this.extraEnv };
  }
  /** Why a task can't sign in with this laptop's Claude Code login, asked now, or null. Kept for the status only. */
  async lookUsual() {
    this.cantUse = mayUseUsual(readLocks(this.home).locks) ? cantSignIn(await (async () => this.usual())().catch(() => null)) : 'own-command';
    return this.cantUse;
  }
  /** Looks again at the login a task would have, for the status: `ms` at most. */
  async lookLogin(ms = 0) {
    if (this.allowApiKey || savedLogin(this.home)) return;
    const look = (this.looking ??= (async () => (await this.ccd(true)) || (await this.lookUsual()))().catch(() => {}).finally(() => (this.looking = null)));
    await Promise.race([look, sleep(ms)]);
  }

  /** A command changed this laptop's settings. */
  reload() {
    if (!readConfig(this.home).on) void this.stopRuns();
    void this.pump();
    this.onChange();
  }

  // ---------- What comes in ----------

  /** The team's switch, live. An off, or a newer on, ends what runs under the old one at once. */
  setSwitch(state) {
    this.switch = state;
    for (const r of this.runs.values()) if (!state.on || state.activation !== r.rec.activation) this.stop(r, 'code-red-off');
    void this.pump();
    this.onChange();
  }

  /** The board says a task changed: one that runs here and was called off stops, and one that waits its turn here is off
   * the queue once anyone has it or it has ended. What this laptop's own runs do is known here already. */
  taskChanged(t) {
    if (t.state === 'cancelled') for (const r of this.runs.values()) if (r.rec.mid === t.id) this.stop(r, 'cancelled');
    if (t.state === 'waiting' || (t.state !== 'cancelled' && t.here && t.how === 'laptop')) return;
    if (!this.isRunningTask(t.id)) this.unqueue(t.id);
  }

  isRunningTask(mid) {
    return this.starting.has(mid) || [...this.runs.values()].some(r => r.rec.mid === mid);
  }

  /** Why this task may not run here, before the board is asked; null when it may. */
  cantTake(m) {
    const c = readConfig(this.home);
    if (!c.on) return 'not-on';
    if (!this.switch) return Date.now() < (this.heardBy ?? Infinity) ? 'not-heard' : 'no-switch';
    if (!this.switch.on) return 'code-red-off';
    if (c.paused) return 'paused';
    if (m.verified !== true) return 'unverified';
    if (m.new_device) return 'new-laptop';
    if (!this.hasLogin()) return 'own-command';
    if (this.oldBoard > Date.now()) return 'old-board';
    return null;
  }

  /**
   * A task just arrived. { kept: true }: it's on disk here, and either runs or comes back through onCard. Otherwise it's
   * a card right away, with a note when there's something to say.
   */
  offer(m) {
    if (m.kind !== 'task' || !MID.test(m.id ?? '')) return { kept: false };
    const why = this.cantTake(m);
    if (why && why !== 'not-heard') return { kept: false, note: WHY_NOT[why] };
    this.lastQueued = Math.max(Date.now(), (this.lastQueued ?? 0) + 1); // two in the same moment keep their order
    try {
      fs.writeFileSync(path.join(this.queueDir, `${m.id}.json`), JSON.stringify({ ...m, queued_at: this.lastQueued }), { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    void this.pump();
    return { kept: true };
  }

  queued() {
    let names = [];
    try {
      names = fs.readdirSync(this.queueDir);
    } catch {}
    return names
      .filter(n => n.endsWith('.json'))
      .map(n => readJson(path.join(this.queueDir, n)))
      .filter(q => q && MID.test(q.id ?? ''))
      .sort((a, b) => (a.queued_at ?? 0) - (b.queued_at ?? 0));
  }
  unqueue(mid) {
    if (!MID.test(mid)) return;
    fs.rmSync(path.join(this.queueDir, `${mid}.json`), { force: true });
    this.carded.delete(mid);
    this.rids.delete(mid);
  }

  /** It doesn't run here: a card, and off the queue. */
  toCard(q, note, tried = false) {
    this.unqueue(q.id);
    this.onCard(q, note, tried);
  }

  /** Works through what waits, oldest first: each starts, waits its turn, or becomes a card. */
  async pump() {
    if (this.quiet || this.recovering) return;
    if (this.pumping) return void (this.again = true);
    this.pumping = true;
    try {
      do {
        this.again = false;
        for (const q of this.queued()) {
          if (this.quiet) return;
          if (this.isRunningTask(q.id)) continue;
          let why = this.cantTake(q);
          if (why === 'not-heard') continue; // the switch's first word is on its way
          if (!why && this.runs.size + this.starting.size >= AT_ONCE) why = 'busy';
          if (!why && !hourOf(runRecords(this.home)).left) why = 'limit';
          if (!why && this.notBefore > Date.now()) why = 'limit'; // the board's own count said so
          if (!why) why = await this.begin(q);
          if (!why) continue;
          if (GONE.has(why)) this.unqueue(q.id);
          else if (!TURN.has(why)) this.toCard(q, WHY_NOT[why]);
          else if (!this.carded.has(q.id)) {
            this.carded.add(q.id);
            this.onCard(q, WHY_NOT[why]);
          }
        }
      } while (this.again && !this.quiet);
    } catch (e) {
      this.log(`tasks: ${e.message}`);
    } finally {
      this.pumping = false;
    }
  }

  // ---------- One run ----------

  /** Asks the board, once more or for the first time, and starts the run on its yes. Returns why not, or null. */
  async begin(q) {
    this.starting.add(q.id);
    try {
      // Trust is checked again now, not taken from when the task arrived.
      const now = this.backend.verify ? await this.backend.verify(q).catch(() => ({ ok: false })) : { ok: true };
      if (!now.ok) return 'unverified';
      if (now.newDevice) return 'new-laptop';
      const asked = await this.byItself(this.home, { kind: 'task', from: q.from });
      // It waits either way: their own no, or the team's, is the reason said when there is one.
      if (!asked.auto) return this.allowed() ?? asked.why ?? 'ask-first';
      const token = savedLogin(this.home);
      const ccd = token || this.allowApiKey ? null : await this.ccd(true);
      const usual = !token && !ccd && !this.allowApiKey;
      const cant = usual ? await this.lookUsual() : null;
      if (cant) return cant;

      const rid = this.rids.get(q.id) ?? 'r_' + randomBytes(12).toString('hex');
      this.rids.set(q.id, rid);
      const at = moment();
      const asking = this.backend.runs.start(q.id, rid);
      let r;
      try {
        r = await Promise.race([asking, new Promise(done => setTimeout(done, ANSWER_MS, 'late').unref())]);
      } catch (e) {
        if (/Could not find/i.test(String(e?.message ?? ''))) {
          this.oldBoard = Date.now() + HOUR; // its owner may update it any time: asked again then
          return 'old-board';
        }
        this.log(`task ${q.id}: the board didn’t say (${e.code ?? 'error'})`);
        // An online board keeps its errors to itself: this one may be from before runs, or just have failed this once.
        return hiddenError(e) ? 'board-error' : 'no-answer';
      }
      if (r === 'late') {
        // A yes that comes after this laptop gave up starts nothing: the board gets the task back.
        asking.then(late => late?.ok && this.backend.runs.giveBack(rid)).catch(() => {});
        return 'no-answer';
      }
      if (!r.ok) {
        if (r.why === 'limit') this.notBefore = Date.now() + Math.min(r.retry_ms ?? 60_000, HOUR);
        return r.why;
      }
      return await this.launch(q, { rid, token, ccd, usual, at, lease: r });
    } finally {
      this.starting.delete(q.id);
    }
  }

  async launch(q, { rid, token, ccd = null, usual = false, at, lease }) {
    const rec = { rid, mid: q.id, from: q.from, from_name: cleanName(q.from_name ?? 'someone'), state: 'starting', why: null, activation: lease.activation, started_at: Date.now(), ended_at: null, helper: { pid: process.pid, started: startTime(process.pid) }, guard: null, told: false };
    const giveBack = async why => {
      Object.assign(rec, { state: 'not-started', why, ended_at: Date.now(), told: true });
      this.save(rec);
      await this.backend.runs.giveBack(rid).catch(() => {});
      return why;
    };
    // Things may have changed while the board was answering: the switch, or this laptop's own settings.
    if (this.quiet || !this.switch?.on || this.switch.activation !== lease.activation) return giveBack('code-red-off');
    const not = this.cantTake(q);
    if (not) return giveBack(not);
    this.save(rec);
    const trace = this.tracer?.start({ mid: q.id, trace: q.trace, work: 'run', since: q.queued_at });
    trace?.step('wait', { at: q.queued_at }).end();
    let made;
    let child;
    try {
      const { locks } = readLocks(this.home);
      const config = readConfig(this.home);
      made = await this.prepare({
        rid,
        home: this.home,
        userHome: this.userHome,
        task: { id: q.id, text: q.text },
        from_name: rec.from_name,
        owner: this.owner,
        token,
        command: ccd ? [ccd] : this.command, // through ccd, the login never passes through here (src/ccd.js)
        path: config.path ?? process.env.PATH,
        tools: config.tools,
        env: process.env,
        model: this.model ?? locks.model,
        extraEnv: { ...this.extraEnv, ...(ccd ? ccdEnv({ ...process.env, HOME: this.userHome }, this.usedUp.list()) : {}), ...(usual ? USUAL_LOGIN : {}), ...(trace ? { TRACEPARENT: trace.traceparent } : {}) },
      });
      const left = lease.lease_ms - since(at);
      if (left <= 0) throw new Error('the board’s yes ran out before the run could start');
      // Its own session, so a signal meant for the helper never reaches it. Everything it needs goes down its standard
      // input: nothing on a command line, and the login nowhere on disk.
      child = spawn(process.execPath, ['--no-warnings', GUARD], {
        detached: true,
        cwd: made.dir,
        env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: this.userHome },
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      child.on('error', () => {});
      child.stdin.on('error', () => {});
      child.stdin.write(JSON.stringify({ rid, ...made.spec, ...(usual ? { lock: renewalLock(this.userHome) } : {}), lease_ms: left, run_ms: lease.run_ms, dir: made.dir, end_file: path.join(this.dir, `${rid}.end.json`) }) + '\n');
    } catch (e) {
      this.log(`run ${rid}: didn’t start (${e.message})`);
      trace?.finish('error', { why: 'other' });
      this.tidy(rid, made);
      return giveBack('cannot-start');
    }
    const run = { rec, q, child, made, trace, ccd: !!ccd, usual, result: null, end: null };
    if (usual) run.emails = this.usualEmails();
    Object.assign(rec, { state: 'running', guard: { pid: child.pid, started: startTime(child.pid) }, dir: made.dir });
    this.save(rec);
    this.runs.set(rid, run);
    this.log(`run ${rid}: started for task ${q.id}`);
    trace?.step('start');
    this.follow(run);
    this.renew(run);
    // ccd looks at each account before it starts one, and Claude Code asks the keychain. One that never gets there doesn't
    // hold the task for hours.
    if (ccd || usual)
      run.slowly = setTimeout(() => {
        if (run.init || run.done || run.stopWhy) return;
        run.slow = true;
        this.stop(run, 'other');
      }, this.ccdStartMs);
    this.carded.delete(q.id);
    this.onStart(q.id);
    this.onChange();
    return null;
  }

  /** The guard's lines: what Claude does (for the trace and the result), and how it ended. */
  follow(run) {
    const { child, rec } = run;
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('error', () => {});
    child.stdout.on('data', d => {
      buf += d;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const raw = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let ev;
        try {
          ev = JSON.parse(raw);
        } catch {
          continue;
        }
        if (ev.ev === 'started') {
          rec.claude = { pid: ev.pid, started: startTime(ev.pid) };
          this.save(rec);
        } else if (ev.ev === 'claude') this.heard(run, ev.event);
        else if (ev.ev === 'end') run.end = ev;
      }
    });
    child.on('close', () => void this.over(run));
  }

  heard(run, event) {
    if (event?.type === 'system' && event.subtype === 'init' && !run.init) {
      run.init = true;
      const wrong = checkRunStart(event, { allowApiKey: this.allowApiKey, servers: run.made.servers });
      if (wrong.length) {
        this.log(`run ${run.rec.rid}: stopped at its start (${wrong.join('; ')})`);
        run.wrong = true;
        return this.stop(run, 'other');
      }
    }
    if (event?.type === 'assistant' && event.message?.content?.some?.(c => c.type === 'tool_use')) run.acted = true;
    if (event?.type === 'result') run.result = event;
    run.trace?.follow(event);
  }

  /** Asks the board to go on, every few seconds, one question at a time. Only its yes renews; its no stops the run. */
  renew(run) {
    const ask = async () => {
      if (run.asking || run.done) return;
      run.asking = true;
      const at = moment();
      try {
        const r = await this.backend.runs.renew(run.rec.rid);
        if (!r.ok) this.stop(run, r.why ?? 'other');
        else if (!run.stopWhy) this.tell(run, { op: 'lease', ms: Math.max(0, r.lease_ms - since(at)) });
      } catch (e) {
        // A refusal in words (cut off from the team, no such run) is a no. Anything else is silence, and the lease runs
        // out by itself.
        if (e?.code && !['error', 'no-answer', 'stale'].includes(e.code)) this.stop(run, 'other');
      } finally {
        run.asking = false;
      }
    };
    run.renewing = setInterval(ask, this.renewMs);
  }

  tell(run, line) {
    if (run.child.stdin.writable) run.child.stdin.write(JSON.stringify(line) + '\n');
  }

  stop(run, why) {
    if (run.stopWhy) return;
    run.stopWhy = why;
    if (run.end) return; // it's over already: only its result is on the way, and that doesn't go now
    this.tell(run, { op: 'stop', why });
    run.rec.state = 'stopping';
    this.save(run.rec);
    this.onChange();
  }

  /** Stops one run, or all of them, for the person. Resolves { stopped, not_sure } once they're gone or time is up. */
  async stopRuns(rid) {
    const mine = [...this.runs.values()].filter(r => !rid || r.rec.rid === rid);
    for (const r of mine) this.stop(r, 'person');
    const until = Date.now() + this.endMs;
    while (mine.some(r => !r.done) && Date.now() < until) await sleep(50);
    return { stopped: mine.filter(r => r.gone).map(r => r.rec.rid), not_sure: mine.filter(r => !r.gone).map(r => r.rec.rid) };
  }

  /** Removes a run's folder. One that can't be removed is only that: what the run found still goes back. */
  tidy(rid, made) {
    try {
      made?.cleanup();
    } catch (e) {
      this.log(`run ${rid}: its folder is still there (${e.code ?? 'error'})`);
    }
  }

  /** Claude never did anything here: it couldn't be started, or its login doesn't work. Why, or null. */
  neverRan(run) {
    if (run.slow && run.gone && !run.init) return run.ccd ? 'no-room' : 'claude-silent';
    if (run.stopWhy || run.acted || !run.gone) return null;
    if (run.end?.why === 'cannot-start') return 'cannot-start';
    // ccd named no account and started nothing, or the account it had couldn't go on from the first word.
    if (run.ccd && run.end && !run.end.why && (!run.init || accountStopped(run.result))) {
      const used = accountIn(run.end.stderr);
      if (used) this.usedUp.add(used); // the next task goes to another one
      return 'no-room';
    }
    if (run.end?.why || !run.result?.is_error) return null;
    if (LOGIN_DEAD.test(String(run.result.result ?? ''))) return run.usual ? 'no-login' : 'login-ended';
    return ranOut(run.result) ? 'used-up' : null;
  }

  /** The guard has ended: the result goes back, or the stop is told. */
  async over(run) {
    const { rec, q, made, trace } = run;
    try {
      let end = run.end;
      if (!end) {
        // The guard died before it could say anything: what it was watching ends here.
        this.log(`run ${rec.rid}: its guard died`);
        const left = await sweep({ rid: rec.rid, pids: [rec.claude], claude: rec.claude, dir: made.dir, lock: renewalLock(this.userHome) }).catch(() => ({ gone: false, left: [] }));
        end = { why: run.stopWhy ?? 'other', ...left };
      }
      run.gone = end.gone === true;
      this.tidy(rec.rid, made);
      const why = run.stopWhy ?? end.why ?? (run.gone ? null : 'other');
      const never = this.neverRan(run);
      if (never) {
        // Nothing of the task was done, so it's as if this laptop had never taken it.
        const back = await Promise.race([this.backend.runs.giveBack(rec.rid).then(() => true, () => false), sleep(5000)]);
        Object.assign(rec, back ? { state: 'not-started', why: never, told: true } : { state: 'stopped', why: never });
        trace?.finish('error', { why: ['login-ended', 'no-login'].includes(never) ? 'no-login' : 'other' });
        if (never === 'used-up' && run.usual) this.onRanOut();
      } else if (!why) await this.sendBack(run);
      else {
        Object.assign(rec, { state: run.gone ? 'stopped' : 'unknown', why });
        trace?.finish(why === 'time' ? 'timeout' : 'stopped', { why: why === 'time' ? 'timeout' : run.wrong ? 'locks' : why === 'helper-stopped' ? 'helper-stopped' : 'stopped' });
      }
    } catch (e) {
      this.log(`run ${rec.rid}: ${e.message}`);
      Object.assign(rec, { state: run.gone ? 'stopped' : 'unknown', why: rec.why ?? 'other' });
      trace?.finish('error', { why: 'other' });
    } finally {
      clearInterval(run.renewing);
      clearTimeout(run.slowly);
      run.done = true;
      rec.ended_at = Date.now();
      delete rec.dir;
      this.save(rec);
      fs.rmSync(path.join(this.dir, `${rec.rid}.end.json`), { force: true });
      if (!rec.told) await Promise.race([this.tellEnds(), sleep(5000)]);
      this.log(`run ${rec.rid}: ${rec.state}${rec.why ? ` (${rec.why})` : ''}`);
      if (rec.state === 'done' || rec.why === 'cancelled') this.unqueue(q.id);
      else this.toCard(q, NEVER.has(rec.why) ? WHY_NOT[rec.why] : afterWords(rec), true);
      this.runs.delete(rec.rid);
      this.onChange();
      void this.pump();
      void this.tracer?.flush?.();
    }
  }

  /** What it found goes to the task's sender, and ends the task, in one write the board refuses after an off. */
  async sendBack(run) {
    const { rec, q, trace } = run;
    const out = outcome(run.result);
    let { text } = resultText({ ends: out.ends, body: out.body, owner: this.owner });
    // The address of the account it ran as, if Claude Code can name it, never goes. On this laptop's Claude Code login,
    // where the address is usually known, no real-looking one does when it isn't.
    const held = heldFor(text, await (run.emails ?? this.accountEmails()), { unknown: run.usual ? 'like' : 'go' });
    if (held) {
      this.log('held', { rid: rec.rid, why: held });
      text = resultText({ ends: out.ends, body: held === 'account-email' ? RUN_HELD : RUN_HELD_UNKNOWN, owner: this.owner }).text;
    }
    const step = trace?.step('send');
    const until = Date.now() + 60_000;
    for (;;) {
      try {
        await this.backend.send(q.from, text, { kind: 'result', replyTo: q.id, session: rec.rid, ends: out.ends, ...(q.trace ? { trace: q.trace } : {}) });
        break;
      } catch (e) {
        if (e?.code === 'ended' && e.state !== 'cancelled') break; // an earlier try did reach the board
        if (e?.code === 'secret') {
          // The board still saw something like a key in it: the sender hears how it ended, and none of the words.
          text = resultText({ ends: out.ends, body: 'What it found isn’t here: it looked like it had a key or a password in it.', owner: this.owner }).text;
          continue;
        }
        const silent = !e?.code || ['error', 'no-answer', 'stale'].includes(e.code);
        if ((silent || e.code === 'limit') && Date.now() < until && !run.stopWhy) {
          await sleep(2000);
          continue;
        }
        step?.end('error');
        // A board from before it said why only refused after an off.
        const refused = { stopped: STOPPED[e?.why] ? e.why : 'code-red-off', ended: 'cancelled' }[e?.code] ?? 'not-sent';
        Object.assign(rec, { state: 'stopped', why: run.stopWhy ?? (silent ? 'lease' : refused) });
        trace?.finish('stopped', { why: 'stopped' });
        return;
      }
    }
    step?.end('ok');
    Object.assign(rec, { state: out.ends, why: out.why ?? null, told: true });
    trace?.finish(out.ends === 'failed' ? 'error' : 'ok', out.ends === 'failed' ? { why: 'claude' } : {});
  }

  /** The address(es) of the account runs sign in with, as Claude Code itself reports them (src/account-email.js): signed in
   * as a run is, with the saved login in a folder of its own. Only for plain claude; null when they can't be read. */
  async accountEmails() {
    const token = savedLogin(this.home);
    if (!token || !usesSavedLogin(this.command)) return null;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telepathy-status-'));
    try {
      // As a run's own Claude Code is started (src/run-claude.js RUN_ENV): no traffic it doesn't need, no update.
      const env = { ...personEnv(process.env), HOME: this.userHome, CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', ...this.extraEnv };
      return await accountEmails({ command: this.command, env, cwd: dir, token });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The same for this laptop's Claude Code login, asked in its usual folder, where Claude Code keeps the address. */
  usualEmails() {
    const env = { ...personEnv(this.usualEnv()), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', ...this.extraEnv };
    return accountEmails({ command: this.command, env });
  }

  /** Runs that ended without a result: the board is told, again and again until it has heard. */
  async tellEnds() {
    if (this.telling) return this.telling;
    const wait = runRecords(this.home).filter(r => !r.told && ['stopped', 'unknown'].includes(r.state));
    this.untold = wait.length ? Date.now() + 10_000 : 0; // looked at again then, if the board can't be told now
    if (!wait.length) return;
    this.telling = (async () => {
      for (const rec of wait) {
        try {
          await this.backend.runs.ended(rec.rid, { gone: rec.state === 'stopped', why: rec.why ?? 'other' });
        } catch (e) {
          if (!e?.code || ['error', 'no-answer'].includes(e.code)) return; // the board is away: next time
        }
        const run = this.runs.get(rec.rid);
        if (run) run.rec.told = true;
        this.save({ ...(run?.rec ?? rec), told: true });
      }
    })().finally(() => (this.telling = null));
    return this.telling;
  }

  /**
   * Runs this laptop's last helper left behind (it crashed, or the laptop restarted). Their guards end them by themselves;
   * one that can't say so is swept here. What they got done isn't known, so each is "not sure", never done.
   */
  async recover(leftovers) {
    for (const left of leftovers) {
      // The helper before this one may still be there, letting its run finish before it stops (daemon --stop): it says how
      // that one ends. It takes 50 s at most.
      const { helper } = left;
      const owned = () => helper?.pid && helper.pid !== process.pid && isRunning(helper.pid) && startTime(helper.pid) === helper.started;
      const now = () => readJson(path.join(this.dir, `${left.rid}.json`)) ?? left;
      for (const by = Date.now() + 60_000; LIVE.includes(now().state) && owned() && Date.now() < by; ) await sleep(500);
      const rec = now();
      if (!LIVE.includes(rec.state)) continue;
      const endFile = path.join(this.dir, `${rec.rid}.end.json`);
      if (rec.state !== 'starting') {
        // Its guard may be letting Claude renew the person's login, and has its usual time from when that's done.
        const lock = renewalLock(this.userHome);
        const most = Date.now() + LOGIN_MS + this.endMs;
        let until = Date.now() + this.endMs;
        const guarded = () => rec.guard?.pid && isRunning(rec.guard.pid) && startTime(rec.guard.pid) === rec.guard.started;
        while (!readJson(endFile) && guarded() && Date.now() < until) {
          await sleep(200);
          if (renewing(lock, true)) until = Math.min(Date.now() + this.endMs, most);
        }
        if (!readJson(endFile)?.gone) {
          await sweep({ rid: rec.rid, pids: [rec.claude, rec.guard], claude: rec.claude, dir: rec.dir, lock }).catch(() => {});
        }
        if (rec.dir && path.basename(rec.dir).startsWith('telepathy-run-')) this.tidy(rec.rid, { cleanup: () => removeRunFolder(rec.dir) });
      }
      const q = this.queued().find(x => x.id === rec.mid);
      if (rec.state === 'starting') {
        // Nothing of it ever ran: the task goes back, and is looked at again like any other.
        Object.assign(rec, { state: 'not-started', why: 'helper-stopped', told: true });
        await Promise.race([this.backend.runs.giveBack(rec.rid).catch(() => {}), sleep(5000)]);
      } else {
        Object.assign(rec, { state: 'unknown', why: 'helper-stopped' });
        if (q) this.toCard(q, afterWords(rec), true);
      }
      rec.ended_at = Date.now();
      delete rec.dir;
      this.save(rec);
      fs.rmSync(endFile, { force: true });
    }
    void this.tellEnds();
  }
}

/** What a task's card says after this laptop tried it and it didn't end as done. */
function afterWords(rec) {
  if (rec.state === 'blocked') return 'Your laptop tried this and got stuck. Its sender has what it said. You can still do it yourself.';
  if (rec.state === 'failed') return 'Your laptop tried this and didn’t finish. Its sender knows. You can still do it yourself.';
  const why = STOPPED[rec.why];
  const knows = rec.told ? 'Its sender knows.' : 'Its sender hears once your laptop reaches the team’s board.';
  if (rec.why === 'not-sent') return `Your laptop did this, but what it found couldn’t be sent. ${knows} Look before you do it again.`;
  if (rec.state === 'stopped') return `Your laptop was doing this and stopped before it finished${why ? `: ${why}` : ''}. ${knows} Some of it may be done already.`;
  return `Your laptop was doing this, and it isn’t sure how it ended${why ? `: ${why}` : ''}. Some of it may be done already, so look before you do it again.`;
}
