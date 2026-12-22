// Your locks: what the answerer may read when it answers a teammate for you, and who may ask. They live only on this
// laptop, in ~/.telepathy/locks.json (mode 600), and only you change them: by `telepathy locks ...`, or by asking your
// own Claude chat to run that command. Nothing is shared until you pick folders: with none, questions just show as
// cards.
//
//   folders      the folders the answerer may read (real paths; a shortcut inside them can't lead out)
//   never_read   your own extra never-read patterns, on top of NEVER_READ below
//   mode         "send" (the answer goes by itself and you see it after) or "approve" (it waits as a draft)
//   ask          { everyone: true } or { people: [ids], groups: [names] }: who may ask
//   model        the Claude model the answerer uses
//   claude       the command that starts Claude for the answerer, e.g. ["ccd"]; default ["claude"]
//   auto         in "approve", what goes by itself all the same: [{ kind: "answer" or "task", from: id, folders?, at }]
//                (src/auto.js); a file without it has none
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Files the answerer never opens, whatever folder they sit in. A pattern without "/" is matched against every part
 * of the path (so ".ssh" covers everything under any .ssh folder, and "*.pem" any file ending in .pem); a pattern
 * with "/" is matched against a run of parts ("Library/Keychains"). "*" stays within one part. Case doesn't matter:
 * macOS opens .ENV as .env.
 */
export const NEVER_READ = [
  // Passwords, keys and the files that hold them
  '.env', '.env.*', '*.env', '.envrc', '.netrc', '_netrc', '.pgpass', '.my.cnf', '.npmrc', '.pypirc', '.yarnrc.yml',
  '.git-credentials', '.htpasswd', '*.pem', '*.key', '*.p8', '*.p12', '*.pfx', '*.jks', '*.keystore', '*.ppk', '*.gpg',
  '*.asc', '*.kdbx', '*.kdb', '*.1pux', '*.opvault', '*.agilekeychain', '*.keychain', '*.keychain-db', '*.mobileprovision',
  'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*', 'authorized_keys', 'known_hosts', '*password*', '*passwd*',
  '*secret*', '*credential*', '*.token', 'token.json', 'tokens.json', 'service-account*.json', '*.tfstate', '*.tfstate.*',
  '*.tfvars', 'wallet.dat', '*.ovpn',
  // SSH, GPG and the logins of cloud and developer tools
  '.ssh', '.gnupg', '.password-store', '.aws', '.azure', 'gcloud', '.kube', '.docker', '.config/gh', '.config/hub',
  '.terraform.d', '.vercel', '.netlify', '.fly', '.supabase', '.convex', '.wrangler', '.cloudflared', '.oci', '.heroku',
  '.git', '.telepathy', '.claude', '.claude.json', '.codex', '.config/ccd',
  // Browser profiles, cookies and keychains
  'Library/Keychains', 'Library/Cookies', 'Library/Safari', 'Library/Application Support/Google',
  'Library/Application Support/Chromium', 'Library/Application Support/BraveSoftware',
  'Library/Application Support/Microsoft Edge', 'Library/Application Support/Firefox', 'Library/Application Support/Arc',
  'Library/Application Support/com.operasoftware.Opera', 'Library/Application Support/1Password',
  'Library/Application Support/Bitwarden', 'Library/Messages', 'Library/Mail', '.mozilla', '.config/google-chrome',
  '.config/chromium', '.config/BraveSoftware', 'Login Data', 'Cookies', 'Web Data', 'key4.db', 'logins.json',
  'cookies.sqlite',
];

const globPart = g =>
  g
    .split('*')
    .map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]*');

/** A pattern as a test on a full path. */
export function patternTest(pattern) {
  const p = String(pattern).replace(/^\/+|\/+$/g, '');
  if (!p) return () => false;
  if (!p.includes('/')) {
    const re = new RegExp(`^${globPart(p)}$`, 'i');
    return full => full.split('/').some(part => re.test(part));
  }
  const re = new RegExp(`(^|/)${p.split('/').map(globPart).join('/')}(/|$)`, 'i');
  return full => re.test(full);
}

/** The never-read pattern a path matches, or null. */
export function neverRead(full, extra = []) {
  for (const p of [...NEVER_READ, ...extra]) if (patternTest(p)(full)) return p;
  return null;
}

export const DEFAULT_LOCKS = Object.freeze({
  version: 1,
  folders: [],
  never_read: [],
  mode: 'send',
  ask: { everyone: true },
  model: 'sonnet',
  claude: null,
  auto: [],
});

export const locksFile = home => path.join(home, 'locks.json');

/** Whether this is a rule for one teammate and one kind of thing (src/auto.js). */
export const isRule = r =>
  !!r &&
  typeof r === 'object' &&
  ['answer', 'task'].includes(r.kind) &&
  typeof r.from === 'string' &&
  /^p_[A-Za-z0-9_-]{1,64}$/.test(r.from) &&
  (r.folders === undefined || (Array.isArray(r.folders) && r.folders.every(f => typeof f === 'string' && path.isAbsolute(f))));

/** Checks a locks document; returns why it's wrong, or null. */
export function checkLocks(l) {
  if (!l || typeof l !== 'object') return 'Locks must be an object';
  if (!Array.isArray(l.folders) || l.folders.some(f => typeof f !== 'string' || !path.isAbsolute(f))) return '"folders" must be a list of full paths';
  if (!Array.isArray(l.never_read) || l.never_read.some(p => typeof p !== 'string' || !p.trim())) return '"never_read" must be a list of patterns';
  if (!['send', 'approve'].includes(l.mode)) return '"mode" is "send" or "approve"';
  const a = l.ask;
  if (!a || typeof a !== 'object') return '"ask" must say who may ask';
  if (!a.everyone && !(Array.isArray(a.people) && Array.isArray(a.groups))) return '"ask" is { everyone: true } or { people: [...], groups: [...] }';
  if (typeof l.model !== 'string' || !/^[A-Za-z0-9._[\]-]{1,80}$/.test(l.model)) return '"model" must be a model name';
  if (l.claude !== null && !(Array.isArray(l.claude) && l.claude.length && l.claude.every(w => typeof w === 'string'))) return '"claude" is a command as a list of words, or null';
  if (l.auto !== undefined && !(Array.isArray(l.auto) && l.auto.every(isRule))) return '"auto" is a list of rules: { kind: "answer" or "task", from, folders }';
  return null;
}

/**
 * Reads this laptop's locks. A file anyone but you could have changed (another owner, or writable by others) is not
 * trusted: the answerer then answers nobody. Returns { locks, problem }.
 */
export function readLocks(home) {
  const f = locksFile(home);
  let st;
  try {
    st = fs.statSync(f);
  } catch {
    return { locks: { ...DEFAULT_LOCKS }, problem: null, exists: false };
  }
  const off = why => ({ locks: { ...DEFAULT_LOCKS, folders: [] }, problem: why, exists: true });
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return off('locks.json belongs to someone else');
  if (st.mode & 0o022) return off('locks.json can be changed by other users of this computer (chmod 600 it)');
  let l;
  try {
    l = { ...DEFAULT_LOCKS, ...JSON.parse(fs.readFileSync(f, 'utf8')) };
  } catch {
    return off('locks.json isn’t valid JSON');
  }
  const why = checkLocks(l);
  return why ? off(why) : { locks: l, problem: null, exists: true };
}

export function writeLocks(home, locks) {
  const why = checkLocks(locks);
  if (why) throw new Error(why);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const f = locksFile(home);
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(locks, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, f);
}

/**
 * A folder you allow, as its real path. Refused: a folder that doesn't exist, the whole disk, your home folder
 * itself, and any folder the never-read list covers.
 */
export function checkFolder(dir, extra = []) {
  const given = path.resolve(String(dir).replace(/^~(?=$|\/)/, os.homedir()));
  let real;
  try {
    real = fs.realpathSync.native(given);
  } catch {
    throw new Error(`No folder at ${given}`);
  }
  if (!fs.statSync(real).isDirectory()) throw new Error(`${given} isn’t a folder`);
  if (real === '/' || real === fs.realpathSync.native(os.homedir())) throw new Error('Pick folders inside your home folder, not the whole of it');
  const hit = neverRead(real, extra);
  if (hit) throw new Error(`${given} is covered by the never-read list ("${hit}")`);
  return real;
}

/** Whether this person may ask: everyone, or named in your list by id or group. */
export function mayAsk(locks, person) {
  if (!person) return false;
  const a = locks.ask ?? {};
  if (a.everyone) return true;
  return (a.people ?? []).includes(person.id) || (!!person.group && (a.groups ?? []).includes(person.group));
}

/** A rule in plain words: "answers to Kabir from launch-notes". */
const ruleWords = (r, who) =>
  r.kind === 'task'
    ? `tasks from ${who}, while Code Red is on`
    : `answers to ${who} ${r.folders?.length ? `from ${r.folders.map(f => path.basename(f)).join(', ')}` : 'that use no files'}`;
/** The Claude login this laptop keeps for work it does by itself (`telepathy locks login`), or null. */
export function savedLogin(home) {
  try {
    return fs.readFileSync(path.join(home, 'answerer-login'), 'utf8').trim() || null;
  } catch {
    return null;
  }
}
/** Said wherever a person hears that their agent answers for them, until it can: it runs with empty settings of its own, so
 * the login their chats use isn't there. */
export const LOGIN_FIRST = 'Your agent can’t answer teammates until it has a Claude login of its own. In a terminal, run this once: telepathy locks login';
/** The words the answerer starts Claude with: the locks' own (`telepathy locks claude ...`), then TELEPATHY_CLAUDE, then plain claude. */
export const claudeCommand = (l, env = process.env) => l.claude ?? (env.TELEPATHY_CLAUDE ? env.TELEPATHY_CLAUDE.split(/\s+/).filter(Boolean) : ['claude']);
/** Whether Claude started this way signs in with the login kept here: plain claude, by name or by its path. Anything else signs in its own way. */
export const usesSavedLogin = command => command.length === 1 && path.basename(command[0]) === 'claude';
/** LOGIN_FIRST, or null when it has one, or signs in its own way. */
export const loginFirst = (home, l = readLocks(home).locks) => (savedLogin(home) || !usesSavedLogin(claudeCommand(l)) ? null : LOGIN_FIRST);

/** Your locks in plain words, for `telepathy locks` and the add-on. */
export function describeLocks(l, names = {}) {
  const who = l.ask.everyone
    ? 'everyone on the team'
    : [...(l.ask.people ?? []).map(id => names[id] ?? id), ...(l.ask.groups ?? []).map(g => `the ${g} group`)].join(', ') || 'nobody';
  return [
    l.folders.length ? `Your answerer may read: ${l.folders.join(', ')}` : 'Your answerer reads nothing yet: questions show as cards until you pick folders.',
    `It never opens password and key files, .env files, SSH, cloud logins, browser profiles or keychains${l.never_read.length ? `, nor: ${l.never_read.join(', ')}` : ''}.`,
    `Who may ask: ${who}.`,
    l.mode === 'send' ? 'Answers go by themselves; you see each one after it’s sent.' : 'Answers wait as drafts for your Send.',
    ...(l.auto?.length ? [`${l.mode === 'send' ? 'If you choose to approve them first, these still go' : 'These go'} by themselves: ${l.auto.map(r => ruleWords(r, names[r.from] ?? r.from)).join('; ')}.`] : []),
    `Model: ${l.model}${l.claude ? ` · started with: ${l.claude.join(' ')}` : ''}`,
  ].join('\n');
}
