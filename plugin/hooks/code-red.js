// The words for Code Red, the team's one switch, said the same way in a chat (hooks/register.tsx) and by the
// `telepathy code-red` command (src/code-red.js). Plain JavaScript, no chat needed.
//
// `s` is the switch as the laptop knows it: { on, version, changed_at, by, by_me, key }, by being the name of whoever
// changed it last, key the name of the stop-only key that did. With what's known of the laptops: laptops_heard,
// laptops_total, and for the owner not_yet (the names of whose laptops haven't answered).
import { ago, cleanName, oneLine } from './core.js';

/** What it means, said wherever it's on. */
export const WHILE_ON = 'Tasks run by themselves on laptops that were turned on for it.';
export const CANT_TELL = 'I can’t tell whether Code Red is on: the team’s board didn’t answer. It may still be on.';

const who = s => (s.by_me ? 'You' : s.key ? `The key “${cleanName(s.key)}”` : s.by ? cleanName(s.by) : 'Someone');

/** "Code Red is off. Kabir Shah switched it off 4m ago." */
export function codeRedWords(s, now) {
  if (!s.version) return 'Code Red is off. It has never been switched on.';
  const t = ago(s.changed_at, now);
  const state = s.on ? 'on' : 'off';
  return `Code Red is ${state}. ${who(s)} switched it ${state} ${t === 'now' ? 'just now' : `${t} ago`}.`;
}

/** How many laptops said they heard the last change, or null when that isn't known. Never "all" on silence. `short`
 * leaves out why one might not have: a toast holds about 110 characters. */
export function heardWords(s, short = false) {
  if (!s.version || !Number.isInteger(s.laptops_total) || !s.laptops_total) return null;
  const { laptops_heard: n, laptops_total: all } = s;
  if (n >= all) return all === 1 ? 'The team’s one laptop heard it.' : `All ${all} laptops heard it.`;
  const names = (s.not_yet ?? []).map(n => oneLine(n, 90)); // a name (40 at most) and how many of its laptops
  return `${n} of ${all} laptops heard it.${names.length ? ` Not yet: ${names.join(', ')}.` : ''}${short ? '' : ' One that hasn’t may be asleep, offline, without a chat open, or on an older Telepathy.'}`;
}

/** How `/code-red` is used, said when it was typed with anything else. */
export const CODE_RED_USAGE = 'Nothing changed. Type /code-red to see if it’s on, or /code-red off, or /code-red on (the owner only).';
export const TYPE_IT_YOURSELF = 'Nothing changed. The owner has to ask for this: they type /code-red on, or tell their agent in a chat.';
/** Said right before the window shows, so it never comes as a surprise. */
export const TOUCH_ID = 'If you’re the owner, a window will ask for your Touch ID to switch Code Red on.';

// The `telepathy` command, found the way the add-on's relay finds it (RELAY_SCRIPT in core.js): $1 is this copy's own
// cli.js, or empty for the installed command.
const COMMAND_SCRIPT = [
  'c="$1"; shift',
  '[ -n "$c" ] && exec /usr/bin/env node --no-warnings "$c" "$@"',
  'b="${TELEPATHY_HOME:-$HOME/.telepathy}/bin/telepathy"; [ -x "$b" ] || b=telepathy',
  'exec "$b" "$@"',
].join('\n');

/** What the add-on runs to switch it on (Touch ID is asked for there), and when the laptop's helper can't answer:
 * `telepathy code-red [on|off] --json`. */
export const codeRedArgv = (cli = '', what = 'status') => ['/bin/sh', '-c', COMMAND_SCRIPT, 'telepathy-code-red', cli ?? '', 'code-red', ...(what === 'status' ? [] : [what]), '--json'];

/** The command's JSON answer in the shape the helper answers with: { ok, code_red } or { ok: false, code, error }. */
export function codeRedAnswer(stdout) {
  let j = null;
  for (const l of String(stdout ?? '').split('\n'))
    if (l.startsWith('{'))
      try {
        j = JSON.parse(l);
      } catch {}
  if (j?.status === 'error') return { ok: false, code: j.code, error: j.message };
  if (j?.code_red !== 'on' && j?.code_red !== 'off') return { ok: false, code: 'no-answer' };
  const at = Number(j.changed_at) || 0;
  return { ok: true, code_red: { ...j, on: j.code_red === 'on', changed_at: at, version: j.version ?? (at ? 1 : 0), by: j.by ?? null, by_me: j.by_me === true, key: j.key ?? null } };
}

/** Whether an answer settles it: the board said yes or no. Anything else (no helper, an older one, no answer) doesn't. */
export const codeRedSettled = r => !!r && ((r.ok === true && !!r.code_red) || (!r.ok && !!r.code && r.code !== 'no-answer' && r.code !== 'error'));
