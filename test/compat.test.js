// Older and newer Telepathy together, with the real 0.1.1 code (5acf0d3, what laptops on the first live board run) and
// the real 0.1.2 code (ca3599d):
//   - a 0.1.1 and a 0.1.2 laptop on today's board: each joins, sends, listens and opens the board; a note it sends is
//     dealt with in Claude (a receipt it can't hear), and a note that looks like it has a key is refused
//   - a 0.1.2 laptop on a board still running 0.1.1: it joins, invites and adds a laptop the old way, with codes
//   - a 0.1.1 laptop on a 0.1.2 board: it joins, sends, listens and opens the board; what it invites keeps the old
//     terms its screen promises (seven days, a code to approve)
//   - traces: what 0.1.1, 0.1.2 and 0.1.3 laptops send still lands in a trace, both ways, with every proof checked; a laptop of
//     today on a 0.1.2 board sends, asks and answers as before, and the records that board can't take don't pile up
//   - what each person allows: 0.1.1, 0.1.2 and 0.1.3 laptops can't ask their person, so what applied before goes on, and
//     nothing they do breaks; where their person has said no, the question they may not answer is shown, never lost
// The 0.1.1 code comes from this repo's own history; the test is skipped where that or Convex's backend isn't here.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConvexClient } from 'convex/browser';
import { BoardSession, newBrowserKey, tokenFrom } from '../board/session.js';
import { Client, parseToken } from '../src/client.js';
import { anyApi } from 'convex/server';
import { derivedTrace } from '../src/crypto.js';
import { TODAY } from '../convex/permissions.js';
import { DEFAULT_LOCKS, writeLocks } from '../src/locks.js';
import { READER_TOOLS } from '../src/reader.js';
import { markTold } from '../src/trace.js';
import { admin, freshTeam, takeBoardLines, tmpHome, waitFor } from './convex-helpers.js';
import { backendBinary, freshBackend } from './fresh-backend.js';
import { ROOT, person } from './sandbox.js';
import { cli, watchFolder } from './traces-live.mjs';

const OLD = '5acf0d3a1954ce4e035e02d9139dd94f90174c2f';
const V012 = 'ca3599dbc742cd464bc516efa8c8c14572340932';
// 0.1.4: Code Red's switch, no task records. Its board is played in production's way: errors reach a laptop as "Server
// Error", never by name.
const V014 = '9f5dbc1';
const V013 = '5d55e05cc9ed980add1e604bf120002f3ee11cbc';
const have = c => spawnSync('git', ['-C', ROOT, 'cat-file', '-e', `${c}^{commit}`]).status === 0;
const haveOld = have(OLD) && have(V012) && have(V013);
const skip = !haveOld ? 'no 0.1.1 in this copy’s history' : !backendBinary() ? 'no Convex backend binary cached' : false;

let oldDir;
let Old;
const older = {}; // version -> its Client class, from its own copy of the code
const oldDirs = [];
const dirs = {}; // version -> the folder of its code
/** A copy of Telepathy at an older commit, with this copy's node_modules. */
async function oldCode(commit, version) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-old-'));
  oldDirs.push(dir);
  const r = spawnSync('sh', ['-c', `git -C '${ROOT}' archive ${commit} | tar -x -C '${dir}'`]);
  assert.equal(r.status, 0, String(r.stderr));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version, version);
  return { dir, Client: (await import(path.join(dir, 'src', 'client.js'))).Client };
}
before(async () => {
  if (skip) return;
  ({ dir: oldDir, Client: Old } = await oldCode(OLD, '0.1.1'));
  older['0.1.1'] = Old;
  older['0.1.2'] = (await oldCode(V012, '0.1.2')).Client;
  older['0.1.3'] = (await oldCode(V013, '0.1.3')).Client; // from before Code Red
  [dirs['0.1.1'], dirs['0.1.2'], dirs['0.1.3']] = oldDirs;
});
after(() => {
  for (const d of oldDirs) fs.rmSync(d, { recursive: true, force: true });
});

describe('a 0.1.2 laptop on a board still running 0.1.1', { skip }, () => {
  let backend, owner, ownerClient;
  const clients = [];
  before(async () => {
    backend = await freshBackend();
    owner = person('oldowner');
    // The 0.1.1 owner sets up the board with the 0.1.1 code, which deploys the 0.1.1 functions.
    const r = await owner.run(
      [
        '--no-warnings',
        path.join(oldDir, 'src', 'cli.js'),
        'setup',
        '--json',
        '--convex-url',
        backend.url,
        '--convex-admin-key',
        backend.adminKey,
        '--source',
        oldDir,
        '--team-source',
        `github:udayanwalvekar/telepathy#${OLD}`,
        '--name',
        'Udayan',
        '--team',
        'Old board',
        '--use',
        'solo',
        '--people',
        'none',
        '--answers',
        'send',
        '--no-board',
      ],
      { bin: process.execPath, timeout: 300_000 },
    );
    assert.equal(r.json?.status, 'done', r.stdout.slice(-2000) + r.stderr.slice(-2000));
    ownerClient = new Old(owner.tp);
    clients.push(ownerClient);
  });
  after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    owner?.cleanup();
    await backend?.stop();
  });

  it('it joins with an old invite (a code to approve), then invites and adds its own laptop the old way', async () => {
    const nina = new Client(tmpHome());
    clients.push(nina);
    const out = await nina.join(backend.url, await ownerClient.invite({ name: 'Nina' }), { label: 'Nina’s laptop' });
    assert.equal(out.status, 'pending', 'the old board keeps its codes');
    await ownerClient.approve(out.pairCode);
    assert.equal((await nina.me()).person.name, 'Nina');
    // 0.1.2 asks for an "in at once" invite with a vouch; the old board doesn't know either, so it falls back.
    const made = await nina.makeInvite({ kind: 'laptop' });
    assert.equal(made.instant, false);
    assert.equal(parseToken(made.token).secret, null, 'no vouch on an old board');
    assert.ok(made.expiresAt - Date.now() > 6.9 * 86_400_000, 'the old board’s seven days');
    // A line with a vouch secret on it (as if made elsewhere) still joins: the vouch is dropped, the old way.
    const second = new Client(tmpHome());
    clients.push(second);
    const joined = await second.join(backend.url, `${made.token} tpv_${'ab'.repeat(16)}`, { label: 'Nina’s Mac mini' });
    assert.equal(joined.status, 'pending');
    await nina.approve(joined.pairCode);
    assert.equal((await second.me()).person.name, 'Nina');
    // The CLI says the old board's terms, not 0.1.2's.
    const r = spawnSync(process.execPath, ['--no-warnings', path.join(ROOT, 'src', 'cli.js'), 'invite', '--laptop', '--json'], {
      env: { ...process.env, TELEPATHY_HOME: nina.dir },
      encoding: 'utf8',
    });
    const j = JSON.parse(r.stdout.trim().split('\n').at(-1));
    assert.deepEqual([j.expires_in_days, j.needs_approval], [7, true], r.stdout);
  });

  it('a board with no Code Red: notes still arrive, nothing is said about the switch, and the command says why, never "off"', async () => {
    const { openBackend } = await import('../src/backend.js');
    const lina = new Client(tmpHome());
    clients.push(lina);
    const out = await lina.join(backend.url, await ownerClient.invite({ name: 'Lina' }), { label: 'Lina’s laptop' });
    await ownerClient.approve(out.pairCode);
    const got = [];
    const states = [];
    const stop = openBackend(lina.dir, lina).connect(async m => void got.push(m), { onCodeRed: s => states.push(s) });
    await ownerClient.people();
    const sent = await ownerClient.send('Lina', 'Hello from the old board');
    await waitFor(() => got.some(m => m.id === sent.id));
    stop();
    assert.deepEqual(states, []);
    for (const args of [[], ['off'], ['on']]) {
      const r = spawnSync(process.execPath, ['--no-warnings', path.join(ROOT, 'src', 'cli.js'), 'code-red', ...args, '--json'], {
        env: { ...process.env, TELEPATHY_HOME: lina.dir },
        encoding: 'utf8',
      });
      const j = JSON.parse(r.stdout.trim().split('\n').at(-1));
      assert.deepEqual([r.status, j.status, j.code, j.code_red], [1, 'error', 'old-board', undefined], r.stdout);
    }
  });
  it('a task on a board that keeps no task records: where it stands says the board needs updating; an end goes as words', async () => {
    const nina = clients.find(x => x instanceof Client && x.identity?.name === 'Nina');
    await ownerClient.people();
    const task = await ownerClient.send('Nina', 'Fix the coupon test', { kind: 'task' });
    const run = args => {
      const r = spawnSync(process.execPath, ['--no-warnings', path.join(ROOT, 'src', 'cli.js'), ...args, '--json'], {
        env: { ...process.env, TELEPATHY_HOME: nina.dir },
        encoding: 'utf8',
      });
      return { code: r.status, json: JSON.parse(r.stdout.trim().split('\n').at(-1) || 'null'), stderr: r.stderr };
    };
    for (const args of [['task', task.id], ['task', 'take', task.id], ['tasks']]) {
      const r = run(args);
      assert.deepEqual([r.code, r.json?.code], [1, 'no-tasks'], JSON.stringify(args) + r.stderr);
      assert.match(r.json.message, /doesn’t keep tasks yet/);
    }
    const ended = run(['task', 'blocked', task.id, 'I need the staging password from you']);
    assert.equal(ended.code, 0, ended.stderr + JSON.stringify(ended.json));
    assert.equal(ended.json.recorded, false);
    const { messages } = await ownerClient.between(nina.identity.pid);
    assert.ok(messages.some(m => m.reply_to === task.id && m.text === 'Blocked: I need the staging password from you'));
  });
});

describe('0.1.1 and 0.1.2 laptops on today’s board (receipts, no keys in notes, tasks)', { skip }, () => {
  let team, owner;
  const clients = [];
  before(async () => {
    team = await freshTeam();
    owner = team.owner;
    clients.push(owner);
    // Tasks between anyone (the team's default is within a group).
    await owner.setSettings({ rules: { messaging: [{ from: '*', to: '*' }], limits: { messages_per_hour: 300, retention_days: 90 } } });
  });
  after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    await team.cleanup([]);
  });

  for (const version of ['0.1.1', '0.1.2'])
    it(`a ${version} laptop joins, sends, listens and opens the board; its note is dealt with in Claude; a key is refused`, async () => {
      const name = version === '0.1.1' ? 'Tara' : 'Ravi';
      const old = new older[version](tmpHome());
      clients.push(old);
      assert.equal((await old.join(team.url, await owner.invite({ name }), { label: `${name}’s laptop` })).status, 'active');
      await takeBoardLines(owner);
      await old.people();
      // The 0.1.3 owner hears it, with its proof checked, and deals with it in Claude: the board keeps that.
      const got = [];
      let ready = false;
      const stop = owner.connect(m => got.push(m), { onReady: () => (ready = true) });
      await waitFor(() => ready);
      const sent = await old.send('Udayan', `Hello from ${version}`);
      await waitFor(() => got.some(m => m.id === sent.id));
      stop();
      assert.equal(got.find(m => m.id === sent.id).verified, true);
      assert.equal((await owner.markSeen(sent.id, 'read')).first, true);
      const thread = [owner.identity.pid, old.identity.pid].sort().join('|');
      assert.equal((await owner.history(thread)).messages.find(m => m.id === sent.id).seen_how, 'read');
      // It hears a 0.1.3 note, with the proof checked.
      const heard = [];
      const stop2 = old.connect(m => heard.push(m));
      const back = await owner.send(name, `Hello back from 0.1.3, ${version}`);
      await waitFor(() => heard.some(m => m.id === back.id));
      stop2();
      assert.equal(heard.find(m => m.id === back.id).verified, true);
      // Tasks: one it sends waits for a person; its plain reply to one it got ends it, as answered.
      const given = await old.send('Udayan', `A task from ${version}`, { kind: 'task' });
      assert.equal((await owner.message(given.id)).message.task.state, 'waiting');
      const task = await owner.send(name, `A task for ${version}`, { kind: 'task' });
      await old.people();
      await old.send('Udayan', 'Done, from an older laptop', { kind: 'result', replyTo: task.id });
      const t = (await owner.message(task.id)).message.task;
      assert.deepEqual([t.state, t.how], ['done', 'reply']);
      // The board refuses a key from an older laptop too.
      await assert.rejects(old.send('Udayan', 'the key is ' + 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP'), e => /secret/.test(e.code ?? '') || /looks like it has a secret/.test(e.message));
      // Its board link still opens the board as them, and a board page asking to mark things seen changes nothing.
      const { url } = await old.boardLink();
      const convex = new ConvexClient(team.url, { unsavedChangesWarning: false });
      try {
        const s = new BoardSession(convex, await newBrowserKey());
        assert.equal((await s.redeem(tokenFrom(new URL(url).hash), 'Test browser')).status, 'active');
        await s.signIn();
        assert.equal((await s.read('board:start')).me.name, name);
        s.close();
      } finally {
        await convex.close();
      }
    });
});

describe('a 0.1.1 laptop on a 0.1.2 board', { skip }, () => {
  let team, owner;
  const clients = [];
  before(async () => {
    team = await freshTeam();
    owner = team.owner;
    clients.push(owner);
  });
  after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    await team.cleanup([]);
  });

  it('joins in at once with a 0.1.2 invite, sends, listens and opens the board', async () => {
    const tara = new Old(tmpHome());
    clients.push(tara);
    const out = await tara.join(team.url, await owner.invite({ name: 'Tara' }), { label: 'Tara’s laptop' });
    assert.equal(out.status, 'active');
    // The 0.1.2 owner's board shows the line; the 0.1.1 laptop had nothing to send for it.
    const got = [];
    let ready = false;
    const stop = owner.connect(m => got.push(m), { onReady: () => (ready = true) });
    await waitFor(() => ready);
    await waitFor(() => got.some(m => m.board_line === 'joined' && m.from === tara.identity.pid));
    await tara.people();
    const sent = await tara.send('Udayan', 'Hello from 0.1.1');
    await waitFor(() => got.some(m => m.id === sent.id));
    stop();
    assert.equal(got.find(m => m.id === sent.id).verified, true);
    // It hears a 0.1.2 note, with the proof checked.
    const heard = [];
    const stop2 = tara.connect(m => heard.push(m));
    const back = await owner.send('Tara', 'Hello back from 0.1.2');
    await waitFor(() => heard.some(m => m.id === back.id));
    stop2();
    assert.equal(heard.find(m => m.id === back.id).verified, true);
    // Its board link opens the board as Tara, with no code.
    const { url } = await tara.boardLink();
    const convex = new ConvexClient(team.url, { unsavedChangesWarning: false });
    try {
      const s = new BoardSession(convex, await newBrowserKey());
      assert.equal((await s.redeem(tokenFrom(new URL(url).hash), 'Test browser')).status, 'active');
      await s.signIn();
      assert.equal((await s.read('board:start')).me.name, 'Tara');
      s.close();
    } finally {
      await convex.close();
    }
  });

  it('while Code Red goes on and off, 0.1.1, 0.1.2 and 0.1.3 laptops send and hear notes as before, and count as not having heard it', async () => {
    const { switchOnCodeRed, switchOffCodeRed, readCodeRed } = await import('../src/code-red.js');
    const [{ standInTouch }, { touchKey }] = await Promise.all([import('./touch-id-standin.mjs'), import('../src/touch-id.js')]);
    standInTouch(owner.dir);
    await admin().mutation(anyApi.codeRed.setOnKey, { public_key: await touchKey(owner.dir), label: 'Udayan’s Mac' });
    const olds = [];
    for (const [name, C] of [['Uma', older['0.1.1']], ['Zoya', older['0.1.2']], ['Omar', older['0.1.3']]]) {
      const c = new C(tmpHome());
      clients.push(c);
      await c.join(team.url, await owner.invite({ name }), { label: `${name}’s laptop` });
      await c.people();
      const got = [];
      olds.push({ c, got, name, stop: c.connect(m => void got.push(m)) });
    }
    await takeBoardLines(owner);
    await owner.people();
    for (const on of [true, false]) {
      assert.equal((await (on ? switchOnCodeRed : switchOffCodeRed)(owner)).state.on, on);
      for (const o of olds) {
        const m = await owner.send(o.name, `Code Red is ${on ? 'on' : 'off'}`);
        await waitFor(() => o.got.some(x => x.id === m.id && x.verified));
        assert.ok((await o.c.send('Udayan', 'Still here')).id);
      }
    }
    for (const o of olds) o.stop();
    const { laptops } = await readCodeRed(owner);
    for (const o of olds) assert.equal(laptops.find(l => l.id === o.c.identity.did).heard, false, o.name);
  });

  it('what a 0.1.1 laptop invites keeps the terms its screen promised: seven days, and a code to approve', async () => {
    const tara = new Old(tmpHome());
    clients.push(tara);
    await tara.join(team.url, await owner.invite({ name: 'Ravi' }));
    await takeBoardLines(owner);
    // 0.1.1 says: "it works once, for seven days, and only after you approve their code".
    const code = await tara.invite({ kind: 'laptop' });
    const second = new Old(tmpHome());
    clients.push(second);
    const out = await second.join(team.url, code);
    assert.equal(out.status, 'pending');
    await tara.approve(out.pairCode);
    assert.equal((await second.me()).person.name, 'Ravi');
    // A 0.1.2 teammate sees that laptop as new: nobody vouched for it.
    const q = await second.send('Udayan', 'from my other laptop', { kind: 'question' });
    const got = [];
    const stop = owner.connect(m => got.push(m));
    await waitFor(() => got.some(m => m.id === q.id));
    stop();
    assert.equal(got.find(m => m.id === q.id).new_device, true);
  });
});

/** Runs an older version's own command, as that laptop would. */
const oldCli = (version, home, args) => cli(home, args, { file: path.join(dirs[version], 'src', 'cli.js') });
/** An older version's own `telepathy listen`, running: what it hears, line by line. */
function oldListen(version, home, env = {}) {
  const child = spawn(process.execPath, ['--no-warnings', path.join(dirs[version] ?? ROOT, 'src', 'cli.js'), 'listen', '--json'], {
    env: { ...process.env, TELEPATHY_HOME: home, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const gone = new Promise(r => child.once('exit', r)); // from the start: stopping it twice is fine
  const got = [];
  let buf = '';
  let err = '';
  child.stdout.on('data', d => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      try {
        got.push(JSON.parse(buf.slice(0, i)));
      } catch {}
      buf = buf.slice(i + 1);
    }
  });
  child.stderr.on('data', d => (err += d));
  return {
    got,
    errors: () => err,
    stop: () => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 10_000).unref();
      return gone;
    },
  };
}
/** Claude Code's part, played by a small program (the answers' words don't matter here): reports the start the answerer
 * expects, reads nothing, answers. */
function playedClaude() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-played-'));
  oldDirs.push(dir);
  const f = path.join(dir, 'claude.mjs');
  fs.writeFileSync(
    f,
    `const say = o => process.stdout.write(JSON.stringify(o) + '\\n');
say({ type: 'system', subtype: 'init', cwd: process.cwd(), model: 'claude-haiku-5-5', tools: ${JSON.stringify(READER_TOOLS)}, mcp_servers: [{ name: 'telepathy-reader', status: 'connected' }], agents: [], skills: [], slash_commands: [], plugins: [], memory_paths: {}, permissionMode: 'dontAsk', apiKeySource: 'none' });
setTimeout(() => say({ type: 'result', subtype: 'success', is_error: false, result: 'On 14 January.' }), 50);
`,
  );
  return { TELEPATHY_CLAUDE: `${process.execPath} ${f}` };
}
/** Its answerer may answer from one small folder. */
function mayAnswer(home) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-notes-')));
  oldDirs.push(folder);
  fs.writeFileSync(path.join(folder, 'plan.md'), 'Launch is on 14 January.\n');
  writeLocks(home, { ...DEFAULT_LOCKS, folders: [folder] });
}
const hexOf = t => /^00-([0-9a-f]{32})-/.exec(t ?? '')?.[1] ?? t;

describe('traces with 0.1.1, 0.1.2 and 0.1.3 laptops on today’s board', { skip }, () => {
  let team, owner, claude;
  const clients = [];
  const lines = [];
  before(async () => {
    team = await freshTeam();
    owner = team.owner; // Udayan: today's laptop
    clients.push(owner);
    claude = playedClaude();
    mayAnswer(owner.dir);
    markTold(owner.dir); // Udayan was told what a trace keeps
  });
  after(async () => {
    for (const l of lines) await l.stop();
    for (const c of clients) await c.close().catch(() => {});
    await team.cleanup([]);
  });

  for (const version of ['0.1.1', '0.1.2', '0.1.3'])
    it(`a ${version} laptop asks and is answered, answers, sends, replies and listens; proofs hold both ways, and all of it lands in a trace`, async () => {
      const name = { '0.1.1': 'Tara', '0.1.2': 'Ravi', '0.1.3': 'Isha' }[version];
      const old = new older[version](tmpHome());
      clients.push(old);
      assert.equal((await old.join(team.url, await owner.invite({ name }), { label: `${name}’s laptop` })).status, 'active');
      await takeBoardLines(owner);
      await owner.people();
      const mayTell = async (id, n = 1) => {
        let t;
        await waitFor(async () => (t = await owner.trace(id)).runs.filter(r => r.end !== 'open').length >= n, 60_000);
        return t;
      };

      // It asks; Udayan's answerer (today's `telepathy listen`) answers; it hears the answer with the proof checked.
      const mine = oldListen(null, owner.dir, claude);
      const theirs = oldListen(version, old.dir, claude);
      lines.push(mine, theirs);
      const asked = await oldCli(version, old.dir, ['ask', 'Udayan', 'When is launch?', '--json']);
      assert.equal(asked.json?.ok, true, asked.stdout + asked.stderr);
      const q = asked.json.id;
      await waitFor(() => theirs.got.some(m => m.type === 'message' && m.kind === 'result'), 60_000).catch(() => {});
      const answer = theirs.got.find(m => m.kind === 'result');
      assert.equal(answer?.verified, true, JSON.stringify(theirs.got) + theirs.errors() + mine.errors());
      const t1 = await mayTell(q);
      assert.deepEqual(t1.messages.map(m => [m.id, m.kind]), [[q, 'question'], [answer.id, 'result']]);
      assert.deepEqual(t1.runs.map(r => [r.work, r.end, r.device]), [['answer', 'ok', owner.identity.did]]);
      // It signed no trace: both sides work out the same one from the message's own id.
      assert.equal(t1.trace, derivedTrace(q));
      // The older command prints what it always did.
      assert.equal(asked.json.kind, 'question');

      // It sends a note, and today's laptop hears it with the proof checked.
      const note = await oldCli(version, old.dir, ['send', 'Udayan', `Hello from ${version}`, '--json']);
      await waitFor(() => mine.got.some(m => m.id === note.json.id), 60_000);
      assert.equal(mine.got.find(m => m.id === note.json.id).verified, true);
      // Today's laptop replies, and it hears that; it replies in turn: one trace, three messages.
      const back = await cli(owner.dir, ['reply', note.json.id, 'Hello back', '--json']);
      assert.equal(back.json?.ok, true, back.stdout + back.stderr);
      await waitFor(() => theirs.got.some(m => m.id === back.json.id), 60_000);
      assert.equal(theirs.got.find(m => m.id === back.json.id).verified, true, 'an older laptop checks a traced message as before');
      const again = await oldCli(version, old.dir, ['reply', back.json.id, 'And once more', '--json']);
      assert.equal(again.json?.ok, true, again.stdout + again.stderr);
      await waitFor(() => mine.got.some(m => m.id === again.json.id), 60_000);
      assert.equal(mine.got.find(m => m.id === again.json.id).verified, true);
      assert.deepEqual((await owner.trace(note.json.id)).messages.map(m => m.id), [note.json.id, back.json.id, again.json.id]);
      assert.equal(hexOf(back.json.trace), derivedTrace(note.json.id));

      // Today's laptop asks; the older one's own answerer answers; the answer is in the question's trace, and the board
      // says that laptop took it though it keeps no steps.
      mayAnswer(old.dir);
      const mineAsked = await cli(owner.dir, ['ask', name, 'And yours?', '--json']);
      assert.equal(mineAsked.json?.ok, true, mineAsked.stdout + mineAsked.stderr);
      await waitFor(() => mine.got.some(m => m.type === 'message' && m.kind === 'result'), 60_000).catch(() => {});
      const heard = mine.got.find(m => m.kind === 'result');
      assert.equal(heard?.verified, true, JSON.stringify(mine.got) + theirs.errors());
      const t2 = await owner.trace(mineAsked.json.id);
      assert.equal(t2.trace, mineAsked.json.trace);
      assert.deepEqual(t2.messages.map(m => m.id), [mineAsked.json.id, heard.id]);
      assert.deepEqual([t2.runs, t2.messages[0].claimed_by], [[], old.identity.did]);
      const shown = await cli(owner.dir, ['trace', mineAsked.json.id, '--json']);
      assert.equal(shown.code, 0, shown.stdout + shown.stderr);
      assert.deepEqual(shown.json.items.map(i => [i.kind ?? i.work, i.laptop, i.recorded]), [['question', 'Udayan’s laptop', undefined], ['answer', `${name}’s laptop`, false], ['result', `${name}’s laptop`, undefined]]);
      await theirs.stop();
      await mine.stop();
    });
});

describe('0.1.1, 0.1.2 and 0.1.3 laptops on a board that asks people what they allow', { skip }, () => {
  let team, owner, claude;
  const clients = [];
  const lines = [];
  const say = async (c, x) => c.setPermissions({ how: 'change', terms: (await c.permissions()).terms, ...x });
  before(async () => {
    team = await freshTeam();
    owner = team.owner;
    clients.push(owner);
    claude = playedClaude();
    await owner.setSettings({ rules: { messaging: [{ from: '*', to: '*' }], limits: { messages_per_hour: 300, retention_days: 90 } } });
    await owner.setTeamPermissions({ domains: ['acme.com'] });
  });
  after(async () => {
    for (const l of lines) await l.stop();
    for (const c of clients) await c.close().catch(() => {});
    await team.cleanup([]);
  });

  for (const version of ['0.1.1', '0.1.2', '0.1.3'])
    it(`a ${version} laptop joins and works as before; once its person says no to answers, it shows them the question`, async () => {
      const name = { '0.1.1': 'Tara', '0.1.2': 'Ravi', '0.1.3': 'Isha' }[version];
      const old = new older[version](tmpHome());
      clients.push(old);
      // The invite carries an email the laptop knows nothing of.
      assert.equal((await old.join(team.url, await owner.invite({ name, email: `${name.toLowerCase()}@elsewhere.io` }), { label: `${name}’s laptop` })).status, 'active');
      await takeBoardLines(owner);
      await Promise.all([owner.people(), old.people()]);
      // What applied before goes on, for someone nobody could ask.
      const today = new Client(old.dir); // the same laptop once it's updated: what the board has for its person
      clients.push(today);
      const p = await today.permissions();
      assert.deepEqual([p.state, p.needed, p.items.filter(i => i.on).map(i => i.id)], ['before', 'checklist', TODAY]);
      const about = (await owner.everyonesPermissions()).people.find(x => x.id === old.identity.pid);
      assert.deepEqual([about.answered, about.no, about.not_yet], [false, [], []]);

      // It sends, takes a task, asks, and its answerer answers.
      const note = await old.send('Udayan', `Hello from ${version}`);
      assert.ok(note.id);
      assert.ok((await owner.send(old.identity.pid, 'Fix the coupon test', { kind: 'task' })).id);
      assert.ok((await old.send('Udayan', 'When is launch?', { kind: 'question' })).id);
      mayAnswer(old.dir);
      const theirs = oldListen(version, old.dir, claude);
      lines.push(theirs);
      const first = await owner.send(old.identity.pid, 'And the price?', { kind: 'question' });
      await waitFor(() => theirs.got.some(m => m.type === 'answer'), 60_000).catch(() => {});
      assert.equal(theirs.got.find(m => m.type === 'answer')?.status, 'sent', JSON.stringify(theirs.got) + theirs.errors());
      assert.ok((await owner.between(old.identity.pid)).messages.some(m => m.reply_to === first.id && m.kind === 'result'));

      // Its person says no to it (from a laptop that can ask). The older one tries, is refused, and keeps the question
      // for them, with why: its inbox is what every open chat shows cards from.
      await say(today, { no: ['answers'] });
      const second = await owner.send(old.identity.pid, 'And the venue?', { kind: 'question' });
      await waitFor(() => theirs.got.filter(m => m.type === 'answer').length === 2, 60_000).catch(() => {});
      assert.equal(theirs.got.filter(m => m.type === 'answer')[1]?.status, 'failed', JSON.stringify(theirs.got) + theirs.errors());
      const card = JSON.parse(fs.readFileSync(path.join(old.dir, 'inbox', `${second.id}.json`), 'utf8'));
      assert.deepEqual([card.kind, card.text, card.from], ['question', 'And the venue?', owner.identity.pid]);
      assert.match(card.answer_error, /You don’t let your agent answer by itself, so this one waits for you/);
      const { messages } = await owner.between(old.identity.pid);
      assert.equal(messages.some(m => m.reply_to === second.id), false, 'nothing went out');
      // Its person answers it themselves, from that laptop.
      assert.ok((await old.send('Udayan', 'The big hall', { kind: 'result', replyTo: second.id })).id);
      await theirs.stop();
      assert.equal(theirs.errors(), '');
    });

  for (const version of ['0.1.1', '0.1.2', '0.1.3'])
    it(`the owner on a ${version} laptop: the line about someone’s no, and a refused task, break nothing`, async () => {
      const kim = await team.add(`Kim ${version}`, { unasked: true });
      clients.push(kim);
      // Everything from before is off the owner's line, so what comes is only this.
      for (let waiting; (waiting = (await owner.call('query', anyApi.messages.pending)).messages).length; )
        for (const m of waiting) await owner.call('mutation', anyApi.messages.ack, { id: m.id });
      const p = await kim.permissions();
      await kim.setPermissions({ how: 'checklist', terms: p.terms, yes: p.items.map(i => i.id).filter(id => id !== 'tasks'), no: ['tasks'] });
      await kim.people();
      const note = await kim.send('Udayan', 'a note after it');
      const line = oldListen(version, owner.dir);
      try {
        await waitFor(() => line.got.some(m => m.id === note.id), 60_000).catch(() => {});
      } finally {
        await line.stop();
      }
      const got = line.got.filter(m => m.id === note.id || m.from === kim.identity.pid || m.from_name === 'Board' || m.board_line);
      assert.equal(got.at(-1)?.id, note.id, JSON.stringify(line.got) + line.errors());
      assert.equal(got.at(-1).verified, true);
      // An older laptop doesn't know this line of the board's. 0.1.1 takes it for a note whose proof doesn't check out,
      // as it does the board's "joined" line; the others say the board wrote a line. None passes it off as Kim's word.
      assert.equal(got.length, 2, JSON.stringify(got));
      if (version === '0.1.1') assert.equal(got[0].verified, false);
      else assert.deepEqual([got[0].board_line, got[0].from_name, got[0].text], ['permissions', 'Board', 'The board wrote a line']);
      assert.equal(line.errors(), '');
      // A task to someone who takes none is refused in words that laptop prints.
      const asOwner = new older[version](owner.dir);
      clients.push(asOwner);
      await assert.rejects(asOwner.send(kim.identity.pid, 'Fix the coupon test', { kind: 'task' }), e => e.code === 'not-agreed' && e.message === `Kim ${version} doesn’t take tasks from teammates. Send it as a note instead.`);
    });
});

// A production board (setup makes one) keeps its errors to itself: all a laptop hears is "Server Error".
for (const production of [false, true])
describe(`a laptop of today on a 0.1.2 board (no traces there)${production ? ', in production' : ''}`, { skip }, () => {
  let backend, boss, bossClient, nina, claude;
  const lines = [];
  before(async () => {
    backend = await freshBackend({ production });
    boss = person(`v012owner${production ? 'p' : ''}`);
    claude = playedClaude();
    const r = await boss.run(
      ['--no-warnings', path.join(dirs['0.1.2'], 'src', 'cli.js'), 'setup', '--json', '--convex-url', backend.url, '--convex-admin-key', backend.adminKey, '--source', dirs['0.1.2'], '--team-source', `github:udayanwalvekar/telepathy#${V012}`, '--name', 'Udayan', '--team', 'Last week’s board', '--use', 'solo', '--people', 'none', '--answers', 'send', '--no-board'],
      { bin: process.execPath, timeout: 300_000 },
    );
    assert.equal(r.json?.status, 'done', r.stdout.slice(-2000) + r.stderr.slice(-2000));
    bossClient = new older['0.1.2'](boss.tp);
    nina = new Client(tmpHome());
    assert.equal((await nina.join(backend.url, await bossClient.invite({ name: 'Nina' }), { label: 'Nina’s laptop' })).status, 'active');
    await nina.people();
    mayAnswer(nina.dir);
    markTold(nina.dir);
  });
  after(async () => {
    for (const l of lines) await l.stop();
    await nina?.close().catch(() => {});
    await bossClient?.close().catch(() => {});
    if (nina) fs.rmSync(nina.dir, { recursive: true, force: true });
    boss?.cleanup();
    await backend?.stop();
  });

  it('it sends, asks, answers and replies as before; the records that board doesn’t know go nowhere and don’t pile up', async () => {
    const theirs = oldListen('0.1.2', boss.tp);
    lines.push(theirs);
    const sent = await cli(nina.dir, ['send', 'Udayan', 'Hello from today', '--json']);
    assert.equal(sent.json?.ok, true, sent.stdout + sent.stderr);
    await waitFor(() => theirs.got.some(m => m.id === sent.json.id), 60_000);
    assert.equal(theirs.got.find(m => m.id === sent.json.id).verified, true, 'the proof still holds without the trace beside it');

    const disk = watchFolder(path.join(nina.dir, 'traces'));
    const mine = oldListen(null, nina.dir, claude);
    lines.push(mine);
    const asked = await oldCli('0.1.2', boss.tp, ['ask', 'Nina', 'When is launch?', '--json']);
    assert.equal(asked.json?.ok, true, asked.stdout + asked.stderr);
    await waitFor(() => theirs.got.some(m => m.kind === 'result'), 60_000).catch(() => {});
    const answer = theirs.got.find(m => m.kind === 'result');
    assert.equal(answer?.verified, true, JSON.stringify([theirs.got, mine.got]) + mine.errors());
    const history = await bossClient.history([bossClient.identity.pid, nina.identity.pid].sort().join('|'));
    assert.equal(history.messages.find(m => m.id === answer.id).reply_to, asked.json.id);

    // The record had nowhere to go: dropped, not kept for ever.
    const waiting = () => (fs.existsSync(path.join(nina.dir, 'traces')) ? fs.readdirSync(path.join(nina.dir, 'traces')) : []);
    await waitFor(() => !waiting().length, 60_000).catch(() => {});
    assert.deepEqual(waiting(), []);
    assert.ok(disk.seen().some(f => f.text.includes(asked.json.id)), 'there was one, until that board refused it');
    disk.stop();
    assert.equal(mine.errors(), '', 'and it says nothing about it');

    const reply = await cli(nina.dir, ['reply', asked.json.id, 'It’s the 14th', '--json']);
    assert.equal(reply.json?.ok, true, reply.stdout + reply.stderr);
    await waitFor(() => theirs.got.some(m => m.id === reply.json.id), 60_000);
    assert.equal(theirs.got.find(m => m.id === reply.json.id).verified, true);

    // Asking that board for a trace says why there is none.
    const t = await cli(nina.dir, ['trace', asked.json.id, '--json']);
    assert.notEqual(t.code, 0);
    assert.equal(t.json.code, 'old-board', t.stdout);
  });
});

describe('a laptop with tasks on a production board still running 0.1.4 (no task records, errors hidden)', { skip: skip || !have(V014) }, () => {
  let backend, team, kim, prev;
  before(async () => {
    const { dir } = await oldCode(V014, '0.1.4');
    backend = await freshBackend({ production: true });
    const env = { ...process.env, CONVEX_SELF_HOSTED_URL: backend.url, CONVEX_SELF_HOSTED_ADMIN_KEY: backend.adminKey, CONVEX_DEPLOYMENT: '' };
    const cx = (...a) => {
      const r = spawnSync(path.join(dir, 'node_modules', '.bin', 'convex'), a, { cwd: dir, env, encoding: 'utf8', timeout: 240_000 });
      assert.equal(r.status, 0, r.stdout + r.stderr);
    };
    cx('env', 'set', 'TELEPATHY_ALLOW_RESET', '1');
    cx('deploy', '-y', '--codegen', 'disable', '--typecheck', 'disable');
    prev = [process.env.TELEPATHY_TEST_URL, process.env.TELEPATHY_TEST_ADMIN_KEY];
    process.env.TELEPATHY_TEST_URL = backend.url;
    process.env.TELEPATHY_TEST_ADMIN_KEY = backend.adminKey;
    team = await freshTeam();
    kim = await team.add('Kim');
    await team.owner.people();
  });
  after(async () => {
    if (prev) {
      for (const [k, val] of [['TELEPATHY_TEST_URL', prev[0]], ['TELEPATHY_TEST_ADMIN_KEY', prev[1]]])
        if (val === undefined) delete process.env[k];
        else process.env[k] = val;
    }
    await team?.cleanup([team.owner, kim].filter(Boolean));
    await backend?.stop();
  });

  it('a reply from a chat still goes, and says the task part wasn’t recorded', async () => {
    const q = await team.owner.send('Kim', 'Is the release out?', { kind: 'question' });
    const r = await kim.send(team.owner.identity.pid, 'Yes, since 10', { kind: 'result', replyTo: q.id, session: 'chat-123' });
    assert.equal(r.task_recorded, false);
    const { messages } = await team.owner.between(kim.identity.pid);
    assert.ok(messages.some(m => m.id === r.id && m.reply_to === q.id));
  });

  it('a heads-up isn’t sent at all, not even as a plain note (that would skip every limit), and it says why; notes still go', async () => {
    const { giveHeadsUp, look } = await import('../src/speak-up.js');
    const before = (await team.owner.between(kim.identity.pid)).messages.length;
    for (const go of [() => giveHeadsUp(kim, team.owner.identity.pid, 'I’m changing src/checkout'), () => look(kim)])
      await assert.rejects(go(), e => e.code === 'no-speak-up' && /can’t take heads-ups yet/.test(e.message));
    assert.equal((await team.owner.between(kim.identity.pid)).messages.length, before);
    await kim.send(team.owner.identity.pid, 'A note');
    assert.equal((await team.owner.between(kim.identity.pid)).messages.length, before + 1);
  });
});
