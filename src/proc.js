// Two small things about processes that more than one part of Telepathy needs: when a process started, and a lock file
// only one running process can hold (the helper's daemon.lock, the updater's update.lock).
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';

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
