// Claude Code renewing the person's own login. The old login stops counting before the new one is saved (in the keychain on a
// Mac), and for ten seconds or more the new one can be in Claude's memory alone. Ended in that time, all the person's chats
// are signed out. So nothing here ends a Claude that is renewing: the guard of a run waits (src/run-guard.js).
import fs from 'node:fs';
import path from 'node:path';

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
