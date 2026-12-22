// Older and newer Telepathy together, with the real 0.1.1 code (5acf0d3, what laptops on the first live board run) and
// the real 0.1.2 code (ca3599d):
//   - a 0.1.1 and a 0.1.2 laptop on today's board: each joins, sends, listens and opens the board; a note it sends is
//     dealt with in Claude (a receipt it can't hear), and a note that looks like it has a key is refused
//   - a 0.1.2 laptop on a board still running 0.1.1: it joins, invites and adds a laptop the old way, with codes
//   - a 0.1.1 laptop on a 0.1.2 board: it joins, sends, listens and opens the board; what it invites keeps the old
//     terms its screen promises (seven days, a code to approve)
// The 0.1.1 code comes from this repo's own history; the test is skipped where that or Convex's backend isn't here.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConvexClient } from 'convex/browser';
import { BoardSession, newBrowserKey, tokenFrom } from '../board/session.js';
import { Client, parseToken } from '../src/client.js';
import { anyApi } from 'convex/server';
import { admin, freshTeam, takeBoardLines, tmpHome, waitFor } from './convex-helpers.js';
import { backendBinary, freshBackend } from './fresh-backend.js';
import { ROOT, person } from './sandbox.js';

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
});
