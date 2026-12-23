// The owner can see whose agent can't answer yet, and that everyone uses ccd. A laptop says one word about itself, and
// nothing else leaves it. The words first, then the real board, then the helper that says it.
import './no-keychain.js';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { anyApi as api } from 'convex/server';
import { loginWord } from '../src/claude-login.js';
import { LineHub } from '../src/line.js';
import { DEFAULT_LOCKS, writeLocks } from '../src/locks.js';
import { loginLines } from '../src/team-logins.js';
import { CAN } from '../convex/version.ts';
import { Answerer } from '../src/answerer.js';
import { openBackend } from '../src/backend.js';
import { Client } from '../src/client.js';
import { admin, freshTeam, tmpHome, waitFor } from './convex-helpers.js';

const WORDS = ['ccd', 'claude', 'saved', 'command', 'none'];
const CLI = path.join(import.meta.dirname, '..', 'src', 'cli.js');
const made = [];
const tmp = () => (made.push(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-logins-')))), made.at(-1));
after(() => made.forEach(d => fs.rmSync(d, { recursive: true, force: true })));

/** A person's laptop: Claude Code that says `status`, and ccd with accounts whose names must never leave. */
function laptop({ status = { loggedIn: true, authMethod: 'claude.ai', email: 'secret-person@acme.example' }, ccd = false, locks = {}, saved = false } = {}) {
  const person = tmp();
  const bin = path.join(person, 'bin');
  fs.mkdirSync(bin);
  if (status) fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho '${JSON.stringify(status, null, 2)}'\n`, { mode: 0o755 });
  if (ccd) {
    fs.writeFileSync(path.join(bin, 'ccd'), `#!/bin/sh\necho "ccd ${ccd === true ? '1.15.0' : ccd}"\n`, { mode: 0o755 });
    fs.mkdirSync(path.join(person, '.config', 'ccd'), { recursive: true });
    fs.writeFileSync(path.join(person, '.config', 'ccd', 'config.json'), JSON.stringify({ accounts: [{ key: 'secret-account' }, { key: 'secret-two' }] }));
  }
  const home = tmp();
  writeLocks(home, { ...DEFAULT_LOCKS, ...locks });
  if (saved) fs.writeFileSync(path.join(home, 'answerer-login'), 'sk-ant-oat01-secret-login', { mode: 0o600 });
  return { home, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: person } };
}

describe('the one word', () => {
  it('is the login an answer would use, and null when that can’t be told', async () => {
    const cases = [
      [{ ccd: true }, 'ccd'],
      [{}, 'claude'],
      [{ ccd: true, saved: true }, 'saved'],
      [{ ccd: true, locks: { claude: ['claude'] } }, 'claude'],
      [{ ccd: true, locks: { claude: ['ccd', '200'] } }, 'ccd'],
      [{ locks: { claude: ['ccd'] } }, 'none'], // named, and not there: `telepathy locks` says it can't answer
      [{ ccd: '1.14.1', locks: { claude: ['ccd'] } }, 'none'],
      [{ locks: { claude: ['my-claude'] } }, 'command'],
      [{ status: { loggedIn: false } }, 'none'],
      [{ status: { loggedIn: true, authMethod: 'api_key' } }, 'none'],
      [{ status: null }, null],
    ];
    for (const [how, word] of cases) {
      const l = laptop(how);
      assert.equal(await loginWord(l.home, l.env), word, JSON.stringify(how));
    }
  });
});

describe('what the owner reads', () => {
  const names = { a: 'Asha', k: 'Kabir', s: 'James' };
  const lines = (said, me) => loginLines(Object.entries(said).map(([id, x]) => ({ id, said: x })), id => names[id], me);
  it('everyone on ccd is said in one line; not when anyone isn’t, isn’t known, or has a laptop that can’t', () => {
    assert.deepEqual(lines({ a: ['ccd'], k: ['ccd', 'ccd'] }), ['Everyone on your team already uses ccd, so each agent signs in with its own person’s ccd accounts. There’s nothing to sign in to.']);
    for (const k of [['claude'], ['ccd', 'claude'], ['ccd', 'none'], ['ccd', null], [null], []]) assert.doesNotMatch(lines({ a: ['ccd'], k }).join('\n'), /already uses ccd/, JSON.stringify(k));
    assert.doesNotMatch(lines({ a: ['ccd'] }).join(), /Everyone/, 'a team of one isn’t everyone');
  });
  it('everyone signed in some way is said too, and who uses ccd; the owner is “you”', () => {
    assert.deepEqual(lines({ k: ['claude'], a: ['ccd'] }, 'a'), ['Everyone’s agent has a way to sign in to Claude.', 'You use ccd.']);
    assert.deepEqual(lines({ k: ['ccd'], a: ['ccd'], s: ['saved'] }, 'a')[1], 'You and Kabir use ccd.');
  });
  it('who can’t is named once, with the one step; one of several laptops is said as that', () => {
    assert.deepEqual(lines({ a: ['claude'], s: ['none'] }), ['James’ agent can’t sign in to Claude yet, so it can’t answer teammates. On their laptop, `telepathy locks` says the one step.']);
    assert.deepEqual(lines({ s: ['none'], a: ['none'], k: ['claude'] }, 'a'), ['Your and James’ agents can’t sign in to Claude yet, so they can’t answer teammates. On each of their laptops, `telepathy locks` says the one step.']);
    assert.deepEqual(lines({ a: ['claude'], k: ['none', 'saved'] }), ['On one of Kabir’s laptops the agent can’t sign in to Claude yet: `telepathy locks` there says the one step.']);
  });
  it('a laptop that said nothing is not known, never one that can’t; no laptop is said as that', () => {
    const said = lines({ a: ['claude'], k: ['none', null], s: [] }).join('\n');
    assert.doesNotMatch(said, /can’t/);
    assert.match(said, /^Not known for Kabir: .*\nJames has no laptop on the board now\.$/);
    assert.deepEqual(lines({ a: [null], k: [null] }), [], 'nobody said anything: nothing to say');
  });
});

describe('the helper', () => {
  const hub = (l, sayLogin, keepsLogins = async () => true) => {
    const h = new LineHub({ home: l.home, backend: { joined: false, ...(sayLogin ? { sayLogin, keepsLogins } : {}) } });
    h.answerer = { env: l.env, close: async () => {} };
    return h;
  };
  it('says one word and nothing else, once until it changes, and a board that fails or doesn’t keep it bothers nobody', async () => {
    const l = laptop({ ccd: true });
    const told = [];
    const h = hub(l, async (...args) => (told.push(args), true));
    await h.tellLogin();
    h.loginAgain = 0;
    await h.tellLogin();
    assert.deepEqual(told, [['ccd']]);
    writeLocks(l.home, { ...DEFAULT_LOCKS, claude: ['claude'] });
    h.loginAgain = 0;
    await h.tellLogin();
    assert.deepEqual(told, [['ccd'], ['claude']]);
    await h.tellLogin();
    assert.equal(told.length, 2, 'not looked at again within the hour');
    // The same word again once a day, so the board knows it's still true.
    h.loginAgain = 0;
    h.saidLogin.at -= 86_400_001;
    await h.tellLogin();
    assert.deepEqual(told.slice(2), [['claude']]);
    await hub(l).tellLogin();
    const failing = hub(l, async () => { throw new Error('Server Error'); });
    await failing.tellLogin();
    assert.equal(failing.saidLogin, undefined);
  });
  it('an older board: Claude Code isn’t even started', async () => {
    const l = laptop();
    const ran = path.join(l.home, 'ran');
    fs.writeFileSync(path.join(l.env.HOME, 'bin', 'claude'), `#!/bin/sh\necho x >> '${ran}'\necho '{"loggedIn":false}'\n`, { mode: 0o755 });
    const told = [];
    await hub(l, async w => (told.push(w), true), async () => false).tellLogin();
    assert.deepEqual([told, fs.existsSync(ran)], [[], false]);
    await hub(l, async w => (told.push(w), true)).tellLogin();
    assert.deepEqual([told, fs.existsSync(ran)], [['none'], true]);
  });
  it('closing the helper ends a Claude Code that hangs', async () => {
    const l = laptop();
    fs.writeFileSync(path.join(l.env.HOME, 'bin', 'claude'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
    const h = hub(l, async () => assert.fail('nothing to say'));
    const t = Date.now();
    const telling = h.tellLogin();
    setTimeout(() => h.close(), 500);
    await telling;
    assert.ok(Date.now() - t < 5000);
  });
});

describe('the board', () => {
  let team, owner, kabir;
  before(async () => {
    team = await freshTeam();
    owner = team.owner;
    kabir = await team.add('Kabir');
  });
  after(() => team.cleanup([owner, kabir]));

  it('takes only the five words, keeps only the word and when, and only for the laptop that says it', async () => {
    assert.ok(CAN.includes('logins'));
    const sent = [];
    const call = kabir.call.bind(kabir);
    kabir.call = (kind, fn, args) => (kind === 'mutation' && sent.push(args), call(kind, fn, args));
    assert.equal(await kabir.sayLogin('ccd'), true);
    kabir.call = call;
    assert.deepEqual(sent, [{ how: 'ccd' }], 'one word leaves the laptop');
    for (const w of WORDS) await kabir.sayLogin(w);
    await assert.rejects(call('mutation', api.team.sayLogin, { how: 'secret-account' }));
    await assert.rejects(call('mutation', api.team.sayLogin, { how: 'ccd', account: 'secret-account' }));
    assert.deepEqual((await owner.logins()).map(p => Object.keys(p)), [['id', 'said'], ['id', 'said']]);
  });

  it('a helper with a chat open says it by itself, through its own board', async () => {
    const l = laptop({ ccd: true });
    writeLocks(kabir.dir, DEFAULT_LOCKS);
    const backend = openBackend(kabir.dir);
    const h = new LineHub({ home: kabir.dir, backend, answerer: new Answerer({ home: kabir.dir, backend, env: l.env }), tickMs: 50, isChatAlive: () => true }).start();
    try {
      await waitFor(async () => (await owner.logins()).some(p => p.id === kabir.identity.pid && p.said[0] === 'ccd'));
      // Later, on its own clock: the account's gone, and the next look says so.
      fs.writeFileSync(path.join(l.env.HOME, '.config', 'ccd', 'config.json'), '{}');
      fs.writeFileSync(path.join(l.env.HOME, 'bin', 'claude'), `#!/bin/sh\necho '{"loggedIn":false}'\n`, { mode: 0o755 });
      h.loginAgain = 0;
      await waitFor(async () => (await owner.logins()).some(p => p.id === kabir.identity.pid && p.said[0] === 'none'));
    } finally {
      await h.close();
    }
  });

  it('a word from long ago is not known any more; an admin and the owner’s own agent don’t read any', async () => {
    await kabir.sayLogin('ccd');
    const word = async () => (await owner.logins()).find(p => p.id === kabir.identity.pid)?.said;
    const age = days => admin().mutation(api.devtools.ageLogin, { did: kabir.identity.did, ms: days * 86_400_000 });
    await age(13);
    assert.deepEqual(await word(), ['ccd']);
    await age(2);
    assert.deepEqual(await word(), [null]);
    await kabir.sayLogin('ccd');
    assert.deepEqual(await word(), ['ccd'], 'said again: known again');
    const ana = await team.add('Ana', { role: 'admin' });
    const agent = new Client(tmpHome());
    await agent.join(team.url, await owner.invite({ kind: 'agent', name: 'Studio' }));
    for (const c of [ana, agent]) await assert.rejects(c.logins(), e => e.code === 'forbidden');
    assert.equal((await owner.logins()).length, 3, 'the agent isn’t listed as a person');
    // Cut off, a laptop's word is gone; removed, so is the person.
    await ana.sayLogin('none');
    await owner.removeDevice(ana.identity.did);
    assert.deepEqual((await owner.logins()).find(p => p.id === ana.identity.pid)?.said, []);
    await owner.removePerson(ana.identity.pid);
    assert.equal((await owner.logins()).some(p => p.id === ana.identity.pid), false);
    await Promise.all([ana.close(), agent.close()]);
  });

  it('only the owner reads it; a laptop that said nothing is not known', async () => {
    await kabir.sayLogin('none');
    await assert.rejects(kabir.logins(), e => e.code === 'forbidden');
    const said = Object.fromEntries((await owner.logins()).map(p => [p.id, p.said]));
    assert.deepEqual([said[owner.identity.pid], said[kabir.identity.pid]], [[null], ['none']]);
  });

  it('`telepathy people` says it to the owner and to nobody else', async () => {
    await owner.sayLogin('ccd');
    await kabir.sayLogin('ccd');
    const people = (c, ...more) => spawnSync(process.execPath, ['--no-warnings', CLI, 'people', ...more], { encoding: 'utf8', env: { ...process.env, TELEPATHY_HOME: c.dir } });
    assert.match(people(owner).stdout, /Everyone on your team already uses ccd/);
    assert.match(JSON.parse(people(owner, '--json').stdout).agents.join(), /Everyone on your team already uses ccd/);
    assert.deepEqual(Object.keys(JSON.parse(people(kabir, '--json').stdout)), ['people']);
    const theirs = people(kabir);
    assert.equal(theirs.status, 0, theirs.stderr);
    assert.doesNotMatch(theirs.stdout, /ccd/);
  });

  it('a board that doesn’t keep it is never asked, and the list is as it was', async () => {
    const asked = [];
    const old = { keepsLogins: owner.keepsLogins, boardCan: async () => false, call: async (...a) => asked.push(a) };
    assert.equal(await owner.sayLogin.call(old, 'ccd'), false);
    assert.equal(await owner.logins.call(old), null);
    assert.deepEqual(asked, []);
  });
});
