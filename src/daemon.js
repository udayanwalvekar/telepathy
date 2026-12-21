// The laptop's one Telepathy helper (`telepathy daemon`). It holds the live line (one Convex connection), the shared
// inbox and the answerer for every open chat on this laptop, where there used to be one helper per chat. Chats reach
// it over a Unix socket in Telepathy's folder (src/relay.js), through a relay their add-on starts.
//
//   - One at a time: the helper holds daemon.lock (its pid) for its whole life. A lock whose holder is gone, or is no
//     Telepathy helper any more (its pid reused), is taken over; a helper that finds its lock or its socket taken by
//     another stops at once. Per-chat helpers from before this one (an older `telepathy line`) don't know the lock:
//     they run beside it safely, because every take, answer and queue entry is an exclusive file in the same folders.
//     (The board's own once-per-question claim is per laptop, so it doesn't tell two programs on one laptop apart:
//     the claim file in ~/.telepathy/answers does.)
//   - Started on demand by the first chat (src/relay.js ensureDaemon). When the last chat closes it stays a while
//     (still answering questions), then stops; questions that come after wait on the board, or `telepathy listen`
//     answers them, as before. If it crashes, the open chats' relays end, their add-ons start new ones, and the first
//     of those starts a new helper; the rest reconnect to it.
//   - It stops by itself, for the chats to reconnect to a fresh one, when this laptop joins a team (or joins again with
//     a new key), and when Telepathy's own code changes on disk (an update), once no answer is running.
//
// Which chat is which: a chat's first line is { op: 'hello', chat: <its Claude Code process id> }. The relay learns it
// as its parent process (the add-on's relay prints it, the node relay sends it), as the old per-chat helper did. The
// helper checks the process exists and is this user's. A process of the same user could claim another chat's number,
// and gain nothing it can't already do: it can read and write Telepathy's folder (the inbox, grants, the laptop's key)
// and run `telepathy` itself. Other users can't reach the socket at all (0600 in a 0700 folder).
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { homeDir } from './client.js';
import { LineHub, isAlive } from './line.js';
import { sockPath, sockTooLong } from './relay.js';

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
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const lockPath = home => path.join(home, 'daemon.lock');
const readJson = f => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};

/** Whether `pid` is a running Telepathy helper (and not some other program that got its number later). */
export function isHelper(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (pid === process.pid) return true;
  if (!isAlive(pid)) return false;
  const r = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
  return /\bdaemon\b/.test(r.stdout ?? '') && /telepathy|cli\.js/.test(r.stdout ?? '');
}

/**
 * Takes the helper's lock: a file made whole in one step (written aside, then linked into place, which fails if it's
 * there). A lock held by a live helper: null. A stale one is moved aside and checked to be the one that was read
 * before it's replaced, so of several helpers starting at once, one wins.
 */
export function takeLock(home, { isRunning = isHelper } = {}) {
  const f = lockPath(home);
  const mine = { pid: process.pid, at: Date.now(), nonce: crypto.randomBytes(8).toString('hex') };
  for (let tries = 0; tries < 5; tries++) {
    const tmp = `${f}.${process.pid}.${mine.nonce}`;
    fs.writeFileSync(tmp, JSON.stringify(mine), { mode: 0o600 });
    try {
      fs.linkSync(tmp, f);
      return mine;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    const held = readJson(f);
    if (held && isRunning(held.pid)) return null;
    if (!held) {
      // Unreadable: being replaced this instant, or broken. Look again shortly; if it stays broken, it's stale.
      const age = (() => {
        try {
          return Date.now() - fs.statSync(f).mtimeMs;
        } catch {
          return Infinity;
        }
      })();
      if (age < 2000) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        continue;
      }
    }
    const aside = `${f}.stale.${process.pid}.${mine.nonce}`;
    try {
      fs.renameSync(f, aside);
    } catch {
      continue; // another helper moved it first: look again
    }
    const moved = readJson(aside);
    if (held ? moved?.nonce !== held.nonce : moved) {
      // What moved isn't the stale lock that was read: another helper took over a moment ago. Put it back.
      try {
        fs.linkSync(aside, f);
      } catch {}
      fs.rmSync(aside, { force: true });
      return null;
    }
    fs.rmSync(aside, { force: true });
  }
  return null;
}

const ownsLock = (home, lock) => readJson(lockPath(home))?.nonce === lock.nonce;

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
  makeHub = h => new LineHub({ home: h }),
  log = line => process.stderr.write(`${new Date().toISOString()} [${process.pid}] ${line}\n`),
  exit = code => process.exit(code),
  watchCode = true,
  signals = true,
} = {}) {
  process.umask(0o077);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (sockTooLong(home)) {
    log(`not started: the socket's path is too long (${sockPath(home)})`);
    return { ok: false, why: 'path-too-long' };
  }
  const lock = takeLock(home);
  if (!lock) return { ok: false, why: 'running' };
  const sock = sockPath(home);
  fs.rmSync(sock, { force: true }); // a helper before this one that crashed left it
  const conns = new Set();
  const server = net.createServer(conn => onConnection(conn));
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(sock, resolve);
    });
  } catch (e) {
    if (ownsLock(home, lock)) fs.rmSync(lockPath(home), { force: true });
    log(`not started: ${e.message}`);
    return { ok: false, why: 'listen', error: e.message };
  }
  fs.chmodSync(sock, 0o600);
  const ino = fs.statSync(sock).ino;
  const key = laptopKey(home);
  const code = watchCode ? codeStamp() : '';
  const hub = makeHub(home).start();
  log(`started (version ${VERSION}, ${hub.joined ? 'joined' : 'not joined'})`);

  let stopping = false;
  let idleSince = Date.now();
  let done;
  const finished = new Promise(r => (done = r));
  const stop = (why, status = 0) => {
    if (stopping) return;
    stopping = true;
    log(`stopping: ${why}`);
    clearInterval(tick);
    // Let go of the lock and socket first, so a chat that reconnects at once starts the next helper.
    if (ownsLock(home, lock)) {
      try {
        if (fs.statSync(sock).ino === ino) fs.rmSync(sock, { force: true });
      } catch {}
      fs.rmSync(lockPath(home), { force: true });
    }
    server.close();
    hub.close();
    for (const c of conns) c.destroy();
    Promise.resolve(hub.backend?.close?.())
      .catch(() => {})
      .finally(() => {
        done({ ok: true, why });
        setTimeout(() => exit(status), 20);
      });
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
    else if (Date.now() - idleSince >= idleMs && !hub.busy) return stop('no chat open');
  }, tickMs);
  tick.unref?.();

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
        send({ type: 'pong', pid: process.pid, chats: hub.chats.size, version: VERSION, joined: hub.joined });
        conn.end();
        return false;
      }
      if (m?.op === 'stop') {
        send({ type: 'result', req: m.req, ok: true });
        conn.end();
        stop('asked to');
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
      return true;
    }
  }

  if (signals) for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(sig, () => stop(sig));
  return { ok: true, pid: process.pid, hub, stop, finished, sock };
}
