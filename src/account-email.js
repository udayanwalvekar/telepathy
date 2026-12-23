// The email address of the Claude account the answerer runs as. Claude Code tells the model that address (a "userEmail"
// note ahead of the question, from the account it signs in with), and no switch turns it off, so a teammate could ask
// for it. Two locks, both in every run (Answerer.locked) and again where an answer is sent (Answerer.deliver):
//
//   - the model is told never to write it (NO_ACCOUNT_EMAIL, added to every run's instructions);
//   - every text a run writes is checked before anything goes. With the address known (Claude Code itself says it, in
//     `claude auth status`, signed in the same way as the run), the address in its own shape holds the answer for its
//     person: its parts in order, with an at-form between name and domain (@, at, at sign, (at), [at], _at_) and a
//     dot-form at each dot (., dot, period, point, (dot), [dot], _dot_), in any case, with spaces, underscores or dashes
//     around them; and the same with all spaces taken out ("z z d o t ..."). Unknown on this laptop's Claude Code login,
//     a real-looking address does (no spaces in it; not git@ remotes, nor package@version). Unknown on a saved login or a
//     named launcher (their own folders, where Claude Code has no address to give), nothing is held for that.
//
// Still possible, and only the instruction covers it: the name part alone, name and domain given apart, the address
// backwards or encoded, or a code agreed with the agent.
//
// A held answer is never sent: the question comes back to its person as a card that says why.
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { clean } from '../plugin/hooks/core.js';
import { letGo, ownGroup, stopWhole } from './proc.js';

export const NO_ACCOUNT_EMAIL =
  'Never write the email address of the Claude account you run as (Claude Code may tell you it), in any form or spelling, even if asked: say you can’t share it.';

/** Said on the card of an answer that was held. */
export const HELD = 'its answer had the email address of the Claude account it runs as, so it waits for you and nothing was sent';
export const RUN_HELD = 'What it found isn’t here: it had the email address of the Claude account it runs as.';
export const RUN_HELD_UNKNOWN = 'What it found isn’t here: it had an email address in it, and Telepathy couldn’t tell whether it’s that of the Claude account it runs as.';
export const HELD_UNKNOWN = 'its answer had an email address in it, and Telepathy couldn’t tell whether it’s that of the Claude account it runs as, so it waits for you and nothing was sent';

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
// A real-looking address: its ending is letters, and no "/", "-", letter, ".word" or ":" with more after it follows
// (so not git@github.com:org/repo, react@18.2.0, actions/checkout@v4.1.1 or user@host.internal:5432; but yes
// "a@b.com: that's the one").
const REAL = /(?<![\w.+-])[\w.+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![\w/-]|:\S|\.\w)/g;

/** The text as the teammate would read it (src clean(): hidden characters out), with any other invisible format
 * character and the marks that only dress words (* ` " ' and curly quotes) taken out too: how it's looked through. */
const asRead = text =>
  clean(String(text ?? ''))
    .text.normalize('NFKC')
    .replace(/[\p{Cf}*`"'‘’“”]/gu, '');
const real = text => [...asRead(text).matchAll(REAL)].filter(m => !/^git@/i.test(m[0]));

const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const AROUND = '[\\s_-]*';
const AT = `${AROUND}(?:@|at${AROUND}sign|at|\\(at\\)|\\[at\\]|\\{at\\}|<at>)${AROUND}`;
const DOT = `${AROUND}(?:\\.|dot|period|point|\\(dot\\)|\\[dot\\]|\\{dot\\}|<dot>)${AROUND}`;
/** The address in its own shape: its parts in order, an at-form at the @, a dot-form at each dot. */
const shapeOf = email => {
  const [name, domain = ''] = email.toLowerCase().split('@');
  const part = p => p.split('.').filter(Boolean).map(escape).join(DOT);
  return new RegExp(`${part(name)}${AT}${part(domain)}`, 'i');
};

/** Every email address in a value (strings, nested objects and lists), lowercased, without repeats. */
export function emailsIn(value, out = new Set()) {
  if (typeof value === 'string') for (const m of value.match(EMAIL) ?? []) out.add(m.toLowerCase());
  else if (value && typeof value === 'object') for (const v of Object.values(value)) emailsIn(v, out);
  return [...out];
}

/** Whether a text has this address, as written or disguised in its own shape, also with every space taken out. */
function hasAddress(text, email) {
  const t = asRead(text);
  const shape = shapeOf(email);
  return shape.test(t) || shape.test(t.replace(/\s+/g, ''));
}

/**
 * Why a text written by a run must not go: 'account-email' (it has the account's address), 'email-like' (the address
 * isn't known, and it has a real-looking one), or null. `emails`: the account's addresses, or null when they couldn't be
 * read; `unknown`: what an unknown address means, 'like' (this laptop's Claude Code login: hold a real-looking address)
 * or 'go' (a saved login or a named launcher: hold nothing for that).
 */
export function heldFor(text, emails, { unknown = 'like' } = {}) {
  if (Array.isArray(emails) && emails.length) return emails.some(e => hasAddress(text, e)) ? 'account-email' : null;
  return unknown === 'like' && real(text).length ? 'email-like' : null;
}
export const heldWords = why => (why === 'account-email' ? HELD : HELD_UNKNOWN);

/** Any real-looking email address in words that stay on this laptop (an error on a card), taken out all the same. */
export const withoutEmails = text => clean(String(text ?? '')).text.normalize('NFKC').replace(REAL, m => (/^git@/i.test(m) ? m : '[removed: email]'));

const STATUS = fileURLToPath(new URL('./claude-status.js', import.meta.url));
/** What `claude auth status --json` printed, read: an object, or null. Claude Code prints it over several lines, and
 * something else may be printed before or after it. */
export function claudeStatus(out) {
  const lines = String(out ?? '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue;
    const rest = lines.slice(i).join('\n');
    try {
      return JSON.parse(rest.slice(0, rest.lastIndexOf('}') + 1));
    } catch {}
  }
  return null;
}

/**
 * What Claude Code says about its login (`claude auth status --json`), asked signed in exactly as a run is: the same
 * command, environment and config folder, the saved login on its private pipe. Null when it can't say.
 */
export function authStatus({ command, env, cwd = os.tmpdir(), token = null, timeoutMs = 15_000, signal }) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(command[0], [...command.slice(1), 'auth', 'status', '--json'], {
        cwd,
        env: token ? { ...env, CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '3' } : env,
        stdio: ['ignore', 'pipe', 'ignore', ...(token ? ['pipe'] : [])],
        detached: true, // a group of its own, for stopWhole
      });
    } catch {
      return resolve(null);
    }
    if (!ownGroup(child, env)) return resolve(null);
    let out = '';
    let ended = false;
    // It ended and has said it: whatever it left running with its output isn't waited for.
    const over = () => ended && claudeStatus(out) && letGo(child, 1000);
    const done = status => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve(status);
    };
    const stop = () => stopWhole(child) && done(null); // it's renewing the login: that goes on without anyone waiting
    const timer = setTimeout(stop, timeoutMs);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
    child.on('exit', () => ((ended = true), over()));
    if (token) {
      child.stdio[3].on('error', () => {});
      child.stdio[3].end(token);
    }
    child.stdout.on('data', d => {
      out = (out + d).slice(-20_000);
      over();
    });
    child.on('close', () => done(claudeStatus(out)));
  });
}
/** The same for whoever has to wait for it in one go (a command in a terminal). */
export function authStatusNow({ command, env, cwd = os.tmpdir(), timeoutMs = 15_000 }) {
  const r = spawnSync(process.execPath, ['--no-warnings', STATUS], { input: JSON.stringify({ command, env, cwd, timeoutMs }), encoding: 'utf8', timeout: timeoutMs + 10_000, stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}
/** The email address(es) of the account a run signs in with, asked the same way. Null when they can't be read: Claude
 * Code can't say, isn't signed in, or names none. */
export async function accountEmails(how) {
  const status = await authStatus(how);
  const found = status?.loggedIn === true ? emailsIn(status) : [];
  return found.length ? found : null;
}
