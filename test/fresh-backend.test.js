// A run without Convex's backend must not look green: the tests that need a board fail, unless told to skip.
import './no-keychain.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('without the Convex backend, tests that need a board fail with one line, and skip only when asked to', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-no-backend-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const run = extra => {
    const env = { ...process.env, HOME: home, ...extra };
    delete env.NODE_TEST_CONTEXT; // a run of its own, not a part of this one
    if (!('TELEPATHY_TEST_NO_BACKEND' in extra)) delete env.TELEPATHY_TEST_NO_BACKEND;
    return spawnSync(process.execPath, ['--test', '--test-reporter=spec', path.join(HERE, 'setup-account.test.js')], { env, encoding: 'utf8' });
  };
  const missing = run({});
  assert.notEqual(missing.status, 0);
  assert.match(missing.stdout, /The Convex local backend is missing.*CONVEX_AGENT_MODE=anonymous npx convex dev --once/);
  assert.match(missing.stdout, /fail 1/);
  const asked = run({ TELEPATHY_TEST_NO_BACKEND: '1' });
  assert.equal(asked.status, 0, asked.stdout);
  assert.match(asked.stdout, /no Convex backend binary cached/);
});
