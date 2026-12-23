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
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CCD_MIN = [1, 15, 0];
const ASK_MS = 10_000; // how long `ccd version` gets: a tenth of a second usually, seconds on a busy laptop
const AGAIN_MS = 10 * 60_000; // one that can't say it is left alone this long
const SOON_MS = 60_000; // and one that was too slow, this long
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

const known = new Map(); // a ccd file as it is on disk -> what it said it is, so an update is seen at once
/** The ccd at `file` as it is on disk now: { id, had }, `had` what's known of it, or null when there's no program there. */
function look(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    const s = fs.statSync(file); // through the link
    if (!s.isFile()) return null;
    const id = `${fs.realpathSync(file)} ${s.ino} ${s.size} ${s.mtimeMs}`;
    const had = known.get(id);
    return { id, had: had && (had.version || Date.now() < had.until) ? had : null };
  } catch {
    return null;
  }
}
/** What `ccd version` printed, remembered. A slow answer is asked for again soon: the Mac was busy, more likely than not. */
function learn(id, { out, ok, slow }) {
  const version = ok ? (String(out).match(/^ccd (\d+\.\d+\.\d+)\s*$/m)?.[1] ?? null) : null;
  if (known.size > 50) known.clear();
  known.set(id, { version, until: Date.now() + (slow ? SOON_MS : AGAIN_MS) });
  return version;
}
const asking = (env, ms) => ({ env, cwd: os.tmpdir(), encoding: 'utf8', timeout: ms, killSignal: 'SIGKILL' });
/** The version the ccd at `file` says it is, or null. */
function versionAt(file, env, ms) {
  const at = look(file);
  if (!at || at.had) return at?.had.version ?? null;
  const r = spawnSync(file, ['version'], { ...asking(env, ms), stdio: ['ignore', 'pipe', 'ignore'] });
  return learn(at.id, { out: r.stdout, ok: r.status === 0, slow: r.error?.code === 'ETIMEDOUT' });
}
/** The same, with nothing else on hold while ccd answers. */
async function versionSoon(file, env, ms) {
  const at = look(file);
  if (!at || at.had) return at?.had.version ?? null;
  return new Promise(resolve => {
    const child = execFile(file, ['version'], asking(env, ms), (e, out) => resolve(learn(at.id, { out, ok: !e, slow: !!e?.killed })));
    child.stdin?.end();
  });
}

/** Why a ccd the person named themselves (`telepathy locks claude ccd`) can't be used, or null. An older one would put
 * their own "claude_args" into a locked run. */
export function ccdTooOld(command, env = process.env) {
  if (!isCcd(command)) return null;
  const version = named(command, env).map(f => versionAt(f, plainEnv(env), ASK_MS)).find(Boolean);
  return version && !newEnough(version) ? `ccd ${version} is too old for this: run \`ccd update\` once` : null;
}

/** The same without putting anything on hold, for the helper. */
export async function ccdTooOldSoon(command, env = process.env) {
  if (isCcd(command)) for (const f of named(command, env)) if (await versionSoon(f, plainEnv(env), ASK_MS)) break;
  return ccdTooOld(command, env);
}
const named = ([word], env) => (path.isAbsolute(word) ? [word] : String(env.PATH ?? '').split(path.delimiter).filter(d => path.isAbsolute(d)).map(d => path.join(d, word)));

const plainEnv = env => ({ PATH: env.PATH ?? '/usr/bin:/bin', HOME: env.HOME ?? os.homedir(), LANG: env.LANG ?? 'en_US.UTF-8' });

/** Where ccd can be here, in the order it's looked for; none when it has no account, or never was here. */
function places(env) {
  const home = env.HOME || os.homedir();
  // A test must never start anything on the accounts of whoever runs it.
  if (process.env.NODE_TEST_CONTEXT && home === os.userInfo().homedir) return [];
  if (!ccdAccounts(env)) return [];
  return [
    ...new Set([
      ...String(env.PATH ?? '')
        .split(path.delimiter)
        .filter(d => path.isAbsolute(d) && !/\/node_modules(\/|$)/.test(d))
        .map(d => path.join(d, 'ccd')),
      path.join(home, '.local', 'bin', 'ccd'), // where its installer puts it: a helper started by the Mac has a short PATH
      path.join(home, '.local', 'share', 'ccd', 'ccd'),
    ]),
  ];
}
const good = version => !!version && newEnough(version);

/** ccd on this laptop, ready to be asked: its full path, or null. Cheap enough to ask before every run. `ms`: how long a
 * ccd not seen before may take to say its version, with everything else on hold. */
export const findCcd = (env = process.env, { ms = ASK_MS } = {}) => places(env).find(f => good(versionAt(f, plainEnv(env), ms))) ?? null;
/** The same without putting anything on hold, for the helper. What it learns, findCcd knows. */
export async function lookForCcd(env = process.env, { ms = ASK_MS } = {}) {
  for (const f of places(env)) if (good(await versionSoon(f, plainEnv(env), ms))) return f;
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
 * Resolves { out, account }: the last try that says something; or { out: null, last }: no account of ccd's could, so the
 * next login is up. A run stopped from outside, or one whose locks didn't hold, is never tried again.
 */
export async function throughCcd({ env, start, over, timeoutMs, signal, log = () => {} }) {
  const end = Date.now() + timeoutMs;
  let last = null;
  for (let n = 0; n < MOST_ACCOUNTS; n++) {
    const left = end - Date.now();
    if (n && left < 20_000) break; // not worth starting: the next login gets a fair try instead
    const out = await start(ccdEnv(env, over.list()), left);
    last = out;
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
  return { out: null, account: null, last };
}
