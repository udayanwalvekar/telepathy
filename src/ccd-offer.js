// ccd (github.com/udayanwalvekar/ccd) keeps several Claude accounts on one Mac, and a run goes to one with usage left.
// Someone who has it never sees anything here: their agent uses it already (src/ccd.js). Someone who doesn't hears of it
// once at setup, and when it would have helped: their one Claude account ran out, so a teammate's question wasn't
// answered. They set it up, are reminded in a week, or never hear of it again. Nothing here installs anything: the person
// pastes ccd's own line.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { anyCcd, ccdAccounts, ccdHome, isCcd, namedCcd, namedCcdSoon } from './ccd.js';
import { answererLogin, loginWords, mayUseCcd } from './claude-login.js';
import { claudeCommand, readLocks } from './locks.js';

export const CCD_CARD = 't_ccd';
export const REMIND_MS = 7 * 86_400_000;
export const GOING_MS = 86_400_000; // how long after "Set it up" its card waits for ccd
export const INSTALL = 'curl -fsSL https://raw.githubusercontent.com/udayanwalvekar/ccd/main/ccd.sh | bash';

const file = home => path.join(home, 'ccd-offer.json');
/** What the person said about it: { state: 'later', until } | { state: 'never' } | { state: 'told' } (they heard of it,
 * and said nothing) | {}. */
export function readOffer(home) {
  try {
    const o = JSON.parse(fs.readFileSync(file(home), 'utf8'));
    return ['later', 'never', 'told'].includes(o?.state) ? o : {};
  } catch {
    return {};
  }
}
export function saveOffer(home, o) {
  try {
    if (!o) return fs.rmSync(file(home), { force: true });
    fs.writeFileSync(`${file(home)}.tmp`, JSON.stringify(o), { mode: 0o600 });
    fs.renameSync(`${file(home)}.tmp`, file(home));
  } catch {
    throw new Error('Not kept: Telepathy can’t write in its own folder on this laptop.');
  }
}
export const remindLater = (home, now = Date.now()) => saveOffer(home, { state: 'later', until: now + REMIND_MS });

/** Whether this laptop's agent signs in with Claude Code's own login here, and nothing the person chose comes before ccd. */
function couldUseCcd(home, env, platform) {
  const { locks, problem } = readLocks(home);
  return platform === 'darwin' && !problem && mayUseCcd(locks, env) && answererLogin(home, claudeCommand(locks, env)).kind === 'claude-code';
}

/**
 * What it takes for this laptop's agent to use ccd: 'install', 'update' or 'add' (it's here, with no account of theirs in
 * it); 'none' when the agent uses it already; 'unknown' when ccd can't say its version just now; or null when it isn't for
 * them: not a Mac, or a login or a Claude of their own choice comes first. A program called ccd is started only when ccd's
 * settings folder is here too: without it, it's another program of that name, or its accounts are where Telepathy can't
 * see them.
 */
export async function ccdStep(home, env = process.env, platform = process.platform) {
  if (!couldUseCcd(home, env, platform)) return null;
  if (!anyCcd(env)) return 'install';
  if (!fs.existsSync(ccdHome(env))) return null;
  const ccd = await namedCcdSoon(['ccd'], env);
  if (ccd.words) return ccdAccounts(env) ? 'none' : 'add';
  return /too old/.test(ccd.problem) ? 'update' : 'unknown';
}

const HOW = {
  install: {
    offer: 'ccd, a free tool, holds all your Claude accounts. Your agent uses one with usage left.',
    line: INSTALL,
    then: ['It installs ccd, then offers to add your other accounts.', 'In chats you start with ccd, Claude doesn’t ask before it runs commands or changes files. With claude it still asks.'],
  },
  update: { offer: 'You have ccd. Update it, and your agent uses an account with usage left.', line: 'ccd update', then: ['Your accounts stay in it.'] },
  add: { offer: 'You have ccd. Add that account to it, and your agent uses one with usage left.', line: 'ccd add', then: ['It asks you to sign in to the account.'] },
};
const WHY = {
  'ran-out': 'Your Claude account ran out. Have another one?',
  reminder: 'You asked to be reminded. Have another Claude account?',
};
/** The line someone pastes for this step, or null when there's nothing for them to do. */
export const lineFor = step => HOW[step]?.line ?? null;

/** The card's words, each line short enough for one row. `at`: 'offer' (why: 'ran-out' or 'reminder'), 'going' (they
 * pressed Set it up, at `since`) or 'ready'. `text` is all of it, for an add-on that doesn't know this card. */
export function offerCard(at, step, { why = 'ran-out', copied = false, since } = {}) {
  const how = HOW[step];
  const ccd =
    at === 'ready' ? { at, head: 'ccd is set up. Your agent now uses whichever of your Claude accounts has usage left.' }
    : at === 'going' ? { at, step, why, since, head: copied ? 'Copied. Paste this in a new terminal tab:' : 'Paste this in a new terminal tab:', line: how.line, then: how.then }
    : { at, step, why, head: WHY[why] ?? WHY['ran-out'], then: [how.offer] };
  return { text: [ccd.head, ccd.line, ...(ccd.then ?? [])].filter(Boolean).join(' '), ccd };
}

/** Said once, by setup or join, to someone on a Mac without ccd. */
export const CCD_TIP = 'Have another Claude account? ccd, a free tool, holds all of them, and your agent uses one with usage left: https://github.com/udayanwalvekar/ccd';
export function ccdTip(home, env = process.env, platform = process.platform) {
  if (readOffer(home).state || !couldUseCcd(home, env, platform) || anyCcd(env)) return null;
  try {
    saveOffer(home, { state: 'told' });
  } catch {}
  return CCD_TIP;
}

/** What `telepathy ccd` says: { uses_ccd, line, words }. */
export async function ccdWords(home, env = process.env, platform = process.platform) {
  const step = await ccdStep(home, env, platform);
  const how = HOW[step];
  if (how) return { uses_ccd: false, line: how.line, words: ['Have another Claude account?', how.offer, `In a new terminal tab: ${how.line}`, ...how.then].join('\n') };
  const { locks } = readLocks(home);
  const command = claudeCommand(locks, env);
  const uses_ccd = step === 'none' || (isCcd(command) && !namedCcd(command, env).problem);
  const more =
    uses_ccd ? null
    : platform !== 'darwin' ? 'ccd runs on Macs only.'
    : step === 'unknown' ? 'ccd is here, but didn’t say its version. See what `ccd version` says in a terminal.'
    : locks.claude && !isCcd(command) ? 'You chose that. To let it use ccd: telepathy locks claude default'
    : couldUseCcd(home, env, platform) ? 'A program called ccd is here, but no ccd accounts where Telepathy looks for them (~/.config/ccd).'
    : null;
  const says = loginWords(home, locks, env)?.replace(/^It signs/, 'Your agent signs') ?? 'Telepathy couldn’t tell how your agent signs in to Claude.';
  return { uses_ccd, line: null, words: [says, more].filter(Boolean).join('\n') };
}

/** Puts ccd's line where a paste finds it. False when it couldn't. */
export const copyLine = text =>
  new Promise(resolve => {
    const p = execFile('pbcopy', { timeout: 3000 }, e => resolve(!e));
    p.on('error', () => resolve(false));
    p.stdin?.on('error', () => {});
    p.stdin?.end(text);
  });
