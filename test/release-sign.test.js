// The maker's side of a release (scripts/release.sh, scripts/build-release.mjs, scripts/release-key.swift): what the
// release key signs is what a laptop accepts, and nothing else is; and which keys laptops trust can't change unseen.
// The keys here are ordinary throwaway ones in files, standing in for the maker's. With TELEPATHY_REAL_ENCLAVE=1 the
// same checks also run on throwaway keys in this Mac's Secure Enclave (without Touch ID: nothing appears on screen).
// The real key is never touched.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LATEST_GAPS, manifestFor, releaseFile, takeBack, versionsIn } from '../scripts/build-release.mjs';
import { readRelease, releaseKeys } from '../src/releases.js';
import { newKey, releaseSource } from './release-source.js';
import { ROOT } from './sandbox.js';

const BUILD = path.join(ROOT, 'scripts', 'build-release.mjs');
const noEnclave =
  process.env.TELEPATHY_REAL_ENCLAVE !== '1'
    ? 'only with TELEPATHY_REAL_ENCLAVE=1'
    : process.platform !== 'darwin'
      ? 'the signer is a Mac program'
      : spawnSync('xcrun', ['--find', 'swiftc']).status !== 0
        ? 'no swiftc here'
        : false;

it('every place that says the version says the same one', () => {
  const said = Object.values(versionsIn(ROOT));
  assert.equal(new Set(said).size, 1, JSON.stringify(versionsIn(ROOT)));
});

for (const real of [false, true])
describe(real ? 'a release signed by this Mac’s Secure Enclave' : 'a release signed by a stand-in key', { skip: real && noEnclave }, () => {
  let dir, signer, maker, other;
  const run = (...args) => (real ? spawnSync(signer, args, { encoding: 'utf8' }) : spawnSync(process.execPath, ['--no-warnings', BUILD, 'stand-in', ...args], { encoding: 'utf8' }));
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
    if (real) {
      signer = path.join(dir, 'telepathy-release');
      const c = spawnSync('swiftc', [path.join(ROOT, 'scripts', 'release-key.swift'), '-o', signer], { encoding: 'utf8' });
      assert.equal(c.status, 0, c.stderr);
    }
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

describe('taking a new release back from GitHub, which can be slow to call it the newest', () => {
  let source, was, keys;
  const NEWEST = '/latest/download/telepathy-release.json';
  const named = v => `/download/v${v}/telepathy-release.json`;
  /** Puts a made-up release up under its own name; `newest` too, as GitHub does in its own time. */
  function put(version, { signer = source.key, newest = false, tamper } = {}) {
    const bytes = Buffer.from(`package ${version}`);
    const manifest = manifestFor({ version, commit: 'c'.repeat(40), sha256: createHash('sha256').update(bytes).digest('hex') });
    const before = source.files.get(NEWEST);
    source.serve({ version, manifest, bytes }, { signer, tamper });
    source.files.set(named(version), source.files.get(NEWEST));
    if (!newest) source.files.set(NEWEST, before);
  }
  /** takeBack without the waiting: resolves { newest, waited }. `at(n)`: called at the nth wait. */
  async function take(version, at = () => {}) {
    const waited = [];
    const wait = async ms => at(waited.push(ms));
    try {
      return { newest: await takeBack(version, keys, { wait }), waited };
    } catch (e) {
      return { error: e.message, waited };
    }
  }
  before(async () => {
    source = await releaseSource();
    keys = [source.key.publicKey];
    was = process.env.TELEPATHY_RELEASES;
    process.env.TELEPATHY_RELEASES = source.url;
  });
  after(async () => {
    if (was === undefined) delete process.env.TELEPATHY_RELEASES;
    else process.env.TELEPATHY_RELEASES = was;
    await source.close();
  });
  beforeEach(() => {
    source.files.clear();
    put('0.1.8', { newest: true });
  });

  it('waits about 3 minutes, a little longer each time, and stops the moment it’s the newest', async () => {
    assert.equal(LATEST_GAPS.reduce((a, b) => a + b), 180_000);
    assert.ok(LATEST_GAPS.every((g, i) => !i || g > LATEST_GAPS[i - 1]));
    put('0.1.9', { newest: true });
    assert.deepEqual(await take('0.1.9'), { newest: '0.1.9', waited: [] });
    put('0.1.10');
    assert.deepEqual(await take('0.1.10', n => n === 7 && put('0.1.10', { newest: true })), { newest: '0.1.10', waited: LATEST_GAPS.slice(0, 7) });
  });

  it('still not the newest after that: it’s taken by its own name, and which one is the newest is said', async () => {
    put('0.1.11');
    const downloads = source.downloads('0.1.11');
    assert.deepEqual(await take('0.1.11'), { newest: '0.1.8', waited: LATEST_GAPS });
    assert.equal(source.downloads('0.1.11'), downloads + 1, 'its package was taken and checked too');
  });

  it('by its own name it still has to be there, signed, whole and the right version', async () => {
    assert.match((await take('0.1.11')).error, /newest release there is 0\.1\.8, not 0\.1\.11, and 0\.1\.11 isn’t there under its own name either \(404\)/);
    put('0.1.11', { signer: newKey() });
    assert.match((await take('0.1.11')).error, /isn’t signed by Telepathy’s maker/);
    put('0.1.11', { tamper: b => Buffer.concat([b, b]) });
    assert.match((await take('0.1.11')).error, /isn’t the package that was signed/);
    put('0.1.10');
    source.files.set(named('0.1.11'), source.files.get(named('0.1.10')));
    assert.match((await take('0.1.11')).error, /what’s there as 0\.1\.11 says it’s 0\.1\.10/);
  });

  it('a newest release that’s wrong, not just late, fails, however good this one is by its own name', async () => {
    put('0.1.11');
    const good = source.files.get(NEWEST);
    put('0.1.9', { newest: true, signer: newKey() });
    assert.match((await take('0.1.11')).error, /isn’t signed by Telepathy’s maker/);
    source.files.delete(NEWEST);
    assert.match((await take('0.1.11')).error, /answered 404/);
    put('0.1.12', { newest: true });
    assert.match((await take('0.1.11')).error, /newest release there is 0\.1\.12, not 0\.1\.11/);
    source.files.set(NEWEST, good);
    assert.equal((await take('0.1.11')).newest, '0.1.8');
  });
});

describe('which keys laptops will trust', () => {
  let source, dir, mac;
  const pem = key => key.publicKey.export({ type: 'spki', format: 'pem' });
  /** Asks the release script's own check about a repo whose release-key.pem says `text`. */
  const keys = (text, how, releases = source.url) =>
    new Promise(resolve => {
      const src = fs.mkdtempSync(path.join(dir, 'src-'));
      fs.writeFileSync(path.join(src, 'release-key.pem'), text);
      const child = spawn(process.execPath, ['--no-warnings', BUILD, 'keys', src, mac, ...(how ? [how] : [])], { env: { ...process.env, TELEPATHY_RELEASES: releases } });
      let said = '';
      child.stdout.on('data', b => (said += b));
      child.stderr.on('data', b => (said += b));
      child.on('close', code => resolve({ code, said }));
    });
  before(async () => {
    source = await releaseSource();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-keys-'));
    mac = path.join(dir, 'mac');
    fs.mkdirSync(mac);
    fs.writeFileSync(path.join(mac, 'public.pem'), pem(source.key));
  });
  after(async () => {
    await source.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('the first release carries this Mac’s key and nothing else', async () => {
    const ok = await keys(pem(source.key), 'first');
    assert.equal(ok.code, 0, ok.said);
    assert.match(ok.said, /one key:\n {2}SHA256:\S{43} {2}this Mac’s\n/);
    const slipped = await keys(pem(source.key) + pem(newKey()), 'first');
    assert.equal(slipped.code, 1);
    assert.match(slipped.said, /isn’t this Mac’s own key.*--new-key/);
  });

  it('after that, a key slipped into the repo stops the release; one added on purpose is shown first', async () => {
    source.publish('0.1.4');
    const same = await keys(pem(source.key));
    assert.equal(same.code, 0, same.said);
    const other = newKey();
    for (const text of [pem(source.key) + pem(other), pem(other) + pem(source.key), pem(other), pem(source.key) + '\n']) {
      const r = await keys(text);
      assert.equal(r.code, 1, r.said);
      assert.match(r.said, /isn’t the one in the last release, 0\.1\.4\. Somebody changed which keys laptops trust/);
    }
    const meant = await keys(pem(source.key) + pem(other), 'new');
    assert.equal(meant.code, 0, meant.said);
    assert.match(meant.said, /2 keys:\n {2}SHA256:\S{43} {2}this Mac’s\n {2}SHA256:\S{43} {2}NOT this Mac’s\n/);
    assert.equal((await keys(pem(other), 'new')).code, 1, 'never without this Mac’s own');
  });

  it('a last release this Mac didn’t sign, or that can’t be read, stops it too', async () => {
    source.publish('0.1.5', { signer: newKey() });
    for (const releases of [source.url, 'http://127.0.0.1:9']) {
      const r = await keys(pem(source.key), '', releases);
      assert.equal(r.code, 1);
      assert.match(r.said, /couldn’t be checked, so nothing was signed/);
    }
  });

  it('the release script asks before it builds or signs', () => {
    const sh = fs.readFileSync(path.join(ROOT, 'scripts', 'release.sh'), 'utf8');
    const at = ['step keys "$SRC" "$KEYDIR" $KEYS', 'step build "$SRC"', 'signer sign "$KEYDIR"'].map(w => sh.indexOf(w));
    assert.ok(at[0] > 0 && at[0] < at[1] && at[1] < at[2], String(at));
  });
});
