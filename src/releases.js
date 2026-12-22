// A Telepathy release, and how a laptop knows it's real. A release is two files on GitHub Releases:
//
//   telepathy-release.json   { "manifest": "<JSON text>", "signature": "<base64>" }
//                            the manifest says { name, version, commit, tarball, sha256 }
//   telepathy-<version>.tgz  the package, with the exact versions and checksums of what it depends on inside
//                            (npm-shrinkwrap.json)
//
// The signature (ECDSA P-256 over the manifest's exact text) is made by a key that lives in the maker's Mac's Secure
// Enclave and signs only after their Touch ID (scripts/release.sh). Its public half is in every installed copy
// (release-key.pem), so GitHub, the network, or anyone holding the maker's GitHub login can't make a release a laptop
// takes. The manifest and its signature travel in one file, so a laptop never reads one release's half with
// another's. A new key reaches laptops the same way: in a release signed with one they already have.
//
// Laptops on older versions read these files too: the names and shapes here never change (test/update.test.js holds
// them still).
import { createHash, createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const RELEASE_FILE = 'telepathy-release.json';
export const KEY_FILE = 'release-key.pem';
export const SIGNED_AS = 'telepathy release v1\n'; // before the manifest in what's signed: this signature means nothing else
const RELEASES = 'https://github.com/udayanwalvekar/telepathy/releases';
const MAX_NOTE = 64 * 1024;
const MAX_TARBALL = 100 * 1024 * 1024;

/** Where releases come from. Another place (tests) can be named, but it changes nothing about what's trusted. */
export const releasesUrl = () => (process.env.TELEPATHY_RELEASES || RELEASES).replace(/\/+$/, '');

/** A release that isn't taken, or couldn't be fetched, with the reason in plain words. */
export class NotTaken extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const VERSION = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;
/** Whether version a is newer than version b. Anything that is not plain x.y.z never is. */
export function newer(a, b) {
  const x = VERSION.exec(String(a));
  const y = VERSION.exec(String(b));
  if (!x || !y) return false;
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) > Number(y[i]);
  return false;
}

/** The public keys a copy of Telepathy carries (P-256 only); none when it has no key file. */
export function releaseKeys(root) {
  let text = '';
  try {
    text = fs.readFileSync(path.join(root, KEY_FILE), 'utf8');
  } catch {}
  const keys = [];
  for (const pem of text.match(/-----BEGIN PUBLIC KEY-----[^-]+-----END PUBLIC KEY-----/g) ?? [])
    try {
      const k = createPublicKey(pem);
      if (k.asymmetricKeyType === 'ec' && k.asymmetricKeyDetails?.namedCurve === 'prime256v1') keys.push(k);
    } catch {}
  return keys;
}

/** The manifest inside a release file, once its signature checks against one of the keys; throws NotTaken otherwise. */
export function readRelease(text, keys) {
  const bad = new NotTaken('not-signed', 'The newest release isn’t signed by Telepathy’s maker, so it wasn’t installed.');
  let file;
  try {
    file = JSON.parse(text);
  } catch {
    throw bad;
  }
  if (typeof file?.manifest !== 'string' || typeof file.signature !== 'string') throw bad;
  const sig = Buffer.from(file.signature, 'base64');
  const signed = Buffer.from(SIGNED_AS + file.manifest, 'utf8');
  if (!keys.some(key => verify('sha256', signed, { key, dsaEncoding: 'ieee-p1363' }, sig))) throw bad;
  // Signed by the maker from here on. Still only plain values: nothing in it is ever used as a path or a command.
  let m = null;
  try {
    m = JSON.parse(file.manifest);
  } catch {}
  // Written one way only: a manifest that says a thing twice could show the maker one package and give laptops another.
  if (JSON.stringify(m) !== file.manifest || m?.name !== 'telepathy' || !VERSION.test(m.version ?? '') || !/^[0-9a-f]{64}$/.test(m.sha256 ?? '') || !/^[0-9a-f]{40}$/.test(m.commit ?? ''))
    throw new NotTaken('bad-release', 'The newest release is signed, but doesn’t say what it holds, so it wasn’t installed.');
  return { version: m.version, commit: m.commit, sha256: m.sha256 };
}

/** https, or http to this computer itself (a local release source, for tests). */
function okPlace(url) {
  const u = new URL(url);
  return u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname));
}

async function get(url, ms) {
  const cant = why => new NotTaken('unreachable', `Couldn’t get the newest release (${why}).`);
  if (!okPlace(url)) throw cant('its address isn’t https');
  let res;
  try {
    res = await fetch(url, { headers: { 'user-agent': 'telepathy-updater' }, signal: AbortSignal.timeout(ms) });
  } catch {
    throw cant('no connection');
  }
  if (!okPlace(res.url)) throw cant('it was sent to an address that isn’t https');
  if (!res.ok) throw cant(`${new URL(url).host} answered ${res.status}`);
  return res;
}

/** The body, piece by piece, up to max bytes. */
async function* pieces(res, max) {
  let size = 0;
  try {
    for await (const b of res.body) {
      if ((size += b.length) > max) break;
      yield b;
    }
  } catch {
    throw new NotTaken('unreachable', 'Couldn’t get the newest release (the connection dropped).');
  }
  if (size > max) throw new NotTaken('too-big', 'The newest release is far bigger than Telepathy is, so it wasn’t installed.');
}

/** The newest release, its signature checked: { version, commit, sha256 }. */
export async function newestRelease(keys) {
  const res = await get(`${releasesUrl()}/latest/download/${RELEASE_FILE}`, 30_000);
  const parts = [];
  for await (const b of pieces(res, MAX_NOTE)) parts.push(b);
  return readRelease(Buffer.concat(parts).toString('utf8'), keys);
}

/** Downloads a release's package to `file`; throws NotTaken (and leaves nothing) unless it's the one that was signed. */
export async function downloadRelease(release, file) {
  const v = release.version;
  const res = await get(`${releasesUrl()}/download/v${v}/telepathy-${v}.tgz`, 10 * 60_000);
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    for await (const b of pieces(res, MAX_TARBALL)) {
      hash.update(b);
      fs.writeSync(fd, b);
    }
    if (hash.digest('hex') !== release.sha256)
      throw new NotTaken('wrong-package', `The download of ${v} isn’t the package that was signed, so it wasn’t installed.`);
  } catch (e) {
    fs.rmSync(file, { force: true });
    throw e;
  } finally {
    fs.closeSync(fd);
  }
}
