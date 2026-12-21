// One Telepathy helper per laptop instead of one per open chat (src/daemon.js, src/relay.js, the add-on's relay in
// plugin/hooks/core.js). Every chat here is a real process standing for an open Claude Code chat (test/fake-chat.mjs,
// started through a link named `claude`), and starts the real relay the add-on starts (sh, then the Mac's nc); the
// helper is the real `telepathy daemon`, on the real board (the local Convex).
//   - several chats (and several helpers) starting at once: one helper runs, one Convex connection, every chat on it
//   - a note shows in every chat; one takes it; the others drop it
//   - a chat that closes lets go of its notes; a reload of the add-on keeps them
//   - the helper crashes: the chats start a new one and reconnect; an answer that was running comes back as a card
//   - a grant to read teammates' words goes to the one chat that asked
//   - an older per-chat helper and the new helper side by side: each note taken once, each question answered once
//   - the helper stays a while after the last chat, then stops; it stops for a laptop that joins; the line's states
//     reach every chat; the socket is this user's alone
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '../src/client.js';
import { newId } from '../src/crypto.js';
import { takeLock } from '../src/daemon.js';
import { HELPER_STOPPED } from '../src/line.js';
import { DEFAULT_LOCKS, writeLocks } from '../src/locks.js';
import { READER_TOOLS } from '../src/reader.js';
import { ask, ping, sockPath, stopDaemon } from '../src/relay.js';
import { freshTeam, testDeployment, tmpHome, waitFor } from './convex-helpers.js';
import { ROOT } from './sandbox.js';

const CLI = path.join(ROOT, 'src', 'cli.js');
const FAKE = path.join(ROOT, 'test', 'fake-chat.mjs');
const PORT = new URL(testDeployment().url).port;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const made = [];
const tmp = (p = 'tp-sh-') => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
  made.push(d);
  return d;
};
// Chats stand in for Claude Code: started through a link named `claude`, so `ps` names them as Claude Code is named.
const BIN = tmp('tp-bin-');
const CLAUDE = path.join(BIN, 'claude');
fs.symlinkSync(process.execPath, CLAUDE);

const homes = new Set();
const chats = new Set();
after(async () => {
  for (const c of [...chats]) c.kill();
  for (const h of homes) await stopHelper(h);
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** Stops this home's helper: politely, then by its pid (only ever ours: it lives in this test's home). */
async function stopHelper(home) {
  await stopDaemon({ home, timeoutMs: 3000 }).catch(() => {});
  const pid = lockPid(home);
  if (pid) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
}
const lockPid = home => {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, 'daemon.lock'), 'utf8')).pid;
  } catch {
    return null;
  }
};
const startedCount = home => {
  try {
    return (fs.readFileSync(path.join(home, 'helper.log'), 'utf8').match(/\] started \(/g) ?? []).length;
  } catch {
    return 0;
  }
};
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const rssKb = pid => Number(spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim()) || 0;
const comm = pid => spawnSync('ps', ['-o', 'comm=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
/** Live connections a process holds to the board (the local Convex). */
const boardConnections = pid =>
  spawnSync('lsof', ['-nP', '-a', '-p', String(pid), `-iTCP:${PORT}`, '-sTCP:ESTABLISHED'], { encoding: 'utf8' })
    .stdout.split('\n')
    .filter(l => l && !l.startsWith('COMMAND')).length;

/** One open chat with the add-on: a real process, its relay, and what the helper tells it. */
function chat(home, { mode = 'addon', cli = CLI, env = {} } = {}) {
  homes.add(home);
  const child = spawn(CLAUDE, ['--no-warnings', FAKE, mode, cli], {
    env: { ...process.env, TELEPATHY_HOME: home, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const events = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', d => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      try {
        events.push(JSON.parse(buf.slice(0, i)));
      } catch {}
      buf = buf.slice(i + 1);
    }
  });
  child.stderr.resume();
  child.stdin.on('error', () => {});
  let req = 0;
  const c = {
    pid: child.pid,
    events,
    exited: false,
    view: () => events.filter(e => e.type === 'view').at(-1)?.notes ?? [],
    state: () => events.filter(e => e.type === 'line').at(-1)?.state,
    relays: () => events.filter(e => e.type === 'fake' && e.relay).map(e => e.relay),
    async ask(cmd, ms = 8000) {
      const r = `t${++req}`;
      child.stdin.write(JSON.stringify({ ...cmd, req: r }) + '\n');
      await waitFor(() => events.some(e => e.type === 'result' && e.req === r), ms);
      return events.find(e => e.type === 'result' && e.req === r);
    },
    async run(argv, ms = 15000) {
      const r = `t${++req}`;
      child.stdin.write(JSON.stringify({ op: 'fake-run', req: r, argv }) + '\n');
      await waitFor(() => events.some(e => e.type === 'fake' && e.req === r), ms);
      return events.find(e => e.type === 'fake' && e.req === r).ran;
    },
    restart: () => child.stdin.write(JSON.stringify({ op: 'fake-restart' }) + '\n'),
    close: async () => {
      child.stdin.end();
      await waitFor(() => c.exited, 3000).catch(() => {});
      chats.delete(c);
    },
    kill: () => {
      try {
        child.kill('SIGKILL');
      } catch {}
      chats.delete(c);
    },
  };
  child.on('exit', () => (c.exited = true));
  chats.add(c);
  return c;
}

/** A stand-in for Claude Code that the answerer runs: reports the start it expects, waits, answers. Logs each run. */
function shimClaude(dir, { delay = 300, answer = 'Launch is on Monday.' } = {}) {
  const f = path.join(dir, 'claude-shim.mjs');
  const log = path.join(dir, 'runs.log');
  fs.writeFileSync(
    f,
    `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(log)}, 'start ' + process.pid + '\\n');
const say = o => process.stdout.write(JSON.stringify(o) + '\\n');
say({ type: 'system', subtype: 'init', cwd: process.cwd(), tools: ${JSON.stringify(READER_TOOLS)}, mcp_servers: [{ name: 'telepathy-reader', status: 'connected' }], agents: [], skills: [], slash_commands: [], plugins: [], memory_paths: {}, permissionMode: 'dontAsk', apiKeySource: 'none' });
setTimeout(() => { say({ type: 'result', is_error: false, result: ${JSON.stringify(answer)} }); process.exit(0); }, ${delay});
`,
  );
  const runs = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(l => l.startsWith('start')).length : 0);
  return { env: { TELEPATHY_CLAUDE: `${process.execPath} ${f}` }, runs };
}

/** A teammate's live line, to see what reaches them. */
function listen(client) {
  const got = [];
  let ready = false;
  const stop = client.connect(m => got.push(m), { onReady: () => (ready = true) });
  return { got, stop, ready: () => ready };
}

describe('the shared helper: one per laptop, for every open chat', () => {
  let team, owner, anmol, home;
  before(async () => {
    team = await freshTeam();
    owner = team.owner; // Udayan: his laptop's chats run here
    anmol = await team.add('Anmol');
    await owner.people();
    await anmol.people();
    home = owner.dir;
    homes.add(home);
  });
  after(async () => {
    for (const c of [...chats]) c.kill();
    await stopHelper(home);
    // A helper killed mid-answer couldn't clean up after it: its run folders go here.
    try {
      for (const l of fs.readFileSync(path.join(home, 'answerer', 'log.jsonl'), 'utf8').split('\n').filter(Boolean)) {
        const run = JSON.parse(l).run;
        if (/^telepathy-answer-\w+$/.test(run ?? '')) fs.rmSync(path.join(os.tmpdir(), run), { recursive: true, force: true });
      }
    } catch {}
    await team.cleanup([owner, anmol]);
  });

  it('nine chats opening at once get one helper, one Convex connection, and a ~3 MB relay each', async () => {
    const nine = Array.from({ length: 9 }, () => chat(home));
    await waitFor(() => nine.every(c => c.state() === 'live'), 20000);
    const p = await ping(home);
    assert.equal(p.chats, 9);
    assert.equal(lockPid(home), p.pid);
    assert.equal(startedCount(home), 1, fs.readFileSync(path.join(home, 'helper.log'), 'utf8'));
    assert.equal(boardConnections(p.pid), 1, 'one connection to the board for the laptop');
    for (const c of nine) {
      const relay = c.relays().at(-1);
      assert.equal(path.basename(comm(relay)), 'nc', `relay ${relay} is ${comm(relay)}`);
      assert.equal(boardConnections(relay), 0);
      assert.ok(rssKb(relay) < 5 * 1024, `relay ${relay}: ${rssKb(relay)} KB`);
    }
    assert.equal(boardConnections(nine[0].pid), 0, 'the chat itself holds no line');
    for (const c of nine) await c.close();
    await waitFor(async () => (await ping(home))?.chats === 0);
  });

  it('several helpers started at once: one runs, the rest stop at once', async () => {
    await stopHelper(home);
    const before = startedCount(home);
    const log = fs.openSync(path.join(home, 'helper.log'), 'a');
    const procs = Array.from({ length: 8 }, () =>
      spawn(process.execPath, ['--no-warnings', CLI, 'daemon'], { env: { ...process.env, TELEPATHY_HOME: home }, stdio: ['ignore', log, log], detached: true }),
    );
    fs.closeSync(log);
    const exits = await Promise.all(procs.map(p => new Promise(r => setTimeout(() => r(p.exitCode), 4000))));
    const running = procs.filter((p, i) => exits[i] === null);
    assert.equal(running.length, 1, `still running: ${running.map(p => p.pid)}`);
    assert.equal(lockPid(home), running[0].pid);
    assert.equal(startedCount(home) - before, 1);
    await waitFor(async () => (await ping(home))?.pid === running[0].pid);
  });

  it('a note shows in every chat; the first chat to act takes it, and the others drop it', async () => {
    const three = [chat(home), chat(home), chat(home)];
    await waitFor(() => three.every(c => c.state() === 'live'), 15000);
    const m = await anmol.send('Udayan', 'Is Groot live?');
    await waitFor(() => three.every(c => c.view().some(n => n.id === m.id)));
    // All three press at once: one wins.
    const outs = await Promise.all(three.map(c => c.ask({ op: 'take', id: m.id, how: 'read' })));
    assert.equal(outs.filter(o => o.ok).length, 1, JSON.stringify(outs));
    const winner = three[outs.findIndex(o => o.ok)];
    const others = three.filter(c => c !== winner);
    await waitFor(() => others.every(c => !c.view().some(n => n.id === m.id)));
    assert.equal(winner.view().find(n => n.id === m.id)?.mine, true);
    assert.match((await others[0].ask({ op: 'reply', id: m.id, text: 'me too' })).error, /Another chat/);
    assert.equal((await winner.ask({ op: 'done', id: m.id, how: 'read' })).ok, true);
    await waitFor(() => !winner.view().some(n => n.id === m.id));
    for (const c of three) await c.close();
  });

  it('a chat whose Claude Code ends lets go of its notes; a reload of the add-on keeps them', async () => {
    const a = chat(home);
    const b = chat(home);
    await waitFor(() => a.state() === 'live' && b.state() === 'live', 15000);
    const m = await anmol.send('Udayan', 'Who owns the launch?');
    await waitFor(() => a.view().some(n => n.id === m.id) && b.view().some(n => n.id === m.id));
    assert.equal((await a.ask({ op: 'take', id: m.id, how: 'reply' })).ok, true);
    await waitFor(() => !b.view().some(n => n.id === m.id));

    // A reload: chat a's relay ends and a new one starts; the note stays a's.
    const first = a.relays().length;
    a.restart();
    await waitFor(() => a.relays().length > first && a.state() === 'live', 10000);
    await waitFor(() => a.view().find(n => n.id === m.id)?.mine === true);
    await sleep(500);
    assert.equal(b.view().some(n => n.id === m.id), false, 'still held by a after its reload');

    // Chat a's Claude Code ends without letting go: b shows the note again and can take it.
    a.kill();
    await waitFor(() => b.view().find(n => n.id === m.id)?.mine === false, 15000);
    assert.equal((await b.ask({ op: 'take', id: m.id, how: 'read' })).ok, true);
    await b.close();
  });

  it('a grant to read teammates’ words goes to the chat that asked, and to no other', async () => {
    await anmol.send('Udayan', 'The launch moved to Friday.');
    const a = chat(home);
    const b = chat(home);
    await waitFor(() => a.state() === 'live' && b.state() === 'live', 15000);
    assert.equal((await a.ask({ op: 'grant-text' })).ok, true);
    assert.ok(fs.existsSync(path.join(home, 'grants', `${a.pid}.json`)), 'the grant is for chat a’s Claude Code');
    assert.equal(fs.existsSync(path.join(home, 'grants', `${b.pid}.json`)), false);
    const read = ['/usr/bin/env', 'node', '--no-warnings', CLI, 'read', 'Anmol', '--text', '--json'];
    const inB = await b.run(read);
    assert.equal(JSON.parse(inB.stdout).code, 'text-locked', inB.stdout);
    const inA = await a.run(read);
    assert.equal(inA.code, 0, inA.stderr);
    assert.ok(JSON.parse(inA.stdout).messages.some(x => x.text === 'The launch moved to Friday.'), inA.stdout);
    assert.equal(JSON.parse((await a.run(read)).stdout).code, 'text-locked', 'one read per grant');
    await a.close();
    await b.close();
  });

  it('the helper crashes: the chats start a new one and reconnect, holds kept, and an answer it was running comes back as a card', async () => {
    const shim = shimClaude(tmp(), { delay: 20_000 });
    writeLocks(home, { ...DEFAULT_LOCKS, folders: [tmp()] });
    await stopHelper(home); // the next one starts from these chats, with the stand-in Claude
    const three = [chat(home, { env: shim.env }), chat(home, { env: shim.env }), chat(home, { env: shim.env })];
    await waitFor(() => three.every(c => c.state() === 'live'), 15000);
    const first = (await ping(home)).pid;
    const m = await anmol.send('Udayan', 'Keep this one.');
    await waitFor(() => three.every(c => c.view().some(n => n.id === m.id)));
    assert.equal((await three[0].ask({ op: 'take', id: m.id, how: 'read' })).ok, true);
    const q = await anmol.send('Udayan', 'A slow question?', { kind: 'question' });
    await waitFor(() => shim.runs() === 1, 15000); // the helper is answering it

    const lives = startedCount(home);
    process.kill(first, 'SIGKILL');
    await waitFor(async () => {
      const p = await ping(home);
      return p && p.pid !== first && p.chats === 3;
    }, 20000);
    await waitFor(() => three.every(c => c.state() === 'live'), 10000);
    assert.equal(startedCount(home), lives + 1, 'one new helper, not one per chat');
    // The note stays held by the chat that took it.
    await waitFor(() => three[0].view().find(n => n.id === m.id)?.mine === true);
    assert.ok(three.slice(1).every(c => !c.view().some(n => n.id === m.id)));
    // The question it was answering comes back as a card that says why; it's never answered twice.
    await waitFor(() => three.every(c => c.view().some(n => n.id === q.id && n.answer_error === HELPER_STOPPED)), 10000);
    assert.equal(shim.runs(), 1);
    // And the line works: a new note reaches all three.
    const m2 = await anmol.send('Udayan', 'After the crash.');
    await waitFor(() => three.every(c => c.view().some(n => n.id === m2.id)), 10000);
    for (const c of three) await c.close();
    writeLocks(home, { ...DEFAULT_LOCKS });
  });

  it('an older per-chat helper and the new helper together: each note is taken once, each question answered once', async () => {
    // The code before the shared helper, exactly as it was (7c7997a), running from its own folder.
    const old = tmp('tp-old-');
    const ar = spawnSync('sh', ['-c', `git -C "${ROOT}" archive 7c7997a src plugin/hooks/core.js package.json | tar -x -C "${old}"`], { encoding: 'utf8' });
    assert.equal(ar.status, 0, ar.stderr);
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(old, 'node_modules'));
    const shim = shimClaude(tmp(), { delay: 300 });
    writeLocks(home, { ...DEFAULT_LOCKS, folders: [tmp()] });
    await stopHelper(home);
    const oldChat = chat(home, { mode: 'old', cli: path.join(old, 'src', 'cli.js'), env: shim.env });
    const newChat = chat(home, { env: shim.env });
    await waitFor(() => oldChat.state() === 'live' && newChat.state() === 'live', 15000);
    assert.equal(comm(oldChat.relays()[0]).endsWith('node'), true, 'the old chat runs its own helper');

    const n1 = await anmol.send('Udayan', 'Old takes this one');
    await waitFor(() => oldChat.view().some(n => n.id === n1.id) && newChat.view().some(n => n.id === n1.id));
    assert.equal((await oldChat.ask({ op: 'take', id: n1.id, how: 'read' })).ok, true);
    await waitFor(() => !newChat.view().some(n => n.id === n1.id));
    assert.equal((await newChat.ask({ op: 'take', id: n1.id, how: 'read' })).ok, false);
    const n2 = await anmol.send('Udayan', 'New takes this one');
    await waitFor(() => oldChat.view().some(n => n.id === n2.id) && newChat.view().some(n => n.id === n2.id));
    assert.equal((await newChat.ask({ op: 'take', id: n2.id, how: 'read' })).ok, true);
    await waitFor(() => !oldChat.view().some(n => n.id === n2.id));

    const a = listen(anmol);
    await waitFor(a.ready);
    const qs = [];
    for (let i = 1; i <= 3; i++) qs.push(await anmol.send('Udayan', `Question ${i}?`, { kind: 'question' }));
    await waitFor(() => qs.every(q => a.got.some(r => r.reply_to === q.id)), 30000);
    await sleep(3000); // time for a second answer, if anything sent one
    for (const q of qs) assert.equal(a.got.filter(r => r.reply_to === q.id).length, 1, `question ${q.id} answered once`);
    assert.equal(shim.runs(), 3, 'one Claude run per question');
    await waitFor(() => qs.every(q => newChat.view().some(n => n.question_id === q.id) && oldChat.view().some(n => n.question_id === q.id)));
    a.stop();
    await oldChat.close();
    await newChat.close();
    writeLocks(home, { ...DEFAULT_LOCKS });
  });
});

describe('the shared helper: its life, its line, its door', () => {
  let team, owner;
  before(async () => {
    team = await freshTeam();
    owner = team.owner;
  });
  after(async () => {
    for (const c of [...chats]) c.kill();
    for (const h of homes) await stopHelper(h);
    await team.cleanup([owner]);
  });

  it('it stays a while after the last chat closes, then stops; the next chat starts it again', async () => {
    const home = tmpHome();
    const env = { TELEPATHY_HELPER_IDLE_MS: '2500' };
    const a = chat(home, { env });
    await waitFor(() => a.state() === 'not-joined', 10000);
    const first = (await ping(home)).pid;
    await a.close();
    await sleep(800);
    assert.equal((await ping(home))?.pid, first, 'still there just after the last chat closed');
    await waitFor(async () => !(await ping(home)), 10000);
    await waitFor(() => !alive(first), 3000);
    assert.equal(fs.existsSync(path.join(home, 'daemon.lock')), false);
    assert.equal(fs.existsSync(sockPath(home)), false);
    const b = chat(home, { env });
    await waitFor(() => b.state() === 'not-joined', 10000);
    assert.notEqual((await ping(home)).pid, first);
    await b.close();
  });

  it('each chat is told the line’s state: not joined, then live once the laptop joins, then cut off', async () => {
    const home = tmpHome();
    const two = [chat(home), chat(home)];
    await waitFor(() => two.every(c => c.state() === 'not-joined'), 10000);
    const helper = (await ping(home)).pid;
    // The laptop joins: the helper makes way, and the chats come back to one that waits for the laptop's approval
    // (still connecting, not cut off), then goes live.
    const dev = new Client(home);
    const r = await dev.join(team.url, await owner.invite({ name: 'Dev' }));
    await waitFor(async () => (await ping(home))?.pid !== helper && (await ping(home))?.joined === true, 10000);
    await waitFor(() => two.every(c => c.state() === 'connecting'), 10000);
    await sleep(2500);
    assert.ok(two.every(c => c.state() === 'connecting'), two.map(c => c.state()).join());
    await owner.approve(r.pairCode);
    await waitFor(() => two.every(c => c.state() === 'live'), 20000);
    // Cut off by the team: every chat says so.
    const { devices } = await owner.devices();
    await owner.removeDevice(devices.find(d => d.person === 'Dev').id);
    await waitFor(() => two.every(c => c.state() === 'cut-off'), 15000);
    for (const c of two) await c.close();
    await dev.close();
  });

  it('the socket and the lock are this user’s alone, and a chat must name a live process of its own', async () => {
    const home = tmpHome();
    const a = chat(home);
    await waitFor(() => a.state() === 'not-joined', 10000);
    assert.equal(fs.statSync(sockPath(home)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(home, 'daemon.lock')).mode & 0o777, 0o600);
    assert.match((await ask(home, { op: 'take', id: 'x' })).error, /Say hello first/);
    assert.match((await ask(home, { op: 'hello', chat: 'me' })).error, /names its Claude Code process/);
    const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
    assert.match((await ask(home, { op: 'hello', chat: Number(gone) })).error, /isn’t running/);
    assert.match((await ask(home, { op: 'hello', chat: 1 })).error, /names its Claude Code process/);
    assert.equal((await ask(home, { op: 'hello', chat: a.pid, req: 'h' })).ok, true);
    await a.close();
  });

  it('a lock left by a helper that died, or whose number a different program now has, is taken over', async () => {
    const home = tmpHome();
    const lock = path.join(home, 'daemon.lock');
    const sleeper = spawn('sleep', ['30']);
    try {
      fs.writeFileSync(lock, JSON.stringify({ pid: sleeper.pid, at: Date.now() - 60_000, nonce: 'old' }), { mode: 0o600 });
      assert.ok(takeLock(home), 'a live process that isn’t a helper doesn’t hold it');
      fs.rmSync(lock);
      fs.writeFileSync(lock, JSON.stringify({ pid: 999_999, at: 0, nonce: 'dead' }), { mode: 0o600 });
      assert.ok(takeLock(home), 'a dead helper doesn’t hold it');
      assert.equal(takeLock(home), null, 'a live helper (this one) does');
    } finally {
      sleeper.kill();
    }
  });

  it('Telepathy updated on disk: the helper makes way, and the open chats come back to one running the new files', async () => {
    const home = tmpHome();
    const a = chat(home);
    await waitFor(() => a.state() === 'not-joined', 10000);
    const first = (await ping(home)).pid;
    const pkg = path.join(ROOT, 'package.json');
    const now = new Date();
    fs.utimesSync(pkg, now, now); // what an install of a new version does to its files
    await waitFor(async () => {
      const p = await ping(home);
      return p && p.pid !== first && p.chats === 1;
    }, 15000);
    await waitFor(() => !alive(first), 3000);
    await a.close();
  });

  it('where nc can’t be used, the node relay does the same', async () => {
    const home = tmpHome();
    const a = chat(home, { mode: 'addon-node' });
    const b = chat(home);
    await waitFor(() => a.state() === 'not-joined' && b.state() === 'not-joined', 10000);
    assert.notEqual(path.basename(comm(a.relays()[0])), 'nc');
    assert.equal((await ping(home)).chats, 2);
    assert.equal((await a.ask({ op: 'take', id: newId('m_'), how: 'x' })).error, 'This laptop hasn’t joined a team');
    await a.close();
    await b.close();
  });
});
