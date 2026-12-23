// A made-up GitHub Releases on this computer, for the self-update tests: releases of Telepathy built from this repo at
// whatever version a test wants, signed with a throwaway key, served from 127.0.0.1. And a laptop with Telepathy
// installed the way an update would have left it, in a throwaway home, trusting that same throwaway key.
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { buildPackage, manifestFor, releaseFile, signedBytes } from '../scripts/build-release.mjs';
import { NPM_CACHE, ROOT, person } from './sandbox.js';

export const COMMIT = 'c0ffee'.padEnd(40, '0');
export const OFFICIAL = `github:udayanwalvekar/telepathy#${COMMIT}`;
export const newKey = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });
export const signWith = (key, manifest) => sign('sha256', signedBytes(manifest), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');

/** The repo's files at a made-up version, trusting `key`; `change(dir)` may break or alter them first. */
function copyAt(dir, version, key, change) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['src', 'convex', 'plugin', '.claude-plugin', 'convex.json', 'package.json', 'package-lock.json', 'README.md', 'SETUP.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md'])
    fs.cpSync(path.join(ROOT, f), path.join(dir, f), { recursive: true });
  const edit = (f, from, to) => fs.writeFileSync(path.join(dir, f), fs.readFileSync(path.join(dir, f), 'utf8').replace(from, to));
  edit('package.json', /"version": "[^"]+"/, `"version": "${version}"`);
  edit('package-lock.json', /"version": "[^"]+"/g, (m, at, all) => (all.slice(0, at).split('"version"').length <= 2 ? `"version": "${version}"` : m));
  edit('plugin/.claude-plugin/plugin.json', /"version": "[^"]+"/, `"version": "${version}"`);
  edit('convex/version.ts', /TELEPATHY_VERSION = '[^']+'/, `TELEPATHY_VERSION = '${version}'`);
  fs.writeFileSync(path.join(dir, 'release-key.pem'), key.publicKey.export({ type: 'spki', format: 'pem' }));
  change?.(dir);
  return dir;
}

/** Copies a folder; on a Mac without copying its bytes. */
const clone = (from, to) => {
  if (process.platform !== 'darwin' || spawnSync('cp', ['-cR', from, to]).status !== 0) fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
};

/** Starts a release source. Its `key` signs what serve() and publish() put up unless told otherwise. */
export async function releaseSource() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-rel-')));
  const files = new Map(); // the path GitHub would serve -> its bytes
  const asked = [];
  const server = http.createServer((req, res) => {
    asked.push(req.url);
    const f = files.get(req.url);
    if (!f) return void res.writeHead(404).end();
    res.writeHead(200).end(f);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const key = newKey();
  const installs = new Map(); // version -> an installed copy laptops are cloned from
  let n = 0;
  const self = {
    url,
    key,
    asked,
    files,
    /** How many times the newest release, or a version's package, was asked for. */
    checks: () => asked.filter(u => u === '/latest/download/telepathy-release.json').length,
    downloads: v => asked.filter(u => u === `/download/v${v}/telepathy-${v}.tgz`).length,
    /** The repo's files at a version (what `npx` would have unpacked), without its dependencies. */
    copy: (version, { change } = {}) => copyAt(path.join(root, String(++n), 'src'), version, key, change),
    /** Builds a release once; serve() puts it up as often as a test wants. */
    build(version, { change } = {}) {
      const src = self.copy(version, { change });
      const { file, sha256 } = buildPackage({ src, outDir: path.dirname(src) });
      return { version, sha256, file, manifest: manifestFor({ version, commit: COMMIT, sha256 }), bytes: fs.readFileSync(file) };
    },
    /** Makes a built release the newest. `signer`: another key, or null for no signature. `tamper`: changes the
     * package's bytes after signing. `edit`: changes the manifest after signing. */
    serve(rel, { signer = key, tamper, edit } = {}) {
      files.set(`/download/v${rel.version}/telepathy-${rel.version}.tgz`, tamper ? tamper(rel.bytes) : rel.bytes);
      files.set('/latest/download/telepathy-release.json', releaseFile(edit ? edit(rel.manifest) : rel.manifest, signer ? signWith(signer, rel.manifest) : ''));
      return rel;
    },
    publish: (version, { change, ...how } = {}) => self.serve(self.build(version, { change }), how),
    /**
     * A person whose laptop has Telepathy `version` installed, as an official copy that trusts this source's key.
     * `from`: another folder with Telepathy's files (an older release's), as it is.
     */
    laptop(name, version, { from } = {}) {
      const p = person(name); // a short name: a helper's socket path must fit in about 100 characters
      p.env.TELEPATHY_RELEASES = url;
      const app = path.join(p.tp, 'app');
      const at = path.join(app, 'node_modules', '@udayanwalvekar', 'telepathy');
      const made = from ?? version;
      if (!installs.has(made)) {
        const dir = from ?? copyAt(path.join(root, `installed-${version}`), version, key);
        const r = spawnSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir, encoding: 'utf8', env: { ...process.env, npm_config_cache: NPM_CACHE } });
        if (r.status !== 0) throw new Error(r.stderr);
        installs.set(made, dir);
      }
      fs.mkdirSync(path.dirname(at), { recursive: true, mode: 0o700 });
      clone(installs.get(made), at);
      fs.writeFileSync(path.join(app, 'package.json'), '{"name":"telepathy-app","private":true}');
      fs.writeFileSync(path.join(app, 'telepathy-source.json'), JSON.stringify({ spec: OFFICIAL, version, at: Date.now() }));
      fs.mkdirSync(path.join(p.tp, 'bin'), { recursive: true });
      fs.writeFileSync(
        path.join(p.tp, 'bin', 'telepathy'),
        `#!/bin/sh\nN='${process.execPath}'\n[ -x "$N" ] || N=node\nexec "$N" --no-warnings '${path.join(at, 'src', 'cli.js')}' "$@"\n`,
        { mode: 0o755 },
      );
      return p;
    },
    async close() {
      server.closeAllConnections();
      await new Promise(r => server.close(r));
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
  return self;
}
