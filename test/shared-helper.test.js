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
//   - review 1 of the PR: a helper that takes over keeps its socket; a stop lets a running answer finish (for a while)
//     and otherwise kills it cleanly; a draft left half-sent can be sent; older add-ons' relays come back after the
//     helper restarts; a lock is held only by the helper that made it; the relay finds the socket the installed
//     command uses; nothing of the starting chat's session reaches an answer
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '../src/client.js';
import { newId } from '../src/crypto.js';
import { Answerer } from '../src/answerer.js';
import { startTime, takeLock } from '../src/daemon.js';
import { HELPER_STOPPED, LineHub } from '../src/line.js';
import { DEFAULT_LOCKS, writeLocks } from '../src/locks.js';
import { READER_TOOLS } from '../src/reader.js';
import { ask, ping, sockPath, stopDaemon } from '../src/relay.js';
import { anyApi } from 'convex/server';
import { admin, freshTeam, testDeployment, tmpHome, waitFor } from './convex-helpers.js';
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
function chat(home, { mode = 'addon', cli = CLI, env = {}, baseEnv } = {}) {
  homes.add(home);
  const child = spawn(CLAUDE, ['--no-warnings', FAKE, mode, cli], {
    env: baseEnv ?? { ...process.env, TELEPATHY_HOME: home, ...env },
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
  const envLog = path.join(dir, 'env.json');
  fs.writeFileSync(
    f,
    `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(log)}, 'start ' + process.pid + '\\n');
fs.writeFileSync(${JSON.stringify(envLog)}, JSON.stringify(process.env));
const say = o => process.stdout.write(JSON.stringify(o) + '\\n');
say({ type: 'system', subtype: 'init', cwd: process.cwd(), tools: ${JSON.stringify(READER_TOOLS)}, mcp_servers: [{ name: 'telepathy-reader', status: 'connected' }], agents: [], skills: [], slash_commands: [], plugins: [], memory_paths: {}, permissionMode: 'dontAsk', apiKeySource: 'none' });
setTimeout(() => { say({ type: 'result', is_error: false, result: ${JSON.stringify(answer)} }); process.exit(0); }, ${delay});
`,
  );
  const starts = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(l => l.startsWith('start')) : []);
  const runs = () => starts().length;
  const pids = () => starts().map(l => Number(l.split(' ')[1]));
  const env = () => JSON.parse(fs.readFileSync(envLog, 'utf8'));
  return { env: { TELEPATHY_CLAUDE: `${process.execPath} ${f}` }, runs, pids, seenEnv: env };
}

/** The folder the answerer made for its Claude run on a question (from its log). */
const runOf = (home, qid) =>
  fs
    .readFileSync(path.join(home, 'answerer', 'log.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l))
    .find(e => e.event === 'started' && e.qid === qid)?.run;

/** A teammate's live line, to see what reaches them. */
function listen(client) {
  const got = [];
  let ready = false;
  const stop = client.connect(m => got.push(m), { onReady: () => (ready = true) });
  return { got, stop, ready: () => ready };
}

describe('the shared helper: one per laptop, for every open chat', () => {
  let team, owner, kabir, home;
  before(async () => {
    team = await freshTeam();
    owner = team.owner; // Udayan: his laptop's chats run here
    kabir = await team.add('Kabir');
    await owner.people();
    await kabir.people();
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
    await team.cleanup([owner, kabir]);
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
    const m = await kabir.send('Udayan', 'Is Atlas live?');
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
    const m = await kabir.send('Udayan', 'Who owns the launch?');
    await waitFor(() => a.view().some(n => n.id === m.id) && b.view().some(n => n.id === m.id));
    assert.equal((await a.ask({ op: 'take', id: m.id, how: 'reply' })).ok, true);
    await waitFor(() => !b.view().some(n => n.id === m.id));

    // Held under chat a's own Claude Code process, as the old per-chat helper held it.
    const taken = JSON.parse(fs.readFileSync(path.join(home, 'inbox', `${m.id}.taken`), 'utf8'));
    assert.deepEqual([taken.session, taken.pid], [`chat-${a.pid}`, a.pid]);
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
    await kabir.send('Udayan', 'The launch moved to Friday.');
    const a = chat(home);
    const b = chat(home);
    await waitFor(() => a.state() === 'live' && b.state() === 'live', 15000);
    // The helper knows each chat by its own Claude Code process (not by its relay, a shell or a terminal above it).
    assert.deepEqual((await ping(home)).pids, [a.pid, b.pid].sort((x, y) => x - y));
    assert.equal((await a.ask({ op: 'grant-text' })).ok, true);
    assert.ok(fs.existsSync(path.join(home, 'grants', `${a.pid}.json`)), 'the grant is for chat a’s Claude Code');
    assert.equal(fs.existsSync(path.join(home, 'grants', `${b.pid}.json`)), false);
    const read = ['/usr/bin/env', 'node', '--no-warnings', CLI, 'read', 'Kabir', '--text', '--json'];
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
    const m = await kabir.send('Udayan', 'Keep this one.');
    await waitFor(() => three.every(c => c.view().some(n => n.id === m.id)));
    assert.equal((await three[0].ask({ op: 'take', id: m.id, how: 'read' })).ok, true);
    const q = await kabir.send('Udayan', 'A slow question?', { kind: 'question' });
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
    const m2 = await kabir.send('Udayan', 'After the crash.');
    await waitFor(() => three.every(c => c.view().some(n => n.id === m2.id)), 10000);
    for (const c of three) await c.close();
    writeLocks(home, { ...DEFAULT_LOCKS });
  });

  it('a stop lets a running answer finish; a stop that can’t wait kills it, leaves nothing behind, and the question comes back as a card', async () => {
    writeLocks(home, { ...DEFAULT_LOCKS, folders: [tmp()] });
    const a = listen(kabir);
    await waitFor(a.ready);
    // `daemon --stop` while an answer runs (3 s): it's finished and sent, then the helper ends.
    let shim = shimClaude(tmp(), { delay: 3000 });
    await stopHelper(home);
    let c = chat(home, { env: shim.env });
    await waitFor(() => c.state() === 'live', 15000);
    const first = (await ping(home)).pid;
    const q1 = await kabir.send('Udayan', 'Finish this one?', { kind: 'question' });
    await waitFor(() => shim.runs() === 1, 15000);
    assert.equal(await stopDaemon({ home }), true);
    assert.ok(a.got.some(r => r.reply_to === q1.id), 'sent before the helper ended');
    assert.equal(alive(first), false);
    await c.close();

    // A stop that may wait only 300 ms, with an answer that takes a minute: the run is killed, not left running.
    shim = shimClaude(tmp(), { delay: 60_000 });
    await stopHelper(home);
    c = chat(home, { env: { ...shim.env, TELEPATHY_HELPER_STOP_WAIT_MS: '300' } });
    await waitFor(() => c.state() === 'live', 15000);
    const q2 = await kabir.send('Udayan', 'A long one?', { kind: 'question' });
    await waitFor(() => shim.runs() === 1 && !!runOf(home, q2.id), 15000);
    const run = path.join(os.tmpdir(), runOf(home, q2.id));
    assert.ok(fs.existsSync(run));
    assert.equal(await stopDaemon({ home }), true);
    await waitFor(() => !alive(shim.pids()[0]), 3000);
    assert.equal(fs.existsSync(run), false, 'its run folder is gone');
    // The chat is back on a new helper, where the question shows as a card that says why; nothing was sent.
    await waitFor(() => c.view().some(n => n.id === q2.id && n.answer_error === HELPER_STOPPED), 15000);
    assert.equal(a.got.some(r => r.reply_to === q2.id), false);
    assert.equal(shim.runs(), 1, 'never answered twice');
    await c.close();
    a.stop();
    writeLocks(home, { ...DEFAULT_LOCKS });
  });

  it('a chat whose add-on predates the shared helper (it starts `telepathy line` once, never again) comes back after the helper restarts', async () => {
    await stopHelper(home);
    const old = chat(home, { mode: 'old', cli: CLI });
    await waitFor(() => old.state() === 'live', 15000);
    const first = (await ping(home)).pid;
    process.kill(first, 'SIGKILL');
    await waitFor(async () => {
      const p = await ping(home);
      return !!p && p.pid !== first && p.pids.includes(old.pid);
    }, 20000);
    assert.equal(old.relays().length, 1, 'the same relay, never started again');
    await waitFor(() => old.state() === 'live', 10000);
    const m = await kabir.send('Udayan', 'Still there?');
    await waitFor(() => old.view().some(n => n.id === m.id), 10000);
    await old.close();
  });

  it('nothing of the chat that started the helper reaches an answer: its session, its login, its launcher settings', async () => {
    const shim = shimClaude(tmp(), { delay: 200 });
    writeLocks(home, { ...DEFAULT_LOCKS, folders: [tmp()] });
    await stopHelper(home);
    const secret = { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-SENTINEL', CCD_SKIP: 'SENTINEL', CLAUDE_CODE_SESSION_ID: 'SENTINEL', CLAUDECODE: '1', CLAUDE_PID: '424242' };
    const c = chat(home, { env: { ...shim.env, ...secret } });
    await waitFor(() => c.state() === 'live', 15000);
    const helper = (await ping(home)).pid;
    const q = await kabir.send('Udayan', 'Which login do you use?', { kind: 'question' });
    await waitFor(() => c.view().some(n => n.question_id === q.id), 15000);
    const seen = shim.seenEnv();
    for (const k of Object.keys(secret)) assert.equal(seen[k], undefined, k);
    const own = spawnSync('ps', ['-E', '-o', 'command=', '-p', String(helper)], { encoding: 'utf8' }).stdout;
    assert.ok(own.includes('TELEPATHY_HOME='), 'ps shows the helper’s environment here');
    assert.ok(!own.includes('SENTINEL'), 'nor in the helper’s own environment');
    await c.close();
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

    const n1 = await kabir.send('Udayan', 'Old takes this one');
    await waitFor(() => oldChat.view().some(n => n.id === n1.id) && newChat.view().some(n => n.id === n1.id));
    assert.equal((await oldChat.ask({ op: 'take', id: n1.id, how: 'read' })).ok, true);
    await waitFor(() => !newChat.view().some(n => n.id === n1.id));
    assert.equal((await newChat.ask({ op: 'take', id: n1.id, how: 'read' })).ok, false);
    const n2 = await kabir.send('Udayan', 'New takes this one');
    await waitFor(() => oldChat.view().some(n => n.id === n2.id) && newChat.view().some(n => n.id === n2.id));
    assert.equal((await newChat.ask({ op: 'take', id: n2.id, how: 'read' })).ok, true);
    await waitFor(() => !oldChat.view().some(n => n.id === n2.id));

    const a = listen(kabir);
    await waitFor(a.ready);
    const qs = [];
    for (let i = 1; i <= 3; i++) qs.push(await kabir.send('Udayan', `Question ${i}?`, { kind: 'question' }));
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
    // The laptop joins, and is in at once: the helper makes way, and the chats come back to one that's live.
    const dev = new Client(home);
    await dev.join(team.url, await owner.invite({ name: 'Dev' }));
    await waitFor(async () => (await ping(home))?.pid !== helper && (await ping(home))?.joined === true, 10000);
    await waitFor(() => two.every(c => c.state() === 'live'), 20000);
    // Cut off by the team: every chat says so.
    const { devices } = await owner.devices();
    await owner.removeDevice(devices.find(d => d.person === 'Dev').id);
    await waitFor(() => two.every(c => c.state() === 'cut-off'), 15000);
    for (const c of two) await c.close();
    await dev.close();
  });

  it('a laptop that joined a board older than 0.1.2 and waits for approval is still connecting, not cut off, until it’s in', async () => {
    const home = tmpHome();
    const two = [chat(home), chat(home)];
    await waitFor(() => two.every(c => c.state() === 'not-joined'), 10000);
    const helper = (await ping(home)).pid;
    // Its key arrives as such a join leaves it: on the team, waiting for its code to be approved.
    const elsewhere = tmpHome();
    const joining = new Client(elsewhere);
    await joining.join(team.url, await owner.invite({ name: 'Esha' }));
    await admin().mutation(anyApi.devtools.pend, { did: joining.identity.did, newPerson: true });
    await joining.close();
    fs.copyFileSync(path.join(elsewhere, 'identity.json'), path.join(home, 'identity.json'));
    await waitFor(async () => (await ping(home))?.pid !== helper && (await ping(home))?.joined === true, 10000);
    await waitFor(() => two.every(c => c.state() === 'connecting'), 10000);
    await sleep(2500);
    assert.ok(two.every(c => c.state() === 'connecting'), two.map(c => c.state()).join());
    await owner.approve(joining.identity.did);
    await waitFor(() => two.every(c => c.state() === 'live'), 20000);
    for (const c of two) await c.close();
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
    const root = spawnSync('ps', ['-U', 'root', '-o', 'pid='], { encoding: 'utf8' }).stdout.split('\n').map(Number).find(n => n > 1);
    assert.match((await ask(home, { op: 'hello', chat: root })).error, /isn’t yours/);
    assert.equal((await ask(home, { op: 'hello', chat: a.pid, req: 'h' })).ok, true);
    await a.close();
  });

  it('a helper that takes over keeps its socket: the one it replaced doesn’t remove it on its way out', async () => {
    const home = tmpHome();
    const start = () => spawn(process.execPath, ['--no-warnings', CLI, 'daemon'], { env: { ...process.env, TELEPATHY_HOME: home }, stdio: 'ignore' });
    const a = start();
    let b;
    try {
      await waitFor(async () => (await ping(home))?.pid === a.pid, 10000);
      fs.rmSync(path.join(home, 'daemon.lock')); // as when another helper takes over
      b = start();
      await waitFor(async () => (await ping(home))?.pid === b.pid, 10000);
      await waitFor(() => !alive(a.pid), 6000); // the first saw it lost its lock, and ended
      await sleep(5000);
      assert.equal((await ping(home))?.pid, b.pid, 'the new helper still answers on line.sock');
    } finally {
      a.kill('SIGKILL');
      b?.kill('SIGKILL');
    }
  });

  it('the relay finds the socket the installed command uses, even when the chat’s environment names no Telepathy folder', async () => {
    const custom = tmpHome();
    const bin = tmp('tp-lb-');
    fs.writeFileSync(
      path.join(bin, 'telepathy'),
      `#!/bin/sh\nTELEPATHY_HOME="\${TELEPATHY_HOME:-${custom}}"\nexport TELEPATHY_HOME\nexec "${process.execPath}" --no-warnings "${CLI}" "$@"\n`,
      { mode: 0o755 },
    );
    const env = { ...process.env, HOME: tmp('tp-hm-'), PATH: `${bin}:${process.env.PATH}` };
    delete env.TELEPATHY_HOME;
    const c = chat(custom, { cli: '', baseEnv: env });
    await waitFor(async () => (await ping(custom))?.pids?.includes(c.pid), 15000);
    assert.equal(c.relays().length, 1, 'its first relay reached the helper');
    assert.equal(path.basename(comm(c.relays()[0])), 'nc');
    await waitFor(() => c.state() === 'not-joined');
    await c.close();
  });

  it('a draft left half-sent by a helper that stopped can be sent; one being sent right now can’t be sent twice', async () => {
    const home = tmpHome();
    const sent = [];
    const backend = { me: 'Udayan', send: async (to, text, o) => (sent.push({ to, text, ...o }), { id: newId('m_') }) };
    const a = new Answerer({ home, backend });
    const draft = qid => a.save({ qid, from: 'p_kabir', from_name: 'Kabir', question: 'Q?', status: 'draft', answer: 'Monday.', files: [], at: Date.now() });
    const gone = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
    const q1 = newId('m_');
    draft(q1);
    fs.writeFileSync(path.join(home, 'answers', `${q1}.sending`), String(gone), { mode: 0o600 });
    assert.equal((await a.sendDraft(q1)).status, 'sent');
    assert.deepEqual([sent.length, sent[0].replyTo], [1, q1]);
    const q2 = newId('m_');
    draft(q2);
    fs.writeFileSync(path.join(home, 'answers', `${q2}.sending`), JSON.stringify({ pid: process.pid, started: startTime(process.pid) }), { mode: 0o600 });
    await assert.rejects(a.sendDraft(q2), { code: 'sending', message: /already being sent/ });
    assert.equal(sent.length, 1);
  });

  it('a draft left half-sent, whose helper’s number is another program’s by now: Don’t send and Send both work', async () => {
    const home = tmpHome();
    const sent = [];
    const backend = { me: 'Meera', send: async (to, text) => (sent.push(text), { id: newId('m_') }) };
    const a = new Answerer({ home, backend });
    // As an older helper left it (its number alone), and as this one does (with when it started).
    const left = [String(process.pid), JSON.stringify({ pid: process.pid, started: 'ps:Mon Jan  5 09:00:00 2026' })];
    for (const words of left)
      for (const press of ['dropDraft', 'sendDraft']) {
        const qid = newId('m_');
        a.save({ qid, from: 'p_kabir', from_name: 'Kabir', question: 'Q?', status: 'draft', answer: 'Monday.', files: [], at: Date.now() });
        fs.writeFileSync(path.join(home, 'answers', `${qid}.sending`), words, { mode: 0o600 });
        assert.equal((await a[press](qid)).status, press === 'dropDraft' ? 'dropped' : 'sent', `${press}, ${words}`);
      }
    assert.equal(sent.length, left.length);
  });

  it('Send again just after the answer has gone, while the first Send is finishing: still on its way, not "no draft"', async () => {
    const home = tmpHome();
    const sent = [];
    const a = new Answerer({ home, backend: { me: 'Meera', send: async (to, text) => (sent.push(text), { id: newId('m_') }) } });
    let say;
    a.whyNot = () => new Promise(r => (say = r)); // the board is slow to say whether this yes counts
    const qid = newId('m_');
    a.save({ qid, from: 'p_kabir', from_name: 'Kabir', question: 'Q?', status: 'draft', answer: 'Monday.', files: [], at: Date.now() });
    const first = a.sendDraft(qid);
    await waitFor(() => a.record(qid).status === 'sent');
    await assert.rejects(a.sendDraft(qid), { code: 'sending' });
    say(null);
    assert.equal((await first).status, 'sent');
    await assert.rejects(a.sendDraft(qid), /No draft waiting/);
    assert.equal(sent.length, 1);
    assert.deepEqual(fs.readdirSync(path.join(home, 'answers')).filter(f => f.includes('.sending')), [], 'nothing is left behind');
  });

  it('a chat’s command on its way (a reply being sent) keeps the helper busy until it’s done', async () => {
    const home = tmpHome();
    let release;
    const gate = new Promise(r => (release = r));
    const backend = {
      joined: true,
      me: 'Udayan',
      connect: () => () => {},
      people: async () => ({ people: [{ id: 'p_kabir', name: 'Kabir' }], devices: [] }),
      send: async () => (await gate, { id: newId('m_') }),
    };
    const hub = new LineHub({ home, backend, answerer: new Answerer({ home, backend }) }).start();
    const events = [];
    const c = hub.attach({ session: 'chat-t', pid: process.pid, emit: e => events.push(e) });
    const id = newId('m_');
    hub.inbox.add({ id, from: 'p_kabir', from_name: 'Kabir', kind: 'note', text: 'hi', reply_to: null, sent_at: Date.now(), verified: true });
    assert.equal(hub.busy, false);
    const replying = c.onLine(JSON.stringify({ req: 1, op: 'reply', id, text: 'Hello' }));
    await sleep(50);
    assert.equal(hub.busy, true, 'busy while the reply is on its way');
    release();
    await replying;
    assert.equal(hub.busy, false);
    assert.ok(events.some(e => e.type === 'result' && e.req === 1 && e.ok === true));
    await hub.close();
  });

  it('a slow board: Send or Reply pressed again while the first is on its way says so, and it goes once', async () => {
    const home = tmpHome();
    const sent = [];
    let release;
    const gate = new Promise(r => (release = r));
    const backend = {
      joined: true,
      me: 'Meera',
      connect: () => () => {},
      people: async () => ({ people: [{ id: 'p_kabir', name: 'Kabir' }], devices: [] }),
      send: async (to, text) => (sent.push(text), await gate, { id: newId('m_') }),
    };
    const answerer = new Answerer({ home, backend });
    const hub = new LineHub({ home, backend, answerer }).start();
    const events = [];
    const c = hub.attach({ session: 'chat-s', pid: process.pid, emit: e => events.push(e) });
    let req = 0;
    const press = async cmd => {
      const mine = ++req;
      await c.onLine(JSON.stringify({ req: mine, ...cmd }));
      return events.find(e => e.type === 'result' && e.req === mine);
    };
    const note = newId('m_');
    const qid = newId('m_');
    const card = { from: 'p_kabir', from_name: 'Kabir', reply_to: null, sent_at: Date.now(), verified: true };
    hub.inbox.add({ ...card, id: note, kind: 'note', text: 'hi' });
    answerer.save({ qid, from: 'p_kabir', from_name: 'Kabir', question: 'Q?', status: 'draft', answer: 'Monday.', files: [], at: Date.now() });
    hub.inbox.add({ ...card, id: `a_${qid}`, kind: 'draft', text: 'Monday.', question_id: qid });
    const firsts = [];
    for (const cmd of [{ op: 'reply', id: note, text: 'Hello' }, { op: 'send-draft', id: `a_${qid}` }]) {
      const before = sent.length;
      const first = press(cmd);
      await waitFor(() => sent.length === before + 1);
      const again = await Promise.race([press(cmd), waitFor(() => sent.length > before + 1, 5000).then(() => assert.fail(`${cmd.op} went twice`))]);
      assert.deepEqual([again.ok, again.code], [false, 'sending'], cmd.op);
      assert.equal(sent.length, before + 1, `${cmd.op}: once, not twice`);
      firsts.push(first);
    }
    const drop = await press({ op: 'drop-draft', id: `a_${qid}` });
    assert.deepEqual([drop.ok, drop.code], [false, 'sending'], 'Don’t send can’t promise that any more');
    assert.equal((await press({ op: 'later', id: note })).ok, true);
    release();
    for (const first of firsts) assert.equal((await first).ok, true);
    assert.equal(sent.length, 2);
    assert.ok(hub.inbox.isDone(note) && hub.inbox.isDone(`a_${qid}`), 'both cards are gone, the one put off meanwhile too');
    await hub.close();
  });

  it('a reply the board refused can be sent again', async () => {
    const home = tmpHome();
    let tries = 0;
    const backend = {
      joined: true,
      me: 'Meera',
      connect: () => () => {},
      people: async () => ({ people: [], devices: [] }),
      send: async () => {
        if (++tries === 1) throw new Error('Too many messages this hour');
        return { id: newId('m_') };
      },
    };
    const hub = new LineHub({ home, backend, answerer: new Answerer({ home, backend }) }).start();
    const events = [];
    const c = hub.attach({ session: 'chat-r', pid: process.pid, emit: e => events.push(e) });
    const id = newId('m_');
    hub.inbox.add({ id, from: 'p_kabir', from_name: 'Kabir', kind: 'note', text: 'hi', reply_to: null, sent_at: Date.now(), verified: true });
    for (const req of [1, 2]) await c.onLine(JSON.stringify({ req, op: 'reply', id, text: 'Hello' }));
    assert.deepEqual(events.filter(e => e.type === 'result').map(e => [e.ok, e.error]), [[false, 'Too many messages this hour'], [true, undefined]]);
    await hub.close();
  });

  it('the lock is held only by the helper that made it: not by a dead one, nor by another program with its number', async () => {
    const home = tmpHome();
    const lock = path.join(home, 'daemon.lock');
    // A program that isn't a helper but looks like one on its command line, holding a lock's number.
    const lookalike = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', '/x/telepathy/src/cli.js', 'daemon']);
    const realHome = tmpHome();
    const real = spawn(process.execPath, ['--no-warnings', CLI, 'daemon'], { env: { ...process.env, TELEPATHY_HOME: realHome }, stdio: 'ignore' });
    try {
      await waitFor(() => !!startTime(lookalike.pid));
      const stale = { pid: lookalike.pid, at: Date.now() - 60_000, nonce: 'old', started: 'ps:Mon Dec 21 03:00:00 2026' };
      fs.writeFileSync(lock, JSON.stringify(stale), { mode: 0o600 });
      assert.ok(await takeLock(home), 'its number now belongs to another program');
      fs.writeFileSync(lock, JSON.stringify({ pid: 999_999, at: 0, nonce: 'dead', started: 'x' }), { mode: 0o600 });
      assert.ok(await takeLock(home), 'a dead helper doesn’t hold it');
      // Where the start time can't be told, the helper is asked on the socket: no answer and an old lock is stale.
      fs.writeFileSync(lock, JSON.stringify(stale), { mode: 0o600 });
      assert.ok(await takeLock(home, { startTimeOf: () => null }), 'nobody answers for it');
      // A helper that runs holds it, by its start time, or by answering on its socket when that can't be told.
      await waitFor(async () => !!(await ping(realHome)), 10000);
      assert.equal(await takeLock(realHome), null, 'a running helper holds its lock');
      assert.equal(await takeLock(realHome, { startTimeOf: () => null }), null, 'and answers for it on its socket');
      assert.equal((await ping(realHome)).pid, real.pid);
    } finally {
      lookalike.kill();
      real.kill('SIGKILL');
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
