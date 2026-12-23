// Three small things about processes that more than one part of Telepathy needs: when a process started, stopping one with
// all it started, and a lock file only one running process can hold (the helper's daemon.lock, the updater's update.lock).
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { RENEW_MS, renewalLock, renewingIn } from './renewal.js';

const readJson = f => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};

export const isRunning = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

const started = new Map(); // programs of ours that run in a process group of their own -> { lock, folder }
const RENEWAL = fileURLToPath(new URL('./renewal.js', import.meta.url));
/** For a program just started with `detached: true` and this `env`, so that stopWhole can stop all of it. `folder`: made for
 * it alone. False when it never started and has nothing to read from (this computer is out of open files). */
export function ownGroup(child, env, folder) {
  child.on('error', () => {});
  if (!child.pid) return !!child.stdout;
  started.set(child, { lock: renewalLock(env?.HOME || os.homedir()), folder });
  child.once('close', () => started.delete(child));
  return true;
}
/**
 * Stops such a program and everything it started: `claude` can be a wrapper whose child is the real one. Something that
 * left the group isn't waited for either: a second later its output counts as over, so the program's 'close' always comes.
 *
 * True when it's a Claude that is renewing the person's own login: ended now, it could sign them out everywhere. Then a
 * process of its own ends it as soon as that's done (src/renewal.js), also when this one is gone by then. Until it's done
 * Claude says nothing and asks nothing. Whoever stopped it goes on at once, and doesn't wait for its 'close'. Its `folder`
 * is left to that process too: what a program starts from a folder that's gone may fail, and it has the login to save.
 */
export function stopWhole(child) {
  if (!child.pid) return false; // it never started; its 'error' says so
  const { lock, folder } = started.get(child) ?? {};
  if (lock && renewingIn(child.pid, lock)) {
    const ends = spawn(process.execPath, ['--no-warnings', RENEWAL, String(child.pid), lock, String(RENEW_MS), ...(folder ? [folder] : [])], { cwd: '/', detached: true, stdio: 'ignore' });
    ends.on('error', () => {}); // it can't be started: Claude ends by itself, with nobody to read what it says
    ends.unref();
    child.stdio?.forEach(s => (s?.resume?.(), s?.unref?.()));
    child.unref();
    return true;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
  letGo(child, 1000);
  return false;
}
/** Its output counts as over in `ms`, whoever still holds it. What has arrived by then is read first, also when this
 * program was busy all that time. */
export const letGo = (child, ms) => setTimeout(() => setImmediate(() => child.stdio?.slice(1).forEach(s => s?.destroy())), ms).unref();
/** For a program that a terminal stops (Ctrl-C reaches only the terminal's own group): what it started is stopped first. */
export function stopStartedToo() {
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'])
    process.once(sig, () => {
      for (const child of started.keys()) stopWhole(child);
      process.kill(process.pid, sig);
    });
}

/**
 * When a process started, as the system says: /proc on Linux, else `ps -o lstart=`; null when neither can tell. Kept in
 * a lock, so a lock whose process number now belongs to another program is known to be stale. The same words whatever
 * language or time zone the program asking runs in: a login job has neither set.
 */
export function startTime(pid, env = { LC_ALL: 'C', TZ: 'UTC' }) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const t = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]; // field 22, counted after the name
    if (t) return `proc:${t}`;
  } catch {}
  try {
    const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000, env: { ...process.env, ...env } });
    const t = (r.stdout ?? '').trim();
    if (r.status === 0 && t) return `ps:${t}`;
  } catch {}
  return null;
}

/** Whether the process a lock names still runs: it's alive, and started when the lock says (where that can be told). */
export function holderAlive(held, { startTimeOf = startTime } = {}) {
  if (!held || !Number.isInteger(held.pid) || held.pid <= 1 || !isRunning(held.pid)) return false;
  const now = startTimeOf(held.pid);
  // A lock from before start times were written the same in every language and time zone is read as this program would
  // have written it then.
  return !now || !held.started || now === held.started || (startTimeOf === startTime && startTime(held.pid, {}) === held.started);
}

/**
 * Takes a lock: a file made whole in one step (written aside, then linked into place, which fails if it's there). A
 * lock held by a running process: null. A stale one is moved aside and checked to be the one that was read before it's
 * replaced, so of several processes starting at once, one wins.
 */
export async function takeLockFile(f, { startTimeOf = startTime, runs = held => holderAlive(held, { startTimeOf }) } = {}) {
  const mine = { pid: process.pid, at: Date.now(), nonce: crypto.randomBytes(8).toString('hex'), started: startTimeOf(process.pid) };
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
    if (held && (await runs(held))) return null;
    if (!held) {
      // Unreadable: being replaced this instant, or broken. Look again shortly; if it stays broken, it's stale.
      let age = Infinity;
      try {
        age = Date.now() - fs.statSync(f).mtimeMs;
      } catch {}
      if (age < 2000) {
        await new Promise(r => setTimeout(r, 50));
        continue;
      }
    }
    const aside = `${f}.stale.${process.pid}.${mine.nonce}`;
    try {
      fs.renameSync(f, aside);
    } catch {
      continue; // another process moved it first: look again
    }
    const moved = readJson(aside);
    if (held ? moved?.nonce !== held.nonce : moved) {
      // What moved isn't the stale lock that was read: another process took over a moment ago. Put it back.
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

/** Whether the lock file is still the one this process made. */
export const ownsLockFile = (f, lock) => readJson(f)?.nonce === lock.nonce;
