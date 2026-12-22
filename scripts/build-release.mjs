// Builds what a Telepathy release holds, from a folder with the repo's files: the package (npm pack, plus the lock file
// under the name npm keeps in a package, so every dependency's exact version and checksum is inside what's signed), the
// manifest that names it, and the release file. Signing is the caller's: scripts/release.sh asks the maker's Mac,
// tests use throwaway keys. The shapes are src/releases.js's; laptops on old versions read them.
//
// scripts/release.sh runs its steps from here, each failing with a plain reason:
//   build <src> <out> <version> <commit>   checks every file says <version>, packs, writes <out>/manifest.json
//   try <package> <version>                installs the package in a throwaway folder and starts it, as a laptop will
//   sign-off <src> <out> <signature file>  writes <out>/telepathy-release.json, if src's release-key.pem says it's good
//   newer <version> <than>                 is it?
//   check <src> <version> [<folder>]       takes the newest release as a laptop on <src> would, from GitHub (or, for a
//                                          dry run, from a folder laid out like it): its signature, its version, its package
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RELEASE_FILE, SIGNED_AS, downloadRelease, newer, newestRelease, readRelease, releaseKeys } from '../src/releases.js';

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
    const box = fs.mkdtempSync(path.join(os.tmpdir(), 'telepathy-check-'));
    try {
      // GitHub can take a moment to call a new release the latest.
      for (let i = 0; ; i++)
        try {
          const release = await newestRelease(releaseKeys(src));
          if (release.version !== version) throw new Error(`the newest release there is ${release.version}, not ${version}`);
          await downloadRelease(release, path.join(box, 'package.tgz'));
          break;
        } catch (e) {
          if (folder || i >= 11) throw e;
          fs.rmSync(path.join(box, 'package.tgz'), { force: true });
          await new Promise(r => setTimeout(r, 5000));
        }
    } finally {
      fs.rmSync(box, { recursive: true, force: true });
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
