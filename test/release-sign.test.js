// The maker's side of a release (scripts/release-key.swift, scripts/build-release.mjs): what the Mac's Secure Enclave
// signs is what a laptop accepts, and nothing else is. The keys here are throwaway ones made without Touch ID, so
// nothing appears on screen; the real key is never touched.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { manifestFor, releaseFile, versionsIn } from '../scripts/build-release.mjs';
import { readRelease, releaseKeys } from '../src/releases.js';
import { ROOT } from './sandbox.js';

const skip =
  process.platform !== 'darwin'
    ? 'the signer is a Mac program'
    : spawnSync('xcrun', ['--find', 'swiftc']).status !== 0
      ? 'no swiftc here'
      : false;

it('every place that says the version says the same one', () => {
  const said = Object.values(versionsIn(ROOT));
  assert.equal(new Set(said).size, 1, JSON.stringify(versionsIn(ROOT)));
});

describe('a release signed by this Mac’s Secure Enclave', { skip }, () => {
  let dir, signer, maker, other;
  const run = (...args) => spawnSync(signer, args, { encoding: 'utf8' });
  /** A folder like an installed copy: the public key in release-key.pem. */
  const keyIn = name => {
    const at = path.join(dir, name);
    const r = run('keygen', at, 'test');
    assert.equal(r.status, 0, r.stderr);
    fs.writeFileSync(path.join(at, 'release-key.pem'), r.stdout);
    return at;
  };
  const sign = (key, manifest) => {
    const f = path.join(dir, 'manifest.json');
    fs.writeFileSync(f, manifest);
    return run('sign', key, f);
  };
  const manifest = manifestFor({ version: '0.1.4', commit: 'ab'.repeat(20), sha256: 'cd'.repeat(32) });

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-sign-'));
    signer = path.join(dir, 'telepathy-release');
    const c = spawnSync('swiftc', [path.join(ROOT, 'scripts', 'release-key.swift'), '-o', signer], { encoding: 'utf8' });
    assert.equal(c.status, 0, c.stderr);
    maker = keyIn('maker');
    other = keyIn('other');
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('is accepted by a laptop that has the public key', () => {
    const r = sign(maker, manifest);
    assert.equal(r.status, 0, r.stderr);
    const got = readRelease(releaseFile(manifest, r.stdout.trim()), releaseKeys(maker));
    assert.deepEqual(got, { version: '0.1.4', commit: 'ab'.repeat(20), sha256: 'cd'.repeat(32) });
  });

  it('is refused when the manifest was changed, or another key signed it', () => {
    const signature = sign(maker, manifest).stdout.trim();
    const refused = { code: 'not-signed' };
    const changed = manifest.replace('0.1.4', '0.1.5');
    assert.throws(() => readRelease(releaseFile(changed, signature), releaseKeys(maker)), refused);
    assert.throws(() => readRelease(releaseFile(manifest, signature), releaseKeys(other)), refused);
    assert.throws(() => readRelease(releaseFile(manifest, sign(other, manifest).stdout.trim()), releaseKeys(maker)), refused);
  });

  it('never replaces a key, keeps its handle private, and signs only a release’s manifest', () => {
    const f = path.join(maker, 'release.key');
    const was = fs.readFileSync(f);
    assert.equal(run('keygen', maker, 'test').status, 1);
    assert.deepEqual(fs.readFileSync(f), was);
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    const r = sign(maker, '{"hello":"there"}');
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
  });
});
