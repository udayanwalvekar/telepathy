// Claude Code renewing the person's own login. The old login stops counting before the new one is saved (in the keychain on a
// Mac), and for ten seconds or more the new one can be in Claude's memory alone. Ended in that time, all the person's chats
// are signed out. So nothing here ends a Claude that is renewing: the guard of a run waits (src/run-guard.js), and anything
// else that stops one leaves it to a process of its own (the program below, started by proc.js stopWhole).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The most a renewal is waited for. One took 13 s, and for ten of them the new login was in Claude's memory alone.
export const RENEW_MS = 60_000;
/** The Mac's program that Claude Code has write the new login in the keychain. */
export const KEEPER = 'security';
/** The lock Claude Code holds while it renews that login: a folder, and beside it a file (`.owner`) naming the process. */
export const renewalLock = userHome => path.join(userHome, '.claude', '.oauth_refresh.lock');

const isGone = pid => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return e.code !== 'EPERM';
  }
};
/**
 * The process that holds that lock right now, or null. When the lock doesn't say whose it is, it's taken to be `lead`, the
 * caller's own Claude, unless it's so old that it can only be left over. It may be one of the person's own chats: they take
 * the same lock.
 */
export function renewing(lock, lead) {
  let since;
  try {
    const s = lock ? fs.statSync(lock) : null;
    if (!s?.isDirectory()) return null;
    since = s.mtimeMs;
  } catch {
    return null;
  }
  try {
    const { pid } = JSON.parse(fs.readFileSync(`${lock}.owner`, 'utf8'));
    if (Number.isInteger(pid)) return isGone(pid) ? null : pid; // gone: its lock is only left over
  } catch {}
  return Date.now() - since < RENEW_MS ? lead : null;
}

/** Whether something in the process group `group` renews it right now. One of the person's own chats that does isn't waited
 * for. When there's no way to tell whose the lock is, it counts as the group's. `groups`: for asking again and again. */
export function renewingIn(group, lock, groups = new Map()) {
  const pid = renewing(lock, group);
  if (!pid || pid === group) return !!pid;
  if (!groups.has(pid)) {
    const r = spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
    groups.set(pid, r.error || r.signal ? group : Number(r.stdout.trim()));
  }
  return groups.get(pid) === group;
}

// ---- The program: `node renewal.js <group> <lock> <ms> [folder]` ends that process group once it has renewed the login, or
// after `ms`, and removes the folder that was made for it.
if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const [group, lock, ms, folder] = [Number(process.argv[2]), process.argv[3], Number(process.argv[4]), process.argv[5]];
  const until = performance.now() + ms;
  const groups = new Map();
  while (performance.now() < until && renewingIn(group, lock, groups)) await new Promise(r => setTimeout(r, 50));
  try {
    if (group > 1) process.kill(-group, 'SIGKILL');
  } catch {} // it ended by itself
  if (folder) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
}
