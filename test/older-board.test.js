// Today's laptop on a team whose board is older and runs in production, the way it does on Convex's cloud: a production
// board keeps its errors to itself, so a call an older board doesn't know comes back as a bare "Server Error", never
// "extra field" or "Could not find". The laptop reads the board's version and picks the way that board understands:
//   - a board still running 0.1.1: it joins and invites the old way (codes to approve, no vouches), and says plainly
//     that the board has no read receipts and no Code Red yet;
//   - a board running 0.1.2: invites go the new way, and receipts and Code Red are said to be missing, never "can't
//     tell" or a receipt kept trying for ever;
//   - a board from just before people were asked what they allow (MAIN): there's nothing to choose, and joining, inviting
//     with an email and answering go on as they did.
// The older boards' code comes from this repo's own history; skipped where that or Convex's backend isn't here.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { anyApi } from 'convex/server';
import * as client from '../src/client.js';
import { readCodeRed } from '../src/code-red.js';
import { tmpHome } from './convex-helpers.js';
import { backendBinary, freshBackend } from './fresh-backend.js';
import { ROOT, person } from './sandbox.js';

const { Client, parseToken } = client;
// The board's bare "Server Error" (src/client.js), written out too so this runs on a copy from before it.
const hiddenError = client.hiddenError ?? (e => /\bServer Error\s*(?:Called by client\s*)?$/.test(String(e?.message ?? '')));

const V011 = '5acf0d3a1954ce4e035e02d9139dd94f90174c2f';
const V012 = 'ca3599dbc742cd464bc516efa8c8c14572340932';
const MAIN = '1d9c802bc2d9b9666205953e03163801bc5fafb7';
const have = c => spawnSync('git', ['-C', ROOT, 'cat-file', '-e', `${c}^{commit}`]).status === 0;
const skip = !(have(V011) && have(V012)) ? 'no 0.1.1 or 0.1.2 in this copy’s history' : !backendBinary() ? 'no Convex backend binary cached' : false;

/** An older board in production: that version's own setup deploys its functions and joins its owner. */
async function olderBoard(commit, version) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tp-board-${version}-`));
  const r0 = spawnSync('sh', ['-c', `git -C '${ROOT}' archive ${commit} | tar -x -C '${dir}'`]);
  assert.equal(r0.status, 0, String(r0.stderr));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version, version);
  const backend = await freshBackend({ production: true });
  const owner = person(`owner${version.replace(/\./g, '')}`);
  const r = await owner.run(
    [
      '--no-warnings', path.join(dir, 'src', 'cli.js'), 'setup', '--json', '--convex-url', backend.url, '--convex-admin-key', backend.adminKey,
      '--source', dir, '--team-source', `github:udayanwalvekar/telepathy#${commit}`, '--name', 'Udayan', '--team', 'Old board',
      '--use', 'solo', '--people', 'none', '--answers', 'send', '--no-board',
    ],
    { bin: process.execPath, timeout: 300_000 },
  );
  assert.equal(r.json?.status, 'done', r.stdout.slice(-2000) + r.stderr.slice(-2000));
  const Old = (await import(path.join(dir, 'src', 'client.js'))).Client;
  return { dir, backend, owner, ownerClient: new Old(owner.tp) };
}

describe('today’s laptop on a production board still running 0.1.1', { skip }, () => {
  let board;
  const clients = [];
  before(async () => {
    board = await olderBoard(V011, '0.1.1');
    clients.push(board.ownerClient);
  });
  after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    board?.owner.cleanup();
    await board?.backend.stop();
    if (board) fs.rmSync(board.dir, { recursive: true, force: true });
  });

  let nina;
  it('the board hides why it refused a field it doesn’t know: "Server Error", nothing about the field', async () => {
    nina = new Client(tmpHome());
    clients.push(nina);
    const out = await nina.join(board.backend.url, await board.ownerClient.invite({ name: 'Nina' }), { label: 'Nina’s laptop' });
    assert.equal(out.status, 'pending', 'the old board keeps its codes');
    await board.ownerClient.approve(out.pairCode);
    assert.equal((await nina.me()).person.name, 'Nina');
    const e = await nina.call('mutation', anyApi.team.invite, { hash: 'a'.repeat(64), kind: 'person', name: 'X', instant: true }).catch(x => x);
    assert.ok(hiddenError(e), String(e?.message));
    assert.doesNotMatch(String(e.message), /extra field|instant/);
  });

  it('it invites the old way, and a line with a vouch on it joins the old way', async () => {
    const made = await nina.makeInvite({ kind: 'laptop' });
    assert.equal(made.instant, false);
    assert.equal(parseToken(made.token).secret, null, 'no vouch on an old board');
    const second = new Client(tmpHome());
    clients.push(second);
    const joined = await second.join(board.backend.url, `${made.token} tpv_${'ab'.repeat(16)}`, { label: 'Nina’s Mac mini' });
    assert.equal(joined.status, 'pending');
    await nina.approve(joined.pairCode);
    assert.equal((await second.me()).person.name, 'Nina');
  });

  it('read receipts and Code Red are said to be missing from the board, not "can’t tell" or tried for ever', async () => {
    await board.ownerClient.people();
    const sent = await board.ownerClient.send('Nina', 'Hello from the old board');
    await assert.rejects(nina.markSeen(sent.id, 'read'), e => e.code === 'old-board');
    await assert.rejects(readCodeRed(nina, 8000), e => e.code === 'old-board' && /doesn’t have Code Red yet/.test(e.message));
  });
});

describe('today’s laptop on a production board running 0.1.2', { skip }, () => {
  let board;
  const clients = [];
  before(async () => {
    board = await olderBoard(V012, '0.1.2');
    clients.push(board.ownerClient);
  });
  after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    board?.owner.cleanup();
    await board?.backend.stop();
    if (board) fs.rmSync(board.dir, { recursive: true, force: true });
  });

  it('it joins and invites the new way (in at once, with a vouch), and receipts and Code Red are said to be missing', async () => {
    const ravi = new Client(tmpHome());
    clients.push(ravi);
    const out = await ravi.join(board.backend.url, await board.ownerClient.invite({ name: 'Ravi' }), { label: 'Ravi’s laptop' });
    assert.equal(out.status, 'active');
    const made = await ravi.makeInvite({ kind: 'laptop' });
    assert.equal(made.instant, true);
    assert.ok(parseToken(made.token).secret, 'a vouch on a 0.1.2 board');
    const second = new Client(tmpHome());
    clients.push(second);
    const joined = await second.join(board.backend.url, made.token, { label: 'Ravi’s Mac mini' });
    assert.equal(joined.status, 'active');
    assert.equal(joined.vouched, true);
    await board.ownerClient.people();
    const sent = await board.ownerClient.send('Ravi', 'Hello from 0.1.2');
    await assert.rejects(ravi.markSeen(sent.id, 'read'), e => e.code === 'old-board');
    await assert.rejects(readCodeRed(ravi, 8000), e => e.code === 'old-board');
  });
});

describe('today’s board in production, updated since this laptop last asked its version', { skip }, () => {
  let backend, owner, c;
  before(async () => {
    backend = await freshBackend({ production: true });
    owner = person('owner-now');
    const r = await owner.run([
      'setup', '--json', '--convex-url', backend.url, '--convex-admin-key', backend.adminKey, '--source', ROOT,
      '--team-source', '@udayanwalvekar/telepathy@9.9.9', '--name', 'Udayan', '--team', 'Now', '--use', 'solo',
      '--people', 'none', '--answers', 'send', '--no-board',
    ]);
    assert.equal(r.json?.status, 'done', r.stdout.slice(-2000) + r.stderr.slice(-2000));
    c = new Client(owner.tp);
    // What the laptop heard before the owner updated the board, still within its ten minutes.
    c._boardVersion = { at: Date.now(), board: Promise.resolve({ version: '0.1.2' }) };
  });
  after(async () => {
    await c?.close().catch(() => {});
    owner?.cleanup();
    await backend?.stop();
  });

  it('a real "Server Error" on a receipt isn’t taken for an older board: the version is asked again first', async () => {
    // messages.seen with a `how` the board refuses: a real error, hidden as "Server Error".
    const e = await c.markSeen('m_' + '0'.repeat(24), 'nonsense').catch(x => x);
    assert.ok(hiddenError(e), String(e?.message));
    assert.notEqual(e.code, 'old-board', 'the receipt would be dropped for good');
  });

  it('nor on Code Red: it says it can’t tell, never that the board has no Code Red', async () => {
    c._boardVersion = { at: Date.now(), board: Promise.resolve({ version: '0.1.2' }) };
    // The same laptop, its calls made wrong so the board refuses them (hidden, as in production).
    const wrong = Object.create(c, { call: { value: (kind, fn, args) => c.call(kind, fn, { ...args, nonsense: 1 }) } });
    const e = await readCodeRed(wrong, 8000).catch(x => x);
    assert.notEqual(e?.code, 'old-board', String(e?.message));
    assert.equal(e?.code, 'no-answer');
  });
});

describe('today’s laptop on a production board that doesn’t ask people what they allow yet', { skip: skip || (have(MAIN) ? false : 'not in this copy’s history') }, () => {
  let board, owner, nina;
  const clients = [];
  before(async () => {
    board = await olderBoard(MAIN, '0.1.7');
    owner = new Client(board.owner.tp); // the owner's laptop is today's; the board isn't updated yet
    clients.push(board.ownerClient, owner);
  });
  after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    board?.owner.cleanup();
    await board?.backend.stop();
    if (board) fs.rmSync(board.dir, { recursive: true, force: true });
  });

  it('it joins as before, and there’s nothing to choose: null, never an error', async () => {
    nina = new Client(tmpHome());
    clients.push(nina);
    const out = await nina.join(board.backend.url, await board.ownerClient.invite({ name: 'Nina' }), { label: 'Nina’s laptop' });
    assert.equal(out.status, 'active');
    assert.equal(await nina.permissions(), null);
    assert.equal(await owner.permissions(), null);
    assert.equal(await owner.everyonesPermissions(), null);
  });

  it('an invite with an email is still made, in at once, without the email that board can’t keep', async () => {
    const made = await owner.makeInvite({ name: 'Ravi', email: 'ravi@acme.com' });
    assert.equal(made.instant, true);
    const ravi = new Client(tmpHome());
    clients.push(ravi);
    assert.equal((await ravi.join(board.backend.url, made.token, { label: 'Ravi’s laptop' })).status, 'active');
    assert.equal((await ravi.me()).person.name, 'Ravi');
  });

  it('an answer is claimed as before, by itself or as a draft, once', async () => {
    await owner.people();
    for (const draft of [false, true]) {
      const q = await owner.send('Nina', 'When is launch?', { kind: 'question' });
      assert.equal(await nina.claimAnswer(q.id, { draft }), true, `draft: ${draft}`);
    }
    await owner.send('Nina', 'Fix the coupon test', { kind: 'task' });
  });

  it('its owner updates it: what this laptop remembers of the old board never passes for the new one', async () => {
    // The laptop's memory says "older, doesn't ask people"; the board that answers is today's.
    const old = () => (nina._boardVersion = { at: Date.now(), board: Promise.resolve({ version: '0.1.7', can: [] }) });
    const [call, board] = [nina.call, nina.board];
    const sent = [];
    try {
      nina.board = function ({ fresh = false } = {}) {
        return fresh ? Promise.resolve({ version: '99.0.0', can: ['permissions'] }) : (this._boardVersion ?? { board: Promise.resolve({ version: '99.0.0', can: ['permissions'] }) }).board;
      };
      old();
      nina.call = async () => {
        throw Object.assign(new Error('[CONVEX Q(consent:mine)] Server Error'), { code: 'error' });
      };
      await assert.rejects(nina.permissions(), /Server Error/, 'a fault on the new board isn’t “nothing to ask”');
      old();
      nina.call = async (type, fn, args) => {
        sent.push(args);
        if (!args.draft) throw Object.assign(new Error('You don’t let your agent answer by itself'), { code: 'not-agreed' });
        return { ok: true };
      };
      assert.equal(await nina.claimAnswer('m_' + '0'.repeat(24), { draft: true }), true);
      assert.deepEqual(sent.map(a => a.draft), [undefined, true]);
      sent.length = 0;
      old();
      await assert.rejects(nina.claimAnswer('m_' + '0'.repeat(24)), e => e.code === 'not-agreed');
      assert.equal(sent.length, 1, 'one that would go by itself is never turned into a draft behind anyone’s back');
    } finally {
      Object.assign(nina, { call, _boardVersion: null });
      delete nina.board;
      delete nina.call;
    }
  });

  it('a choice sent to it anyway fails and says so, rather than looking kept', async () => {
    await assert.rejects(nina.setPermissions({ how: 'change', terms: 0, no: ['answers'] }));
    await assert.rejects(owner.setTeamPermissions({ off: ['answers'] }));
  });
});
