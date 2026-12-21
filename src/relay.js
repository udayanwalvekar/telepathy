// The door to the laptop's one Telepathy helper (src/daemon.js): a Unix socket in Telepathy's own folder, readable
// and writable by this user only. Each open Claude Code chat reaches the helper through a relay its add-on starts:
// normally `nc -U` (a ~3 MB program every Mac has; see RELAY_SCRIPT in plugin/hooks/core.js), else `telepathy line`,
// this file's node relay. Both start the helper first when nothing answers on the socket.
//
// A connection's first line says what it is:
//   { op: 'hello', chat: <the chat's Claude Code process id>, session?, req? }   a chat; then the line's JSON lines
//   { op: 'ping' }   answered { type: 'pong', pid, chats, version } and closed (is a helper there?)
//   { op: 'stop' }   the helper stops (tests, and a new install that wants the new code running)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.js');
const home0 = () => process.env.TELEPATHY_HOME || path.join(os.homedir(), '.telepathy');
export const sockPath = (home = home0()) => path.join(home, 'line.sock');
export const logPath = (home = home0()) => path.join(home, 'helper.log');
// A socket's path must fit in 104 bytes on macOS (108 on Linux), its ending zero included.
export const MAX_SOCK = 103;
export const sockTooLong = home => Buffer.byteLength(sockPath(home)) > MAX_SOCK;
const TOO_LONG = home =>
  `Telepathy’s folder (${home}) is too deep for its helper’s socket: keep TELEPATHY_HOME under ${MAX_SOCK - 10} characters.`;

/** Talks to the helper once: sends one line, resolves the first line back (parsed), or null (nobody there, or slow). */
export function ask(home, msg, ms = 2000) {
  return new Promise(resolve => {
    if (sockTooLong(home)) return resolve(null);
    let done = false;
    let buf = '';
    const finish = v => {
      if (done) return;
      done = true;
      clearTimeout(t);
      conn.destroy();
      resolve(v);
    };
    const conn = net.connect(sockPath(home));
    const t = setTimeout(() => finish(null), ms);
    conn.setEncoding('utf8');
    conn.on('connect', () => conn.write(JSON.stringify(msg) + '\n'));
    conn.on('data', d => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      try {
        finish(JSON.parse(buf.slice(0, i)));
      } catch {
        finish(null);
      }
    });
    conn.on('error', () => finish(null));
    conn.on('close', () => finish(null));
  });
}

/** The helper running for this laptop: { pid, chats, version }, or null. */
export async function ping(home = home0(), ms = 2000) {
  const r = await ask(home, { op: 'ping' }, ms);
  return r?.type === 'pong' ? r : null;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * The helper's environment: the chat that starts it is only the first of many, so nothing of that one chat's session
 * goes in (its Claude Code session variables, a login token, launcher settings such as ccd's). The answerer builds its
 * own smaller environment from what's left (src/answerer.js runEnv).
 */
export function helperEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env))
    if (!/^(CLAUDE|CCD_|ANTHROPIC_|TRACEPARENT$|TRACESTATE$)/.test(k)) out[k] = v;
  return out;
}

/**
 * Makes sure this laptop's helper runs: when nothing answers on the socket, starts one in the background (its own
 * session, output to helper.log) and waits until it answers. Several chats starting at once each start one; the
 * helper's lock lets one run and the rest stop at once, and every caller waits for the one that runs.
 */
export async function ensureDaemon({ home = home0(), cli = CLI, node = process.execPath, env = process.env, timeoutMs = 15_000 } = {}) {
  if (sockTooLong(home)) return { ok: false, error: TOO_LONG(home) };
  const sock = sockPath(home);
  const up = await ping(home);
  if (up) return { ok: true, started: false, pid: up.pid, sock };
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const log = logPath(home);
  try {
    if (fs.statSync(log).size > 1_000_000) fs.truncateSync(log, 0);
  } catch {}
  const fd = fs.openSync(log, 'a', 0o600);
  try {
    const child = spawn(node, ['--no-warnings', cli, 'daemon'], { detached: true, stdio: ['ignore', fd, fd], env: { ...helperEnv(env), TELEPATHY_HOME: home }, cwd: home });
    child.on('error', () => {});
    child.unref();
  } finally {
    fs.closeSync(fd);
  }
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const p = await ping(home, 1000);
    if (p) return { ok: true, started: true, pid: p.pid, sock };
    await sleep(60);
  }
  return { ok: false, error: `Telepathy’s helper didn’t start (see ${log}).` };
}

/** Asks the helper to stop (it first lets a running answer finish, for a while), and waits until its process has
 * ended. True once it has, or when none was running. (Open chats then start a new one.) */
export async function stopDaemon({ home = home0(), timeoutMs = 45_000 } = {}) {
  const p = await ping(home);
  if (!p) return true;
  await ask(home, { op: 'stop' });
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      process.kill(p.pid, 0);
    } catch (e) {
      if (e.code === 'ESRCH') return true;
    }
    await sleep(50);
  }
  return false;
}

/**
 * The node relay: one chat's JSON lines to and from the helper. What `telepathy line` is now, for a laptop whose nc
 * can't reach a Unix socket, and for chats whose add-on is older than the shared helper (those never start their
 * helper again, so this relay doesn't end with the helper: while the chat is open, it starts a new helper when the
 * old one stops and says hello to it). It says hello for the chat itself: its parent is the chat's Claude Code
 * process, as it always was. Exits 3 when no helper can be started at all (five tries in a row).
 */
export async function runRelay({
  home = home0(),
  chat = process.ppid,
  session = process.env.TELEPATHY_CHAT || undefined,
  input = process.stdin,
  output = process.stdout,
  exit = code => process.exit(code),
  retryMs = 1000,
} = {}) {
  let conn = null;
  let inputEnded = false;
  let failures = 0;
  let wait = retryMs;
  let done = false;
  const end = code => {
    if (done) return;
    done = true;
    conn?.destroy();
    exit(code);
  };
  const say = ev => output.write(JSON.stringify(ev) + '\n');
  const connect = async () => {
    if (inputEnded || done) return;
    const up = await ensureDaemon({ home });
    if (!up.ok) {
      if (++failures >= 5) {
        process.stderr.write(up.error + '\n');
        return end(3);
      }
      return void setTimeout(connect, (wait = Math.min(wait * 2, 30_000)));
    }
    failures = 0;
    const c = net.connect(sockPath(home));
    conn = c;
    let live = false;
    c.on('connect', () => {
      live = true;
      wait = retryMs;
      c.write(JSON.stringify({ op: 'hello', chat, ...(session ? { session } : {}) }) + '\n');
    });
    c.on('data', d => output.write(d));
    c.on('error', () => {});
    c.on('close', () => {
      if (conn === c) conn = null;
      if (inputEnded) return end(0);
      say({ type: 'line', state: 'connecting' });
      setTimeout(connect, live ? retryMs : (wait = Math.min(wait * 2, 30_000)));
    });
    c.ready = () => live;
  };
  // What the chat sends goes to the helper line by line; while there's none (it's restarting), a command gets an
  // answer at once instead of waiting for nothing.
  let buf = '';
  input.setEncoding?.('utf8');
  input.on('data', d => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const raw = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (conn?.ready?.()) conn.write(raw + '\n');
      else {
        let req;
        try {
          req = JSON.parse(raw)?.req;
        } catch {}
        if (req !== undefined) say({ type: 'result', req, ok: false, error: 'Telepathy is reconnecting; try again in a moment' });
      }
    }
  });
  input.on('end', () => {
    inputEnded = true;
    if (conn) conn.end();
    else end(0);
  });
  await connect();
  return { close: () => end(0) };
}
