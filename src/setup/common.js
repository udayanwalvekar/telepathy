// What setup and join share: the run's saved progress, how a run ends (done, waiting, or needing one answer), and
// the person's name.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanEmail, domainOf, isPublicMail } from '../../convex/permissions.js';
import { Need, Stopped } from './ui.js';

/** A run that must stop and wait for something outside it (a sign-in, an approval), saying what to tell the person. */
export class Pending extends Error {
  constructor(result) {
    super(result.status);
    this.result = result;
  }
}

/**
 * What a run saved. In setup.json, a finished setup keeps its board's address as convex.at, not convex.url. A
 * setup from before Telepathy updated itself looks for convex.url first, and stops without it, having changed neither
 * the laptop nor the board. That code is out and can't be changed, and this is how such a line, pasted again, can't put
 * an old version back. So read setup.json through here, never by itself.
 */
export function loadState(home, name) {
  try {
    const st = JSON.parse(fs.readFileSync(path.join(home, name), 'utf8'));
    if (name === SETUP && st.convex?.at) {
      const { at, ...convex } = st.convex;
      st.convex = { ...convex, url: convex.url ?? at };
    }
    return st;
  } catch {
    return {};
  }
}
const SETUP = 'setup.json';
export function saveState(home, name, state) {
  let kept = state;
  if (name === SETUP && state.done?.at && state.convex?.url) {
    const { url, ...convex } = state.convex;
    kept = { ...state, convex: { ...convex, at: url } };
  }
  write(home, name, kept);
}
function write(home, name, state) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const f = path.join(home, name);
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(`${f}.tmp`, f);
}
/** An older version is going back on this laptop: setup.json as it reads it. */
export function showOlder(home) {
  if (fs.existsSync(path.join(home, SETUP))) write(home, SETUP, loadState(home, SETUP));
}

/** Moves files (paths inside the Telepathy folder) into previous/<time>/, keeping them; returns that folder. */
export function moveAside(home, names) {
  const dir = path.join(home, 'previous', new Date().toISOString().replace(/[:.]/g, '-'));
  for (const n of names) {
    const from = path.join(home, n);
    if (!fs.existsSync(from)) continue;
    const to = path.join(dir, n);
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    fs.renameSync(from, to);
  }
  return dir;
}

/** The person's full name, from the computer (macOS's account name, git), for the board. */
export function detectName() {
  try {
    if (process.platform === 'darwin') {
      const r = spawnSync('id', ['-F'], { encoding: 'utf8', timeout: 3000 });
      const n = r.stdout?.trim();
      if (r.status === 0 && n) return n;
    }
  } catch {}
  try {
    const r = spawnSync('git', ['config', '--global', 'user.name'], { encoding: 'utf8', timeout: 3000 });
    const n = r.stdout?.trim();
    if (r.status === 0 && n) return n;
  } catch {}
  try {
    const g = os.userInfo().username;
    if (g) return g.charAt(0).toUpperCase() + g.slice(1);
  } catch {}
  return null;
}

/**
 * The person's likely work email, only ever offered to them as a suggestion: git's, or the one they're signed in to
 * Claude with (that one field of ~/.claude.json is used, nothing else in it). One at a public mail host comes second.
 */
export function detectEmail() {
  const found = [];
  try {
    const r = spawnSync('git', ['config', '--global', 'user.email'], { encoding: 'utf8', timeout: 3000 });
    if (r.status === 0) found.push(r.stdout);
  } catch {}
  try {
    found.push(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')).oauthAccount?.emailAddress);
  } catch {}
  // GitHub's stand-in address is nobody's mailbox.
  const emails = found.map(cleanEmail).filter(e => e && !/noreply\.github\.com$/.test(e));
  return emails.find(e => !isPublicMail(domainOf(e))) ?? emails[0] ?? null;
}

/** The laptop's own name, for the list of laptops ("Udayan’s MacBook Pro"). */
export function laptopName() {
  // Tests and the pictures on the GitHub page name their made-up laptops.
  if (process.env.TELEPATHY_LAPTOP_NAME) return process.env.TELEPATHY_LAPTOP_NAME.slice(0, 80);
  if (process.platform === 'darwin') {
    try {
      const r = spawnSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 3000 });
      if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
    } catch {}
  }
  return os.hostname();
}

/**
 * Ends a run: prints the result for whoever ran it, and returns the exit code.
 *   done              0
 *   waiting           0 (the person has something to do; run the same command again after)
 *   needs-answer      0 (one answer missing; the line says which flag gives it)
 *   stopped           130 (the person pressed Ctrl-C or Esc)
 *   error             1
 */
export function finish(ui, err, done, { command }) {
  if (!err) {
    if (ui.json) process.stdout.write(JSON.stringify(done) + '\n');
    return 0;
  }
  if (err instanceof Need) {
    const q = err.need;
    const result = {
      status: 'needs-answer',
      question: {
        id: q.id,
        ask: q.question,
        ...(q.hint ? { hint: q.hint } : {}),
        flag: q.flag,
        ...(q.options ? { options: q.options } : {}),
        ...(q.many ? { many: true } : {}),
        // A question's own parts: a suggestion to offer; what a permissions question shows (permissions.js).
        ...(q.more ?? {}),
        ...(q.error ? { problem: q.error } : {}),
      },
      ...(err.tell ? { tell_person: err.tell } : {}),
      then: q.then
        ? q.then
        : q.many
        ? `Ask the person (they may pick several, or none), then run the same command again with ${q.flag} "<a>,<b>"${q.flag === '--folders' ? ' (or --no-folders for none)' : ''}. The answers so far are kept.`
        : `Ask the person, then run the same command again with ${q.flag} "<their answer>". The answers so far are kept.`,
    };
    if (ui.json) process.stdout.write(JSON.stringify(result) + '\n');
    else {
      if (err.tell) for (const t of err.tell) ui.whole(t);
      const opts = q.options ? ` (${q.options.map(o => (typeof o === 'string' ? o : o.value)).join(' | ')})` : '';
      for (const l of q.lines ?? []) ui.whole(l);
      ui.line(`${q.error ? `${q.error.replace(/\.$/, '')}. ` : ''}Telepathy needs one answer: ${q.question}${opts}`);
      const answer = q.answer ?? `${q.flag} "<answer>"`;
      ui.whole(`Run again with ${answer}:  ${command} ${answer}`);
    }
    return 0;
  }
  if (err instanceof Pending) {
    if (ui.json) process.stdout.write(JSON.stringify(err.result) + '\n');
    else {
      for (const t of err.result.tell_person ?? []) ui.whole(t);
      if (err.result.then) ui.line(err.result.then);
    }
    return 0;
  }
  if (err instanceof Stopped) {
    ui.line('');
    ui.line('Stopped. Run the same line again to pick up where you left off.');
    if (ui.json) process.stdout.write(JSON.stringify({ status: 'stopped' }) + '\n');
    return 130;
  }
  const result = {
    status: 'error',
    code: err.code ?? 'error',
    message: err.message,
    ...(err.detail ? { detail: String(err.detail).slice(-1500) } : {}),
  };
  if (ui.json) process.stdout.write(JSON.stringify(result) + '\n');
  else {
    ui.line(`${ui.amber('✗')} ${err.message}`);
    if (err.detail && process.env.TELEPATHY_DEBUG) ui.whole(String(err.detail));
  }
  return 1;
}
