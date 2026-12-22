// The rule: a board accepts everything the release before it sends. The owner's laptop moves the board first, and the
// team's other laptops follow within about a day; until then they talk to a board that's newer than they are. So a
// function the last release calls stays, takes every argument it took then, and needs no new one.
//   - every function of the last release, held against this copy's, on a real deployment of each
//   - a laptop on the last release's real code, on this copy's board, which hides its errors as Convex's cloud does:
//     it joins, notes and questions go both ways, live, a reply and "read" reach their sender, and tasks work
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ConvexHttpClient } from 'convex/browser';
import { Client } from '../src/client.js';
import { deploy } from '../src/setup/convex.js';
import { waitFor } from './convex-helpers.js';
import { backendBinary, freshBackend } from './fresh-backend.js';
import { CLI, ROOT, person } from './sandbox.js';

const git = (...args) => spawnSync('git', ['-C', ROOT, ...args], { encoding: 'utf8' });
// The newest release (a v* tag), or 0.1.7, the last version from before there were releases.
const tag = git('tag', '--list', 'v*', '--sort=-v:refname').stdout.split('\n').find(t => /^v\d+\.\d+\.\d+$/.test(t));
const LAST = tag ?? '1d9c802';
const skip = git('cat-file', '-e', `${LAST}^{commit}`).status !== 0 ? 'the last release isn’t in this copy’s history' : !backendBinary() && 'no Convex backend binary cached';

/** Whether whatever `was` allowed, `now` allows too (Convex's own description of a function's arguments). */
function accepts(now, was) {
  if (now.type === 'any') return true;
  if (was.type === 'union') return was.value.every(w => accepts(now, w));
  if (now.type === 'union') return now.value.some(n => accepts(n, was));
  if (was.type === 'literal' && now.type !== 'literal') return now.type === typeof was.value;
  if (now.type !== was.type) return false;
  switch (now.type) {
    case 'literal':
      return now.value === was.value;
    case 'id':
      return now.tableName === was.tableName;
    case 'array':
      return accepts(now.value, was.value);
    case 'record':
      return accepts(now.keys, was.keys) && accepts(now.values.fieldType, was.values.fieldType);
    case 'object':
      return (
        Object.entries(was.value).every(([k, f]) => now.value[k] && accepts(now.value[k].fieldType, f.fieldType) && (now.value[k].optional || !f.optional)) &&
        Object.entries(now.value).every(([k, f]) => f.optional || (was.value[k] && !was.value[k].optional))
      );
    default:
      return true;
  }
}

it('what counts as accepting', () => {
  const s = { type: 'string' };
  const obj = fields => ({ type: 'object', value: Object.fromEntries(Object.entries(fields).map(([k, [fieldType, optional = false]]) => [k, { fieldType, optional }])) });
  const lit = value => ({ type: 'literal', value });
  const either = (...value) => ({ type: 'union', value });
  for (const [now, was, ok] of [
    [obj({ a: [s] }), obj({ a: [s] }), true],
    [obj({ a: [s], b: [s, true] }), obj({ a: [s] }), true],
    [obj({ a: [s], b: [s] }), obj({ a: [s] }), false],
    [obj({}), obj({ a: [s, true] }), false],
    [obj({ a: [s] }), obj({ a: [s, true] }), false],
    [either(lit('x'), lit('y')), lit('x'), true],
    [lit('x'), either(lit('x'), lit('y')), false],
    [s, lit('x'), true],
    [{ type: 'array', value: s }, { type: 'array', value: { type: 'number' } }, false],
  ])
    assert.equal(accepts(now, was), ok, JSON.stringify([now, was]));
});

describe('the release before this one, on this copy’s board', { skip }, () => {
  let b, target, box, old;
  const clients = [];
  const people = [];
  const spec = async () => {
    const c = new ConvexHttpClient(b.url, { logger: false });
    c.setAdminAuth(b.adminKey);
    const list = await c.query('_system/cli/modules:apiSpec', {});
    return new Map(list.filter(f => f.identifier).map(f => [f.identifier.replace('.js:', ':'), { ...f, args: typeof f.args === 'string' ? JSON.parse(f.args) : (f.args ?? { type: 'any' }) }]));
  };
  before(async () => {
    b = await freshBackend({ production: true });
    target = { kind: 'self-hosted', url: b.url, site: b.site, adminKey: b.adminKey };
    box = person('last');
    people.push(box);
    old = path.join(box.root, 'old');
    fs.mkdirSync(old);
    assert.equal(spawnSync('sh', ['-c', `git -C '${ROOT}' archive ${LAST} | tar -x -C '${old}'`]).status, 0);
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(old, 'node_modules'));
  });
  after(async () => {
    for (const c of clients) await c.close().catch(() => {});
    await b?.stop();
    for (const p of people) p.cleanup();
  });

  it('every function it calls is still there, takes what it sent, and asks for nothing new', async () => {
    await deploy(box.tp, target, { root: old });
    const was = await spec();
    await deploy(box.tp, target);
    const now = await spec();
    assert.ok(was.size > 40 && was.has('messages:send'), `${was.size} functions`);
    // Not only what laptops call: setup and updates call internal ones, with the board's own key.
    const called = [...was].filter(([name, f]) => f.visibility.kind === 'public' || /^(setup|auth|codeRed):/.test(name));
    const broken = called.filter(([name, f]) => !now.has(name) || now.get(name).functionType !== f.functionType || !accepts(now.get(name).args, f.args)).map(([name]) => name);
    assert.deepEqual(broken, []);
  });

  it('its laptop joins, sends, hears, replies, says it read a note, and takes and gives tasks', async () => {
    // The owner is on this copy already.
    const owner = person('ahead');
    people.push(owner);
    const s = await owner.run(['setup', '--json', '--no-board', '--convex-url', b.url, '--convex-site', b.site, '--convex-admin-key', b.adminKey, '--source', ROOT, '--team-source', 'github:udayanwalvekar/telepathy#' + 'a'.repeat(40), '--name', 'Udayan', '--team', 'Atlas', '--use', 'software', '--people', 'Kabir', '--answers', 'send'], { bin: CLI });
    assert.equal(s.json?.status, 'done', s.stdout.slice(-1500) + s.stderr.slice(-1500));
    const line = s.json.invites.find(i => i.name === 'Kabir').line;
    const kabir = person('behind');
    people.push(kabir);
    const cli = args => kabir.run(['--no-warnings', path.join(old, 'src', 'cli.js'), ...args, '--json'], { bin: process.execPath });
    const joining = ['join', line, '--no-folders', '--answers', 'send', '--source', old];
    let j = await cli(joining);
    // A release that asks what they let the team do: this person allows all of it.
    if (j.json?.question?.id === 'permissions') j = await cli([...joining, '--allow', j.json.question.items.map(i => i.id).join(','), '--dont-allow', '']);
    assert.equal(j.json?.status, 'done', j.stdout + j.stderr);

    // Live, with the old version's own client; the owner's side with this copy's.
    const { Client: Old } = await import(path.join(old, 'src', 'client.js'));
    const theirs = new Old(kabir.tp);
    const mine = new Client(owner.tp);
    clients.push(theirs, mine);
    const got = [];
    const heard = [];
    const receipts = [];
    theirs.connect(m => void got.push(m));
    mine.connect(m => void heard.push(m), { onReceipt: r => void receipts.push(r) });
    const has = (list, text) => waitFor(() => list.find(m => m.text === text), 20_000);
    assert.equal((await owner.run(['send', 'Kabir', 'From the newer one.', '--json'], { bin: CLI })).json?.ok, true);
    await has(got, 'From the newer one.');
    const note = got.find(m => m.text === 'From the newer one.');
    await theirs.markSeen(note.id, 'read');
    await waitFor(() => receipts.some(r => r.id === note.id && r.how === 'read'), 20_000);
    for (const args of [['send', 'Udayan', 'From the older one.'], ['reply', note.id, 'A reply.'], ['ask', 'Udayan', 'A question?']]) {
      const r = await cli(args);
      assert.equal(r.json?.ok, true, `${args[0]}: ${r.stdout}${r.stderr}`);
      await has(heard, args.at(-1));
    }
    for (const args of [['inbox'], ['read', 'Udayan'], ['people'], ['whoami'], ['devices'], ['settings'], ['code-red'], ['invite', '--laptop']]) {
      const r = await cli(args);
      assert.equal(r.code, 0, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    }
    await mine.setSettings({ rules: { messaging: [{ from: '*', to: '*' }], limits: { messages_per_hour: 300, retention_days: 90 } } });
    // A task from the newer laptop is taken and done on the older one; one of its own is called off.
    const given = await owner.run(['send', 'Kabir', 'A made-up task.', '--kind', 'task', '--json'], { bin: CLI });
    assert.equal(given.json?.ok, true, given.stdout + given.stderr);
    await has(got, 'A made-up task.');
    const task = got.find(m => m.text === 'A made-up task.').id;
    const own = await cli(['send', 'me', 'One for myself.', '--kind', 'task']);
    assert.equal(own.json?.ok, true, own.stdout + own.stderr);
    for (const args of [['task', 'take', task], ['task', 'done', task, 'Did it.'], ['task', 'cancel', own.json.id], ['tasks']]) {
      const r = await cli(args);
      assert.equal(r.code, 0, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    }
    const stands = await owner.run(['task', task, '--json'], { bin: CLI });
    assert.match(stands.stdout, /"state":"done"/, stands.stdout + stands.stderr);
  });
});
