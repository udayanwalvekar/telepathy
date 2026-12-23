// Which Claude login the answerer signs in with, in this order:
//
//   1. saved        the login `telepathy locks login` saved on this laptop (~/.telepathy/answerer-login). The run gets an
//                   empty Claude config folder of its own, and the token over a private pipe. Optional: it's how a person
//                   answers with another Claude account than the one their Claude Code is signed in to.
//   2. claude-code  otherwise, this laptop's own Claude Code login: the one plain `claude` uses, in its usual config
//                   folder. Nothing is copied or read by Telepathy: Claude Code itself reads its login, and renews it in
//                   place, as it does for the person's own chats. The switches the answerer starts with
//                   (src/answerer.js runArgs) skip everything else in that folder: settings, hooks, plugins (the Telepathy
//                   add-on too), MCP servers, CLAUDE.md, skills, agents, memory, past chats. A hook that runs all the same
//                   stops the answer (runClaude's hook check).
//   3. command      a command the locks name instead of plain claude (`telepathy locks claude ccd`) signs in its own way.
//
// Never from the environment the answerer was started in: a chat's login token, its Claude config folder, an API key, a
// launcher's settings (CLAUDE*, CCD_*, ANTHROPIC_*) are all left out (personEnv below). A chat that runs on a work account
// through a launcher never lends that account to the answerer.
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { claudeCommand, readLocks, savedLogin, usesSavedLogin } from './locks.js';

/** The only variables of the person's environment that Claude Code gets from the answerer (and the sign-in check). */
export const PASS_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR'];
export const personEnv = env => Object.fromEntries(Object.entries(env ?? {}).filter(([k]) => PASS_ENV.includes(k)));

/** Which login a run started with `command` signs in with: { kind: 'saved', token } | { kind: 'claude-code' } | { kind: 'command' }. */
export function answererLogin(home, command) {
  if (!usesSavedLogin(command)) return { kind: 'command' };
  const token = savedLogin(home);
  return token ? { kind: 'saved', token } : { kind: 'claude-code' };
}

/**
 * How this laptop's Claude Code signs in with its own login: 'signed-in', 'signed-out', 'api-key' (an API key, which the
 * answerer never uses), or null when it can't say (no Claude Code here, or one too old to answer). Asked of Claude Code
 * itself (`claude auth status`), in its usual config folder, with nothing of this chat's environment. Telepathy never
 * reads the keychain or a credentials file.
 */
export function claudeCodeLogin(command = ['claude'], env = process.env, { timeoutMs = 20_000 } = {}) {
  const r = spawnSync(command[0], [...command.slice(1), 'auth', 'status', '--json'], {
    env: { ...personEnv(env), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' },
    cwd: os.tmpdir(),
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.error) return null;
  const line = String(r.stdout ?? '')
    .trim()
    .split('\n')
    .reverse()
    .find(l => l.trim().startsWith('{'));
  let status;
  try {
    status = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof status?.loggedIn !== 'boolean') return null;
  if (!status.loggedIn) return 'signed-out';
  const key = [status.authMethod, status.apiKeySource].some(v => typeof v === 'string' && /api.?key|console/i.test(v));
  return key ? 'api-key' : 'signed-in';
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
/** Whether the chat this runs in signs in through ccd (its settings are in the environment). Only for words. */
const viaCcd = env => Object.keys(env ?? {}).some(k => k.startsWith('CCD_'));

/** LOGIN_FIRST (or API_KEY_FIRST), or null when the answerer has a login: one saved, a command that signs in its own
 * way, Claude Code signed in, or Claude Code that can't say. */
export function loginFirst(home, l = readLocks(home).locks, env = process.env) {
  const command = claudeCommand(l, env);
  if (answererLogin(home, command).kind !== 'claude-code') return null;
  const s = claudeCodeLogin(command, env);
  return s === 'signed-out' ? (viaCcd(env) ? LOGIN_FIRST_CCD : LOGIN_FIRST) : s === 'api-key' ? API_KEY_FIRST : null;
}

/** Claude Code tells the answerer the account's email address (src/account-email.js). */
export const KEEPS_EMAIL = 'It knows that account’s email address: it’s told never to share it, and an answer that has it waits for you.';
/** The login line of `telepathy locks`: which login the answerer uses, the line that says it has none, or null when
 * Claude Code can't say. */
export function loginWords(home, l = readLocks(home).locks, env = process.env) {
  const command = claudeCommand(l, env);
  const { kind } = answererLogin(home, command);
  if (kind === 'saved') return 'It signs in with the Claude login you saved for it.';
  if (kind === 'command') return `It signs in the way ${path.basename(command[0])} does.`;
  const s = claudeCodeLogin(command, env);
  return { 'signed-in': `It signs in with this laptop’s Claude Code login. ${KEEPS_EMAIL} To answer from a different Claude account: telepathy locks login`, 'signed-out': viaCcd(env) ? LOGIN_FIRST_CCD : LOGIN_FIRST, 'api-key': API_KEY_FIRST }[s] ?? null;
}

/** The answer's error when the saved login stopped working: save a new one, or go back to Claude Code's own. */
export const SAVED_ENDED = 'its saved Claude login has stopped working. In a terminal: telepathy locks login saves a new one, or telepathy locks login forget goes back to this laptop’s Claude Code login';
