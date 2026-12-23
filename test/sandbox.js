// Throwaway people for the setup and join tests: each gets their own HOME, Claude config folder and Codex folder in the
// system temp folder, a stub `open` first on the PATH (so nothing ever opens on the real screen), and the real
// `telepathy` run as a separate program. Every run refuses to start unless HOME is a sandbox.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REAL_CLAUDE, SAFE } from './no-keychain.js';
import { standInTouch } from './touch-id-standin.mjs';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CLI = path.join(ROOT, 'src', 'cli.js');
const SANDBOXES = fs.realpathSync(os.tmpdir());
// One npm cache for every sandbox in a run, so each person's install doesn't download everything again.
export const NPM_CACHE = path.join(SANDBOXES, 'telepathy-test-npm-cache');

export function person(name, { root = fs.mkdtempSync(path.join(SANDBOXES, `tp-${name}-`)) } = {}) {
  const home = path.join(root, 'home');
  const stubs = path.join(root, 'stubs');
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.mkdirSync(stubs, { recursive: true });
  fs.writeFileSync(path.join(stubs, 'open'), `#!/bin/sh\necho "$@" >> "${root}/opened.txt"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(stubs, 'xdg-open'), `#!/bin/sh\necho "$@" >> "${root}/opened.txt"\n`, { mode: 0o755 });
  standInTouch(path.join(home, '.telepathy')); // setup makes a Touch ID key: never one in this Mac's own chip
  if (process.platform === 'darwin') fs.symlinkSync(path.join(SAFE, 'security'), path.join(stubs, 'security'));
  const pathDirs = [stubs, path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  // The real `claude` (for the add-on), always pointed at this person's own config folder.
  const claude = !!REAL_CLAUDE;
  const env = {
    PATH: [...pathDirs, ...(claude ? [path.join(root, 'claude-bin')] : [])].join(':'),
    HOME: home,
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    CODEX_HOME: path.join(home, '.codex'),
    TELEPATHY_NO_OPEN: '1',
    // A made-up laptop name, never this Mac's own.
    TELEPATHY_LAPTOP_NAME: `${name[0].toUpperCase()}${name.slice(1)}’s MacBook Pro`,
    npm_config_cache: NPM_CACHE,
    npm_config_update_notifier: 'false',
    TMPDIR: os.tmpdir(),
    LANG: 'en_US.UTF-8',
    SHELL: '/bin/zsh',
    TZ: 'Asia/Kolkata',
  };
  if (claude) {
    fs.mkdirSync(path.join(root, 'claude-bin'), { recursive: true });
    try {
      fs.symlinkSync(path.join(SAFE, 'claude'), path.join(root, 'claude-bin', 'claude'));
    } catch {}
  }
  return {
    name,
    root,
    home,
    env,
    tp: path.join(home, '.telepathy'),
    /** Runs `telepathy <args>` as this person. Resolves { code, stdout, stderr, json } (json = the last JSON line). */
    run(args, { extraEnv = {}, bin = null, timeout = 240_000 } = {}) {
      if (!home.startsWith(SANDBOXES + path.sep)) throw new Error(`refusing: ${home} isn’t a sandbox`);
      const cmd = bin ?? process.execPath;
      const argv = bin ? args : ['--no-warnings', CLI, ...args];
      return new Promise(resolve => {
        const child = spawn(cmd, argv, { env: { ...env, ...extraEnv }, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', b => (stdout += b));
        child.stderr.on('data', b => (stderr += b));
        const t = setTimeout(() => child.kill('SIGKILL'), timeout);
        child.on('close', code => {
          clearTimeout(t);
          const last = stdout
            .trim()
            .split('\n')
            .filter(l => l.startsWith('{'))
            .at(-1);
          let json = null;
          try {
            json = last ? JSON.parse(last) : null;
          } catch {}
          resolve({ code, stdout, stderr, json });
        });
      });
    },
    /** The installed command, the way the person (or their agent) runs it after setup. */
    installed(args, opts = {}) {
      return this.run(args, { ...opts, bin: path.join(home, '.telepathy', 'bin', 'telepathy') });
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/**
 * Joins as someone who allows everything the team asks for: a laptop's `run` (or `installed`) with these join arguments,
 * then what a person says once their agent has shown them the list. On a board that doesn't ask, one run.
 */
export async function joinAllowing(run, args) {
  const r = await run(args);
  const q = r.json?.question;
  if (q?.id !== 'permissions') return r;
  const again = args.filter((a, i) => i !== 1 || a.startsWith('--')); // the invite line has been used
  return run([...again, '--allow', q.items.map(i => i.id).join(), '--dont-allow', '', ...(q.email ? ['--email-ok'] : [])]);
}

/** Every file under a folder (for "this secret is nowhere in that home" checks). */
export function allFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules') continue;
      allFiles(f, out);
    } else if (e.isFile()) out.push(f);
  }
  return out;
}
