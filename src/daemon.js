// The laptop's one Telepathy helper (`telepathy daemon`). It holds the live line (one Convex connection), the shared
// inbox and the answerer for every open chat on this laptop, where there used to be one helper per chat. Chats reach
// it over a Unix socket in Telepathy's folder (src/relay.js), through a relay their add-on starts.
//
//   - One at a time: the helper holds daemon.lock (its pid and when that process started) for its whole life. A lock
//     whose holder is gone, or whose number now belongs to another program, is taken over; a helper that finds its
//     lock or its socket taken by another stops at once, and never removes the socket that replaced its own. Per-chat helpers from before this one (an older `telepathy line`) don't know the lock:
//     they run beside it safely, because every take, answer and queue entry is an exclusive file in the same folders.
//     (The board's own once-per-question claim is per laptop, so it doesn't tell two programs on one laptop apart:
//     the claim file in ~/.telepathy/answers does.)
//   - Started on demand by the first chat (src/relay.js ensureDaemon). When the last chat closes it stays a while
//     (still answering questions), then stops; questions that come after wait on the board, or `telepathy listen`
//     answers them, as before. If it crashes, the open chats' relays end, their add-ons start new ones, and the first
//     of those starts a new helper; the rest reconnect to it.
//   - It keeps Telepathy up to date (src/update.js): once a day, and only ever while nothing runs.
//   - It stops by itself, for the chats to reconnect to a fresh one, when this laptop joins a team (or joins again with
//     a new key), and when Telepathy's own code changes on disk (an update), once no answer is running. Asked to stop
//     (`daemon --stop`, SIGTERM), it lets a running answer finish for up to 30 s; any other stop, or one that waited
//     that long, stops the answer: its Claude run killed, its folder removed, nothing sent, the question a card.
//   - On a laptop that runs teammates' tasks while Code Red is on (`telepathy runs on`, src/runner.js) it stays with no
//     chat open, and a login job starts it again after a restart (src/login-job.js).
//   - Its environment keeps nothing of the chat that started it (helperEnv in src/relay.js): no Claude Code session
//     variables, no login token, no launcher settings. Answers get an even smaller one (runEnv in src/answerer.js).
//
// Which chat is which: a chat's first line is { op: 'hello', chat: <its Claude Code process id> }. The relay learns it
// as its parent process (the add-on's relay prints it, the node relay sends it), as the old per-chat helper did. The
// helper checks the process exists and is this user's. A process of the same user could claim another chat's number,
// and gain nothing it can't already do: it can read and write Telepathy's folder (the inbox, grants, the laptop's key)
// and run `telepathy` itself. Other users can't reach the socket at all (0600 in a 0700 folder).
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { homeDir } from './client.js';
import { LineHub, isAlive } from './line.js';
import { ownsLockFile, startTime, takeLockFile } from './proc.js';
import { helperEnv, ping, sockPath, sockTooLong } from './relay.js';

export { startTime };

const SRC = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.join(SRC, '..', 'package.json');
const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(PKG, 'utf8')).version;
  } catch {
    return '?';
  }
})();
export const IDLE_MS = 10 * 60_000; // how long the helper stays once the last chat closed
export const STOP_WAIT_MS = 30_000; // how long a stop that was asked for (or SIGTERM) lets a running answer finish
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const lockPath = home => path.join(home, 'daemon.lock');
const readJson = f => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};

/**
 * Whether the helper a lock names still runs: its process is alive and started when the lock says. Where the start
 * can't be told, the helper itself is asked on the socket; a lock made moments ago is a helper still starting.
 */
export async function holderRuns(home, held, { startTimeOf = startTime } = {}) {
  if (!held || !Number.isInteger(held.pid) || held.pid <= 1 || !isAlive(held.pid)) return false;
  const now = startTimeOf(held.pid);
  if (now && held.started) return now === held.started;
  const p = await ping(home, 1500);
  if (p) return p.pid === held.pid;
  return Date.now() - (held.at ?? 0) < 10_000;
}

/** Takes the helper's lock (src/proc.js takeLockFile); null when a helper that runs has it. */
export const takeLock = (home, { startTimeOf = startTime } = {}) =>
  takeLockFile(lockPath(home), { startTimeOf, runs: held => holderRuns(home, held, { startTimeOf }) });

const ownsLock = (home, lock) => ownsLockFile(lockPath(home), lock);

/** When Telepathy's own files last changed: a new install changes them, and the helper then makes way for the new code. */
function codeStamp() {
  let stamp = '';
  let files = [];
  try {
    files = fs.readdirSync(SRC).filter(n => n.endsWith('.js'));
  } catch {} // in the middle of being replaced: counts as changed
  for (const f of [PKG, ...files.map(n => path.join(SRC, n))])
    try {
      stamp += `${f}:${fs.statSync(f).mtimeMs};`;
    } catch {
      stamp += `${f}:gone;`;
    }
  return stamp;
}
const laptopKey = home => readJson(path.join(home, 'identity.json'))?.did ?? null;

/**
 * Runs the helper until it stops. Resolves { ok: false, why: 'running' } at once when another helper has the lock.
 * Options are for tests: makeHub(home) instead of the real line, shorter idle and tick times, exit instead of ending
 * the process.
 */
export async function runDaemon({
  home = homeDir(),
  idleMs = Number(process.env.TELEPATHY_HELPER_IDLE_MS) || IDLE_MS,
  tickMs = 2000,
  makeHub = h => new LineHub({ home: h, runnerOptions: { log } }), // what runs, by id: no one's words
  log = line => process.stderr.write(`${new Date().toISOString()} [${process.pid}] ${line}\n`),
  exit = code => process.exit(code),
  watchCode = true,
  signals = true,
  updates = null, // this laptop's self-updates (src/update.js); none in a copy that isn't the installed one
  stopWaitMs = Number(process.env.TELEPATHY_HELPER_STOP_WAIT_MS) || STOP_WAIT_MS,
} = {}) {
  process.umask(0o077);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (sockTooLong(home)) {
    log(`not started: the socket's path is too long (${sockPath(home)})`);
    return { ok: false, why: 'path-too-long' };
  }
  const lock = await takeLock(home);
  if (!lock) return { ok: false, why: 'running' };
  const sock = sockPath(home);
  // The socket is made under a name of its own, made private, then moved into place in one step (over any socket a
  // helper before this one left). Node removes a socket's path when its server closes: it must only ever remove that
  // name of its own, which is gone by then, never line.sock, which may be the next helper's.
  const fresh = path.join(home, `ln-${crypto.randomBytes(3).toString('hex')}`);
  for (const f of fs.readdirSync(home)) // left by a helper that died between making its socket and moving it
    if (/^ln-[0-9a-f]{6}$/.test(f))
      try {
        if (Date.now() - fs.statSync(path.join(home, f)).mtimeMs > 60_000) fs.rmSync(path.join(home, f), { force: true });
      } catch {}
  const conns = new Set();
  const server = net.createServer(conn => onConnection(conn));
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(fresh, resolve);
    });
    fs.chmodSync(fresh, 0o600);
    fs.renameSync(fresh, sock);
  } catch (e) {
    server.close();
    fs.rmSync(fresh, { force: true });
    if (ownsLock(home, lock)) fs.rmSync(lockPath(home), { force: true });
    log(`not started: ${e.message}`);
    return { ok: false, why: 'listen', error: e.message };
  }
  const ino = fs.statSync(sock).ino;
  const key = laptopKey(home);
  const code = watchCode ? codeStamp() : '';
  const hub = makeHub(home).start();
  log(`started (version ${VERSION}, ${hub.joined ? 'joined' : 'not joined'})`);

  let stopping = false;
  // An update never lands while anything runs here; once it has, this helper makes way and checks the next one starts.
  const busy = () => stopping || hub.busy;
  if (updates) updates.onApplied = r => void stop('Telepathy was updated', { then: () => updates.confirm(r) });
  updates?.started();
  // The one line about an update goes to the first chat that says it can show it, once the update is confirmed.
  const canTell = new Set();
  const tell = () => {
    const version = canTell.size && updates?.toTell();
    if (version) [...canTell][0]({ type: 'updated', version });
  };
  let idleSince = Date.now();
  let done;
  const finished = new Promise(r => (done = r));
  /**
   * Stops the helper. Its lock and socket go first, and its chats are let go, so they reconnect to the next helper at
   * once. A stop that was asked for (`daemon --stop`, SIGTERM) lets an answer that's running, or a chat's command on
   * its way, finish for up to stopWaitMs; then, and for every other stop, what still runs is stopped (its Claude run
   * killed, its folder removed, nothing sent). `then` runs once everything has stopped, before the process ends.
   */
  const stop = (why, { status = 0, waitMs = 0, then } = {}) => {
    if (stopping) return finished;
    stopping = true;
    log(`stopping: ${why}`);
    if (!status) updates?.ended();
    clearInterval(tick);
    if (ownsLock(home, lock)) fs.rmSync(lockPath(home), { force: true });
    try {
      if (fs.statSync(sock).ino === ino) fs.rmSync(sock, { force: true });
    } catch {}
    server.close();
    hub.quiesce();
    for (const c of conns) c.destroy();
    void (async () => {
      const until = Date.now() + waitMs;
      while (hub.busy && Date.now() < until) await new Promise(r => setTimeout(r, 100));
      if (hub.busy) log('stopping what still runs');
      await hub.close();
      await Promise.resolve(hub.backend?.close?.()).catch(() => {});
      await then?.();
      done({ ok: true, why });
      setTimeout(() => exit(status), 20);
    })();
    return finished;
  };
  const tick = setInterval(() => {
    if (!ownsLock(home, lock)) return stop('another helper took over');
    try {
      if (fs.statSync(sock).ino !== ino) return stop('its socket was replaced');
    } catch {
      return stop('its socket was removed');
    }
    if (laptopKey(home) !== key) return stop(key ? 'this laptop’s key changed' : 'this laptop joined a team');
    if (watchCode && !hub.busy && codeStamp() !== code) return stop('Telepathy was updated');
    if (hub.chats.size) idleSince = 0;
    else if (!idleSince) idleSince = Date.now();
    else if (Date.now() - idleSince >= idleMs && !hub.busy && !hub.staysUp) return stop('no chat open');
    updates?.tick(busy);
    tell();
  }, tickMs);
  tick.unref?.();

  /** `telepathy runs`: how this laptop's runs stand, stopping them, or its settings changed on disk. */
  async function runsOp(m) {
    const { runner } = hub;
    if (!runner) return { ok: false, error: 'This laptop hasn’t joined a team' };
    if (m.do === 'stop') return { ok: true, ...(await runner.stopRuns(m.rid)), ...runner.status() };
    if (m.do === 'reload') runner.reload();
    else if (m.do !== 'status') return { ok: false, error: 'Ask for status, stop or reload' };
    await runner.lookLogin(1500); // whoever asks may have just signed in, or out
    return { ok: true, ...runner.status() };
  }

  function onConnection(conn) {
    conns.add(conn);
    conn.setEncoding('utf8');
    conn.on('error', () => {});
    let chat = null;
    let buf = '';
    const send = ev => {
      if (!conn.destroyed && conn.writable) conn.write(JSON.stringify(ev) + '\n');
    };
    conn.on('close', () => {
      conns.delete(conn);
      canTell.delete(send);
      chat?.detach();
    });
    conn.on('data', d => {
      buf += d;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const raw = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (chat) void chat.onLine(raw);
        else if (!greet(raw)) return;
      }
      if (buf.length > 4_000_000) conn.destroy();
    });

    // The first line: a chat saying hello, or a ping or stop. False when the connection is done.
    function greet(raw) {
      let m;
      try {
        m = JSON.parse(raw);
      } catch {
        m = null;
      }
      if (m?.op === 'ping') {
        const pids = [...hub.chats].map(c => c.pid).sort((a, b) => a - b);
        send({ type: 'pong', pid: process.pid, chats: hub.chats.size, pids, version: VERSION, joined: hub.joined, busy: hub.busy });
        conn.end();
        return false;
      }
      if (m?.op === 'stop') {
        send({ type: 'result', req: m.req, ok: true });
        conn.end();
        stop('asked to', { waitMs: stopWaitMs });
        return false;
      }
      if (m?.op === 'apply-update') {
        const r = updates?.applyNow(busy) ?? { ok: false, why: 'cant' };
        send({ type: 'result', req: m.req, ...r });
        conn.end();
        if (r.ok) updates.onApplied(r);
        return false;
      }
      if (m?.op === 'runs') {
        void runsOp(m).then(r => {
          send({ type: 'runs', req: m.req, ...r });
          conn.end();
        });
        return false;
      }
      const refuse = error => {
        send({ type: 'result', req: m?.req, ok: false, error });
        conn.end();
        return false;
      };
      if (m?.op !== 'hello') return refuse('Say hello first: { op: "hello", chat: <the chat’s Claude Code process> }');
      if (stopping) return refuse('Telepathy’s helper is stopping; connect again');
      const pid = Number(m.chat);
      if (!Number.isInteger(pid) || pid <= 1) return refuse('A chat names its Claude Code process');
      try {
        process.kill(pid, 0);
      } catch (e) {
        return refuse(e.code === 'EPERM' ? 'That process isn’t yours' : 'That chat’s process isn’t running');
      }
      const session = m.session === undefined || m.session === null ? `chat-${pid}` : String(m.session);
      if (!ID.test(session)) return refuse('Not a chat name');
      if (m.req !== undefined) send({ type: 'result', req: m.req, ok: true, chat: pid, session });
      chat = hub.attach({ session, pid, emit: send, end: () => conn.end() });
      idleSince = 0;
      if (Array.isArray(m.can) && m.can.includes('updated')) canTell.add(send);
      tell();
      return true;
    }
  }

  if (signals) for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(sig, () => stop(sig, { waitMs: stopWaitMs }));
  return { ok: true, pid: process.pid, hub, stop, finished, sock };
}
