// No test may bring macOS's keychain question up on the screen of whoever runs it (test/no-keychain.js).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { REAL_CLAUDE, SAFE, makeSafe } from './no-keychain.js';

const MAC = process.platform === 'darwin';
const HERE = import.meta.dirname;

describe('the keychain and these tests', () => {
  it('every test that starts the real Claude Code starts the safe one', () => {
    // What starting the real one looks like here: asking whether it's installed, or looking for its file.
    const starts = /spawnSync\('claude', \['--version'\]|command -v claude'|homebrew\/bin'|REAL_CLAUDE/;
    const files = fs.readdirSync(HERE).filter(f => /\.m?js$/.test(f) && !f.startsWith('no-keychain'));
    const found = files.filter(f => starts.test(fs.readFileSync(path.join(HERE, f), 'utf8')));
    assert.deepEqual(found.sort(), ['auto.test.js', 'default-login.test.js', 'live-runs.mjs', 'run-claude.test.js', 'sandbox.js', 'step3.test.js', 'talks.test.js', 'trace-laptop.test.js', 'traces-live.mjs']);
    for (const f of found) assert.match(fs.readFileSync(path.join(HERE, f), 'utf8'), /import .*'\.\/no-keychain\.js';/, f);
  });

  it('that one can’t run the keychain tool, by its name or its path, nor can anything it starts', { skip: !MAC }, () => {
    const dir = fs.mkdtempSync(path.join(SAFE, 'try-'));
    const real = path.join(dir, 'real');
    fs.writeFileSync(real, `#!/bin/sh\n/usr/bin/security help 2>/dev/null; echo "path $?"\nsecurity add-generic-password -a me -s login 2>/dev/null; echo "name $?"\n/bin/ps -o pid= -p $$ >/dev/null; echo "ps $?"\n[ "$1" ] || "${dir}/claude" again\n`, { mode: 0o755 });
    makeSafe(dir, real);
    const r = spawnSync(path.join(dir, 'claude'), [], { env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: 'utf8' });
    assert.equal(r.stdout, 'path 126\nname 44\nps 0\n'.repeat(2), r.stderr);
    assert.match(fs.readFileSync(path.join(dir, 'asked.txt'), 'utf8'), /^add-generic-password -a me -s login\n/);
  });

  it('it is what `claude` means in a test', { skip: !REAL_CLAUDE }, () => {
    assert.equal(spawnSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8' }).stdout.trim(), path.join(SAFE, 'claude'));
  });
});
