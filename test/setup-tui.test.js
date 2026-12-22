// The owner's first run in a real terminal: the real `telepathy setup` in a hidden tmux (its own socket, 80 columns,
// full colour), driven by keys the way a person types them. The questions are pickers, each collapses to one line once
// answered, nothing wraps, a stand-in browser opens the board and the pairing code shown in the terminal is the one
// that browser shows. Ctrl-C at a question stops cleanly and the same line picks up again. Screens are saved when
// TELEPATHY_CAPTURE_DIR is set.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ConvexClient } from 'convex/browser';
import { BoardSession, newBrowserKey, tokenFrom } from '../board/session.js';
import { backendBinary, freshBackend } from './fresh-backend.js';
import { CLI, ROOT, person } from './sandbox.js';

const hasTmux = spawnSync('tmux', ['-V']).status === 0;
const skip = (!backendBinary() && 'no Convex backend binary cached') || (!hasTmux && 'no tmux');
const SOCK = `tp-tui-${process.pid}`;
const COLS = 80;

const tmux = (...args) => spawnSync('tmux', ['-L', SOCK, ...args], { encoding: 'utf8' });
const screen = (ansi = false) => tmux('capture-pane', '-p', ...(ansi ? ['-e'] : []), '-t', 'tp', '-S', '-80').stdout;
const keys = (...k) => tmux('send-keys', '-t', 'tp', ...k);
const type = text => tmux('send-keys', '-t', 'tp', '-l', text);
async function until(re, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const s = screen();
    if (re.test(s)) {
      await new Promise(r => setTimeout(r, 150)); // a person doesn't type the instant a question appears
      return s;
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${re}\n---\n${s}`);
    await new Promise(r => setTimeout(r, 100));
  }
}

describe('the owner’s first run, in a terminal', { skip }, () => {
  let backend, owner, conf, shots;
  const save = name => {
    if (!shots) return;
    fs.writeFileSync(path.join(shots, `${name}.ansi`), screen(true));
    fs.writeFileSync(path.join(shots, `${name}.txt`), screen());
  };
  before(async () => {
    backend = await freshBackend();
    owner = person('tui-owner');
    shots = process.env.TELEPATHY_CAPTURE_DIR || null;
    if (shots) fs.mkdirSync(shots, { recursive: true });
    conf = path.join(owner.root, 'tmux.conf');
    fs.writeFileSync(
      conf,
      'set -g default-terminal "tmux-256color"\nset -ga terminal-overrides ",*:Tc"\nset -as terminal-features ",*:RGB"\nset -g status off\nset -g history-limit 5000\n',
    );
  });
  after(async () => {
    tmux('kill-server');
    owner?.cleanup();
    await backend?.stop();
  });

  function start() {
    const script = path.join(owner.root, 'run.sh');
    const env = Object.entries({ ...owner.env, COLORTERM: 'truecolor', TERM: 'tmux-256color' })
      .map(([k, v]) => `${k}='${String(v).replace(/'/g, `'\\''`)}'`)
      .join(' ');
    const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
    fs.writeFileSync(
      script,
      `#!/bin/sh\ncd ${q(owner.home)}\nenv -i ${env} ${q(process.execPath)} --no-warnings ${q(CLI)} setup --convex-url ${q(backend.url)} --convex-admin-key ${q(backend.adminKey)} --source ${q(ROOT)} --team-source github:udayanwalvekar/telepathy#0123456789abcdef0123456789abcdef01234567 --name Udayan\necho "EXITED $?"\nsleep 600\n`,
      { mode: 0o755 },
    );
    tmux('kill-session', '-t', 'tp');
    const r = tmux('-f', conf, 'new-session', '-d', '-s', 'tp', '-x', String(COLS), '-y', '40', script);
    assert.equal(r.status, 0, r.stderr);
  }

  it('Ctrl-C at a question stops cleanly, and gives the terminal back', async () => {
    start();
    await until(/What’s your team called\?/);
    save('01-team-name');
    keys('C-c');
    const s = await until(/EXITED \d+/);
    assert.match(s, /Stopped\. Run the same line again to pick up where you left off\./);
    assert.match(s, /EXITED 130/);
  });

  it('four pickers, one sign-in-free server, the board opened with no code, and a summary that fits in 80 columns', async () => {
    start();
    await until(/What’s your team called\?/);
    type('Atlas');
    await until(/❯ Atlas/);
    keys('Enter');
    await until(/What’s it for\?/);
    keys('Down');
    await until(/❯ 2\. A team that builds software/);
    save('02-what-for');
    keys('Enter');
    await until(/Who’s on it\?/);
    type('Kabir, Vikram');
    save('03-people');
    keys('Enter');
    await until(/should it answer by itself\?/);
    save('04-answers');
    keys('Enter');
    let s = await until(/Your board\s*\n\s*(http\S+)/, 120_000);
    const link = /Your board\s*\n\s*(http\S+)/.exec(s)[1];
    // Answered questions collapsed to one line each.
    for (const l of [
      '✓ Team · Atlas',
      '✓ For · A team that builds software',
      '✓ People · Kabir, Vikram',
      '✓ Your agent answers · By itself',
    ])
      assert.ok(s.includes(l), l);
    assert.doesNotMatch(s, /What’s it for\?/);

    // A browser opens the link: that's the sign-in, so setup finishes with no code to check.
    const convex = new ConvexClient(backend.url, { unsavedChangesWarning: false });
    try {
      const browser = new BoardSession(convex, await newBrowserKey());
      const out = await browser.redeem(tokenFrom(new URL(link).hash), 'Test browser');
      assert.equal(out.status, 'active');
      s = await until(/EXITED \d+/, 30_000);
      save('06-done');
      assert.match(s, /EXITED 0/);
      assert.match(s, /✓ Board open in your browser/);
      assert.doesNotMatch(s, /Does your browser show|six-digit/);
      assert.match(s, /Atlas is set up/);
      assert.match(s, /works\s+once,\s+for\s+one\s+day/);
      assert.match(s, /Kabir:\s*\n\s*Join my team on Telepathy: http/);
      await browser.signIn();
    } finally {
      await convex.close();
    }
    // Lines are cut at the edge, never wrapped (the invite lines are the one thing allowed to run long).
    for (const l of screen().split('\n'))
      if (!/Join my team|\/board#t=/.test(l)) assert.ok(l.length <= COLS, `too wide: ${l}`);
    // Colour came out as full colour, in the house teal.
    assert.match(screen(true), /38;2;45;212;191/);
  });
});
