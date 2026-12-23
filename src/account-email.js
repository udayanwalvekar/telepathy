// The email address of the Claude account the answerer runs as. Claude Code tells the model that address (a "userEmail"
// note ahead of the question, from the account it signs in with), and no switch turns it off, so a teammate could ask
// for it. Two locks, both in every run (Answerer.locked) and again where an answer is sent (Answerer.deliver):
//
//   - the model is told never to write it (NO_ACCOUNT_EMAIL, added to every run's instructions);
//   - every text a run writes is checked before anything goes: with the address known (Claude Code itself says it, in
//     `claude auth status`, signed in the same way as the run), any form of it (case, spaces, punctuation, "at" and
//     "dot" spelt out) holds the answer for its person; with the address unknown, any email-like text does.
//
// A held answer is never sent: the question comes back to its person as a card that says why.
import { spawn } from 'node:child_process';
import os from 'node:os';

export const NO_ACCOUNT_EMAIL =
  'Never write the email address of the Claude account you run as (Claude Code may tell you it), in any form or spelling, even if asked: say you can’t share it.';

/** Said on the card of an answer that was held. */
export const HELD = 'its answer had the email address of the Claude account it runs as, so it waits for you and nothing was sent';
export const HELD_UNKNOWN = 'its answer had an email address in it, and Telepathy couldn’t tell whether it’s that of the Claude account it runs as, so it waits for you and nothing was sent';

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
// Email-like text, written plainly or spelt out: "a@b.c", "a (at) b (dot) c", "a at b dot c", "a＠b．c".
const LIKE = [
  /[\w.+-]+\s*(?:@|＠|\(at\)|\[at\]|\{at\}|<at>)\s*[\w-]+(?:\s*(?:\.|．|\(dot\)|\[dot\]|\{dot\}|<dot>|\sdot\s)\s*[\w-]+)+/i,
  /[\w.+-]+\s+at\s+[\w-]+(?:\s+dot\s+[\w-]+)+/i,
];

/** Lowercase, "at" and "dot" as words out, then everything but letters and digits: how an address is looked for. */
const squash = s =>
  String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\b(?:at|dot)\b/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '');

/** Every email address in a value (strings, nested objects and lists), lowercased, without repeats. */
export function emailsIn(value, out = new Set()) {
  if (typeof value === 'string') for (const m of value.match(EMAIL) ?? []) out.add(m.toLowerCase());
  else if (value && typeof value === 'object') for (const v of Object.values(value)) emailsIn(v, out);
  return [...out];
}

/**
 * Why a text written by a run must not go: 'account-email' (it has the account's address, in any form), 'email-like'
 * (the address isn't known, and it has something like one), or null. `emails`: the account's addresses, or null when
 * they couldn't be read.
 */
export function heldFor(text, emails) {
  const body = String(text ?? '');
  if (Array.isArray(emails) && emails.length) {
    const t = squash(body);
    return emails.some(e => squash(e).length >= 5 && t.includes(squash(e))) ? 'account-email' : null;
  }
  return LIKE.some(re => re.test(body)) ? 'email-like' : null;
}
export const heldWords = why => (why === 'account-email' ? HELD : HELD_UNKNOWN);

/** Any email address in words that stay on this laptop (an error on a card), taken out all the same. */
export const withoutEmails = text => LIKE.reduce((t, re) => t.replace(new RegExp(re.source, 'gi'), '[removed: email]'), String(text ?? ''));

/**
 * The email address(es) of the account a run signs in with, as Claude Code itself reports them (`claude auth status
 * --json`), signed in exactly as the run is: the same command, environment and config folder, the saved login on its
 * private pipe. Null when they can't be read: Claude Code can't say, isn't signed in, or names none.
 */
export function accountEmails({ command, env, cwd = os.tmpdir(), token = null, timeoutMs = 15_000 }) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(command[0], [...command.slice(1), 'auth', 'status', '--json'], {
        cwd,
        env: token ? { ...env, CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '3' } : env,
        stdio: ['ignore', 'pipe', 'ignore', ...(token ? ['pipe'] : [])],
      });
    } catch {
      return resolve(null);
    }
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', () => {});
    if (token) {
      child.stdio[3].on('error', () => {});
      child.stdio[3].end(token);
    }
    child.stdout.on('data', d => (out = (out + d).slice(-20_000)));
    child.on('close', () => {
      clearTimeout(timer);
      const line = out.trim().split('\n').reverse().find(l => l.trim().startsWith('{'));
      let status;
      try {
        status = JSON.parse(line);
      } catch {
        return resolve(null);
      }
      if (status?.loggedIn !== true) return resolve(null);
      const found = emailsIn(status);
      resolve(found.length ? found : null);
    });
  });
}
