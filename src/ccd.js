// ccd (github.com/udayanwalvekar/ccd) keeps several Claude accounts on a computer and starts Claude Code on one with
// room. A person who has it shouldn't sign in again for Telepathy, and their agent shouldn't go quiet because one of
// their accounts is used up. So when it's here, the locked runs start through it. When it isn't, nothing changes, and
// nothing is ever said about it.
//
//   - whose accounts: this person's, on this laptop. No login goes to the board, to a teammate, or to Telepathy: ccd puts
//     the login on a private pipe and becomes Claude Code itself.
//   - the lock:       CCD_PLAIN makes ccd start Claude Code with our words only, none of the person's "claude_args". ccd
//     before 1.15.0 doesn't know it, and would let one of those into a locked run, so an older ccd counts as none.
//   - found by:       its full path, a look at its version, and at least one account added to it. Never through a shell,
//     so an alias or a function of that name is never what runs.
//   - `main`:         the name ccd gives this laptop's own Claude Code login. Always passed over: a locked run has a
//     config folder of its own, where that login doesn't work. It's what comes after ccd, in its own way (claude-login.js).
//   - anything odd:   not here, too old, no account, no room, no answer, broken: ccd named no account, so it started
//     nothing, and the next login is used.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CCD_MIN = [1, 15, 0];
const ASK_MS = 3000; // how long `ccd version` gets
const AGAIN_MS = 10 * 60_000; // a ccd that didn't answer that is left alone this long
export const PASS_OVER_MS = 60 * 60_000; // an account that turned out to be used up is passed over this long
export const MOST_ACCOUNTS = 4; // how many accounts one answer tries

/** ccd's settings folder, the way ccd finds it. */
export const ccdHome = (env = process.env) => env.CCD_HOME || path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config'), 'ccd');

/** How many accounts were added to ccd here. Only that they're there is looked at: a login is never in this file. */
export function ccdAccounts(env = process.env) {
  try {
    const { accounts } = JSON.parse(fs.readFileSync(path.join(ccdHome(env), 'config.json'), 'utf8'));
    return Array.isArray(accounts) ? accounts.filter(a => typeof a?.key === 'string' && a.key).length : 0;
  } catch {
    return 0;
  }
}

const newEnough = v => {
  const n = v.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (n[i] !== CCD_MIN[i]) return n[i] > CCD_MIN[i];
  return true;
};

const known = new Map(); // a ccd file as it is on disk -> what it said it is
/** The version the ccd at `file` says it is, or null. Asked once for each file as it is now, so an update is seen at once. */
function versionAt(file, env) {
  let id;
  try {
    fs.accessSync(file, fs.constants.X_OK);
    const s = fs.statSync(file); // through the link
    if (!s.isFile()) return null;
    id = `${fs.realpathSync(file)} ${s.ino} ${s.size} ${s.mtimeMs}`;
  } catch {
    return null;
  }
  const had = known.get(id);
  if (had && (had.version || Date.now() - had.at < AGAIN_MS)) return had.version;
  const r = spawnSync(file, ['version'], { env, cwd: os.tmpdir(), encoding: 'utf8', timeout: ASK_MS, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] });
  const version = r.status === 0 ? (String(r.stdout).match(/^ccd (\d+\.\d+\.\d+)\s*$/m)?.[1] ?? null) : null;
  if (known.size > 50) known.clear();
  known.set(id, { version, at: Date.now() });
  return version;
}

const plainEnv = env => ({ PATH: env.PATH ?? '/usr/bin:/bin', HOME: env.HOME ?? os.homedir(), LANG: env.LANG ?? 'en_US.UTF-8' });

/** ccd on this laptop, ready to be asked: its full path, or null. Cheap enough to ask before every run. */
export function findCcd(env = process.env) {
  const home = env.HOME || os.homedir();
  // A test must never start anything on the accounts of whoever runs it.
  if (process.env.NODE_TEST_CONTEXT && home === os.userInfo().homedir) return null;
  if (!ccdAccounts(env)) return null;
  const places = [
    ...String(env.PATH ?? '')
      .split(path.delimiter)
      .filter(d => path.isAbsolute(d) && !/\/node_modules(\/|$)/.test(d))
      .map(d => path.join(d, 'ccd')),
    path.join(home, '.local', 'bin', 'ccd'), // where its installer puts it: a helper started by the Mac has a short PATH
    path.join(home, '.local', 'share', 'ccd', 'ccd'),
  ];
  for (const file of new Set(places)) {
    const version = versionAt(file, plainEnv({ ...env, HOME: home }));
    if (version && newEnough(version)) return file;
  }
  return null;
}

/** What ccd is started with, on top of a run's own environment. `skip`: accounts it must not pick. */
export const ccdEnv = (env, skip = []) => ({
  CCD_HOME: ccdHome(env), // a run's environment is a short list, and may not have what this is worked out from
  CCD_SKIP: [...new Set(['main', ...skip])].join(','),
  CCD_PLAIN: '1',
  CCD_SELF_UPDATE: '0', // nothing it starts may outlive the run. The person's own chats keep ccd up to date.
});

/** Whether a command the person chose (`telepathy locks claude ccd`) is ccd, which then gets the same switches. */
export const isCcd = command => path.basename(command?.[0] ?? '') === 'ccd';

/** The account ccd says it started on (`ccd-account=<name>` among its own lines), or null: it started nothing. */
export const accountIn = stderr => [...String(stderr ?? '').matchAll(/^ccd-account=([\w.@-]+)\s*$/gm)].at(-1)?.[1] ?? null;

/** Claude Code's words when the account itself can't go on: used up, signed out, or switched off by its organisation. */
const ACCOUNT_STOPPED =
  /you.ve (hit|reached) your .{0,40}limit|usage limit reached|requires? (extra )?usage credits|organization has disabled|not logged in|run \/login|oauth token (has )?(expired|been revoked|revoked)|authentication_error|invalid bearer token/i;
export const accountStopped = result => result?.is_error === true && ACCOUNT_STOPPED.test(String(result.result ?? ''));

/** The accounts that turned out to be used up although ccd saw room (a limit on one model hides in its figures). */
export class PassedOver {
  constructor() {
    this.until = new Map();
  }
  add(account, now = Date.now()) {
    this.until.set(account, now + PASS_OVER_MS);
  }
  list(now = Date.now()) {
    for (const [k, t] of this.until) if (t <= now) this.until.delete(k);
    return [...this.until.keys()];
  }
}

/**
 * One locked run through ccd, on as many of the person's accounts as it takes. `start(extraEnv, leftMs)` makes one try and
 * resolves what runClaude does. A run only reads, and its answer goes out later, so trying again repeats nothing.
 * Resolves { out, account }: the last try that says something; or { out: null }: no account of ccd's could, so the next
 * login is up. A run stopped from outside, or one whose locks didn't hold, is never tried again.
 */
export async function throughCcd({ env, start, over, timeoutMs, signal, log = () => {} }) {
  const end = Date.now() + timeoutMs;
  for (let n = 0; n < MOST_ACCOUNTS; n++) {
    const left = end - Date.now();
    if (n && left < 20_000) break; // not worth starting: the next login gets a fair try instead
    const out = await start(ccdEnv(env, over.list()), left);
    const account = accountIn(out.stderr);
    if (signal?.aborted || out.init) {
      if (signal?.aborted || !account || out.wrong.length || !accountStopped(out.result)) return { out, account };
      over.add(account);
      log('ccd-next', { account });
      continue;
    }
    log('ccd-none', { code: out.code, ...(out.killed ? { killed: true } : {}) });
    break;
  }
  return { out: null, account: null };
}
