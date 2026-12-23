// The runner in the laptop's helper (src/runner.js), with a stand-in for the board and a small program in Claude's place,
// but the real guard. What the board itself decides is in runs-board.test.js; a whole run on two laptops and a real board
// is test/live-runs.mjs.
import './no-keychain.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { after, describe, it } from 'node:test';
import { runDaemon } from '../src/daemon.js';
import { RUN_HELD, RUN_HELD_UNKNOWN } from '../src/account-email.js';
import { Inbox } from '../src/inbox.js';
import { LineHub } from '../src/line.js';
import { Runner, WHY_NOT, readConfig, runRecords, writeConfig } from '../src/runner.js';
import { turnedOn } from './touch-id-standin.mjs';
import { holderAlive, isRunning, startTime } from '../src/proc.js';
import { ask } from '../src/relay.js';
import { Updates } from '../src/update.js';
import { OFFICIAL } from './release-source.js';

const hex = n => randomBytes(n).toString('hex');
const made = [];
const runners = [];
const tmp = name => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `tp-runner-${name}-`));
  made.push(d);
  return d;
};
after(async () => {
  for (const r of runners) await r.close().catch(() => {});
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
const until = async (ok, ms = 15_000, what = 'it') => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`waited ${ms} ms for ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
};

/** A program in Claude's place: says it started, does `body`, and answers with `answer` (null: it never does). */
const standIn = (body, answer) => `
  const say = o => process.stdout.write(JSON.stringify(o) + '\\n');
  say({ type: 'system', subtype: 'init', permissionMode: 'dontAsk', apiKeySource: 'none', plugins: [] });
  ${body}
  ${answer === null ? 'setInterval(() => {}, 1000);' : `say({ type: 'result', subtype: 'success', is_error: false, result: ${JSON.stringify(answer)} });`}
`;

/** A laptop: its folder, a stand-in board that says yes to `lease_ms`, and a runner. */
function laptop({ script = standIn('', 'Found it.\nRESULT: done'), lease = 20_000, board = {}, on = true, tools = [], login = true, ...options } = {}) {
  const home = tmp('home');
  if (on) turnedOn(home, { path: process.env.PATH, tools });
  if (login) fs.writeFileSync(path.join(home, 'answerer-login'), 'not-a-real-login', { mode: 0o600 });
  const told = { start: [], renew: 0, ended: [], giveBack: [], sent: [] };
  const cards = [];
  const started = [];
  const given = []; // the connected tools each run was made with
  const activation = 'cr_' + hex(12);
  const backend = {
    me: 'Kabir',
    verify: async () => ({ ok: true, newDevice: false }),
    send: async (to, text, opts) => (told.sent.push({ to, text, ...opts }), { id: 'm_' + hex(12) }),
    runs: {
      start: async (id, rid) => (told.start.push({ id, rid }), { ok: true, lease_ms: lease, run_ms: 60_000, activation }),
      renew: async () => (told.renew++, { ok: true, lease_ms: lease }),
      ended: async (rid, how) => (told.ended.push({ rid, ...how }), { ok: true }),
      giveBack: async rid => (told.giveBack.push(rid), { ok: true }),
      ...board,
    },
  };
  const r = new Runner({
    home,
    backend,
    onCard: (m, note, tried) => cards.push({ id: m.id, note, ...(tried ? { tried } : {}) }),
    onStart: id => started.push(id),
    renewMs: 300,
    tickMs: 100,
    prepare: async o => {
      given.push(o.tools);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telepathy-run-'));
      made.push(dir);
      return {
        dir,
        servers: o.tools,
        spec: { command: [process.execPath], args: ['-e', typeof script === 'function' ? script(dir) : script], env: { PATH: process.env.PATH }, cwd: dir, prompt: '' },
        cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
      };
    },
    ...options,
  }).start();
  runners.push(r);
  const task = (more = {}) => ({ id: 'm_' + hex(12), kind: 'task', from: 'p_' + hex(12), from_name: 'Riya', from_device: 'd_1', to: 'p_me', text: 'find out why', sent_at: Date.now(), verified: true, ...more });
  const red = (state = {}) => r.setSwitch({ on: true, version: 1, activation, changed_at: 1, ...state });
  return { home, r, told, cards, started, given, task, red, activation, backend, record: id => runRecords(home).find(x => x.mid === id) };
}

describe('when a task runs by itself, and when it’s a card', () => {
  it('Code Red on, laptop turned on: it runs with no chat, what it found goes back as the task’s result, and no card is left', async () => {
    const b = laptop();
    b.red();
    const t = b.task();
    assert.deepEqual(b.r.offer(t), { kept: true });
    await until(() => b.record(t.id)?.state === 'done');
    await until(() => !b.r.working);
    const [sent] = b.told.sent;
    assert.deepEqual([sent.to, sent.kind, sent.replyTo, sent.ends, sent.session], [t.from, 'result', t.id, 'done', b.told.start[0].rid]);
    assert.match(sent.text, /Found it\./);
    assert.doesNotMatch(sent.text, /RESULT:/);
    assert.deepEqual([b.cards, b.r.queued(), b.told.ended], [[], [], []]);
    assert.doesNotMatch(fs.readFileSync(path.join(b.home, 'runs', `${sent.session}.json`), 'utf8'), /find out why|Found it/, 'the record holds no words');
  });

  it('the board is never asked when the laptop isn’t turned on, Code Red is off, the laptop is paused, the proof is bad or the sender’s laptop is new', async () => {
    const cases = [
      [{ on: false }, {}, {}, undefined],
      [{}, { on: false }, {}, undefined],
      [{}, {}, { verified: false }, WHY_NOT.unverified],
      [{}, {}, { new_device: true }, WHY_NOT['new-laptop']],
    ];
    for (const [how, red, task, note] of cases) {
      const b = laptop(how);
      b.red(red);
      assert.deepEqual(b.r.offer(b.task(task)), { kept: false, note });
      assert.equal(b.told.start.length, 0);
    }
    const b = laptop();
    writeConfig(b.home, { paused: true });
    b.red();
    assert.deepEqual(b.r.offer(b.task()), { kept: false, note: WHY_NOT.paused });
  });

  it('a task that comes before the first word on Code Red waits for it: off, and it’s a card; on, and it runs', async () => {
    const off = laptop();
    const t = off.task();
    assert.deepEqual(off.r.offer(t), { kept: true });
    assert.equal(off.told.start.length, 0);
    off.red({ on: false });
    await until(() => off.cards.length === 1);
    assert.deepEqual([off.cards, off.told.start], [[{ id: t.id, note: undefined }], []]);
    const on = laptop();
    const u = on.task();
    on.r.offer(u);
    on.red();
    await until(() => on.record(u.id)?.state === 'done');
  });

  it('every no from the board is a card that says why, except when someone else has the task', async () => {
    for (const why of ['before-code-red', 'too-old', 'sender', 'not-agreed']) {
      const b = laptop({ board: { start: async () => ({ ok: false, why }) } });
      b.red();
      b.r.offer(b.task());
      await until(() => b.cards.length === 1);
      assert.equal(b.cards[0].note, WHY_NOT[why]);
      assert.deepEqual([b.r.queued(), runRecords(b.home)], [[], []]);
    }
    const b = laptop({ board: { start: async () => ({ ok: false, why: 'other-laptop' }) } });
    b.red();
    b.r.offer(b.task());
    await until(() => !b.r.queued().length);
    assert.deepEqual(b.cards, []);
  });

  it('a board from before runs says so on the card, and isn’t asked again', async () => {
    let asked = 0;
    const b = laptop({ board: { start: async () => (asked++, Promise.reject(new Error('Could not find public function for runs:start'))) } });
    b.red();
    b.r.offer(b.task());
    await until(() => b.cards.length === 1);
    assert.equal(b.cards[0].note, WHY_NOT['old-board']);
    assert.deepEqual([b.r.offer(b.task()), asked], [{ kept: false, note: WHY_NOT['old-board'] }, 1]);
    b.r.oldBoard = Date.now() - 1; // an hour on: its owner may have updated it
    assert.equal(b.r.offer(b.task()).kept, true);
    await until(() => asked === 2);
  });

  it('an online board hides why it couldn’t (it may be from before runs): the card says so, and the next task is asked again', async () => {
    let asked = 0;
    const b = laptop({ board: { start: async () => (asked++, Promise.reject(new Error('[CONVEX M(runs:start)] [Request ID: 1a2b] Server Error\n  Called by client'))) } });
    b.red();
    b.r.offer(b.task());
    await until(() => b.cards.length === 1);
    b.r.offer(b.task());
    await until(() => b.cards.length === 2);
    assert.deepEqual([b.cards.map(c => c.note), asked, b.started], [[WHY_NOT['board-error'], WHY_NOT['board-error']], 2, []]);
  });

  it('paused, or turned off, while the board was answering: nothing starts, and the task goes back', async () => {
    for (const [change, note] of [[{ paused: true }, WHY_NOT.paused], [{ on: false }, undefined]]) {
      let answer;
      const b = laptop({ board: { start: () => new Promise(r => (answer = r)) } });
      b.red();
      b.r.offer(b.task());
      await until(() => answer);
      writeConfig(b.home, change);
      answer({ ok: true, lease_ms: 20_000, run_ms: 60_000, activation: b.activation });
      await until(() => b.cards.length === 1);
      assert.deepEqual([b.cards[0].note, b.told.giveBack.length, b.started, b.r.working], [note, 1, [], false]);
    }
  });

  it('a run gets the connected tools its person named, and one that starts with any other is ended', async () => {
    const script = standIn('', 'Read the mail.\nRESULT: done').replace('plugins: []', "plugins: [], tools: ['Bash', 'mcp__browse__execute'], mcp_servers: [{ name: 'browse', status: 'connected' }]");
    const unnamed = laptop({ script });
    const named = laptop({ script, tools: ['browse'] });
    const tasks = [unnamed, named].map(b => {
      b.red();
      const t = b.task();
      b.r.offer(t);
      return t;
    });
    await until(() => named.record(tasks[1].id)?.state === 'done');
    await until(() => unnamed.cards.length === 1);
    assert.deepEqual([unnamed.given, named.given], [[[]], [['browse']]]);
    assert.deepEqual([unnamed.told.sent.length, named.told.sent.length, unnamed.record(tasks[0].id).state], [0, 1, 'stopped']);
  });

  it('Claude can’t be started, or its login has stopped working: the task goes back as if never taken, and the card says what to do', async () => {
    const says = words => ({ script: standIn(`say({ type: 'result', subtype: 'success', is_error: true, result: '${words}' });`, null).replace('setInterval(() => {}, 1000);', '') });
    const cases = [
      [{ prepare: async () => ({ dir: tmp('run'), spec: { command: ['/nowhere/claude'], args: [], env: {}, prompt: '' }, cleanup() {} }) }, 'cannot-start'],
      [says('Not logged in · Please run /login'), 'login-ended'],
      [says('Failed to authenticate. API Error: 401 OAuth access token is invalid.'), 'login-ended'], // Anthropic's own reply to a login that isn't one
    ];
    for (const [how, why] of cases) {
      const b = laptop(how);
      b.red();
      const t = b.task();
      b.r.offer(t);
      await until(() => b.cards.length === 1);
      await until(() => !b.r.working);
      assert.equal(b.cards[0].note, WHY_NOT[why]);
      assert.deepEqual([b.told.giveBack.length, b.told.ended, b.told.sent], [1, [], []]);
      assert.deepEqual([b.record(t.id).state, b.record(t.id).why], ['not-started', why]);
    }
  });

  it('two at once: the third has a card that says it waits its turn, and starts by itself when one ends', async () => {
    const b = laptop({ script: standIn('', null) });
    b.red();
    const [x, y, z] = [b.task(), b.task(), b.task()];
    for (const t of [x, y, z]) b.r.offer(t);
    await until(() => b.r.runs.size === 2 && b.cards.length === 1);
    assert.deepEqual(b.cards, [{ id: z.id, note: WHY_NOT.busy }]);
    await b.r.stopRuns(b.record(x.id).rid);
    await until(() => b.record(z.id)?.state === 'running');
    assert.equal(b.started.at(-1), z.id);
  });

  it('one that waits its turn and is dealt with meanwhile is off the queue, and no card of it comes back', async () => {
    const b = laptop({ script: standIn('', null) });
    b.red();
    const [x, y, z] = [b.task(), b.task(), b.task()];
    for (const t of [x, y, z]) b.r.offer(t);
    await until(() => b.cards.length === 1);
    b.r.taskChanged({ id: x.id, state: 'running', how: 'laptop', here: true }); // its own run, told by the board: nothing new
    assert.equal(b.r.queued().length, 3);
    b.r.taskChanged({ id: z.id, state: 'done', how: 'reply', here: true });
    b.red({ on: false });
    await until(() => !b.r.working);
    assert.deepEqual(b.cards.filter(c => c.id === z.id), [{ id: z.id, note: WHY_NOT.busy }]);
  });

  it('ten starts an hour, counted from what’s on disk, so a restart doesn’t begin again at zero', async () => {
    const b = laptop();
    for (let i = 0; i < 10; i++) {
      const rid = 'r_' + hex(12);
      fs.writeFileSync(path.join(b.home, 'runs', `${rid}.json`), JSON.stringify({ rid, mid: 'm_' + hex(12), state: 'done', told: true, started_at: Date.now() - i * 60_000 }));
    }
    b.red();
    b.r.offer(b.task());
    await until(() => b.cards.length === 1);
    assert.deepEqual([b.cards[0].note, b.told.start.length, b.r.status().why_not.code], [WHY_NOT.limit, 0, 'limit']);
  });
});

describe('a run ends when it must', () => {
  // A program that leaves another one running on its own, and writes down its number.
  const leaves = dir => standIn(`const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' }); c.unref(); require('fs').writeFileSync(${JSON.stringify(dir)} + '/pid', String(c.pid));`, null);
  const running = async b => {
    b.red();
    const t = b.task();
    b.r.offer(t);
    await until(() => b.r.runs.size === 1);
    const run = [...b.r.runs.values()][0];
    let pid;
    await until(() => (pid = Number(fs.existsSync(path.join(run.made.dir, 'pid')) && fs.readFileSync(path.join(run.made.dir, 'pid'), 'utf8'))));
    return { t, run, pid, rid: run.rec.rid };
  };

  it('Code Red off: it and what it started are gone within 10 s, nothing is sent, the board hears “stopped” and the task is a card again', async () => {
    const b = laptop({ script: leaves });
    const { t, pid, rid } = await running(b);
    const at = Date.now();
    b.red({ on: false });
    await until(() => !isRunning(pid), 10_000, 'what it started to be gone');
    assert.ok(Date.now() - at < 10_000);
    await until(() => !b.r.working);
    assert.deepEqual([b.told.ended, b.told.sent], [[{ rid, gone: true, why: 'code-red-off' }], []]);
    assert.equal(b.record(t.id).state, 'stopped');
    assert.match(b.cards[0].note, /Code Red went off/);
  });

  it('Code Red off and on again: the run from before ends all the same', async () => {
    const b = laptop({ script: leaves });
    const { rid } = await running(b);
    b.red({ activation: 'cr_' + hex(12), changed_at: 2 });
    await until(() => !b.r.working);
    assert.deepEqual(b.told.ended, [{ rid, gone: true, why: 'code-red-off' }]);
  });

  it('the board silent: the lease runs out and it ends by itself; the board says no: it ends at once', async () => {
    const silent = laptop({ script: leaves, lease: 2500, board: { renew: () => new Promise(() => {}) } });
    const a = await running(silent);
    await until(() => !isRunning(a.pid), 12_500);
    await until(() => !silent.r.working);
    assert.deepEqual(silent.told.ended, [{ rid: a.rid, gone: true, why: 'lease' }]);
    const no = laptop({ script: leaves, board: { renew: async () => ({ ok: false, why: 'cancelled' }) } });
    await running(no).catch(() => {});
    await until(() => !no.r.working);
    assert.equal(no.told.ended[0].why, 'cancelled');
    assert.deepEqual(no.cards, [], 'called off by its sender: nothing left to show');
  });

  it('the guard killed: the helper ends what it was watching', async () => {
    const b = laptop({ script: leaves });
    const { run, pid } = await running(b);
    process.kill(run.child.pid, 'SIGKILL');
    await until(() => !isRunning(pid), 10_000);
    await until(() => !b.r.working);
    assert.equal(b.told.sent.length, 0);
    assert.equal(b.told.ended.length, 1);
  });

  it('the person stops it, or turns the laptop off, also when the command couldn’t reach the helper', async () => {
    const b = laptop({ script: leaves });
    const { rid } = await running(b);
    assert.deepEqual(await b.r.stopRuns(rid), { stopped: [rid], not_sure: [] });
    const c = laptop({ script: leaves });
    const { pid } = await running(c);
    writeConfig(c.home, { on: false });
    await until(() => !isRunning(pid), 10_000);
    assert.equal(readConfig(c.home).on, false);
  });

  it('a helper that comes back after a crash says the old run is not sure, never done, and leaves nothing of it', async () => {
    const b = laptop({ script: leaves });
    const { t, run, pid, rid } = await running(b);
    // The helper dies: its end of the guard's input closes, and nobody is left to say how it ended.
    clearInterval(b.r.timer);
    clearInterval(run.renewing);
    run.child.removeAllListeners('close');
    b.r.quiet = true;
    run.child.stdin.end();
    b.r.runs.clear();
    const cards = [];
    const next = new Runner({ home: b.home, backend: b.backend, onCard: (m, note) => cards.push({ id: m.id, note }), tickMs: 100 }).start();
    runners.push(next);
    assert.equal(next.working, true, 'busy while it settles what was left');
    await until(() => !next.working && b.told.ended.length);
    assert.equal(isRunning(pid), false);
    assert.deepEqual(b.told.ended, [{ rid, gone: false, why: 'helper-stopped' }]);
    assert.equal(b.record(t.id).state, 'unknown');
    assert.match(cards[0].note, /isn’t sure how it ended/);
  });

  it('the helper before this one still finishing its run: this one leaves it alone, and believes what it said', async () => {
    const b = laptop({ on: true });
    const old = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      const rid = 'r_' + hex(12);
      const file = path.join(b.home, 'runs', `${rid}.json`);
      const rec = { rid, mid: 'm_' + hex(12), state: 'running', told: false, started_at: Date.now(), helper: { pid: old.pid, started: startTime(old.pid) } };
      fs.writeFileSync(file, JSON.stringify(rec));
      const next = new Runner({ home: b.home, backend: b.backend, tickMs: 100 }).start();
      runners.push(next);
      await new Promise(r => setTimeout(r, 1500));
      assert.equal(next.working, true);
      assert.equal(JSON.parse(fs.readFileSync(file)).state, 'running');
      fs.writeFileSync(file, JSON.stringify({ ...rec, state: 'done', told: true, ended_at: Date.now() }));
      await until(() => !next.working);
      assert.deepEqual([JSON.parse(fs.readFileSync(file)).state, b.told.ended], ['done', []]);
    } finally {
      old.kill();
    }
  });

  it('one leftover run with a folder that can’t be removed: every other is settled all the same', async () => {
    const b = laptop();
    const dir = tmp('stuck');
    const stuck = fs.mkdtempSync(path.join(dir, 'telepathy-run-'));
    fs.mkdirSync(path.join(stuck, 'x'));
    fs.chmodSync(dir, 0o500); // the folder it's in can't be written, so it can't go
    try {
      const rids = [0, 1].map(i => {
        const rid = 'r_' + hex(12);
        fs.writeFileSync(path.join(b.home, 'runs', `${rid}.json`), JSON.stringify({ rid, mid: 'm_' + hex(12), state: 'running', told: false, started_at: Date.now() + i, dir: stuck }));
        return rid;
      });
      const next = new Runner({ home: b.home, backend: b.backend, tickMs: 100 }).start();
      runners.push(next);
      await until(() => !next.working && b.told.ended.length === 2);
      assert.deepEqual(rids.map(rid => runRecords(b.home).find(r => r.rid === rid).state), ['unknown', 'unknown']);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });

  it('a leftover run whose guard still lets Claude renew the person’s login: the guard is given the time for it', async () => {
    const b = laptop();
    const userHome = tmp('user');
    const lock = path.join(userHome, '.claude', '.oauth_refresh.lock');
    fs.mkdirSync(lock, { recursive: true });
    const [rid, dir] = ['r_' + hex(12), fs.mkdtempSync(path.join(tmp('left'), 'telepathy-run-'))];
    const endFile = path.join(b.home, 'runs', `${rid}.end.json`);
    // The guard ends Claude once the lock is free, and says so. Neither of the two may be ended by anyone else before that.
    const its = code => {
      const child = spawn(process.execPath, ['-e', `const fs = require('node:fs'); const lock = ${JSON.stringify(lock)}; ${code}`], { detached: true, stdio: 'ignore' });
      const ended = new Promise(r => child.on('exit', (status, signal) => r({ status, signal, locked: fs.existsSync(lock) })));
      return { pid: child.pid, started: startTime(child.pid), ended };
    };
    const claude = its('setInterval(() => {}, 1000)');
    const guard = its(`setInterval(() => { if (fs.existsSync(lock)) return; try { process.kill(${claude.pid}, 'SIGTERM'); } catch {} setTimeout(() => { fs.writeFileSync(${JSON.stringify(endFile)}, '{"gone":true}'); process.exit(7); }, 300); }, 50)`);
    fs.writeFileSync(`${lock}.owner`, JSON.stringify({ pid: claude.pid }));
    const at = ({ pid, started }) => ({ pid, started });
    fs.writeFileSync(path.join(b.home, 'runs', `${rid}.json`), JSON.stringify({ rid, mid: 'm_' + hex(12), state: 'running', told: false, started_at: Date.now(), dir, claude: at(claude), guard: at(guard) }));
    const next = new Runner({ home: b.home, backend: b.backend, userHome, tickMs: 100, endMs: 1000 }).start();
    runners.push(next);
    setTimeout(() => fs.rmdirSync(lock), 4000);
    assert.deepEqual(await claude.ended, { status: null, signal: 'SIGTERM', locked: false });
    assert.deepEqual(await guard.ended, { status: 7, signal: null, locked: false });
    await until(() => !next.working && b.told.ended.length === 1);
    assert.equal(fs.existsSync(dir), false);
  });

  it('the helper asked to stop ends its runs first, and says how', async () => {
    const b = laptop({ script: leaves });
    const { pid, rid } = await running(b);
    await b.r.close();
    assert.equal(isRunning(pid), false);
    assert.deepEqual(b.told.ended, [{ rid, gone: true, why: 'helper-stopped' }]);
  });
});

describe('what goes back', () => {
  it('two result lines, or none, count as no result: it didn’t finish, and the task is a card again', async () => {
    for (const answer of ['RESULT: done\nmore\nRESULT: done', 'All fine.']) {
      const b = laptop({ script: standIn('', answer) });
      b.red();
      const t = b.task();
      b.r.offer(t);
      await until(() => b.told.sent.length && !b.r.working);
      assert.equal(b.told.sent[0].ends, 'failed');
      assert.equal(b.cards[0].id, t.id);
    }
  });

  it('a key in the answer never leaves the laptop; if the board still sees one, only how it ended goes', async () => {
    const key = 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP';
    const b = laptop({ script: standIn('', `The key is ${key}.\nRESULT: done`) });
    b.red();
    b.r.offer(b.task());
    await until(() => b.told.sent.length);
    assert.doesNotMatch(JSON.stringify(b.told.sent), new RegExp(key));
    const c = laptop();
    let first = true;
    c.backend.send = async (to, text) => {
      c.told.sent.push(text);
      if (first) throw ((first = false), Object.assign(new Error('secret'), { code: 'secret' }));
      return { id: 'm_x' };
    };
    c.red();
    c.r.offer(c.task());
    await until(() => c.told.sent.length === 2);
    assert.doesNotMatch(c.told.sent[1], /Found it/);
  });

  it('the board refusing the result after an off: it was stopped, not done', async () => {
    const b = laptop();
    b.backend.send = async () => {
      throw Object.assign(new Error('stopped'), { code: 'stopped' });
    };
    b.red();
    const t = b.task();
    b.r.offer(t);
    await until(() => b.told.ended.length);
    assert.deepEqual([b.told.ended[0].gone, b.record(t.id).state], [true, 'stopped']);
  });

  it('the board refusing the result because its person or the team turned tasks off since: the card says which', async () => {
    for (const [why, words] of [['not-agreed', /you turned tasks that run by themselves off/], ['team-off', /your team turned tasks that run by themselves off/]]) {
      const b = laptop();
      b.backend.send = async () => Promise.reject(Object.assign(new Error('stopped'), { code: 'stopped', why }));
      b.red();
      const t = b.task();
      b.r.offer(t);
      await until(() => b.record(t.id)?.ended_at && b.cards.length);
      assert.deepEqual([b.record(t.id).state, b.record(t.id).why], ['stopped', why]);
      assert.match(b.cards[0].note, words);
    }
  });

  it('a refusal that isn’t an off doesn’t say Code Red went off; one after the sender called it off leaves no card', async () => {
    const refusing = async e => {
      const b = laptop();
      b.backend.send = async () => Promise.reject(Object.assign(new Error('no'), e));
      b.red();
      const t = b.task();
      b.r.offer(t);
      await until(() => b.told.ended.length && !b.r.working);
      return [b.record(t.id).why, b.cards.map(c => c.note)];
    };
    const [why, [note]] = await refusing({ code: 'rules' });
    assert.equal(why, 'not-sent');
    assert.match(note, /couldn’t be sent/);
    assert.deepEqual(await refusing({ code: 'ended', state: 'cancelled' }), ['cancelled', []]);
  });

  it('what it found goes back even when its folder can’t be removed', async () => {
    const b = laptop({
      prepare: async () => ({ dir: tmp('run'), spec: { command: [process.execPath], args: ['-e', standIn('', 'Found it.\nRESULT: done')], env: { PATH: process.env.PATH }, prompt: '' }, cleanup: () => { throw Object.assign(new Error('no'), { code: 'EACCES' }); } }),
    });
    b.red();
    const t = b.task();
    b.r.offer(t);
    await until(() => !b.r.working && b.record(t.id));
    assert.deepEqual([b.told.sent.length, b.record(t.id).state], [1, 'done']);
  });

  it('an end the board couldn’t be told is told later', async () => {
    let away = true;
    const b = laptop({ script: standIn('', null), board: { ended: async (rid, how) => (away ? Promise.reject(new Error('no network')) : (b.told.ended.push({ rid, ...how }), { ok: true })) } });
    b.red();
    b.r.offer(b.task());
    await until(() => b.r.runs.size === 1);
    await b.r.stopRuns();
    assert.equal(runRecords(b.home)[0].told, false);
    assert.match(b.cards[0].note, /Its sender hears once your laptop reaches/);
    away = false;
    await b.r.tellEnds();
    assert.deepEqual([b.told.ended.length, runRecords(b.home)[0].told], [1, true]);
  });
});

describe('its cards, in the laptop’s helper', () => {
  const ME = 'p_' + 'a'.repeat(24);
  const hub = home => {
    let on;
    const backend = { joined: true, meId: ME, me: 'Kabir', people: async () => ({ people: [] }), connect: (_onMessage, more) => ((on = more), () => {}), verify: async () => ({ ok: true }), runs: {} };
    const h = new LineHub({ home, backend }).start();
    runners.push({ close: () => h.close() });
    return { h, on: () => on, card: id => new Inbox(path.join(home, 'inbox'), { session: 'look' }).view().find(n => n.id === id) };
  };
  const task = () => ({ id: 'm_' + hex(12), kind: 'task', from: 'p_' + hex(12), from_name: 'Riya', to: ME, text: 'x', sent_at: Date.now(), verified: true });

  it('one it couldn’t finish stays a card when the board’s own news of that end comes; one the person ended goes', async () => {
    const { h, card } = hub(tmp('home'));
    for (const state of ['failed', 'blocked', 'unknown']) {
      const t = task();
      h.runner.onCard(t, 'Your laptop tried this.', true);
      await h.onTask({ id: t.id, from: t.from, to: ME, state, how: 'laptop', here: true, at: Date.now() });
      assert.equal(card(t.id)?.run_note, 'Your laptop tried this.', state);
      await h.onTask({ id: t.id, from: t.from, to: ME, state: 'done', how: 'reply', here: true, at: Date.now() });
      assert.equal(card(t.id), undefined);
    }
  });

  it('a card the person dealt with while the task waited its turn stays away, unless this laptop has tried it since', () => {
    const { h, card } = hub(tmp('home'));
    const t = task();
    h.runner.onCard(t, WHY_NOT.busy, false);
    assert.equal(card(t.id).run_note, WHY_NOT.busy);
    h.runner.onCard(t, WHY_NOT.limit, false);
    assert.equal(card(t.id).run_note, WHY_NOT.limit, 'the newest reason');
    h.inbox.close(t.id, 'dismissed');
    h.runner.onCard(t, undefined, false);
    assert.equal(card(t.id), undefined);
    h.runner.onCard(t, 'Your laptop tried this.', true);
    assert.equal(card(t.id).run_note, 'Your laptop tried this.');
  });

  it('an update waits for a run: from asking the board until its result has gone back', async () => {
    const home = tmp('home');
    turnedOn(home, { path: process.env.PATH });
    fs.writeFileSync(path.join(home, 'answerer-login'), 'not-a-real-login', { mode: 0o600 });
    const put = (dir, v, extra) => {
      const at = path.join(home, dir, 'node_modules', '@udayanwalvekar', 'telepathy');
      fs.mkdirSync(at, { recursive: true });
      fs.writeFileSync(path.join(at, 'package.json'), JSON.stringify({ version: v }));
      fs.writeFileSync(path.join(home, dir, 'telepathy-source.json'), JSON.stringify({ spec: OFFICIAL, version: v, ...extra }));
    };
    put('app', '0.1.3');
    const version = () => JSON.parse(fs.readFileSync(path.join(home, 'app', 'node_modules', '@udayanwalvekar', 'telepathy', 'package.json'))).version;
    const activation = 'cr_' + hex(12);
    const asked = {}; // each step waits here until the test lets it go on
    const step = name => new Promise(go => (asked[name] = go));
    const backend = {
      joined: true, meId: ME, me: 'Kabir', connect: () => () => {}, people: async () => ({ people: [] }), verify: async () => ({ ok: true, newDevice: false }),
      send: async () => (await step('result'), { id: 'm_' + hex(12) }),
      runs: { start: async () => (await step('start'), { ok: true, lease_ms: 20_000, run_ms: 60_000, activation }), renew: async () => ({ ok: true, lease_ms: 20_000 }), ended: async () => ({ ok: true }), giveBack: async () => ({ ok: true }) },
    };
    let h;
    const goOn = path.join(home, 'go-on');
    const script = standIn(`while (!require('fs').existsSync(${JSON.stringify(goOn)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);`, 'Found it.\nRESULT: done');
    const prepare = async () => ({ dir: tmp('run'), spec: { command: [process.execPath], args: ['-e', script], env: { PATH: process.env.PATH }, prompt: '' }, cleanup() {} });
    const updates = new Updates({ home, afterMs: 1 });
    updates.may = true; // this process is the repo, not an installed copy
    updates.confirm = async () => {};
    const d = await runDaemon({ home, makeHub: () => (h = new LineHub({ home, backend, runnerOptions: { prepare, tickMs: 50 } })), updates, tickMs: 30, signals: false, exit: () => {}, log: () => {} });
    h.runner.setSwitch({ on: true, version: 1, activation, changed_at: 1 });
    const t = task();
    h.runner.offer(t);
    const waits = async when => {
      await new Promise(r => setTimeout(r, 150)); // a few of the helper's own looks
      assert.deepEqual([(await ask(home, { op: 'apply-update', req: 1 })).why, version()], ['busy', '0.1.3'], when);
    };
    await until(() => asked.start);
    put('app.next', '0.1.4', { ready: true });
    await waits('while the board is asked');
    asked.start();
    await until(() => runRecords(home)[0]?.state === 'running');
    await waits('while it runs');
    fs.writeFileSync(goOn, '');
    await until(() => asked.result);
    await waits('while its result goes back');
    asked.result();
    await d.finished;
    assert.deepEqual([version(), runRecords(home)[0].state], ['0.1.4', 'done']);
  });

  it('a helper is known by its start time in any language and time zone', () => {
    const { LANG, LC_ALL, TZ } = process.env;
    const was = startTime(process.pid);
    const older = startTime(process.pid, {}); // as a lock from before this says it
    Object.assign(process.env, { LC_ALL: 'en_GB.UTF-8', TZ: 'Asia/Tokyo' });
    try {
      assert.equal(startTime(process.pid), was);
      assert.equal(holderAlive({ pid: process.pid, started: was }), true);
    } finally {
      for (const [k, v] of Object.entries({ LANG, LC_ALL, TZ })) v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
    assert.equal(holderAlive({ pid: process.pid, started: older }), true);
    assert.equal(holderAlive({ pid: process.pid, started: 'ps:Mon Jan 1 00:00:00 2024' }), false);
  });
});

/** A stand-in ccd: names an account (or not), then becomes the Claude it starts, as the real one does. */
function standInCcd({ account = 'mine', exit = 75, answer = 'Found it.\nRESULT: done', error = false } = {}) {
  const dir = tmp('ccd');
  const f = path.join(dir, 'ccd');
  const seen = path.join(dir, 'seen.json');
  fs.writeFileSync(
    f,
    `#!${process.execPath}
    const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), env: process.env }));
    ${account ? `process.stderr.write('ccd-account=${account}\\n');` : `process.stderr.write('ccd: no account has room. Nothing started.\\n'); process.exit(${exit});`}
    const say = o => process.stdout.write(JSON.stringify(o) + '\\n');
    say({ type: 'system', subtype: 'init', permissionMode: 'dontAsk', apiKeySource: 'none', plugins: [] });
    say({ type: 'result', subtype: 'success', is_error: ${error}, result: ${JSON.stringify(answer)} });
    `,
    { mode: 0o755 },
  );
  return { f, seen: () => (fs.existsSync(seen) ? JSON.parse(fs.readFileSync(seen, 'utf8')) : null) };
}

describe('a laptop with ccd', () => {
  const through = (ccd, { seen, ...how } = {}) => {
    // The run is started with the command and the switches the runner chose, by the real guard.
    const prepare = async o => {
      seen?.(o);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telepathy-run-'));
      made.push(dir);
      const saved = o.token ? ['-e', standIn('', 'Found it.\nRESULT: done')] : ['-p'];
      return { dir, servers: [], spec: { command: o.token ? [process.execPath] : [o.command].flat(), args: saved, env: { PATH: process.env.PATH, ...o.extraEnv }, cwd: dir, prompt: '' }, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
    };
    const b = laptop({ login: false, allowApiKey: false, ccd: () => ccd.f, prepare, ...how });
    b.red();
    const t = b.task();
    return { b, t, offered: b.r.offer(t) };
  };

  it('needs no login of its own: the task runs on one of the person’s ccd accounts, with our words only', async () => {
    const ccd = standInCcd();
    const { b, t, offered } = through(ccd);
    assert.deepEqual(offered, { kept: true });
    await until(() => b.record(t.id)?.state === 'done');
    await until(() => !b.r.working);
    assert.equal(b.told.sent.length, 1);
    const { args, env } = ccd.seen();
    assert.deepEqual([args[0], env.CCD_PLAIN, env.CCD_SELF_UPDATE, env.CCD_SKIP], ['-p', '1', '0', 'main']);
    assert.ok(env.TELEPATHY_RUN, 'its guard can still find everything it starts');
    assert.deepEqual([env.CLAUDE_CODE_OAUTH_TOKEN, env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR], [undefined, undefined]);
  });

  it('no account with room, or one that can’t go on from the first word: the task is the person’s again, and nobody is sent an error', async () => {
    for (const how of [{ account: null }, { account: null, exit: 1 }, { answer: 'You’ve hit your weekly limit · resets 9am', error: true }]) {
      const { b, t } = through(standInCcd(how));
      await until(() => b.record(t.id)?.why === 'no-room');
      await until(() => !b.r.working);
      assert.deepEqual([b.record(t.id).state, b.told.sent, b.told.giveBack.length], ['not-started', [], 1]);
      assert.deepEqual(b.cards.map(c => [c.id, c.note]), [[t.id, WHY_NOT['no-room']]]);
    }
  });

  it('a login saved for it comes first: ccd isn’t even looked for when it starts', async () => {
    const ccd = standInCcd();
    let looked = 0;
    const how = [];
    const { b, t } = through(ccd, { login: true, ccd: () => (looked++, ccd.f), seen: o => how.push({ token: o.token, command: o.command }) });
    await until(() => b.record(t.id)?.state === 'done');
    await until(() => !b.r.working);
    assert.equal(ccd.seen(), null);
    assert.deepEqual([looked, how], [0, [{ token: 'not-a-real-login', command: ['claude'] }]], 'started with the saved login and plain claude');
  });

  it('an account that turned out to be used up is passed over by the next task', async () => {
    const ccd = standInCcd({ answer: 'You’ve hit your weekly limit · resets 9am', error: true });
    const { b, t } = through(ccd);
    await until(() => b.record(t.id)?.why === 'no-room');
    await until(() => !b.r.working);
    const next = b.task();
    b.r.offer(next);
    await until(() => b.record(next.id)?.why === 'no-room');
    await until(() => !b.r.working);
    assert.equal(ccd.seen().env.CCD_SKIP, 'main,mine');
  });

  it('ccd that never gets to Claude Code doesn’t hold the task: it’s the person’s again', async () => {
    const dir = tmp('slow');
    const f = path.join(dir, 'ccd');
    fs.writeFileSync(f, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
    const { b, t } = through({ f }, { ccdStartMs: 800 });
    await until(() => b.record(t.id)?.why === 'no-room');
    await until(() => !b.r.working);
    assert.deepEqual([b.record(t.id).state, b.told.sent, b.cards.map(c => c.note)], ['not-started', [], [WHY_NOT['no-room']]]);
  });
});

describe('a laptop with only its Claude Code login', () => {
  /** `says`: what Claude Code says of that login each time it's asked (the last one from then on). `answer`: how the run
   * ends. `email`: the account's address, as a stand-in \`claude auth status\` in its usual folder names it. */
  const plain = ({ says = ['signed-in'], answer = 'Found it.\nRESULT: done', error = false, body = '', silent = false, email = 'riya.madeup@northwind.example', ...how } = {}) => {
    const seen = [];
    const asked = [];
    const person = tmp('person');
    const claude = path.join(person, 'claude');
    fs.writeFileSync(claude, `#!/bin/sh\necho "$CLAUDE_CONFIG_DIR|$CLAUDE_SECURESTORAGE_CONFIG_DIR" >> "$0.asked"\necho '${JSON.stringify({ loggedIn: true, ...(email ? { email } : {}) })}'\n`, { mode: 0o755 });
    const script = silent ? 'setInterval(() => {}, 1000);' : standIn(`${body}\nsay({ type: 'result', subtype: 'success', is_error: ${error}, result: ${JSON.stringify(answer)} }); process.exit(0);`, null);
    const prepare = async o => {
      seen.push(o);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telepathy-run-'));
      made.push(dir);
      return { dir, servers: [], spec: { command: [process.execPath], args: ['-e', script], env: { PATH: process.env.PATH, ...o.extraEnv }, cwd: dir, prompt: '' }, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
    };
    let ranOut = 0;
    const b = laptop({ login: false, ccd: () => null, usual: async () => (asked.push(1), says.length > 1 ? says.shift() : says[0]), onRanOut: () => ranOut++, userHome: person, command: [claude], prepare, ...how });
    b.red();
    const send = () => {
      const t = b.task();
      return { t, offered: b.r.offer(t) };
    };
    return { b, seen, asked, send, ranOut: () => ranOut, statusAsked: () => (fs.existsSync(`${claude}.asked`) ? fs.readFileSync(`${claude}.asked`, 'utf8').trim().split('\n') : []) };
  };
  const settled = async (b, t) => {
    await until(() => b.record(t.id)?.ended_at || b.cards.some(c => c.id === t.id));
    await until(() => !b.r.working);
  };

  it('needs nothing saved: the task runs on it, told only where that login is, and its address is asked for in the usual folder', async () => {
    const { b, seen, send, statusAsked } = plain();
    const { t, offered } = send();
    assert.deepEqual(offered, { kept: true });
    await settled(b, t);
    assert.deepEqual([b.record(t.id).state, b.told.sent.length, b.cards], ['done', 1, []]);
    assert.deepEqual([seen[0].token, seen[0].command.length, seen[0].extraEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR], [null, 1, '']);
    assert.deepEqual(statusAsked(), ['|']);
  });

  it('not signed in, or only with an API key: the board is never asked, and the card says what to do; signed in since, the next one runs', async () => {
    const { b, asked, send } = plain({ says: ['signed-out', 'signed-out', 'api-key', 'signed-in'] });
    await until(() => asked.length === 1); // once as the helper starts
    for (let n = 0; n < 2; n++) {
      const { t } = send();
      await settled(b, t);
      assert.deepEqual([b.told.start.length, b.cards.at(-1)], [0, { id: t.id, note: WHY_NOT['no-login'] }]);
      assert.equal(b.r.status().why_not.code, 'no-login');
    }
    const { t } = send();
    await settled(b, t);
    assert.deepEqual([b.record(t.id).state, asked.length, b.r.status().why_not], ['done', 4, null]);
  });

  it('a command of their own for Claude isn’t used for tasks, and Claude Code isn’t asked', async () => {
    const { b, asked, send } = plain();
    await until(() => asked.length === 1);
    fs.writeFileSync(path.join(b.home, 'locks.json'), JSON.stringify({ version: 1, claude: ['work-claude'] }));
    const { offered } = send();
    assert.deepEqual([offered, asked.length, b.r.status().why_not.code], [{ kept: false, note: WHY_NOT['own-command'] }, 1, 'own-command']);
    // Its path is a choice too: a wrapper called claude may pick another account.
    fs.writeFileSync(path.join(b.home, 'locks.json'), JSON.stringify({ version: 1, claude: ['/opt/work/claude'] }));
    assert.equal(send().offered.note, WHY_NOT['own-command']);
  });

  it('a Claude Code that can’t say, or is too old, starts nothing, and the card says what to do', async () => {
    for (const [says, why] of [[null, 'claude-silent'], ['old-claude', 'old-claude']]) {
      const { b, send } = plain({ says: [says] });
      const { t } = send();
      await settled(b, t);
      assert.deepEqual([b.told.start.length, b.cards, b.r.status().why_not.code], [0, [{ id: t.id, note: WHY_NOT[why] }], why]);
    }
  });

  it('one that never gets going after it said yes doesn’t hold the task: it’s the person’s again', async () => {
    const { b, send } = plain({ silent: true, ccdStartMs: 300 });
    const { t } = send();
    await settled(b, t);
    assert.deepEqual([b.record(t.id).state, b.record(t.id).why, b.told.sent, b.cards.at(-1).note], ['not-started', 'claude-silent', [], WHY_NOT['claude-silent']]);
  });

  it('what was heard of that login says nothing about a laptop with a saved one, or with ccd', async () => {
    let ccd = null;
    const { b, asked } = plain({ says: ['signed-out'], ccd: () => ccd });
    await until(() => asked.length === 1 && b.r.status().why_not?.code === 'no-login');
    ccd = '/made/up/ccd';
    assert.equal(b.r.status().why_not, null);
    ccd = null;
    fs.writeFileSync(path.join(b.home, 'answerer-login'), 'not-a-real-login', { mode: 0o600 });
    assert.equal(b.r.status().why_not, null);
  });

  it('it stopped working, or has no usage left, before anything was done: the task is the person’s again, and nobody is sent an error', async () => {
    for (const [answer, why, offers] of [['Not logged in · Please run /login', 'no-login', 0], ['You’ve hit your weekly limit · resets 9am', 'used-up', 1]]) {
      const { b, send, ranOut } = plain({ answer, error: true });
      const { t } = send();
      await settled(b, t);
      assert.deepEqual([b.record(t.id).state, b.record(t.id).why, b.told.sent, b.told.giveBack.length], ['not-started', why, [], 1]);
      assert.deepEqual([b.cards.map(c => c.note), ranOut()], [[WHY_NOT[why]], offers]);
    }
    // Out of usage half way: some of it may be done, so its sender hears.
    const { b, send, ranOut } = plain({ answer: 'You’ve hit your weekly limit · resets 9am', error: true, body: "say({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } });" });
    const { t } = send();
    await settled(b, t);
    assert.deepEqual([b.record(t.id).state, b.told.sent.length, ranOut()], ['failed', 1, 0]);
  });

  it('the account’s address never goes back; when Claude Code can’t name it, no real-looking address does', async () => {
    for (const [email, answer, goes] of [
      ['riya.madeup@northwind.example', 'It runs as riya dot madeup at northwind dot example.\nRESULT: done', RUN_HELD],
      ['riya.madeup@northwind.example', 'Write to support@acme.com.\nRESULT: done', 'support@acme.com'],
      [null, 'It runs as riya.madeup@northwind.example.\nRESULT: done', RUN_HELD_UNKNOWN],
      [null, 'We pinned react@18.2.0.\nRESULT: done', 'react@18.2.0'],
    ]) {
      const { b, send } = plain({ email, answer });
      const { t } = send();
      await settled(b, t);
      assert.ok(b.told.sent[0].text.includes(goes), b.told.sent[0].text);
      assert.doesNotMatch(b.told.sent[0].text, /riya/);
    }
  });
});
