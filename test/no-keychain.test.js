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
  it('every test that can start the real Claude Code, itself or through Telepathy’s own code, starts the safe one', () => {
    // Asking whether it's installed, looking for its file, or giving our code this computer's own PATH.
    const starts = /spawnSync\('claude'|command -v claude|homebrew\/bin|REAL_CLAUDE|new (Runner|Answerer|LineHub|Talker)\(|turnedOn\(|process\.env\.PATH|\.\.\.process\.env|daemon'/;
    const safe = /^import (\{[^}]*\} from )?'\.\/(no-keychain|sandbox)\.js';/m; // sandbox.js brings it along
    // One defines turnedOn; the other is started by a test, with that test's PATH.
    const files = fs.readdirSync(HERE).filter(f => /\.m?js$/.test(f) && !/^(no-keychain|touch-id-standin|fake-chat)/.test(f));
    const code = f => fs.readFileSync(path.join(HERE, f), 'utf8');
    assert.deepEqual(files.filter(f => starts.test(code(f)) && !safe.test(code(f))), []);
    assert.ok(files.filter(f => starts.test(code(f))).length > 20, 'it still knows one when it sees one');
    assert.match(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'), /"test": "node [^"]*--import \.\/test\/no-keychain\.js --test /);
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
