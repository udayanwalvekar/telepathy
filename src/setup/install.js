// What setup and join put on this laptop, each the same way every time (running it again changes nothing that's
// already right):
//   ~/.telepathy/app        Telepathy itself, at the exact version the team runs (npm install, never global)
//   ~/.telepathy/bin/telepathy   the command, linked into a folder of yours that's already on your PATH
//   the Claude Code add-on  notes as cards above your prompt, plus the Telepathy skills (for Claude)
//   the Codex skills        the same two skills, for Codex
// Nothing outside your home folder is touched, and nothing needs a password. A Claude marketplace or Codex skill of the
// same name that Telepathy didn't make is left alone, and the run says so. If no folder of yours is on your PATH, one
// line is added to your shell's profile, and the run says so first.
//
// What gets installed is decided on this laptop: the copy you ran (the official package at its version, the official
// GitHub repo at its commit, or the folder you ran it from), or what you passed with --source. Never what a team's
// board names: a board could name anything.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newer } from '../releases.js';
import { APP_ROOT } from './convex.js';

export const PKG = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'));
export const VERSION = PKG.version;

const readJson = f => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};

/**
 * Where this copy of Telepathy came from, as something `npx` can run on another laptop: the npm package at this exact
 * version, a GitHub repo at a commit, or (before it's published) this folder. TELEPATHY_SOURCE or --source wins.
 */
export function sourceSpec(given, root = APP_ROOT) {
  const s = given || process.env.TELEPATHY_SOURCE;
  if (s) return s;
  const parts = root.split(path.sep);
  const nm = parts.lastIndexOf('node_modules');
  if (nm < 0) return root; // a checkout of the repo
  // The installed copy: what setup, join or an update put there, and wrote down beside it.
  const marker = readJson(path.join(parts.slice(0, nm).join(path.sep), MARKER));
  if (marker?.version === PKG.version && isOfficial(marker.spec)) return marker.spec;
  // Installed by npm or npx: its lock file says where from.
  const lock = readJson(path.join(parts.slice(0, nm + 1).join(path.sep), '.package-lock.json'));
  const entry = lockEntry(lock?.packages, root);
  const resolved = entry?.resolved ?? '';
  const gh = /github\.com[/:]([^/]+\/[^/#.]+)(?:\.git)?#([0-9a-f]{7,40})/.exec(resolved);
  if (gh) return `github:${gh[1]}#${gh[2]}`;
  if (resolved.startsWith('file:'))
    return path.resolve(path.join(parts.slice(0, nm).join(path.sep)), resolved.slice(5));
  // What npx was asked to run, from the folder it made for it (its package.json names it).
  const asked = readJson(path.join(parts.slice(0, nm).join(path.sep), 'package.json'))?.dependencies?.[PKG.name];
  if (isOfficial(asked)) return asked;
  return `${PKG.name}@${PKG.version}`;
}

/**
 * This copy's entry in npm's lock file. npm keys it "node_modules/<name>", but when the folder it installed into is
 * reached through a symlink (a home folder or npm cache behind one), the key is a path through the real folder
 * instead ("../../../real/_npx/<id>/node_modules/<name>"). Any key that ends where this copy really is counts.
 */
export function lockEntry(packages, root = APP_ROOT) {
  if (!packages) return null;
  const key = `node_modules/${PKG.name}`;
  if (packages[key]) return packages[key];
  let real = root;
  try {
    real = fs.realpathSync(root);
  } catch {}
  for (const [k, v] of Object.entries(packages)) {
    if (!k.endsWith(`/${key}`)) continue;
    const tail = k.split('/').filter(p => p && p !== '..' && p !== '.').join(path.sep);
    if (real.endsWith(path.sep + tail)) return v;
  }
  return null;
}

/**
 * Whether npm can install this source, asked before anything is used up (an invite works once). Nothing to ask when
 * this laptop already has it from there. Otherwise a folder or package file must be there, and the official package at
 * a version must be one npm's registry has. A GitHub source was just fetched to run this, so it's taken as it is.
 * Returns null when it can, else why not, in plain words.
 */
export function cannotInstall(home, spec, { view = npmView } = {}) {
  if (!spec) return 'there’s nothing to install';
  const marker = readJson(path.join(appDir(home), 'telepathy-source.json'));
  if (marker?.spec === spec && readJson(path.join(installedRoot(home), 'package.json'))?.version === marker.version) return null;
  if (path.isAbsolute(spec)) return fs.existsSync(spec) ? null : 'there’s nothing there';
  if (/^(github:|git\+|https?:)/.test(spec)) return null;
  const r = view(spec);
  return r.ok ? null : r.why || 'npm can’t find it';
}

/** Asks npm's registry whether a package at a version exists. */
function npmView(spec) {
  const npm = npmCommand();
  const r = spawnSync(npm.cmd, [...npm.args, 'view', '--json', '--loglevel=error', '--', spec, 'version'], {
    encoding: 'utf8',
    env: { ...process.env, npm_config_update_notifier: 'false' },
    timeout: 60_000,
  });
  if (r.status === 0 && r.stdout.trim()) return { ok: true };
  const said = `${r.stdout}${r.stderr}`;
  if ((r.status === 0 && !r.stdout.trim()) || /E404|is not in this registry/.test(said)) return { ok: false, why: 'npm’s registry doesn’t have it' };
  return { ok: false, why: `npm couldn’t look it up: ${(r.stderr || String(r.error ?? '')).trim().split('\n').at(-1)?.slice(0, 200)}` };
}

/**
 * What `telepathy join` installs on a teammate's laptop: their own --source (or TELEPATHY_SOURCE), else the copy that's
 * running (the official package at its version, the official repo at its commit, or the folder they ran it from),
 * else the official package at this version. Never anything the team's board says.
 */
export function joinSource(given) {
  if (given) return given;
  if (process.env.TELEPATHY_SOURCE) return process.env.TELEPATHY_SOURCE;
  const own = sourceSpec();
  if (isOfficial(own) || path.isAbsolute(own)) return own;
  return `${PKG.name}@${PKG.version}`;
}

/**
 * What setup and join install when they're run again: --source, else the official copy that's running (this laptop may
 * have moved on since the first run), else what the first run used, else `first()`.
 */
export function sourceFor(given, saved, first = sourceSpec) {
  if (given) return given;
  const own = sourceSpec();
  return isOfficial(own) ? own : (saved ?? first());
}

/** The only install sources Telepathy ever tells anyone else to run (the same rule as convex/version.ts). */
export const OFFICIAL_INSTALL = /^(?:@udayanwalvekar\/telepathy@\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?|github:udayanwalvekar\/telepathy#[0-9a-f]{40})$/;
export const isOfficial = spec => typeof spec === 'string' && OFFICIAL_INSTALL.test(spec);

/**
 * The npx line that runs a command from this source (`--` first: a source can never be read as a flag). npm 10 can't run
 * a package straight from GitHub, so for one the line goes through npm 11, which works on any npm and installs nothing.
 */
export const npxLine = (spec, rest) => `npx -y ${spec.startsWith('github:') ? 'npm@11 exec --yes ' : ''}-- "${spec}" ${rest}`;

const appDir = home => path.join(home, 'app');
export const binDir = home => path.join(home, 'bin');
/** Where the installed copy is (or, given another folder, where it would be in that one: an update's app.next). */
export const installedRoot = (home, dir = appDir(home)) => path.join(dir, 'node_modules', ...PKG.name.split('/'));

/** What was installed, from where: { spec, version, at }. Beside the installed copy, never inside it. */
const MARKER = 'telepathy-source.json';
export const readMarker = (home, dir = appDir(home)) => readJson(path.join(dir, MARKER));
export const writeMarker = (home, marker, dir = appDir(home)) => fs.writeFileSync(path.join(dir, MARKER), JSON.stringify(marker, null, 2));

/**
 * Installs Telepathy into ~/.telepathy/app at exactly this source, unless that version is already there. A laptop that
 * updated itself past the copy running this, since it looked (stopIfOlder in older.js), keeps the newer one; `older`:
 * the person asked to go back.
 */
export function installApp(home, spec, { log, older = false } = {}) {
  const root = installedRoot(home);
  const have = readJson(path.join(root, 'package.json'));
  const marker = readMarker(home);
  if (have?.version && marker?.spec === spec && marker.version === have.version) return { root, changed: false };
  if (!older && isOfficial(spec) && isOfficial(marker?.spec) && newer(have?.version, VERSION)) return { root, changed: false };
  fs.mkdirSync(appDir(home), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(path.join(appDir(home), 'package.json')))
    fs.writeFileSync(
      path.join(appDir(home), 'package.json'),
      JSON.stringify({ name: 'telepathy-app', private: true }, null, 2),
    );
  const npm = npmCommand();
  const r = spawnSync(
    npm.cmd,
    [...npm.args, ...npmInstallArgs(home, spec)],
    {
      encoding: 'utf8',
      // npm finds its node on the PATH, and the PATH Claude Code gives a command may not have one.
      env: { ...process.env, PATH: [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter), npm_config_update_notifier: 'false' },
      timeout: 10 * 60_000,
    },
  );
  log?.(r.stdout + r.stderr);
  if (r.status !== 0 || !fs.existsSync(path.join(root, 'src', 'cli.js')))
    throw new Error(
      `Installing Telepathy (${spec}) failed:\n${(r.stderr || r.stdout || String(r.error ?? '')).slice(-1500)}`,
    );
  const version = readJson(path.join(root, 'package.json'))?.version;
  writeMarker(home, { spec, version, at: Date.now() });
  return { root, changed: true };
}

/** npm's words for installing a source into ~/.telepathy/app. `--` before the source: it can never be read as a flag. */
export const npmInstallArgs = (home, spec, dir = appDir(home)) => [
  'install',
  '--prefix',
  dir,
  '--install-links',
  '--no-audit',
  '--no-fund',
  '--omit=dev',
  '--loglevel=error',
  '--',
  spec,
];

/** npm, from beside the node that's running us (npx brought both), else from the PATH. */
export function npmCommand(node = process.execPath) {
  const beside = path.join(path.dirname(node), 'npm');
  if (fs.existsSync(beside)) return { cmd: beside, args: [] };
  const cli = path.join(path.dirname(node), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(cli)) return { cmd: node, args: [cli] };
  return { cmd: 'npm', args: [] };
}

/**
 * The `telepathy` command: a small launcher in ~/.telepathy/bin that runs the installed copy with the node that ran
 * setup (and any node on the PATH if that one moved). Then made to work in a terminal by linking it into a folder in
 * your home that's already on your PATH, or, if there's none, by adding ~/.telepathy/bin to your shell's profile.
 */
export function installCommand(home, root, { onProfile } = {}) {
  fs.mkdirSync(binDir(home), { recursive: true, mode: 0o700 });
  const bin = path.join(binDir(home), 'telepathy');
  const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const script = [
    '#!/bin/sh',
    '# Telepathy: made by `telepathy setup` / `telepathy join`. Runs the copy in ~/.telepathy/app.',
    `N=${q(process.execPath)}`,
    '[ -x "$N" ] || N=node',
    // An update moves the app folder aside for an instant. If the power went right then, the copy before it comes back.
    `A=${q(appDir(home))}`,
    '[ -d "$A" ] || [ ! -d "$A.previous" ] || mv "$A.previous" "$A"',
    ...(process.env.TELEPATHY_HOME
      ? [
          `TELEPATHY_HOME="\${TELEPATHY_HOME:-${process.env.TELEPATHY_HOME.replace(/["$`\\]/g, '')}}"`,
          'export TELEPATHY_HOME',
        ]
      : []),
    `exec "$N" --no-warnings ${q(path.join(root, 'src', 'cli.js'))} "$@"`,
    '',
  ].join('\n');
  if (fs.readFileSync(bin, { encoding: 'utf8', flag: 'a+' }) !== script) {
    fs.writeFileSync(bin, script, { mode: 0o755 });
    fs.chmodSync(bin, 0o755);
  }
  return { bin, ...putOnPath(bin, onProfile) };
}

/** Links the command into a folder of yours that's on the PATH; never outside your home folder, never over another
 * program of the same name. With no such folder, one line goes in your shell's profile: onProfile({ profile, line })
 * hears it first, so the person is told before the file changes. */
function putOnPath(bin, onProfile) {
  const home = os.homedir();
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  // Only folders a normal terminal of yours has: not a project's node_modules/.bin or npm's own folders (npx puts
  // those on the PATH while it runs us), not a node version manager's per-version folder (gone with that version).
  const passing = /[\\/](node_modules|_npx|\.npm|\.nvm|\.fnm|\.asdf|\.volta[\\/]tools)([\\/]|$)|node-gyp-bin/;
  const mine = dirs.filter(d => d.startsWith(home + path.sep) && !d.startsWith(path.dirname(bin)) && !passing.test(d));
  const prefer = [path.join(home, '.local', 'bin'), path.join(home, 'bin')];
  const order = [...prefer.filter(d => mine.includes(d)), ...mine.filter(d => !prefer.includes(d))];
  for (const d of order) {
    const link = path.join(d, 'telepathy');
    try {
      const st = fs.lstatSync(link);
      if (st.isSymbolicLink() && fs.readlinkSync(link) === bin) return { onPath: true, link };
      continue; // something else of that name: leave it
    } catch {}
    try {
      fs.accessSync(d, fs.constants.W_OK);
      fs.symlinkSync(bin, link);
      return { onPath: true, link };
    } catch {}
  }
  if (dirs.includes(path.dirname(bin))) return { onPath: true, link: bin };
  // No folder of yours on the PATH: add ours to your shell's profile, once.
  const shell = path.basename(process.env.SHELL || 'zsh');
  const profile = path.join(
    home,
    shell === 'bash' ? '.bash_profile' : shell === 'fish' ? '.config/fish/config.fish' : '.zshrc',
  );
  const line =
    shell === 'fish' ? `fish_add_path ${path.dirname(bin)}` : `export PATH="${path.dirname(bin)}:$PATH"  # Telepathy`;
  let text = '';
  try {
    text = fs.readFileSync(profile, 'utf8');
  } catch {}
  let added = null;
  if (!text.includes(path.dirname(bin))) {
    onProfile?.({ profile, line });
    fs.mkdirSync(path.dirname(profile), { recursive: true });
    fs.appendFileSync(profile, `${text.endsWith('\n') || !text ? '' : '\n'}${line}\n`);
    added = line;
  }
  return { onPath: false, profile, ...(added ? { added } : {}) };
}

/** Finds a program on the PATH (or in the usual places Claude Code and Codex install themselves). */
export function which(name, extra = []) {
  for (const d of [...(process.env.PATH || '').split(path.delimiter), ...extra]) {
    if (!d) continue;
    const f = path.join(d, name);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      if (fs.statSync(f).isFile()) return f;
    } catch {}
  }
  return null;
}

/**
 * The Claude Code add-on: Telepathy's marketplace (the installed copy) and the plugin from it, at user scope in the
 * Claude config folder Claude Code itself uses (CLAUDE_CONFIG_DIR, else ~/.claude). The add-on carries the skill.
 */
export function installClaudeAddon(root, { home } = {}) {
  const claude = which('claude', [
    path.join(os.homedir(), '.local', 'bin'),
    path.join(os.homedir(), '.claude', 'local'),
  ]);
  if (!claude) return { ok: false, why: 'Claude Code isn’t on this laptop' };
  const run = args => spawnSync(claude, args, { encoding: 'utf8', timeout: 120_000, env: { ...process.env } });
  const list = run(['plugin', 'marketplace', 'list', '--json']);
  let known = [];
  try {
    known = JSON.parse(list.stdout.trim().split('\n').at(-1));
  } catch {}
  const ours = Array.isArray(known) ? known.find(m => m.name === 'telepathy') : null;
  const where = ours?.source?.path ?? ours?.path ?? ours?.installLocation ?? ours?.source?.repo ?? ours?.source?.url;
  const elsewhere = ours && (!where || path.resolve(String(where)) !== path.resolve(root));
  // A "telepathy" marketplace this setup made lives in the Telepathy folder; one anywhere else (a copy you're working
  // on, another tool's) isn't ours to replace.
  const madeByUs = where && home && path.resolve(String(where)).startsWith(path.resolve(home) + path.sep);
  if (elsewhere && !madeByUs)
    return {
      ok: false,
      why: `Claude Code already has a marketplace called “telepathy” (${where ?? 'somewhere else'}) that Telepathy’s setup didn’t make, so it was left as it is. To use this copy instead: claude plugin marketplace remove telepathy, then run this again.`,
    };
  if (elsewhere) run(['plugin', 'marketplace', 'remove', 'telepathy']);
  if (!ours || elsewhere) {
    const add = run(['plugin', 'marketplace', 'add', root]);
    if (add.status !== 0)
      return { ok: false, why: `Claude Code didn’t add the add-on: ${(add.stderr || add.stdout).trim().slice(-300)}` };
  } else run(['plugin', 'marketplace', 'update', 'telepathy']);
  // `install` leaves one that's already there at the version it has, so `update` always follows.
  const inst = run(['plugin', 'install', 'telepathy@telepathy']);
  const upd = run(['plugin', 'update', 'telepathy@telepathy']);
  if (inst.status !== 0 && upd.status !== 0)
    return {
      ok: false,
      why: `Claude Code didn’t install the add-on: ${(inst.stderr || inst.stdout).trim().slice(-300)}`,
    };
  if (home) {
    // Where it went, for updates: the helper that runs them doesn't know which Claude config folder a chat uses.
    const dirs = readJson(path.join(home, ADDON_RECORD))?.config_dirs ?? [];
    const dir = path.resolve(process.env.CLAUDE_CONFIG_DIR || defaultClaudeDir());
    if (!dirs.includes(dir))
      fs.writeFileSync(path.join(home, ADDON_RECORD), JSON.stringify({ config_dirs: [...dirs, dir] }, null, 2), { mode: 0o600 });
  }
  return { ok: true, claude };
}

const ADDON_RECORD = 'claude-addon.json';
const defaultClaudeDir = () => path.join(os.homedir(), '.claude');

/**
 * After an update: the Claude Code add-on moves to the version that came with this copy, in every Claude config folder
 * setup put it in. Only where it's still installed and still Telepathy's own: one the person removed stays removed.
 */
export function refreshClaudeAddon(root, { home }) {
  // A laptop set up before this was written down: the usual folder, and the one the chat that ran the update uses.
  const recorded = readJson(path.join(home, ADDON_RECORD))?.config_dirs;
  const dirs = recorded ?? [...new Set([defaultClaudeDir(), path.resolve(process.env.CLAUDE_CONFIG_DIR || defaultClaudeDir())])];
  const claude = which('claude', [path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), '.claude', 'local')]);
  const done = [];
  let why;
  for (const dir of dirs) {
    const known = readJson(path.join(dir, 'plugins', 'known_marketplaces.json'))?.telepathy;
    const at = known?.source?.path ?? known?.installLocation;
    const installed = readJson(path.join(dir, 'plugins', 'installed_plugins.json'))?.plugins?.['telepathy@telepathy'];
    if (!claude || !installed?.length || !at || path.resolve(String(at)) !== path.resolve(installedRoot(home))) continue;
    const env = { ...process.env };
    delete env.CLAUDE_CONFIG_DIR;
    if (dir !== defaultClaudeDir()) env.CLAUDE_CONFIG_DIR = dir;
    let ok = true;
    for (const args of [['marketplace', 'update', 'telepathy'], ['update', 'telepathy@telepathy']]) {
      const r = spawnSync(claude, ['plugin', ...args], { encoding: 'utf8', timeout: 120_000, env, cwd: home });
      if (r.status === 0) continue;
      ok = false;
      why = `Claude Code didn’t update the add-on: ${(r.stderr || r.stdout || String(r.error ?? '')).trim().slice(-300)}`;
    }
    if (ok) done.push(dir);
  }
  if (!recorded && done.length) fs.writeFileSync(path.join(home, ADDON_RECORD), JSON.stringify({ config_dirs: done }, null, 2), { mode: 0o600 });
  return { updated: done, ...(why ? { why } : {}) };
}

const CODEX_NOTE = `
> **In Codex:** there's no Telepathy add-on here, so teammates' notes don't show as cards, and their words never come
> into this chat (\`--text\` is refused: nothing here could switch your tools off after reading them). Use
> \`telepathy inbox --json\` for who sent what, and tell the person to read the words on their board
> (\`telepathy board --open\`) or in a terminal.
`;

/** The skill as Codex gets it: the same, with a note on what's different without the add-on. */
export function codexSkillText(text) {
  const end = text.indexOf('\n---', 4);
  return end > 0 ? `${text.slice(0, end + 4)}\n${CODEX_NOTE}${text.slice(end + 4)}` : CODEX_NOTE + text;
}

/**
 * The Telepathy skills (telepathy, telepathy-locks) for Codex, in Codex's own skills folder (CODEX_HOME, else
 * ~/.codex). A skill of the same name Telepathy didn't write (or that someone changed since) is left alone, and said.
 */
export function installCodexSkill(root, { home } = {}) {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  if (!which('codex', [path.join(os.homedir(), '.local', 'bin')]) && !fs.existsSync(codexHome))
    return { ok: false, why: 'Codex isn’t on this laptop' };
  const record = home ? path.join(home, 'codex-skills.json') : null;
  const wrote = (record && readJson(record)) || {};
  const paths = [];
  const skipped = [];
  for (const name of ['telepathy', 'telepathy-locks']) {
    const src = path.join(root, 'plugin', 'skills', name, 'SKILL.md');
    const dest = path.join(codexHome, 'skills', name, 'SKILL.md');
    const text = codexSkillText(fs.readFileSync(src, 'utf8'));
    let had = null;
    try {
      had = fs.readFileSync(dest, 'utf8');
    } catch {}
    const hash = t => createHash('sha256').update(t).digest('hex');
    if (had !== null && had !== text && wrote[dest] !== hash(had)) {
      skipped.push(dest);
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (had !== text) fs.writeFileSync(dest, text);
    wrote[dest] = hash(text);
    paths.push(dest);
  }
  if (record) {
    fs.mkdirSync(path.dirname(record), { recursive: true, mode: 0o700 });
    fs.writeFileSync(record, JSON.stringify(wrote, null, 2), { mode: 0o600 });
  }
  if (!paths.length)
    return { ok: false, why: `Codex already has Telepathy skills that Telepathy’s setup didn’t write (${skipped.join(', ')}); left as they are`, skipped };
  return {
    ok: true,
    path: paths[0],
    paths,
    ...(skipped.length ? { skipped, why: `left alone (not written by Telepathy’s setup): ${skipped.join(', ')}` } : {}),
  };
}

/**
 * After an update: the Codex skills setup wrote, at the version that came with this copy. One the person deleted stays
 * deleted, and one they changed stays as they left it.
 */
export function refreshCodexSkills(root, { home }) {
  const record = path.join(home, 'codex-skills.json');
  const wrote = readJson(record) ?? {};
  const updated = [];
  let why;
  for (const [dest, hash] of Object.entries(wrote)) {
    let had;
    let text;
    try {
      had = fs.readFileSync(dest, 'utf8');
      text = codexSkillText(fs.readFileSync(path.join(root, 'plugin', 'skills', path.basename(path.dirname(dest)), 'SKILL.md'), 'utf8'));
    } catch {
      continue;
    }
    const of = t => createHash('sha256').update(t).digest('hex');
    if (had === text || of(had) !== hash) continue;
    try {
      fs.writeFileSync(dest, text);
    } catch (e) {
      why = `The Codex skill at ${dest} couldn’t be updated (${e.code ?? e.message}).`;
      continue;
    }
    wrote[dest] = of(text);
    updated.push(dest);
  }
  if (updated.length) fs.writeFileSync(record, JSON.stringify(wrote, null, 2), { mode: 0o600 });
  return { updated, ...(why ? { why } : {}) };
}

/** Opens a page in the person's browser, unless told not to (TELEPATHY_NO_OPEN=1, --no-open, or no screen). */
export function openInBrowser(url, { noOpen } = {}) {
  if (noOpen || process.env.TELEPATHY_NO_OPEN === '1') return false;
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const r = spawnSync(cmd, args, { stdio: 'ignore', timeout: 10_000 });
  return r.status === 0;
}
