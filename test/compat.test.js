// Older and newer Telepathy together, with the real 0.1.1 code (5acf0d3, what laptops on the first live board run):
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
import { freshTeam, takeBoardLines, tmpHome, waitFor } from './convex-helpers.js';
import { backendBinary, freshBackend } from './fresh-backend.js';
import { ROOT, person } from './sandbox.js';

const OLD = '5acf0d3a1954ce4e035e02d9139dd94f90174c2f';
const haveOld = spawnSync('git', ['-C', ROOT, 'cat-file', '-e', `${OLD}^{commit}`]).status === 0;
const skip = !haveOld ? 'no 0.1.1 in this copy’s history' : !backendBinary() ? 'no Convex backend binary cached' : false;

let oldDir;
let Old;
before(async () => {
  if (skip) return;
  oldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-old-'));
  const r = spawnSync('sh', ['-c', `git -C '${ROOT}' archive ${OLD} | tar -x -C '${oldDir}'`]);
  assert.equal(r.status, 0, String(r.stderr));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(oldDir, 'node_modules'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(oldDir, 'package.json'), 'utf8')).version, '0.1.1');
  Old = (await import(path.join(oldDir, 'src', 'client.js'))).Client;
});
after(() => {
  if (oldDir) fs.rmSync(oldDir, { recursive: true, force: true });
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
    const pranav = new Old(tmpHome());
    clients.push(pranav);
    const out = await pranav.join(team.url, await owner.invite({ name: 'Pranav' }), { label: 'Pranav’s laptop' });
    assert.equal(out.status, 'active');
    // The 0.1.2 owner's board shows the line; the 0.1.1 laptop had nothing to send for it.
    const got = [];
    let ready = false;
    const stop = owner.connect(m => got.push(m), { onReady: () => (ready = true) });
    await waitFor(() => ready);
    await waitFor(() => got.some(m => m.board_line === 'joined' && m.from === pranav.identity.pid));
    await pranav.people();
    const sent = await pranav.send('Udayan', 'Hello from 0.1.1');
    await waitFor(() => got.some(m => m.id === sent.id));
    stop();
    assert.equal(got.find(m => m.id === sent.id).verified, true);
    // It hears a 0.1.2 note, with the proof checked.
    const heard = [];
    const stop2 = pranav.connect(m => heard.push(m));
    const back = await owner.send('Pranav', 'Hello back from 0.1.2');
    await waitFor(() => heard.some(m => m.id === back.id));
    stop2();
    assert.equal(heard.find(m => m.id === back.id).verified, true);
    // Its board link opens the board as Pranav, with no code.
    const { url } = await pranav.boardLink();
    const convex = new ConvexClient(team.url, { unsavedChangesWarning: false });
    try {
      const s = new BoardSession(convex, await newBrowserKey());
      assert.equal((await s.redeem(tokenFrom(new URL(url).hash), 'Test browser')).status, 'active');
      await s.signIn();
      assert.equal((await s.read('board:start')).me.name, 'Pranav');
      s.close();
    } finally {
      await convex.close();
    }
  });

  it('what a 0.1.1 laptop invites keeps the terms its screen promised: seven days, and a code to approve', async () => {
    const pranav = new Old(tmpHome());
    clients.push(pranav);
    await pranav.join(team.url, await owner.invite({ name: 'Ravi' }));
    await takeBoardLines(owner);
    // 0.1.1 says: "it works once, for seven days, and only after you approve their code".
    const code = await pranav.invite({ kind: 'laptop' });
    const second = new Old(tmpHome());
    clients.push(second);
    const out = await second.join(team.url, code);
    assert.equal(out.status, 'pending');
    await pranav.approve(out.pairCode);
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
