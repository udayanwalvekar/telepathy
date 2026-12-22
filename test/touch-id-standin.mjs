// Stands in for the Touch ID program (src/touch-id.swift) in tests: the same words in and out, a P-256 key in a file
// instead of the Secure Enclave, and no window. In its folder: `shown.txt` keeps what each window would have said, and a
// file called `no` makes the person decline.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { codeRedOnText, projectText, runsOnText } from '../src/crypto.js';
import { writeConfig } from '../src/runner.js';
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
const signText = (key, text) => sign('sha256', Buffer.from(text), { key, dsaEncoding: 'ieee-p1363' }).toString('base64');
export const signOn = (key, what) => signText(key, codeRedOnText(what));
export const signProject = (key, what) => signText(key, projectText(what));
const signRuns = (key, what) => signText(key, runsOnText(what));

/** Turns a test laptop on for tasks that run by themselves, as `telepathy runs on` leaves it: with a yes signed by a key
 * made for it. The laptop's own id counts, so join it first. `more` is the rest of its settings (path, paused, at). */
export function turnedOn(home, { tools = [], ...more } = {}) {
  const f = path.join(home, 'identity.json');
  const did = fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, 'utf8')).did ?? '') : '';
  const key = newTouchKey();
  const at = Date.now();
  writeConfig(home, { on: true, tools, yes: { key: publicOf(key), at, sig: signRuns(key, { did, tools, at }) }, ...more });
}

/** Switches Code Red on with a finger made for one test board: its key is put on `board` the first time. `status` and `on`
 * call the board as the owner's laptop; `setKey` as the board's own admin. */
export function finger({ board, status, on, setKey }) {
  const key = newTouchKey();
  let put;
  return async () => {
    await (put ??= setKey({ public_key: publicOf(key), label: 'A test’s Mac' }));
    const { state } = await status();
    if (state.on) return state;
    const what = { board, version: state.version, activation: state.activation, at: Date.now() };
    return on({ seen: what.version, at: what.at, sig: signOn(key, what) });
  };
}

if (process.argv[1] === HERE) {
  const [what, dir, board, team, version, activation] = process.argv.slice(2); // for `runs`: what, dir, laptop, tools; for `project`: ..., team, add or remove, address
  const f = path.join(dir, 'key');
  if (!fs.existsSync(f)) fs.writeFileSync(f, newTouchKey().export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const key = createPrivateKey(fs.readFileSync(f, 'utf8'));
  if (what === 'key') console.log(JSON.stringify({ public_key: publicOf(key) }));
  else {
    const tools = what === 'runs' ? JSON.parse(team) : null;
    const project = what === 'project' ? { board, listed: version === 'add', project: activation } : null;
    fs.appendFileSync(path.join(dir, 'shown.txt'), project ? (project.listed ? `let agents on ${team} speak up about ${activation}\n` : `stop agents on ${team} speaking up about ${activation}\n`) : tools ? `let teammates’ tasks run by themselves on this Mac${tools.length ? `, with your ${tools.join(', ')}` : ''}\n` : `switch Code Red ON for ${team}\n`);
    if (fs.existsSync(path.join(dir, 'no'))) process.exit(3);
    const at = Date.now();
    console.log(JSON.stringify({ at, sig: project ? signProject(key, { ...project, at }) : tools ? signRuns(key, { did: board, tools, at }) : signOn(key, { board, version, activation, at }) }));
  }
}
