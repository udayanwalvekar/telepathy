// One live run of Code Red, the team's switch (not part of `npm test`):
//   node --no-warnings test/live-code-red.mjs [results folder]
// A fresh local board (the Convex that `npx convex dev` keeps for this folder) and four people, each on a laptop of
// their own: a TELEPATHY_HOME folder, the real helper (`telepathy daemon`), and an open chat (test/fake-chat.mjs,
// started through a link named `claude`, on the relay the add-on starts). Then, for real:
//   1. someone on the off list runs `telepathy code-red off`: how long until every laptop's chat hears it, five times,
//      from the moment the command starts, and the same through the chat's own helper (what /code-red off does)
//   2. on from anyone but the owner is refused, and so is every way in without the owner's Touch ID: the helper's
//      socket, a make-believe terminal, the owner's pass straight to the board, and an old yes sent again
// The finger here is a stand-in's (test/touch-id-standin.mjs): no window shows, and no real Touch ID is asked for.
//   3. a stop-only key can stop it and can't switch it on
//   4. a delayed old "off", sent again after a newer "on", changes nothing on the board or on any laptop
// Everything goes to code-red-live.txt in the results folder; only this run's own processes and folders are removed.
import './no-keychain.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { anyApi } from 'convex/server';
import { admin, freshTeam, waitFor } from './convex-helpers.js';
import { newTouchKey, publicOf, signOn, standInTouch } from './touch-id-standin.mjs';
import { ping, stopDaemon } from '../src/relay.js';
import { touchKey } from '../src/touch-id.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.js');
const LIMIT = 2000;
const ROUNDS = 5;
const OUT = process.argv[2] ?? fs.mkdtempSync(path.join(os.tmpdir(), 'telepathy-code-red-live-'));
fs.mkdirSync(OUT, { recursive: true });
const FILE = path.join(OUT, 'code-red-live.txt');
fs.writeFileSync(FILE, '');
const say = l => {
  console.log(l);
  fs.appendFileSync(FILE, l + '\n');
};
let failed = 0;
const check = (ok, what, detail = '') => {
  if (!ok) failed++;
  say(`${ok ? 'PASS' : 'FAIL'}  ${what}${detail ? `  (${detail})` : ''}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-live-bin-'));
fs.symlinkSync(process.execPath, path.join(bin, 'claude'));
const chats = [];

/** An open chat on someone's laptop: every event it gets, with when it came. */
function open(who, home) {
  const child = spawn(path.join(bin, 'claude'), ['--no-warnings', path.join(ROOT, 'test', 'fake-chat.mjs'), 'addon', CLI], {
    env: { ...process.env, TELEPATHY_HOME: home },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const events = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', d => {
    const at = Date.now();
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      try {
        events.push({ at, ...JSON.parse(buf.slice(0, i)), got: at });
      } catch {}
      buf = buf.slice(i + 1);
    }
  });
  child.stdin.on('error', () => {});
  const c = {
    who,
    home,
    child,
    events,
    live: () => events.filter(e => e.type === 'line').at(-1)?.state === 'live',
    red: () => events.filter(e => e.type === 'code-red'),
    tell: cmd => child.stdin.write(JSON.stringify(cmd) + '\n'),
  };
  chats.push(c);
  return c;
}

/** `telepathy ...` as a person or their Claude runs it. */
const command = (home, words) =>
  new Promise(resolve => {
    const began = Date.now();
    const p = spawn(process.execPath, ['--no-warnings', CLI, ...words, '--json'], { env: { ...process.env, TELEPATHY_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', d => (out += d));
    p.on('close', code => {
      let r = null;
      try {
        r = JSON.parse(out.trim().split('\n').at(-1));
      } catch {}
      resolve({ code, r, out, began, took: Date.now() - began });
    });
  });

/** What `/code-red on` does in the owner's chat: the command, and their finger. */
const typeOn = async laptop => {
  const began = Date.now();
  const r = await command(laptop.home, ['code-red', 'on']);
  if (r.r?.code_red !== 'on') throw new Error(`on didn't go on: ${r.out}`);
  return { began, r };
};

let team;
const clients = [];
try {
  team = await freshTeam();
  const { owner } = team;
  const kabir = await team.add('Kabir');
  const meera = await team.add('Meera');
  const riya = await team.add('Riya', { role: 'admin' });
  clients.push(owner, kabir, meera, riya);
  const status = () => owner.call('query', anyApi.codeRed.status);
  const finger = standInTouch(owner.dir);
  await admin().mutation(anyApi.codeRed.setOnKey, { public_key: await touchKey(owner.dir), label: 'Udayan’s Mac' });

  say(`Code Red, live on a local board, ${new Date().toISOString()}, Node ${process.version}`);
  const laptops = [open('Udayan', owner.dir), open('Kabir', kabir.dir), open('Meera', meera.dir), open('Riya', riya.dir)];
  await waitFor(() => laptops.every(l => l.live()), 20_000);
  // A line whose pass ends within 10 s of signing in waits 2 s before it signs in again (Client.connect). On a board
  // with the tests' short passes that happens all the time, and a round that meets it is late; a real pass lasts 12 h.
  await owner.signIn();
  const passS = Math.round((JSON.parse(fs.readFileSync(path.join(owner.dir, 'pass.json'), 'utf8')).expiresAt - Date.now()) / 1000);
  say(`a laptop's pass lasts ${passS} s on this board${passS < 10 ? ': SHORTER THAN A REAL ONE (12 h), so a round can meet a 2 s wait no real laptop has' : ''}`);
  const pids = await Promise.all(laptops.map(async l => (await ping(l.home)).pid));
  say(`four laptops, each with its own helper: ${laptops.map((l, i) => `${l.who} ${pids[i]}`).join(', ')}`);

  /** Until every laptop's chat has heard this change: how long each took from `from`. */
  const heardBy = async (on, after, from, ms = 10_000) => {
    const first = l => l.red().find(e => e.on === on && e.changed_at > after);
    await waitFor(() => laptops.every(first), ms).catch(() => {});
    return laptops.map(l => ({ who: l.who, ms: first(l) ? first(l).got - from : null }));
  };
  const words = list => list.map(x => `${x.who} ${x.ms === null ? 'never' : `${x.ms} ms`}`).join(', ');
  const within = list => list.every(x => x.ms !== null && x.ms <= LIMIT);

  // Kabir goes on the off list with the owner's own command.
  const add = await command(owner.dir, ['code-red', 'off-list', 'add', 'Kabir']);
  check(add.code === 0, 'the owner puts Kabir on the off list', add.out.trim().slice(0, 160));

  say(`\n1. Off, from someone on the off list, reaches every connected laptop within ${LIMIT} ms`);
  const all = [];
  for (let n = 1; n <= ROUNDS; n++) {
    let before = (await status()).state.changed_at;
    const on = await typeOn(laptops[0]);
    const heardOn = await heardBy(true, before, on.began);
    before = (await status()).state.changed_at;
    // The command keeps going after the switch (it waits to hear from the laptops), so the laptops are timed meanwhile.
    const began = Date.now();
    const running = command(kabir.dir, ['code-red', 'off']);
    const heard = await heardBy(false, before, began);
    const off = await running;
    all.push(...heard.map(h => h.ms));
    check(off.code === 0 && off.r?.code_red === 'off' && within(heard), `round ${n}, from starting the command`, words(heard));
    say(`      the command said: ${off.r?.laptops_heard} of ${off.r?.laptops_total} laptops heard it, after ${off.took} ms; the on before it: ${words(heardOn)}`);
  }
  say(`      slowest of ${all.length}: ${all.includes(null) ? 'never' : `${Math.max(...all)} ms`}`);
  {
    let before = (await status()).state.changed_at;
    await typeOn(laptops[0]);
    await heardBy(true, before, 0);
    before = (await status()).state.changed_at;
    const began = Date.now();
    laptops[1].tell({ req: 'slash', op: 'code-red', do: 'off' });
    const heard = await heardBy(false, before, began);
    check(within(heard), 'from inside Kabir’s chat (what /code-red off does)', words(heard));
  }

  say('\n2. On, from anyone but the owner, is refused');
  for (const c of [kabir, meera, riya]) {
    const r = await command(c.dir, ['code-red', 'on']);
    check(r.code !== 0 && r.r?.code === 'forbidden' && !(await status()).state.on, `${c.identity.name}${c === kabir ? ' (on the off list)' : c === riya ? ' (an admin)' : ''}`, r.r?.message ?? r.out.trim());
  }

  {
    // The owner's own agent, on the owner's Mac, with nobody's finger.
    const off = async () => !(await status()).state.on;
    fs.writeFileSync(path.join(finger, 'no'), '');
    const shell = await command(owner.dir, ['code-red', 'on']);
    check(shell.code !== 0 && shell.r?.code === 'touch-id' && (await off()), 'nor from the owner’s own agent, in a shell', shell.r?.message ?? shell.out.trim());
    const tty = await new Promise(resolve => {
      const line = [process.execPath, '--no-warnings', CLI, 'code-red', 'on', '--json'];
      const p = spawn('script', process.platform === 'darwin' ? ['-q', '/dev/null', ...line] : ['-qec', line.map(w => `'${w}'`).join(' '), '/dev/null'], { env: { ...process.env, TELEPATHY_HOME: owner.dir }, stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      p.stdout.on('data', d => (out += d));
      p.on('close', () => resolve(out));
    });
    check(/"code":"touch-id"/.test(tty) && (await off()), 'nor in a make-believe terminal (script)', /"message":"([^"]*)"/.exec(tty)?.[1] ?? tty.trim());
    fs.rmSync(path.join(finger, 'no'));
    laptops[0].tell({ req: 'socket', op: 'code-red', do: 'on' });
    await waitFor(() => laptops[0].events.some(e => e.type === 'result' && e.req === 'socket'));
    const socket = laptops[0].events.find(e => e.type === 'result' && e.req === 'socket');
    check(socket.ok === false && socket.code === 'touch-id' && (await off()), 'nor on the helper’s socket', socket.error);
    const now = await status();
    const direct = async args => owner.call('mutation', anyApi.codeRed.on, args).then(r => (r.changed ? 'SWITCHED ON' : 'unchanged'), e => e.code);
    const at = Date.now();
    const what = { board: now.on_with.board, version: now.state.version, activation: now.state.activation, at };
    const bare = await direct({ seen: what.version, at });
    const own = await direct({ seen: what.version, at, sig: signOn(newTouchKey(), what) });
    const put = await owner.call('mutation', anyApi.codeRed.setOnKey, { public_key: publicOf(newTouchKey()), label: 'x' }).then(() => 'TAKEN', () => 'refused');
    check(bare === 'touch-id' && own === 'touch-id' && put === 'refused' && (await off()), 'nor with the owner’s pass straight to the board', `no yes: ${bare}, signed with a key of its own: ${own}, putting that key on the board: ${put}`);
  }

  say('\n3. The stop-only key can’t switch it on');
  const made = await command(owner.dir, ['code-red', 'keys', 'add', 'Alfred']);
  const dir = path.join(owner.dir, 'stop-keys');
  const key = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8').trim();
  check(made.code === 0 && !made.out.includes(key), 'the owner makes a key for Alfred: saved in a file, not printed');
  const http = async (method, route, body) => {
    const r = await fetch(owner.site + route, { method, headers: { authorization: `Bearer ${key}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text();
    let json = {};
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: r.status, json };
  };
  for (const [method, route, body] of [
    ['POST', '/code-red/on', { on: true }],
    ['PUT', '/code-red', { on: true }],
    ['POST', '/code-red', { on: true }],
    ['POST', '/code-red/off', { on: true }],
  ]) {
    const r = await http(method, route, body);
    check(!(await status()).state.on, `${method} ${route} ${JSON.stringify(body)}`, `answered ${r.status}, still off`);
  }
  let refused = '';
  await owner.convex.mutation(anyApi.codeRed.on, { pass: key, seen: (await status()).state.version, at: Date.now() }).catch(e => (refused = e.data?.code ?? e.message));
  check(refused === 'no-pass' && !(await status()).state.on, 'the key used as a laptop’s pass', refused);
  {
    const before = (await status()).state.changed_at;
    await typeOn(laptops[0]);
    await heardBy(true, before, 0);
    const look = await http('GET', '/code-red');
    const began = Date.now();
    const off = await http('POST', '/code-red/off', { activation: look.json.activation });
    const heard = await heardBy(false, look.json.changed_at, began);
    check(off.status === 200 && off.json.changed && within(heard), 'and it does stop it', words(heard));
  }

  say('\n4. A delayed old off, sent again after a newer on, changes nothing');
  const before = (await status()).state.changed_at;
  await typeOn(laptops[0]);
  await heardBy(true, before, 0);
  const old = { activation: (await status()).state.activation };
  await kabir.call('mutation', anyApi.codeRed.off, old);
  const between = (await status()).state.changed_at;
  await typeOn(laptops[0]);
  await heardBy(true, between, 0);
  const now = (await status()).state;
  const counts = laptops.map(l => l.red().length);
  const late = await kabir.call('mutation', anyApi.codeRed.off, old);
  const lateKey = await http('POST', '/code-red/off', old);
  await sleep(1500);
  check(!late.changed && (await status()).state.version === now.version && (await status()).state.on, 'the very same off from Kabir’s laptop', `still on, version ${now.version}`);
  check(lateKey.status === 409 && (await status()).state.on, 'and from the stop-only key', `answered ${lateKey.status} ${lateKey.json.error}`);
  check(laptops.every((l, i) => l.red().length === counts[i] && l.red().at(-1).on), 'no laptop heard an off');
  await command(owner.dir, ['code-red', 'off']);
} catch (e) {
  failed++;
  say(`FAIL  the run stopped: ${e.stack ?? e}`);
} finally {
  for (const c of chats) c.child.stdin.end();
  // Only the helpers of this run's own laptop folders.
  await Promise.all(chats.map(c => stopDaemon({ home: c.home, timeoutMs: 3000 }).catch(() => {})));
  for (const c of chats) if (c.child.exitCode === null) c.child.kill('SIGKILL');
  await team?.cleanup(clients);
  fs.rmSync(bin, { recursive: true, force: true });
}
say(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
