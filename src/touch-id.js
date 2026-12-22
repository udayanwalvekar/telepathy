// A person's Touch ID on this Mac, asked for when the owner switches Code Red on or changes the list of projects agents
// may speak up about, and when anyone lets tasks run by themselves on their Mac (telepathy runs on). A small program
// (touch-id.swift, compiled here the first time) keeps a key in the Mac's Secure Enclave that signs only after a finger
// on the sensor. The board knows the key's public half and takes nothing else for these, so an agent on this Mac can
// make the window appear, and can't answer it. For runs there's no board in it: the signed yes stays on this Mac, and
// src/runner.js checks it.
//
// What this can't stop is a program of this person's that goes round Telepathy, and an agent could write one:
//   - it can read the deploy key, or put its own program or key in ~/.telepathy/touch-id before setup puts one on the board
//   - it can write a key of its own and a yes signed with it into ~/.telepathy/runs
//   - it can ask the chip to use the key in a window with words of its own, and the Mac may count a Touch ID unlock from
//     the last few minutes as the finger
// Only a signed app of ours, with the key kept where nothing else can ask for it, would close that. README and SETUP say so.
//
// Setup puts the public half on the board with the board's own deploy key, never with a laptop's pass: a program that
// only has the pass can't put a key of its own there. Once there's one, nothing in Telepathy replaces it.
import { spawn } from 'node:child_process';
import { createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanName } from '../plugin/hooks/core.js';
import { TelepathyError } from './client.js';
import { runsOnText, sha256 } from './crypto.js';

const SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'touch-id.swift');
const dirOf = home => path.join(home, 'touch-id');
/** Whether this Mac has a key already. Asking `touchKey` makes one. */
export const hasTouchKey = home => fs.existsSync(path.join(dirOf(home), 'key'));
/** Where the compiled program is on this laptop: a new place for each version of its source. */
export const touchProgram = home => path.join(dirOf(home), sha256(fs.readFileSync(SOURCE)).slice(0, 12), 'Telepathy');

const no = message => new TelepathyError('touch-id', `Nothing changed. ${message}`);
const CODE_RED = { needs: 'Switching Code Red on needs a Mac with Touch ID for now. Off works from any laptop.', refused: 'Touch ID wasn’t given, so Code Red stays off.' };
const PROJECT = { needs: 'Changing the list of projects needs a Mac with Touch ID for now.', refused: 'Touch ID wasn’t given.' };
const RUNS = { needs: 'Letting tasks run by themselves on a Mac needs its Touch ID. If the lid is closed, open it and try again.', refused: 'Touch ID wasn’t given.' };

function run(bin, args, ms) {
  return new Promise(resolve => {
    const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: ms });
    let out = '';
    p.stdout.on('data', d => (out += d));
    p.stderr.resume();
    p.on('error', () => resolve({ code: 1, out: '' }));
    p.on('close', code => resolve({ code, out }));
  });
}

async function program(home, words) {
  const bin = touchProgram(home);
  if (fs.existsSync(bin)) return bin;
  if (process.platform !== 'darwin') throw no(words.needs);
  // Asked first: without Apple's tools, running swiftc would put a window of its own on the screen.
  if ((await run('/usr/bin/xcode-select', ['-p'], 10_000)).code !== 0)
    throw no('This Mac needs Apple’s command line tools first. Run: xcode-select --install');
  fs.mkdirSync(path.dirname(bin), { recursive: true, mode: 0o700 });
  const made = `${bin}.${process.pid}`;
  const { code } = await run('/usr/bin/swiftc', ['-o', made, SOURCE], 60_000);
  if (code !== 0) {
    fs.rmSync(made, { force: true });
    throw no('Telepathy couldn’t build its Touch ID window on this Mac.');
  }
  fs.renameSync(made, bin);
  return bin;
}

async function ask(home, args, ms, words = CODE_RED) {
  const { code, out } = await run(await program(home, words), args, ms);
  if (code === 2) throw no(`Touch ID isn’t available here right now. ${words.needs}`);
  if (code === 3) throw no(words.refused);
  try {
    if (code === 0) return JSON.parse(out);
  } catch {}
  throw no('Touch ID didn’t work on this Mac.');
}

/** This Mac's public key, made the first time. No window. */
export const touchKey = async (home, words) => (await ask(home, ['key', dirOf(home)], 30_000, words)).public_key;

/** Puts this Mac's key on the board, with the board's own deploy key (`target`, see setup/convex.js). */
export async function registerTouch(home, target, label, words) {
  const { adminCall } = await import('./setup/convex.js');
  const public_key = await touchKey(home, words);
  await adminCall(target, 'mutation', 'codeRed:setOnKey', { public_key, label });
  return public_key;
}

/** Shows the window, "switch Code Red ON for <team>", and resolves with { at, sig } once the owner's finger agreed. */
export const touchOn = (home, { board, team, version, activation }) =>
  ask(home, ['on', dirOf(home), board, team ? cleanName(team) : 'your team', String(version), activation ?? ''], 75_000);

/** Makes sure the key on the board is this Mac's, putting it there when there's none yet and this is the Mac that made the
 * team. `takes`: what the board says about it (codeRed.status, on_with). `what`: what it's for. */
export async function readyTouch(c, takes, what = { goes: 'Code Red goes on', cant: 'Code Red can’t go on' }) {
  const here = async () => {
    const target = (await import('./setup/convex.js')).savedTarget(c.dir);
    return target?.url === c.identity.url ? target : null; // this is the Mac that made the team
  };
  if (!takes.key) {
    const target = await here();
    if (!target)
      throw new TelepathyError('touch-id', `Nothing changed. Run telepathy setup on the computer that made this team: it sets up Touch ID there. If that computer has no Touch ID, ${what.cant} for now.`);
    await registerTouch(c.dir, target, (await import('./setup/common.js')).laptopName(), what.words);
  } else if (!hasTouchKey(c.dir) || (await touchKey(c.dir, what.words)) !== takes.key.public_key) {
    // Said without making a key here: a second one would be of no use.
    const label = cleanName(takes.key.label);
    throw new TelepathyError(
      'other-mac',
      (await here())
        ? `Nothing changed. ${what.goes} only with the Touch ID key made on ${label}, and that key isn’t here any more. SETUP.md says how to make a new one: "If the Touch ID key is gone".`
        : `Nothing changed. ${what.goes} only from ${label}, with Touch ID there.`,
    );
  }
}

/** The owner's yes to putting `project` on the team's list, or taking it off: shows the window, which names it, and
 * resolves with { at, sig } once their finger agreed. `onAsk(team)` is called right before. */
export async function touchProject(c, takes, { project, listed }, onAsk = () => {}) {
  await readyTouch(c, takes, { goes: 'The list of projects changes', cant: 'the list can’t change', words: PROJECT });
  const team = takes.team ? cleanName(takes.team) : 'your team';
  onAsk(team);
  return ask(c.dir, ['project', dirOf(c.dir), takes.board, team, listed ? 'add' : 'remove', project], 75_000, PROJECT);
}

/**
 * The person's yes to tasks running by themselves on this Mac (`did`: this laptop), with these connected tools: shows the
 * window, which names them, and resolves with { key, at, sig } once their finger agreed. `onAsk()` is called right before.
 */
export async function touchRuns(home, { did, tools }, onAsk = () => {}) {
  const key = await touchKey(home, RUNS);
  onAsk();
  const yes = { key, ...(await ask(home, ['runs', dirOf(home), did, JSON.stringify(tools)], 75_000, RUNS)) };
  if (!saidYes(yes, { did, tools })) throw no('Touch ID didn’t work on this Mac.');
  return yes;
}

/** Whether `yes` is a finger's yes to exactly this: this laptop, these tools. */
export function saidYes(yes, { did, tools }) {
  try {
    const key = createPublicKey({ key: Buffer.from(yes.key, 'base64'), format: 'der', type: 'spki' });
    return verify('sha256', Buffer.from(runsOnText({ did, tools, at: yes.at })), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(yes.sig, 'base64'));
  } catch {
    return false;
  }
}
