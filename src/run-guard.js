// The guard: a small program of its own, one per run, that starts Claude for a teammate's task and ends it, and
// everything it started, on time. It's separate so that a run still ends when Telepathy's helper crashes or hangs.
//
//   - what it's told: everything comes on its standard input, one JSON per line, nothing on its command line. The first
//              line says what to run and carries the login and the prompt: they go down private pipes to Claude, and
//              are never logged, never on disk, never in an error. Later lines renew the lease, or say stop.
//   - when it ends a run: it's told to; the lease isn't renewed in time; its time is up; the helper's end closes; or it
//              can't list processes any more. A run that finishes by itself is cleared the same way.
//   - how:     TERM, 1.5 s, then KILL. What it knew at its last look is ended at once, however slow the Mac is to look
//              again; then it looks until two whole looks in a row find nothing. After 15 s it gives up and says so
//              (gone: false) with what's left.
//
// A run is the same user of the Mac as everything else, so nothing marks for certain what it started. Three nets do:
//   1. the tree: about once a second, every process under Claude, and every process group one of those led, kept by its
//      number and start time, so a child is still known after its parent has gone.
//   2. the mark: TELEPATHY_RUN=<rid> in a program's environment, which children inherit.
//   3. the folder: a program working in the run's own folder, or with its input or output there.
// Nothing is ever ended by its name, and a number and its start time are checked together just before each signal.
//
// What can still get away:
//   - a program that slips all three at once: it left Claude's tree between two looks (its parent gone within about a
//     second, in a session of its own), works outside the run's folder with no input or output there, and its mark can't
//     be read. macOS hides the environment of Apple's own programs (/bin/sleep, /bin/bash), a program that renames
//     itself hides its own (node's process.title does this), and one can be started without the mark.
//   - what a run asks something else to start: a launchd or cron job, an app opened with `open`, a container, another
//     computer. That isn't under Claude, and carries no mark.
//   - a program that became another user (sudo): it isn't listed here, and couldn't be ended if it were.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRunning, startTime } from './proc.js';

const MARK = 'TELEPATHY_RUN';
const LOGIN_FD = 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR';
const LOOK_MS = 1000; // how often the tree is looked at while a run goes on
const NETS_MS = 15_000; // and the other two nets, which cost several times as much
const GRACE_MS = 1500; // between TERM and KILL
// The most a Claude renewing the person's own login is waited for. One took 13 s, and for ten of them the new login was in
// its memory alone.
const RENEW_MS = 60_000;
const KEEPER = 'security'; // the Mac's program that Claude Code has write the new login in the keychain
const UNTIL_MS = 15_000; // when clearing gives up, counted from the end of a renewal: on a very busy Mac one look can take seconds
const ROUND_MS = 250; // between two looks while clearing
const BLIND = 3; // this many failed looks in a row, and it can't look
const RID = /^[A-Za-z0-9_-]{4,64}$/;
const WHY = /^[a-z-]{1,40}$/;
const LONGEST_LINE = 64 * 1024 * 1024;

const MAC = process.platform === 'darwin';
const UID = process.getuid?.() ?? 0;
const PS = process.env.TELEPATHY_GUARD_PS || '/bin/ps'; // tests put one here that fails
const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * Counts from now, on whichever clock moved further: the steady one stops while a Mac sleeps, and the wall clock can be
 * set back. A lease must lapse on either.
 */
export function stopwatch({ steady = () => performance.now(), wall = Date.now } = {}) {
  const s = steady();
  const w = wall();
  return () => Math.max(steady() - s, wall() - w);
}

// ---- Looking: who runs, who carries the mark, who is in the folder. Each gives null when it couldn't look.

/** What a system tool prints, or null. It runs outside the run's folder with an environment of its own, so it's never taken for the run's. */
const ask = (cmd, args, ms, { lang = 'C', partial = false } = {}) =>
  new Promise(resolve => {
    const late = setTimeout(() => resolve(null), ms + 200); // one that doesn't even end when killed
    const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: lang, TZ: 'UTC' }; // start times read the same wherever the Mac travels
    try {
      // A whole number of ms: execFile throws on a fraction, and that would look like a Mac that can't list processes.
      execFile(cmd, args, { cwd: '/', env, timeout: Math.ceil(ms), killSignal: 'SIGKILL', maxBuffer: 256 * 1024 * 1024 }, (e, stdout) => {
        clearTimeout(late);
        resolve(!e || (partial && e.code === 1 && stdout) ? stdout : null);
      });
    } catch {
      clearTimeout(late);
      resolve(null);
    }
  });

const readFile = f => {
  try {
    return fs.readFileSync(f, 'utf8');
  } catch {
    return null; // gone meanwhile, or not ours to read
  }
};
const readLink = f => {
  try {
    return fs.readlinkSync(f);
  } catch {
    return null;
  }
};
/** This user's process numbers on Linux, which has all of this in /proc. */
const linuxPids = () => {
  try {
    return fs.readdirSync('/proc').filter(d => /^\d+$/.test(d) && fs.statSync(`/proc/${d}`, { throwIfNoEntry: false })?.uid === UID).map(Number);
  } catch {
    return [];
  }
};

const START = String.raw`(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)`; // Tue Dec 22 13:07:26 2026
const ROW = new RegExp(String.raw`^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+${START}\s*(.*?)\s*$`);
const COMMAND = new RegExp(String.raw`^\s*(\d+)\s+${START}\s(.*)$`);
/** A process is its number and its start time together: a number alone may be another program's by now. */
const keyOf = (pid, started) => `${pid} ${started.replace(/\s+/g, ' ')}`;

/** Everything this user runs: [{ pid, ppid, pgid, state, name, key }]. */
async function list(ms) {
  let rows;
  if (MAC) {
    const text = await ask(PS, ['-U', String(UID), '-o', 'pid=,ppid=,pgid=,stat=,lstart=,ucomm='], ms);
    rows = (text ?? '')
      .split('\n')
      .map(l => ROW.exec(l))
      .filter(Boolean)
      .map(([, pid, ppid, pgid, state, started, name]) => ({ pid: +pid, ppid: +ppid, pgid: +pgid, state, name, key: keyOf(pid, started) }));
  } else {
    rows = linuxPids().flatMap(pid => {
      const stat = readFile(`/proc/${pid}/stat`);
      if (!stat) return [];
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return [{ pid, ppid: +f[1], pgid: +f[2], state: f[0], name: stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')), key: keyOf(pid, f[19]) }];
    });
  }
  return rows.some(r => r.pid === process.pid) ? rows : null; // a list without the one asking isn't a list
}

/** The keys of the programs with `mark` in their environment, as a whole value. One that only names it in its arguments isn't one. */
async function withMark(mark, ms) {
  if (!MAC) {
    return linuxPids().flatMap(pid => {
      const started = readFile(`/proc/${pid}/environ`)?.split('\0').includes(mark) && readFile(`/proc/${pid}/stat`);
      return started ? [keyOf(pid, started.slice(started.lastIndexOf(')') + 2).split(' ')[19])] : [];
    });
  }
  const read = text => text.split('\n').map(l => COMMAND.exec(l)).filter(Boolean).map(([, pid, started, line]) => ({ pid, key: keyOf(pid, started), line }));
  const there = new RegExp(`(?:^|\\s)${mark}(?=\\s|$)`);
  // -E prints a program's arguments and its environment as one line; asked again without it, the arguments alone say
  // where the environment begins.
  const text = await ask(PS, ['-E', '-ww', '-U', String(UID), '-o', 'pid=,lstart=,command='], ms);
  if (text === null) return null;
  const maybe = read(text).filter(p => there.test(p.line));
  if (!maybe.length) return [];
  const plain = await ask(PS, ['-ww', '-o', 'pid=,lstart=,command=', '-p', maybe.map(p => p.pid).join(',')], ms, { partial: true });
  if (plain === null) return maybe.some(p => isRunning(parseInt(p.key, 10))) ? null : [];
  const args = new Map(read(plain).map(p => [p.key, p.line.trimEnd()]));
  const found = [];
  for (const { key, line } of maybe) {
    const own = args.get(key);
    if (own === undefined) continue; // it ended meanwhile
    if (!line.startsWith(own)) return null; // it renamed itself between the two: look again
    if (there.test(line.slice(own.length))) found.push(key);
  }
  return found;
}

/** The numbers of the programs that work in `dir`, or have their input or output there. */
async function inFolder(dir, ms) {
  const inside = p => p === dir || !!p?.startsWith(dir + path.sep);
  if (!MAC) return linuxPids().filter(pid => ['cwd', 'fd/0', 'fd/1', 'fd/2'].some(l => inside(readLink(`/proc/${pid}/${l}`))));
  // UTF-8, or lsof spells every other letter out as numbers. It ends with 1 when it couldn't see into some program.
  const text = await ask('/usr/sbin/lsof', ['-nPw', '-a', '-u', String(UID), '-d', 'cwd,0,1,2', '-Fpn'], ms, { lang: 'en_US.UTF-8', partial: true });
  if (text === null) return null;
  const found = new Set();
  let pid = 0;
  for (const l of text.split('\n')) {
    if (l[0] === 'p') pid = +l.slice(1);
    else if (l[0] === 'n' && inside(l.slice(1))) found.add(pid);
  }
  return [...found];
}

/** The run's folder as the system names it, or null if it can't be one run's own (it holds the home or temp folder, or all). */
function ownFolder(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return null;
  const real = d => {
    try {
      return fs.realpathSync.native(d);
    } catch {
      return path.dirname(d) === d ? d : path.join(real(path.dirname(d)), path.basename(d)); // already deleted
    }
  };
  const own = real(path.resolve(dir));
  const shared = [os.homedir(), os.tmpdir(), '/tmp'].map(real);
  return own === '/' || shared.some(s => s === own || s.startsWith(own + path.sep)) ? null : own;
}

/** What one run has started, as far as the three nets can tell. */
class Watch {
  constructor({ rid, dir, keep = [] }) {
    this.mark = RID.test(rid) ? `${MARK}=${rid}` : null;
    this.dir = ownFolder(dir);
    this.keep = new Set([process.pid, process.ppid, ...keep]); // never the run's: this program and the one that started it
    this.seen = new Set(); // every process of the run ever seen, by number and start time
    this.groups = new Set(); // process groups one of them led, while any of them is still in it
    this.adopted = new Set(); // numbers known to be the run's, before a look has told their start time
    this.last = new Map(); // pid -> key, at the last good look
    this.alive = []; // the run's, at the last good look
    this.lookedAt = null;
    this.fails = 0;
    this.blind = false;
    this.turn = 0;
  }

  mayTake(pid) {
    return Number.isInteger(pid) && pid > 1 && !this.keep.has(pid);
  }

  adopt(pid) {
    if (this.mayTake(pid)) this.adopted.add(pid);
  }

  /** Net 1, the cheap one. False when it couldn't look, or a newer look overtook it. */
  async look(ms) {
    const turn = ++this.turn;
    const rows = await list(ms);
    if (turn !== this.turn) return false;
    if (!rows) {
      this.blind ||= ++this.fails >= BLIND;
      return false;
    }
    this.fails = 0;
    this.lookedAt = stopwatch();
    this.last = new Map(rows.map(r => [r.pid, r.key]));
    const at = new Map(rows.map(r => [r.pid, r]));
    for (const pid of this.adopted) if (at.has(pid)) this.seen.add(at.get(pid).key);
    this.adopted.clear();
    const ours = r => !!r && this.seen.has(r.key);
    for (let grew = true; grew; ) {
      grew = false;
      for (const r of rows) {
        if (!this.mayTake(r.pid)) continue;
        if (!ours(r)) {
          // A group keeps its number for as long as anyone is in it. If the number is a stranger's, it's a new group.
          const inGroup = this.groups.has(r.pgid) && (!at.has(r.pgid) || ours(at.get(r.pgid)));
          if (!inGroup && !ours(at.get(r.ppid))) continue;
          this.seen.add(r.key);
          grew = true;
        }
        if (r.pid === r.pgid && !this.groups.has(r.pgid)) {
          this.groups.add(r.pgid);
          grew = true;
        }
      }
    }
    // An empty group is forgotten: its number is free for somebody else's program.
    const still = new Set(rows.filter(ours).map(r => r.pgid));
    for (const g of this.groups) if (!still.has(g)) this.groups.delete(g);
    this.alive = rows.filter(r => ours(r) && !r.state.startsWith('Z')); // Z: ended, only its parent hasn't noticed
    return true;
  }

  /** Nets 2 and 3: what they find counts from the next look. True when both saw everything. */
  async search(ms) {
    const before = this.last;
    const [marked, inside] = await Promise.all([this.mark ? withMark(this.mark, ms) : null, this.dir ? inFolder(this.dir, ms) : null]);
    let whole = !!marked && !!inside;
    for (const key of marked ?? []) if (this.mayTake(parseInt(key, 10))) this.seen.add(key);
    for (const pid of inside ?? []) {
      if (!this.mayTake(pid)) continue;
      // lsof tells no start times: the number counts only as the process that already had it before lsof looked.
      if (before.has(pid)) this.seen.add(before.get(pid));
      else whole = false;
    }
    return whole;
  }

  /** With no way to look, what was the run's a moment ago and still answers: numbers don't come round again that soon. */
  lastKnown() {
    return this.lookedAt && this.lookedAt() < 60_000 ? this.alive.filter(r => isRunning(r.pid)) : [];
  }
}

/**
 * The process that renews the person's own Claude login right now, or null. `lock`: Claude Code's lock for it. Ended half
 * way, even by TERM, it can lose the new login after the old one stopped counting, and that signs all their chats out.
 * When the lock doesn't say whose it is, it's taken to be the run's Claude (`lead`).
 */
function renewing(lock, lead) {
  try {
    if (!lock || !fs.statSync(lock).isDirectory()) return null;
  } catch {
    return null;
  }
  try {
    const { pid } = JSON.parse(fs.readFileSync(`${lock}.owner`, 'utf8'));
    if (Number.isInteger(pid)) return pid;
  } catch {}
  return lead;
}

/**
 * Ends everything of a run: TERM, then KILL from `graceMs` on, until two whole looks in a row find nothing, or `untilMs`
 * is up. `lead()` gives Claude's number while it's certainly still Claude's (not yet collected), for when there's no way
 * to look. Counted on the steady clock alone: while a Mac sleeps nothing of the run goes on either. A Claude that renews
 * the person's login (`lock`) gets its TERM once that's done, or after `renewMs`, and so does what writes the login in the
 * keychain for it. Everything else goes meanwhile, and `untilMs` counts from then.
 */
async function clear(watch, { graceMs = GRACE_MS, untilMs = UNTIL_MS, lead = () => null, lock, renewMs = RENEW_MS } = {}) {
  const t0 = performance.now();
  let spared = null; // the Claude waited for, and when it was last seen renewing
  let sparedAt = t0;
  const spare = () => {
    const pid = performance.now() - t0 < renewMs ? renewing(lock, lead()) : null;
    if (pid) [spared, sparedAt] = [pid, performance.now()];
    return pid;
  };
  const part = (r, pid) => !!pid && (r.pid === pid || r.name === KEEPER); // of the renewal `pid` is doing
  const isHard = r => performance.now() - (part(r, spared) ? sparedAt : t0) >= graceMs;
  /** To the whole group, unless one in it is being waited for. */
  const toGroup = signal => {
    const pid = lead();
    if (!pid || spare() || (signal === 'SIGKILL' && spared && performance.now() - sparedAt < graceMs)) return;
    try {
      process.kill(-pid, signal);
    } catch {}
  };
  const left = () => untilMs - (performance.now() - (spared ? sparedAt : t0));
  const asked = new Set(); // had their TERM
  const ended = new Set(); // how many had to be ended at all
  let here = [];
  let clean = 0;
  let nothing = 0;
  let searching = null;
  let done = null; // the search that just finished
  // What was the run's at the last look, a second ago at most while it ran, doesn't wait for the next one.
  const known = signal => {
    const waited = spare();
    for (const r of watch.lastKnown()) {
      if (!watch.mayTake(r.pid) || part(r, waited) || (signal === 'SIGKILL' && part(r, spared) && !isHard(r))) continue;
      try {
        process.kill(r.pid, signal);
        ended.add(r.key);
      } catch {}
      asked.add(r.key);
    }
    toGroup(signal);
  };
  known('SIGTERM');
  const kill = setTimeout(known, graceMs, 'SIGKILL');
  while (left() > 0) {
    const looked = await watch.look(Math.max(500, Math.min(5000, left())));
    const hard = performance.now() - t0 >= graceMs;
    const blind = !looked && watch.fails >= BLIND;
    if (looked) here = watch.alive;
    else if (blind) here = watch.lastKnown();
    if (blind) toGroup(hard ? 'SIGKILL' : 'SIGTERM');
    const waited = spare();
    for (const r of looked || blind ? here : []) {
      const late = isHard(r);
      if (!watch.mayTake(r.pid) || part(r, waited) || (!late && asked.has(r.key))) continue;
      try {
        process.kill(r.pid, late ? 'SIGKILL' : 'SIGTERM');
        ended.add(r.key);
      } catch {} // it ended by itself, or became another user's: the next look tells
      asked.add(r.key);
    }
    if (!looked || here.length) clean = 0;
    else if (done) clean = done.whole ? clean + 1 : 0;
    if (clean >= 2) break;
    nothing = blind && hard && !here.length && !lead() ? nothing + 1 : 0;
    if (nothing >= 2) break;
    searching ??= watch.search(Math.max(500, Math.min(6000, left()))).then(whole => ({ whole }));
    done = await Promise.race([searching, sleep(ROUND_MS)]);
    if (done) searching = null;
  }
  clearTimeout(kill);
  // A guard that couldn't look for a while can't say that nothing got away meanwhile, whatever it sees now.
  return { gone: clean >= 2 && !watch.blind, killed: ended.size, left: here.map(r => ({ pid: r.pid, name: r.name })) };
}

/**
 * The same clearing for a run whose guard died: the helper calls it. `pids`: what's known to be the run's, each
 * `{ pid, started }` with `started` from proc.js's startTime (taken only if that's still the same process), or a bare
 * number, which is taken as whatever has it now: give one only if it was checked this moment.
 * Resolves { gone, killed, left: [{ pid, name }] }.
 */
export async function sweep({ rid, pids = [], dir, graceMs, untilMs, lock }) {
  const watch = new Watch({ rid, dir });
  for (const p of pids) {
    const { pid, started } = typeof p === 'number' ? { pid: p } : (p ?? {});
    if (typeof p === 'number' || (started && startTime(pid) === started)) watch.adopt(pid);
  }
  return clear(watch, { graceMs, untilMs, lock });
}

// ---- The program itself.

/** Calls `onLine` with each whole line of a stream, however it's cut up; `last`: also with what's left when it ends. */
function byLine(stream, onLine, { last = false } = {}) {
  let rest = '';
  let tooLong = false;
  stream.setEncoding('utf8');
  stream.on('data', d => {
    const parts = d.split('\n');
    for (let i = 0; i < parts.length; i++) {
      if (rest.length + parts[i].length > LONGEST_LINE) tooLong = true;
      rest = tooLong ? '' : rest + parts[i];
      if (i === parts.length - 1) break;
      const line = rest;
      const skip = tooLong;
      rest = '';
      tooLong = false;
      if (!skip && line.trim()) onLine(line);
    }
  });
  if (last) stream.on('end', () => rest.trim() && onLine(rest));
}

const parse = line => {
  try {
    const v = JSON.parse(line);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null; // its message would quote the line, so it goes no further
  }
};

const isTexts = a => Array.isArray(a) && a.every(s => typeof s === 'string');
const isMs = n => Number.isFinite(n) && n >= 0;
const canStart = s =>
  !!s && typeof s.rid === 'string' && RID.test(s.rid) && isTexts(s.command) && !!s.command[0] && isTexts(s.args ?? []) && isMs(s.lease_ms) && isMs(s.run_ms) && !!ownFolder(s.dir);

function main() {
  let spec = null;
  let child = null;
  let exited = null; // { code, signal }
  let closed = null; // resolves when Claude's output has all arrived
  let watch = null;
  let ending = false;
  let stderr = '';
  let caffeine = null;
  let lease = null; // { ms, since }
  let ranFor = null;
  let tick = null;

  // The helper may read slowly, or be gone: that must never hold up or stop the end of a run.
  let deaf = false;
  process.stdout.on('error', () => {
    deaf = true;
    child?.stdout.resume();
  });
  process.stdout.on('drain', () => child?.stdout.resume());
  const say = o => deaf || process.stdout.write(JSON.stringify(o) + '\n');

  const leave = async end => {
    if (spec?.end_file) {
      const { gone, why, killed, left } = end;
      const tmp = `${spec.end_file}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(tmp, JSON.stringify({ gone, why, killed, left, at: Date.now() }), { mode: 0o600 });
        fs.renameSync(tmp, spec.end_file);
      } catch {
        fs.rmSync(tmp, { force: true });
      }
    }
    if (!deaf) await Promise.race([new Promise(r => process.stdout.write(JSON.stringify({ ev: 'end', ...end }) + '\n', r)), sleep(5000)]);
    caffeine?.kill();
    process.exit(0);
  };

  /** The run is over, by itself (why: null) or not: everything it started goes, then the helper hears how it ended. */
  const finish = async why => {
    if (ending) return;
    ending = true;
    clearInterval(tick);
    // Whatever goes wrong below, the helper isn't kept waiting: it clears by itself.
    setTimeout(() => process.exit(1), UNTIL_MS + 12_000 + (spec.lock ? RENEW_MS : 0));
    const t0 = performance.now();
    if (why) say({ ev: 'stopping', why });
    child.stdout.resume(); // what Claude said last is on its way, and it can't say much more
    let out;
    try {
      out = await clear(watch, { graceMs: isMs(spec.grace_ms) ? spec.grace_ms : GRACE_MS, lead: () => (exited ? null : child.pid), lock: typeof spec.lock === 'string' ? spec.lock : undefined, ...(isMs(spec.renew_ms) ? { renewMs: spec.renew_ms } : {}) });
    } catch {
      try {
        if (!exited) process.kill(-child.pid, 'SIGKILL');
      } catch {}
      out = { gone: false, killed: 0, left: [] };
    }
    const ms = Math.round(performance.now() - t0); // how long clearing took
    await Promise.race([closed, sleep(out.gone ? 2000 : 300)]);
    // The login is never in what Claude prints; if it ever were, it still wouldn't leave here.
    const words = spec.token ? stderr.replaceAll(spec.token, '[login]') : stderr;
    await leave({ code: exited?.code ?? null, signal: exited?.signal ?? null, why, ...out, ms, stderr: words.slice(-2000) });
  };

  const cantStart = words => {
    ending = true;
    clearInterval(tick);
    void leave({ code: null, signal: null, why: 'cannot-start', gone: true, killed: 0, left: [], ms: 0, stderr: words });
  };

  const look = async () => {
    let searched = stopwatch();
    while (!ending) {
      await watch.look(5000);
      if (watch.blind) return finish('cannot-look');
      if (!ending && searched() > NETS_MS) {
        searched = stopwatch();
        void watch.search(4000);
      }
      await sleep(isMs(spec.look_ms) ? spec.look_ms : LOOK_MS);
    }
  };

  const start = line => {
    const s = parse(line);
    if (!canStart(s)) {
      if (typeof s?.end_file === 'string') spec = { end_file: s.end_file };
      return cantStart('The guard was told to start something it can’t.');
    }
    spec = s;
    lease = { ms: s.lease_ms, since: stopwatch() };
    ranFor = stopwatch();
    const stdio = ['pipe', 'pipe', 'pipe'];
    if (s.token) stdio.push('pipe'); // fd 3: the login, through a private pipe, as in src/answerer.js
    const command = s.command[0];
    try {
      child = spawn(command, [...s.command.slice(1), ...(s.args ?? [])], {
        cwd: s.cwd ?? s.dir,
        env: { ...s.env, [MARK]: s.rid, ...(s.token ? { [LOGIN_FD]: '3' } : {}) },
        stdio,
        detached: true, // a session and a process group of its own, so its group is only ever the run's
      });
    } catch (e) {
      return cantStart(`couldn’t start ${command}: ${e.code ?? 'error'}`);
    }
    child.on('error', e => {
      if (!child.pid && !ending) cantStart(`couldn’t start ${command}: ${e.code ?? 'error'}`);
    });
    for (const pipe of child.stdio) pipe?.on('error', () => {});
    if (!child.pid) return; // the error above follows
    closed = new Promise(r => child.on('close', r));
    child.on('exit', (code, signal) => {
      exited = { code, signal };
      void finish(null);
    });
    if (s.token) child.stdio[3].end(s.token);
    child.stdin.end(String(s.prompt ?? ''));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', d => (stderr = (stderr + d).slice(-(4000 + (s.token?.length ?? 0)))));
    byLine(
      child.stdout,
      l => {
        const event = parse(l);
        if (event && !say({ ev: 'claude', event }) && !ending) child.stdout.pause(); // until the helper has read it
      },
      { last: true },
    );
    say({ ev: 'started', pid: child.pid });
    if (MAC) {
      // The Mac doesn't idle to sleep under a run. It ends with the guard, whichever way that ends.
      caffeine = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { cwd: '/', env: {}, stdio: 'ignore' });
      caffeine.on('error', () => {});
    }
    watch = new Watch({ rid: s.rid, dir: s.dir, keep: caffeine?.pid ? [caffeine.pid] : [] });
    watch.adopt(child.pid);
    watch.groups.add(child.pid); // known before the first look, so what a very short run leaves behind is still found
    tick = setInterval(() => {
      if (lease.since() >= lease.ms) void finish('lease');
      else if (ranFor() >= s.run_ms) void finish('time');
    }, 200);
    void look();
  };

  const stopped = why => {
    if (child?.pid) void finish(why);
    else if (!spec && !ending) process.exit(1); // nothing was started
  };
  byLine(process.stdin, line => {
    if (!spec) return ending || start(line);
    const o = parse(line);
    if (o?.op === 'lease' && isMs(o.ms)) lease = { ms: o.ms, since: stopwatch() };
    else if (o?.op === 'stop') stopped(typeof o.why === 'string' && WHY.test(o.why) ? o.why : 'other');
  });
  for (const e of ['end', 'close', 'error']) process.stdin.on(e, () => stopped('helper-stopped'));
  for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => stopped('helper-stopped'));
  // A mistake in the guard must not leave a run with nobody watching it, nor print what it was holding.
  process.on('uncaughtException', () => stopped('other'));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) main();
