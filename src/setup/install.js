// What setup and join put on this laptop, each the same way every time (running it again changes nothing that's
// already right):
//   ~/.telepathy/app        Telepathy itself, at the exact version the team runs (npm install, never global)
//   ~/.telepathy/bin/telepathy   the command, linked into a folder of yours that's already on your PATH
//   the Claude Code add-on  notes as cards above your prompt, plus the Telepathy skill (for Claude)
//   the Codex skill         the same skill, for Codex
// Nothing outside your home folder is touched, and nothing needs a password.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
export function sourceSpec(given) {
  const s = given || process.env.TELEPATHY_SOURCE;
  if (s) return s;
  const parts = APP_ROOT.split(path.sep);
  const nm = parts.lastIndexOf('node_modules');
  if (nm < 0) return APP_ROOT; // a checkout of the repo
  // Installed by npm or npx: its lock file says where from.
  const lock = readJson(path.join(parts.slice(0, nm + 1).join(path.sep), '.package-lock.json'));
  const entry = lock?.packages?.[`node_modules/${PKG.name}`];
  const resolved = entry?.resolved ?? '';
  const gh = /github\.com[/:]([^/]+\/[^/#.]+)(?:\.git)?#([0-9a-f]{7,40})/.exec(resolved);
  if (gh) return `github:${gh[1]}#${gh[2]}`;
  if (resolved.startsWith('file:'))
    return path.resolve(path.join(parts.slice(0, nm).join(path.sep)), resolved.slice(5));
  return `${PKG.name}@${PKG.version}`;
}

/** The npx line that runs a command from this source. */
export const npxLine = (spec, rest) => `npx -y "${spec}" ${rest}`;

const appDir = home => path.join(home, 'app');
export const binDir = home => path.join(home, 'bin');
export const installedRoot = home => path.join(appDir(home), 'node_modules', ...PKG.name.split('/'));

/** Installs Telepathy into ~/.telepathy/app at exactly this source, unless that version is already there. */
export function installApp(home, spec, { log } = {}) {
  const root = installedRoot(home);
  const have = readJson(path.join(root, 'package.json'));
  const marker = readJson(path.join(appDir(home), 'telepathy-source.json'));
  if (have?.version && marker?.spec === spec && marker.version === have.version) return { root, changed: false };
  fs.mkdirSync(appDir(home), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(path.join(appDir(home), 'package.json')))
    fs.writeFileSync(
      path.join(appDir(home), 'package.json'),
      JSON.stringify({ name: 'telepathy-app', private: true }, null, 2),
    );
  const npm = npmCommand();
  const r = spawnSync(
    npm.cmd,
    [
      ...npm.args,
      'install',
      '--prefix',
      appDir(home),
      '--install-links',
      '--no-audit',
      '--no-fund',
      '--omit=dev',
      '--loglevel=error',
      spec,
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, npm_config_update_notifier: 'false' },
      timeout: 10 * 60_000,
    },
  );
  log?.(r.stdout + r.stderr);
  if (r.status !== 0 || !fs.existsSync(path.join(root, 'src', 'cli.js')))
    throw new Error(
      `Installing Telepathy (${spec}) failed:\n${(r.stderr || r.stdout || String(r.error ?? '')).slice(-1500)}`,
    );
  const version = readJson(path.join(root, 'package.json'))?.version;
  fs.writeFileSync(
    path.join(appDir(home), 'telepathy-source.json'),
    JSON.stringify({ spec, version, at: Date.now() }, null, 2),
  );
  return { root, changed: true };
}

/** npm, from beside the node that's running us (npx brought both), else from the PATH. */
function npmCommand() {
  const beside = path.join(path.dirname(process.execPath), 'npm');
  if (fs.existsSync(beside)) return { cmd: beside, args: [] };
  const cli = path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(cli)) return { cmd: process.execPath, args: [cli] };
  return { cmd: 'npm', args: [] };
}

/**
 * The `telepathy` command: a small launcher in ~/.telepathy/bin that runs the installed copy with the node that ran
 * setup (and any node on the PATH if that one moved). Then made to work in a terminal by linking it into a folder in
 * your home that's already on your PATH, or, if there's none, by adding ~/.telepathy/bin to your shell's profile.
 */
export function installCommand(home, root) {
  fs.mkdirSync(binDir(home), { recursive: true, mode: 0o700 });
  const bin = path.join(binDir(home), 'telepathy');
  const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const script = [
    '#!/bin/sh',
    '# Telepathy: made by `telepathy setup` / `telepathy join`. Runs the copy in ~/.telepathy/app.',
    `N=${q(process.execPath)}`,
    '[ -x "$N" ] || N=node',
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
  return { bin, ...putOnPath(bin) };
}

/** Links the command into a folder of yours that's on the PATH; never outside your home folder, never over another
 * program of the same name. */
function putOnPath(bin) {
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
  if (!text.includes(path.dirname(bin))) {
    fs.mkdirSync(path.dirname(profile), { recursive: true });
    fs.appendFileSync(profile, `${text.endsWith('\n') || !text ? '' : '\n'}${line}\n`);
  }
  return { onPath: false, profile };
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
export function installClaudeAddon(root) {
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
  const where = ours?.source?.path ?? ours?.path ?? ours?.installLocation;
  if (ours && where && path.resolve(where) !== path.resolve(root))
    run(['plugin', 'marketplace', 'remove', 'telepathy']);
  if (!ours || (where && path.resolve(where) !== path.resolve(root))) {
    const add = run(['plugin', 'marketplace', 'add', root]);
    if (add.status !== 0)
      return { ok: false, why: `Claude Code didn’t add the add-on: ${(add.stderr || add.stdout).trim().slice(-300)}` };
  } else run(['plugin', 'marketplace', 'update', 'telepathy']);
  const inst = run(['plugin', 'install', 'telepathy@telepathy']);
  if (inst.status !== 0) {
    const upd = run(['plugin', 'update', 'telepathy@telepathy']);
    if (upd.status !== 0)
      return {
        ok: false,
        why: `Claude Code didn’t install the add-on: ${(inst.stderr || inst.stdout).trim().slice(-300)}`,
      };
  }
  return { ok: true, claude };
}

/** The Telepathy skill for Codex, in Codex's own skills folder (CODEX_HOME, else ~/.codex). */
export function installCodexSkill(root) {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  if (!which('codex', [path.join(os.homedir(), '.local', 'bin')]) && !fs.existsSync(codexHome))
    return { ok: false, why: 'Codex isn’t on this laptop' };
  const src = path.join(root, 'plugin', 'skills', 'telepathy', 'SKILL.md');
  const dest = path.join(codexHome, 'skills', 'telepathy', 'SKILL.md');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const text = fs.readFileSync(src, 'utf8');
  let had = null;
  try {
    had = fs.readFileSync(dest, 'utf8');
  } catch {}
  if (had !== text) fs.writeFileSync(dest, text);
  return { ok: true, path: dest };
}

/** Opens a page in the person's browser, unless told not to (TELEPATHY_NO_OPEN=1, --no-open, or no screen). */
export function openInBrowser(url, { noOpen } = {}) {
  if (noOpen || process.env.TELEPATHY_NO_OPEN === '1') return false;
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const r = spawnSync(cmd, args, { stdio: 'ignore', timeout: 10_000 });
  return r.status === 0;
}
