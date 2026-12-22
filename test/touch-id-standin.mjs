// Stands in for the Touch ID program (src/touch-id.swift) in tests: the same words in and out, a P-256 key in a file
// instead of the Secure Enclave, and no window. In its folder: `shown.txt` keeps what each window would have said, and a
// file called `no` makes the person decline.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { codeRedOnText } from '../src/crypto.js';
import { touchProgram } from '../src/touch-id.js';

const HERE = fileURLToPath(import.meta.url);

/** Puts the stand-in on a test laptop, where its own Telepathy looks for the program. Returns its folder. */
export function standInTouch(home) {
  const bin = touchProgram(home);
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" --no-warnings "${HERE}" "$@"\n`, { mode: 0o755 });
  return path.dirname(path.dirname(bin));
}

export const newTouchKey = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
export const publicOf = key => createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64');
export const signOn = (key, what) => sign('sha256', Buffer.from(codeRedOnText(what)), { key, dsaEncoding: 'ieee-p1363' }).toString('base64');

if (process.argv[1] === HERE) {
  const [what, dir, board, team, version, activation] = process.argv.slice(2);
  const f = path.join(dir, 'key');
  if (!fs.existsSync(f)) fs.writeFileSync(f, newTouchKey().export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const key = createPrivateKey(fs.readFileSync(f, 'utf8'));
  if (what === 'key') console.log(JSON.stringify({ public_key: publicOf(key) }));
  else {
    fs.appendFileSync(path.join(dir, 'shown.txt'), `switch Code Red ON for ${team}\n`);
    if (fs.existsSync(path.join(dir, 'no'))) process.exit(3);
    const at = Date.now();
    console.log(JSON.stringify({ at, sig: signOn(key, { board, version, activation, at }) }));
  }
}
