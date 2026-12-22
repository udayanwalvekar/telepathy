// Builds what a Telepathy release holds, from a folder with the repo's files: the package (npm pack, plus the lock file
// under the name npm keeps in a package, so every dependency's exact version and checksum is inside what's signed), the
// manifest that names it, and the release file. Signing is the caller's: scripts/release.sh asks the maker's Mac,
// tests use throwaway keys. The shapes are src/releases.js's; laptops on old versions read them.
//
// scripts/release.sh runs its steps from here, each failing with a plain reason:
//   build <src> <out> <version> <commit>   checks every file says <version>, packs, writes <out>/manifest.json
//   try <package> <version>                installs the package in a throwaway folder and starts it, as a laptop will
//   keys <src> <key folder> [first | new]  release-key.pem (the keys laptops will trust) has to be the last release's, byte
//                                          for byte; for the first release, this Mac's own key and nothing else. `new`:
//                                          the maker means to change it. Prints every key's fingerprint
//   stand-in keygen <dir> | sign <dir> <manifest>   scripts/release-key.swift's part with an ordinary key in a file, for
//                                          tests and dry runs: nothing of this Mac's is used, and no laptop trusts it
//   sign-off <src> <out> <signature file>  writes <out>/telepathy-release.json, if src's release-key.pem says it's good
//   newer <version> <than>                 is it?
//   check <src> <version> [<folder>]       takes the newest release as a laptop on <src> would, from GitHub (or, for a
//                                          dry run, from a folder laid out like it): its signature, its version, its package.
//                                          Prints something only if GitHub still calls an older one the newest
import { spawnSync } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEY_FILE, RELEASE_FILE, SIGNED_AS, downloadRelease, newer, newestRelease, readRelease, releaseKeys, releasesUrl } from '../src/releases.js';

/** Packs `src` (changed: it gets npm-shrinkwrap.json) into outDir. Returns { version, file, sha256 }. */
export function buildPackage({ src, outDir }) {
  fs.copyFileSync(path.join(src, 'package-lock.json'), path.join(src, 'npm-shrinkwrap.json'));
  const pkgFile = path.join(src, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  fs.mkdirSync(outDir, { recursive: true });
  const r = spawnSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', outDir], { cwd: src, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`npm pack failed: ${r.stderr || r.error}`);
  const file = path.join(outDir, `telepathy-${pkg.version}.tgz`);
  fs.renameSync(path.join(outDir, JSON.parse(r.stdout)[0].filename), file);
  return { version: pkg.version, file, sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
}

export const manifestFor = ({ version, commit, sha256 }) =>
  JSON.stringify({ name: 'telepathy', version, commit, tarball: `telepathy-${version}.tgz`, sha256 });
/** The exact bytes a release's signature is over. */
export const signedBytes = manifest => Buffer.from(SIGNED_AS + manifest, 'utf8');
/** The release file: the manifest and its signature (64 raw bytes, base64) in one. */
export const releaseFile = (manifest, signature) => JSON.stringify({ manifest, signature }) + '\n';

/** Every place that says which version this is; they have to agree, or laptops and boards disagree about what they run. */
export function versionsIn(src) {
  const json = f => JSON.parse(fs.readFileSync(path.join(src, f), 'utf8'));
  const lock = json('package-lock.json');
  return {
    'package.json': json('package.json').version,
    'package-lock.json': lock.version,
    'package-lock.json (its first package)': lock.packages?.['']?.version,
    'plugin/.claude-plugin/plugin.json': json('plugin/.claude-plugin/plugin.json').version,
    'convex/version.ts': /TELEPATHY_VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(src, 'convex/version.ts'), 'utf8'))?.[1],
  };
}

/** How long to give GitHub to call a new release the newest (it has taken over a minute): 3 minutes, in growing gaps. */
export const LATEST_GAPS = [5, 10, 15, 20, 25, 30, 35, 40].map(s => s * 1000);

/**
 * Takes a published version back the way a laptop does: the newest release, its signature, its package. Resolves the
 * version that's the newest. That's an older one only if it still was after every gap, and this version, asked for by
 * its own name, is signed and whole. Anything else throws.
 */
export async function takeBack(version, keys, { gaps = LATEST_GAPS, wait = ms => new Promise(r => setTimeout(r, ms)), log = () => {} } = {}) {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'telepathy-check-'));
  const file = path.join(box, 'package.tgz');
  try {
    for (let i = 0; ; i++) {
      let older = null;
      try {
        const release = await newestRelease(keys);
        if (newer(version, release.version)) older = release.version;
        if (release.version !== version) throw new Error(`the newest release there is ${release.version}, not ${version}`);
        await downloadRelease(release, file);
        return version;
      } catch (e) {
        if (i < gaps.length) {
          log(`Not yet: ${e.message}. Looking again in ${gaps[i] / 1000} seconds...`);
          await wait(gaps[i]);
          continue;
        }
        if (!older) throw e;
        const res = await fetch(`${releasesUrl()}/download/v${version}/${RELEASE_FILE}`, { signal: AbortSignal.timeout(30_000) });
        if (!res.ok) throw new Error(`${e.message}, and ${version} isn’t there under its own name either (${res.status})`);
        const release = readRelease(await res.text(), keys);
        if (release.version !== version) throw new Error(`what’s there as ${version} says it’s ${release.version}`);
        await downloadRelease(release, file);
        return older;
      }
    }
  } finally {
    fs.rmSync(box, { recursive: true, force: true });
  }
}

const steps = {
  build(src, out, version, commit) {
    const wrong = Object.entries(versionsIn(src)).filter(([, v]) => v !== version);
    if (wrong.length) throw new Error(`not ${version} everywhere: ${wrong.map(([f, v]) => `${f} says ${v}`).join(', ')}`);
    if (!releaseKeys(src).length) throw new Error('there’s no release-key.pem in it, so no laptop could check its next update (scripts/release.sh key)');
    const made = buildPackage({ src, outDir: out });
    const inside = spawnSync('tar', ['-tzf', made.file], { encoding: 'utf8' }).stdout;
    for (const f of ['npm-shrinkwrap.json', 'release-key.pem', 'src/cli.js', 'convex/schema.ts', 'plugin/.claude-plugin/plugin.json'])
      if (!inside.includes(`package/${f}\n`)) throw new Error(`the package doesn’t hold ${f}`);
    fs.writeFileSync(path.join(out, 'manifest.json'), manifestFor({ ...made, commit }));
    console.log(made.sha256);
  },

  async try(file, version) {
    const { tryStart } = await import('../src/update.js');
    const box = fs.mkdtempSync(path.join(os.tmpdir(), 'telepathy-try-'));
    try {
      const run = (cmd, args) => {
        const r = spawnSync(cmd, args, { cwd: box, encoding: 'utf8' });
        if (r.status !== 0) throw new Error(`${cmd} ${args[0]} failed: ${(r.stderr || String(r.error)).slice(-1500)}`);
      };
      run('tar', ['-xzf', path.resolve(file), '-C', box, '--strip-components=1', '--no-same-owner']);
      run('npm', ['ci', '--prefix', box, '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error']);
      await tryStart(box, version);
    } finally {
      fs.rmSync(box, { recursive: true, force: true });
    }
  },

  async keys(src, keydir, how = '') {
    const has = fs.readFileSync(path.join(src, KEY_FILE));
    const mine = fs.readFileSync(path.join(keydir, 'public.pem'));
    const id = key => 'SHA256:' + createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('base64').replace(/=+$/, '');
    const own = createPublicKey(mine);
    if (how !== 'new') {
      let last = mine;
      let whose = 'this Mac’s own key';
      if (how !== 'first') {
        // The last release is only believed if this Mac's key signed it: GitHub can't say what the keys were.
        const box = fs.mkdtempSync(path.join(os.tmpdir(), 'telepathy-keys-'));
        try {
          const release = await newestRelease([own]);
          const file = path.join(box, 'package.tgz');
          await downloadRelease(release, file);
          const t = spawnSync('tar', ['-xzOf', file, `package/${KEY_FILE}`]);
          if (t.status !== 0) throw new Error(`the last release (${release.version}) holds no ${KEY_FILE}`);
          last = t.stdout;
          whose = `the one in the last release, ${release.version}`;
        } catch (e) {
          throw new Error(`the last release’s keys couldn’t be checked, so nothing was signed: ${e.message}`);
        } finally {
          fs.rmSync(box, { recursive: true, force: true });
        }
      }
      if (!has.equals(last))
        throw new Error(`${KEY_FILE} isn’t ${whose}. Somebody changed which keys laptops trust. If that was you, run this again with --new-key; if not, find out who before you release anything`);
    }
    const keys = releaseKeys(src);
    if (!keys.some(k => id(k) === id(own))) throw new Error(`this Mac’s key isn’t in ${KEY_FILE}`);
    console.log(`Laptops will trust ${keys.length === 1 ? 'one key' : `${keys.length} keys`}:`);
    for (const k of keys) console.log(`  ${id(k)}  ${id(k) === id(own) ? 'this Mac’s' : 'NOT this Mac’s'}`);
  },

  'stand-in'(what, dir, manifest) {
    const file = path.join(dir, 'release.key');
    if (what === 'keygen') {
      if (fs.existsSync(file)) throw new Error(`a release key is already in ${dir}; it was left as it is`);
      const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const pem = publicKey.export({ type: 'spki', format: 'pem' });
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
      fs.writeFileSync(path.join(dir, 'public.pem'), pem);
      fs.writeFileSync(path.join(dir, 'test'), '');
      process.stdout.write(pem);
      return;
    }
    if (what !== 'sign' || !fs.existsSync(path.join(dir, 'test'))) throw new Error('stand-in keygen <dir> | sign <dir> <manifest>');
    const text = fs.readFileSync(manifest, 'utf8');
    const says = JSON.parse(text);
    if (!says.version || !says.commit || !says.sha256) throw new Error('that isn’t a release manifest');
    console.log(sign('sha256', signedBytes(text), { key: fs.readFileSync(file, 'utf8'), dsaEncoding: 'ieee-p1363' }).toString('base64'));
  },

  'sign-off'(src, out, signature) {
    const text = releaseFile(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'), fs.readFileSync(signature, 'utf8').trim());
    try {
      readRelease(text, releaseKeys(src));
    } catch {
      throw new Error('the signature isn’t by the key in release-key.pem, so every laptop would refuse this release');
    }
    fs.writeFileSync(path.join(out, RELEASE_FILE), text);
  },

  newer(version, than) {
    if (!newer(version, than)) throw new Error(`${version} isn’t newer than ${than}, so no laptop would take it`);
  },

  async check(src, version, folder) {
    let server;
    if (folder) {
      server = http.createServer((req, res) => {
        const f = path.join(folder, path.normalize(req.url));
        fs.existsSync(f) ? res.end(fs.readFileSync(f)) : res.writeHead(404).end();
      });
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      process.env.TELEPATHY_RELEASES = `http://127.0.0.1:${server.address().port}`;
    }
    try {
      const newest = await takeBack(version, releaseKeys(src), { gaps: folder ? [] : LATEST_GAPS, log: line => console.error(line) });
      if (newest === version) return;
      if (folder) throw new Error(`the newest release there is ${newest}, not ${version}`);
      console.log(
        `Telepathy ${version} is published, and it’s good: signed, and its package is the one that was signed. But GitHub still calls ${newest} the newest, ` +
          `so no laptop takes ${version} yet. They will once GitHub catches up. To see if it has: node scripts/build-release.mjs check . ${version}. If it never does, mark it as the latest on its page.`,
      );
    } finally {
      server?.closeAllConnections();
      server?.close();
    }
  },
};

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [step, ...args] = process.argv.slice(2);
  try {
    if (!Object.hasOwn(steps, step ?? '')) throw new Error(`no step called ${step}`);
    await steps[step](...args);
  } catch (e) {
    console.error(`release: ${e.message}`);
    process.exitCode = 1;
  }
}
