// Which Claude login the answerer signs in with, in this order:
//
//   1. saved        the login `telepathy locks login` saved on this laptop (~/.telepathy/answerer-login). The run gets an
//                   empty Claude config folder of its own, and the token over a private pipe. Optional: it's how a person
//                   answers with another Claude account than the one their Claude Code is signed in to.
//   2. ccd          otherwise, when ccd is on this laptop with an account in it (src/ccd.js): the person's own ccd accounts,
//                   whichever has room. ccd hands the login straight to Claude Code, in a config folder of the run's own.
//                   When it can't start one, 3 is used and nothing is said. `telepathy locks claude claude` leaves ccd out.
//   3. claude-code  otherwise, this laptop's own Claude Code login: the one plain `claude` uses, in its usual config
//                   folder. Nothing is copied or read by Telepathy: Claude Code itself reads its login, and renews it in
//                   place, as it does for the person's own chats. The switches the answerer starts with
//                   (src/answerer.js runArgs) skip everything else in that folder: settings, hooks, plugins (the Telepathy
//                   add-on too), MCP servers, CLAUDE.md, skills, agents, memory, past chats. A hook that runs all the same
//                   stops the answer (runClaude's hook check).
//   4. command      a command the locks name instead of plain claude (`telepathy locks claude ccd`) signs in its own way.
//
// A task that runs by itself (src/runner.js) signs in in the same order, 1 to 3, but always in a config folder of its own:
// USUAL_LOGIN is how it still finds 3. A command the locks name (4) isn't used for tasks.
//
// Never from the environment the answerer was started in: a chat's login token, its Claude config folder, an API key, a
// launcher's settings (CLAUDE*, CCD_*, ANTHROPIC_*) are all left out (personEnv below). A chat that runs on a work account
// through a launcher never lends that account to the answerer.
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { authStatus, claudeStatus } from './account-email.js';
import { ccdAccounts, findCcd, isCcd, lookForCcd, namedCcd, namedCcdSoon } from './ccd.js';
import { claudeCommand, readLocks, savedLogin, usesSavedLogin } from './locks.js';

/** The only variables of the person's environment that Claude Code gets from the answerer (and the sign-in check). */
export const PASS_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR'];
export const personEnv = env => Object.fromEntries(Object.entries(env ?? {}).filter(([k]) => PASS_ENV.includes(k)));

/** ccd's full path when a run here may go through it by itself: it's here, and the person chose no Claude of their own
 * (`telepathy locks claude ...`, TELEPATHY_CLAUDE). Naming ccd there is choosing it. */
export const ccdHere = (l, env = process.env, how) => (mayUseCcd(l, env) ? findCcd(env, how) : null);
/** The same without putting anything on hold while ccd answers, for the helper. */
export const ccdSoon = async (l, env = process.env) => (mayUseCcd(l, env) ? lookForCcd(env) : null);
export function mayUseCcd(l, env) {
  const chosen = l?.claude ?? (env.TELEPATHY_CLAUDE ? claudeCommand({}, env) : null);
  return !chosen || isCcd(chosen);
}

/** Which login a run started with `command` signs in with: { kind: 'saved', token } | { kind: 'ccd', ccd } |
 * { kind: 'claude-code' } | { kind: 'command' }. `ccd` finds it, and is asked only when nothing comes before it. */
export function answererLogin(home, command, ccd = () => null) {
  if (!usesSavedLogin(command)) return { kind: 'command' };
  const token = savedLogin(home);
  if (token) return { kind: 'saved', token };
  const file = ccd();
  return file ? { kind: 'ccd', ccd: file } : { kind: 'claude-code' };
}

/**
 * How this laptop's Claude Code signs in with its own login: 'signed-in', 'signed-out', 'api-key' (an API key, which the
 * answerer never uses), or null when it can't say (no Claude Code here, or one too old to answer). Asked of Claude Code
 * itself (`claude auth status`), in its usual config folder, with nothing of this chat's environment. Telepathy never
 * reads the keychain or a credentials file.
 */
export function claudeCodeLogin(command = ['claude'], env = process.env, { timeoutMs = 20_000 } = {}) {
  const r = spawnSync(command[0], [...command.slice(1), 'auth', 'status', '--json'], { ...asking(env, timeoutMs), stdio: ['ignore', 'pipe', 'pipe'] });
  return r.error ? null : statusWord(claudeStatus(r.stdout));
}
const asking = (env, timeout) => ({ env: { ...personEnv(env), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' }, cwd: os.tmpdir(), encoding: 'utf8', timeout, killSignal: 'SIGKILL' });
function statusWord(status) {
  if (typeof status?.loggedIn !== 'boolean') return null;
  if (!status.loggedIn) return 'signed-out';
  const key = [status.authMethod, status.apiKeySource].some(v => typeof v === 'string' && /api.?key|console/i.test(v));
  return key ? 'api-key' : 'signed-in';
}
/**
 * For a config folder of a run's own: sign in with this laptop's Claude Code login all the same. Claude Code keeps a login
 * for each config folder, and this switch, left empty, says the usual one's. Only the login: nothing else in that folder
 * is read. It's renewed in place, taking turns with the person's own chats, as one more chat would. (Naming the folder
 * here finds no login on a Mac: Claude Code then looks for one kept under that name.)
 */
export const USUAL_LOGIN = Object.freeze({ CLAUDE_SECURESTORAGE_CONFIG_DIR: '' });
/** Whether a task here may sign in that way: only as plain `claude`. One the person named, by its path too, may pick an
 * account of its own, and a task isn't started with it. */
export const mayUseUsual = (l, env = process.env) => {
  const command = claudeCommand(l, env);
  return command.length === 1 && command[0] === 'claude';
};
/** The lock Claude Code holds while it renews that login: a folder, and beside it a file (`.owner`) naming the process. */
export const renewalLock = userHome => path.join(userHome, '.claude', '.oauth_refresh.lock');
/**
 * claudeCodeLogin for a task: asked as the task is started, in an empty config folder with USUAL_LOGIN. Also 'old-claude':
 * it's signed in, but this Claude Code doesn't know that switch. Only 'signed-in' may start a task: null (no Claude Code,
 * one that crashes, a keychain that never answers) may not. `soon`: as a promise, with nothing on hold.
 */
export function taskLogin(command = ['claude'], env = process.env, { timeoutMs = 20_000, soon = false } = {}) {
  const own = { ...env, HOME: env.HOME ?? os.homedir() };
  // As in src/ccd.js: a test never signs in as whoever runs it.
  if (process.env.NODE_TEST_CONTEXT && own.HOME === os.userInfo().homedir) return soon ? Promise.resolve('signed-out') : 'signed-out';
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telepathy-status-'));
  } catch {
    return soon ? Promise.resolve(null) : null; // a temp folder that can't be used: no run could have one either
  }
  const usual = asking(own, timeoutMs).env;
  const asTask = { ...usual, ...USUAL_LOGIN, CLAUDE_CONFIG_DIR: dir };
  // A key beside the login too: a run that starts with one is ended (run-claude.js checkRunStart).
  const word = s => (s?.loggedIn === true && s.apiKeySource && s.apiKeySource !== 'none' ? 'api-key' : statusWord(s));
  const clean = () => fs.rmSync(dir, { recursive: true, force: true });
  if (soon)
    return (async () => {
      try {
        const said = word(await authStatus({ command, env: asTask, cwd: dir, timeoutMs }));
        return said === 'signed-out' && word(await authStatus({ command, env: usual, cwd: dir, timeoutMs })) === 'signed-in' ? 'old-claude' : said;
      } catch {
        return null;
      } finally {
        clean();
      }
    })();
  const ask = env => {
    const r = spawnSync(command[0], [...command.slice(1), 'auth', 'status', '--json'], { ...asking(own, timeoutMs), env, cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    return r.error ? null : word(claudeStatus(r.stdout));
  };
  try {
    const said = ask(asTask);
    return said === 'signed-out' && ask(usual) === 'signed-in' ? 'old-claude' : said;
  } finally {
    clean();
  }
}
/** Folders a sign-in check left behind when it was cut short: an hour old, they go. */
export function tidyChecks() {
  try {
    for (const n of fs.readdirSync(os.tmpdir())) {
      const d = path.join(os.tmpdir(), n);
      if (/^telepathy-status-\w{6}$/.test(n) && fs.statSync(d).mtimeMs < Date.now() - 3600_000) fs.rmSync(d, { recursive: true, force: true });
    }
  } catch {}
}
/** Why no task can start with what taskLogin said, as the runner's codes say it; null when one can. */
export const cantSignIn = word => (word === 'signed-in' ? null : ({ 'signed-out': 'no-login', 'api-key': 'no-login', 'old-claude': 'old-claude' }[word] ?? 'claude-silent'));

/**
 * How this laptop's agent signs in to answer, in the one word its team's owner may see (client.sayLogin): 'saved', 'ccd',
 * 'command', 'claude' (Claude Code's own login), 'none' (nothing it can use), or null when that can't be told. The same
 * order as an answer, with nothing else on hold meanwhile: the helper asks.
 */
export async function loginWord(home, env = process.env, { timeoutMs = 20_000, signal } = {}) {
  const { locks: l, problem } = readLocks(home);
  if (problem) return null;
  const command = claudeCommand(l, env);
  const { kind } = answererLogin(home, command);
  if (kind === 'saved') return 'saved';
  if (kind === 'command') return !isCcd(command) ? 'command' : (await namedCcdSoon(command, env)).problem ? 'none' : 'ccd';
  if (await ccdSoon(l, env)) return 'ccd';
  const s = await new Promise(resolve => execFile(command[0], ['auth', 'status', '--json'], { ...asking(env, timeoutMs), signal }, (e, out) => resolve(statusWord(claudeStatus(out)))).stdin?.end());
  return s === null ? null : s === 'signed-in' ? 'claude' : 'none';
}

/** Whether this laptop's Claude Code is signed in with a login the answerer can use: true, false, or null (can't say). */
export const claudeCodeSignedIn = (command, env, opts) => {
  const s = claudeCodeLogin(command, env, opts);
  return s === null ? null : s === 'signed-in';
};

/** The answer's error when this laptop's Claude Code isn't signed in: one plain line. */
export const SIGNED_OUT = 'Claude Code isn’t signed in on this laptop. Sign in once (in a terminal: claude auth login), and your agent answers from then on.';
/** The answer's error when this laptop's Claude Code signs in with an API key: the answerer never uses one. */
export const API_KEY = 'Claude Code on this laptop signs in with an API key, and your agent never uses one (each answer would cost money). To answer with a Claude plan, run in a terminal: telepathy locks login';
/** Said wherever a person hears that their agent answers for them (setup, join, `telepathy locks`), only while it can't. */
export const LOGIN_FIRST = 'Your agent can’t answer teammates yet: Claude Code isn’t signed in on this laptop. Sign in once (in a terminal: claude auth login), and it answers from then on.';
export const API_KEY_FIRST = `Your agent can’t answer teammates yet: ${API_KEY}`;
/** LOGIN_FIRST for a person whose chats sign in through ccd: those chats are signed in, Claude Code's own login isn't. */
export const LOGIN_FIRST_CCD = 'Your agent can’t answer teammates yet: it signs in with Claude Code’s own login on this laptop, not the one your chats get from ccd, and that isn’t signed in. Sign it in once (in a terminal: claude auth login), or save a login for answers: telepathy locks login';
/** The same, when ccd is here and only too old to be used (src/ccd.js): then a newer one is all it takes. */
export const LOGIN_FIRST_OLD_CCD = 'Your agent can’t answer teammates yet. It can use your ccd accounts once ccd is up to date: run `ccd update` in a terminal.';
/** Whether the chat this runs in signs in through ccd (its settings are in the environment). Only for words. */
const viaCcd = env => Object.keys(env ?? {}).some(k => k.startsWith('CCD_'));

const signedOutWords = (l, env) => (mayUseCcd(l, env) && ccdAccounts(env) && /too old/.test(namedCcd(['ccd'], env).problem ?? '') ? LOGIN_FIRST_OLD_CCD : viaCcd(env) ? LOGIN_FIRST_CCD : LOGIN_FIRST);

/** LOGIN_FIRST (or API_KEY_FIRST), or null when the answerer has a login: one saved, a command that signs in its own
 * way, Claude Code signed in, or Claude Code that can't say. */
export function loginFirst(home, l = readLocks(home).locks, env = process.env) {
  const command = claudeCommand(l, env);
  if (answererLogin(home, command, () => ccdHere(l, env)).kind !== 'claude-code') return null;
  const s = claudeCodeLogin(command, env);
  return s === 'signed-out' ? signedOutWords(l, env) : s === 'api-key' ? API_KEY_FIRST : null;
}

/** `telepathy locks` when ccd is used by itself: what it does, and how to have it not. */
export const CCD_WORDS = 'It signs in with your ccd accounts, whichever has room, and with this laptop’s Claude Code login when none has. To use only the Claude Code login: telepathy locks claude claude';
/** Said once, where a person hears that their agent answers for them (setup and join), when it's ccd that lets it. */
export const CCD_HELLO = 'You already use ccd, so your agent answers on your ccd accounts, whichever has room. There’s nothing to sign in to.';
/** The one line about the login in setup and join: what's missing, or CCD_HELLO, or null when there's nothing to say. */
export const loginSaid = (home, l = readLocks(home).locks, env = process.env) =>
  loginFirst(home, l, env) ?? (answererLogin(home, claudeCommand(l, env), () => ccdHere(l, env)).kind === 'ccd' ? CCD_HELLO : null);
/** The answer's error when ccd is the only login there is and none of its accounts could start it. */
export const CCD_FULL = 'none of your ccd accounts could answer it just now (used up, or not reachable)';

/** Claude Code tells the answerer the account's email address (src/account-email.js). */
export const KEEPS_EMAIL = 'It knows that account’s email address: it’s told never to share it, and an answer that has it waits for you.';
/** The login line of `telepathy locks`: which login the answerer uses, the line that says it has none, or null when
 * Claude Code can't say. */
export function loginWords(home, l = readLocks(home).locks, env = process.env) {
  const command = claudeCommand(l, env);
  const { kind } = answererLogin(home, command, () => ccdHere(l, env));
  if (kind === 'saved') return 'It signs in with the Claude login you saved for it.';
  if (kind === 'ccd') return CCD_WORDS;
  if (isCcd(command)) {
    const { problem } = namedCcd(command, env);
    return problem ? `Your agent can’t answer teammates yet: ${problem}.` : 'It signs in with your ccd accounts, whichever has room.';
  }
  if (kind === 'command') return `It signs in the way ${path.basename(command[0])} does.`;
  const s = claudeCodeLogin(command, env);
  return { 'signed-in': `It signs in with this laptop’s Claude Code login. ${KEEPS_EMAIL} To answer from a different Claude account: telepathy locks login`, 'signed-out': signedOutWords(l, env), 'api-key': API_KEY_FIRST }[s] ?? null;
}

/** The answer's error when the saved login stopped working: save a new one, or go back to Claude Code's own. */
export const SAVED_ENDED = 'its saved Claude login has stopped working. In a terminal: telepathy locks login saves a new one, or telepathy locks login forget goes back to this laptop’s Claude Code login';
