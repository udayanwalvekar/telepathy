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
 * Makes sure this laptop's helper runs: when nothing answers on the socket, starts one in the background (its own
 * session, output to helper.log) and waits until it answers. Several chats starting at once each start one; the
 * helper's lock lets one run and the rest stop at once, and every caller waits for the one that runs.
 */
export async function ensureDaemon({ home = home0(), cli = CLI, node = process.execPath, env = process.env, timeoutMs = 15_000 } = {}) {
  if (sockTooLong(home)) return { ok: false, error: TOO_LONG(home) };
  const up = await ping(home);
  if (up) return { ok: true, started: false, pid: up.pid };
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const log = logPath(home);
  try {
    if (fs.statSync(log).size > 1_000_000) fs.truncateSync(log, 0);
  } catch {}
  const fd = fs.openSync(log, 'a', 0o600);
  try {
    const child = spawn(node, ['--no-warnings', cli, 'daemon'], { detached: true, stdio: ['ignore', fd, fd], env: { ...env, TELEPATHY_HOME: home }, cwd: home });
    child.on('error', () => {});
    child.unref();
  } finally {
    fs.closeSync(fd);
  }
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const p = await ping(home, 1000);
    if (p) return { ok: true, started: true, pid: p.pid };
    await sleep(60);
  }
  return { ok: false, error: `Telepathy’s helper didn’t start (see ${log}).` };
}

/** Asks the helper to stop, and waits until it has. True when none runs any more. */
export async function stopDaemon({ home = home0(), timeoutMs = 10_000 } = {}) {
  await ask(home, { op: 'stop' });
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!(await ping(home, 500))) return true;
    await sleep(50);
  }
  return false;
}

/**
 * The node relay: one chat's JSON lines to and from the helper. What `telepathy line` is now, for a laptop whose nc
 * can't reach a Unix socket, and for chats whose add-on is older than the shared helper. It says hello for the chat
 * itself (its parent is the chat's Claude Code process, as it always was).
 */
export async function runRelay({
  home = home0(),
  chat = process.ppid,
  session = process.env.TELEPATHY_CHAT || undefined,
  input = process.stdin,
  output = process.stdout,
  exit = code => process.exit(code),
} = {}) {
  const up = await ensureDaemon({ home });
  if (!up.ok) {
    process.stderr.write(up.error + '\n');
    return exit(1);
  }
  const conn = net.connect(sockPath(home));
  let ended = false;
  const end = code => {
    if (ended) return;
    ended = true;
    exit(code);
  };
  conn.on('connect', () => {
    conn.write(JSON.stringify({ op: 'hello', chat, ...(session ? { session } : {}) }) + '\n');
    input.pipe(conn);
  });
  conn.pipe(output);
  conn.on('error', () => end(1));
  conn.on('close', () => end(0));
  return { close: () => conn.destroy() };
}
