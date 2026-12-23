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
 * Whether this laptop's Claude Code is signed in with its own login: true, false, or null when it can't say (no Claude
 * Code here, or one too old to answer). Asked of Claude Code itself (`claude auth status`), in its usual config folder,
 * with nothing of this chat's environment. Telepathy never reads the keychain or a credentials file.
 */
export function claudeCodeSignedIn(command = ['claude'], env = process.env, { timeoutMs = 20_000 } = {}) {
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
  try {
    const status = JSON.parse(line);
    return typeof status.loggedIn === 'boolean' ? status.loggedIn : null;
  } catch {
    return null;
  }
}

/** The answer's error when this laptop's Claude Code isn't signed in: one plain line. */
export const SIGNED_OUT = 'Claude Code isn’t signed in on this laptop. Sign in once (in a terminal: claude auth login), and your agent answers from then on.';
/** Said wherever a person hears that their agent answers for them (setup, join, `telepathy locks`), only while it can't. */
export const LOGIN_FIRST = 'Your agent can’t answer teammates yet: Claude Code isn’t signed in on this laptop. Sign in once (in a terminal: claude auth login), and it answers from then on.';

/** LOGIN_FIRST, or null when the answerer has a login: one saved, a command that signs in its own way, or Claude Code signed in. */
export function loginFirst(home, l = readLocks(home).locks, env = process.env) {
  const command = claudeCommand(l, env);
  if (answererLogin(home, command).kind !== 'claude-code') return null;
  return claudeCodeSignedIn(command, env) === false ? LOGIN_FIRST : null;
}

/** The login line of `telepathy locks`: which login the answerer uses, or LOGIN_FIRST when it has none. */
export function loginWords(home, l = readLocks(home).locks, env = process.env) {
  const command = claudeCommand(l, env);
  const { kind } = answererLogin(home, command);
  if (kind === 'saved') return 'It signs in with the Claude login you saved for it.';
  if (kind === 'command') return `It signs in the way ${path.basename(command[0])} does.`;
  return claudeCodeSignedIn(command, env) === false ? LOGIN_FIRST : 'It signs in with this laptop’s Claude Code login.';
}
