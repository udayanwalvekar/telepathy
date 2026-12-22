// Code Red, the team's one switch (convex/codeRed.ts, src/code-red.js).
//   - only the owner's Touch ID switches it on: not their laptop's pass, the helper's socket or a make-believe terminal;
//     the owner and the people on the off list can switch it off
//   - an off names the Code Red it means to stop, so an old one that arrives late, after a newer on, changes nothing;
//     an on that waited (in a laptop that was offline, say) can't undo someone's off
//   - the owner sees who changed it, when, and which laptops heard; the off list sees how many; others see neither
//   - a stop-only key for another tool can look and stop, never start, over plain HTTP; junk at that door never turns a
//     real stop away
//   - every laptop follows the switch live, ignores anything older than what it already heard (after a restart too),
//     and never takes a read that failed for "off"
//   - the command says what it knows, and "can't tell" when the board doesn't answer
// Each module is taken whole (import * as), so on a board or a laptop without Code Red each test fails by itself.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { anyApi, makeFunctionReference } from 'convex/server';
import { ConvexClient } from 'convex/browser';
import { BoardSession, newBrowserKey, tokenFrom } from '../board/session.js';
import * as backends from '../src/backend.js';
import { Client } from '../src/client.js';
import { sha256 } from '../src/crypto.js';
import * as line from '../src/line.js';
import * as scrubbing from '../src/scrub.js';
import { admin, freshTeam, testDeployment, tmpHome, waitFor } from './convex-helpers.js';
import { ROOT } from './sandbox.js';
import { newTouchKey, publicOf, signOn, standInTouch } from './touch-id-standin.mjs';

const api = anyApi.codeRed;
const CLI = path.join(ROOT, 'src', 'cli.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const codeRed = () => import('../src/code-red.js'); // only the laptop's tests need it
const refusedWith = code => e => {
  assert.equal(e.code, code, `${e.code}: ${e.message}`);
  return true;
};

// ---- What the board's functions do, called as a laptop calls them ----
const status = c => c.call('query', api.status);
const FINGER = newTouchKey(); // the owner's, in the first board's tests
const setOnKey = (key = FINGER, label = 'Udayan’s laptop') => admin().mutation(api.setOnKey, { public_key: publicOf(key), label });
/** What `c` sends to switch it on: signed for the switch as it is now, with anything in `over` signed differently. */
async function onArgs(c, over = {}, key = FINGER) {
  const { state } = await status(c);
  const what = { board: testDeployment().url, version: over.seen ?? state.version, activation: state.activation, at: Date.now(), ...over };
  return { seen: what.version, at: what.at, sig: signOn(key, what) };
}
const switchOn = async (c, over) => c.call('mutation', api.on, await onArgs(c, over));
const switchOff = (c, activation) => c.call('mutation', api.off, { activation });
const setOffList = (c, who, listed) => c.call('mutation', api.setOffList, { id: who.identity.pid, listed });
/** Whatever an earlier test left: off. */
async function allOff(owner) {
  const { state } = await status(owner);
  if (state.on) await switchOff(owner, state.activation);
}
/** A table's rows as the project's owner sees them in Convex's own dashboard. */
async function rows(table) {
  const { page } = await admin().query(makeFunctionReference('_system/cli/tableData'), { table, order: 'asc', paginationOpts: { numItems: 200, cursor: null } });
  return page;
}

describe('Code Red: the switch on the board', () => {
  let team, owner, kabir, meera, riya, agent, clients;
  const extra = [];
  before(async () => {
    team = await freshTeam();
    owner = team.owner;
    kabir = await team.add('Kabir'); // on the off list
    meera = await team.add('Meera'); // not
    riya = await team.add('Riya', { role: 'admin' });
    agent = await team.add('Studio Mac', { kind: 'agent' }); // the owner's own agent
    clients = [owner, kabir, meera, riya, agent];
    await setOffList(owner, kabir, true);
    await setOnKey();
  });
  beforeEach(() => allOff(owner));
  after(async () => {
    for (const s of extra) await s.close();
    await team.cleanup(clients);
  });

  it('starts off, never switched on', async () => {
    assert.deepEqual((await status(meera)).state, { on: false, version: 0, activation: null, changed_at: 0, changed_by: null, changed_by_key: null });
  });

  it('only the owner can switch it on: not a member, an admin, their own agent, the off list or a browser, even with the finger’s yes', async () => {
    for (const [who, c] of Object.entries({ member: meera, admin: riya, 'the owner’s agent': agent, 'off list': kabir }))
      await assert.rejects(switchOn(c), refusedWith('forbidden'), who);
    const { url } = await owner.boardLink();
    const convex = new ConvexClient(team.url, { unsavedChangesWarning: false });
    const s = new BoardSession(convex, await newBrowserKey(), {});
    extra.push(convex);
    await s.redeem(tokenFrom(new URL(url).hash), 'Test browser');
    await s.signIn();
    await assert.rejects(convex.mutation(api.on, { pass: s.pass, ...(await onArgs(owner)) }), e => e.data?.code === 'read-only');
    s.close();
    assert.equal((await status(owner)).state.on, false);
    const r = await switchOn(owner);
    assert.equal(r.changed, true);
    assert.equal(r.state.on, true);
    assert.match(r.state.activation, /^cr_[0-9a-f]{24}$/);
  });

  it('the owner’s pass isn’t enough: on takes their Touch ID, for this board and this switch', async () => {
    const { state } = await status(owner);
    const good = await onArgs(owner);
    const call = args => owner.call('mutation', api.on, args);
    await assert.rejects(call({ seen: good.seen, at: good.at }), refusedWith('touch-id'), 'no yes at all');
    for (const [what, args] of Object.entries({
      junk: { ...good, sig: 'AAAA' },
      'a key of its own': await onArgs(owner, {}, newTouchKey()),
      'a yes for another board': await onArgs(owner, { board: 'https://other-team-1.convex.cloud' }),
      'a yes for another activation': await onArgs(owner, { activation: 'cr_' + '0'.repeat(24) }),
      'a yes for another moment': { ...good, at: good.at + 1 },
    }))
      await assert.rejects(call(args), refusedWith('touch-id'), what);
    assert.deepEqual((await status(owner)).state, state);
    // Nor can a pass put a key there: that takes the project's own key, and even then it never replaces one.
    await assert.rejects(owner.call('mutation', api.setOnKey, { public_key: publicOf(newTouchKey()), label: 'Mine' }));
    await assert.rejects(setOnKey(newTouchKey(), 'Mine'), e => e.data?.code === 'exists');
    assert.equal((await setOnKey()).changed, false);
    assert.equal((await status(owner)).on_with.key.public_key, publicOf(FINGER));
    assert.equal((await status(kabir)).on_with, undefined);
    assert.equal((await call(good)).changed, true);
  });

  it('a yes works once: sent again while it’s on it changes nothing, and after an off it’s refused', async () => {
    const yes = await onArgs(owner);
    const { state } = await owner.call('mutation', api.on, yes);
    const again = await owner.call('mutation', api.on, yes);
    assert.deepEqual([again.changed, again.state], [false, state]);
    await switchOff(kabir, state.activation);
    await assert.rejects(owner.call('mutation', api.on, yes), refusedWith('changed'));
    // Nor with the new version claimed around the old signature.
    await assert.rejects(owner.call('mutation', api.on, { ...yes, seen: (await status(owner)).state.version }), refusedWith('touch-id'));
    assert.equal((await status(owner)).state.on, false);
  });

  it('the owner and the off list can switch it off; nobody else, nor someone taken off the list or the team', async () => {
    let { state } = await switchOn(owner);
    for (const c of [meera, riya, agent]) await assert.rejects(switchOff(c, state.activation), refusedWith('forbidden'));
    assert.equal((await status(owner)).state.on, true);
    const r = await switchOff(kabir, state.activation);
    assert.equal(r.changed, true);
    assert.equal(r.state.on, false);
    assert.equal(r.state.changed_by.name, 'Kabir');

    ({ state } = await switchOn(owner));
    assert.equal((await switchOff(owner, state.activation)).state.on, false);

    // Off the list: refused from that moment.
    await setOffList(owner, kabir, false);
    ({ state } = await switchOn(owner));
    await assert.rejects(switchOff(kabir, state.activation), refusedWith('forbidden'));
    await setOffList(owner, kabir, true);
    // Off the team, still in the list's rows: refused too.
    const vikram = await team.add('Vikram');
    extra.push(vikram);
    await setOffList(owner, vikram, true);
    assert.ok((await status(owner)).can_switch_off.some(p => p.name === 'Vikram'));
    await owner.removePerson(vikram.identity.pid);
    await assert.rejects(switchOff(vikram, state.activation), refusedWith('cut-off'));
    assert.ok(!(await status(owner)).can_switch_off.some(p => p.name === 'Vikram'));
    assert.equal((await status(owner)).state.on, true);
  });

  it('only the owner keeps the off list and the keys', async () => {
    for (const c of [kabir, meera, riya, agent]) {
      await assert.rejects(setOffList(c, meera, true), refusedWith('forbidden'));
      await assert.rejects(c.call('mutation', api.addKey, { hash: sha256('x'), name: 'Mine' }), refusedWith('forbidden'));
      await assert.rejects(c.call('mutation', api.removeKey, { id: 'x' }), refusedWith('forbidden'));
    }
    await assert.rejects(owner.call('mutation', api.setOffList, { id: 'p_' + '0'.repeat(24), listed: true }), refusedWith('no-person'));
  });

  it('a delayed old off, sent again after a newer on, changes nothing', async () => {
    const first = (await switchOn(owner)).state;
    const old = { activation: first.activation };
    assert.equal((await kabir.call('mutation', api.off, old)).changed, true);
    const second = (await switchOn(owner)).state;
    assert.notEqual(second.activation, first.activation);
    // The very same call again, from the off list and from the owner.
    for (const c of [kabir, owner]) {
      const late = await c.call('mutation', api.off, old);
      assert.equal(late.changed, false);
      assert.deepEqual(late.state, second);
    }
    assert.deepEqual((await status(owner)).state, second);
  });

  it('a delayed on can’t undo an off: too old, or it saw an older switch', async () => {
    const seen = (await status(owner)).state.version;
    await assert.rejects(switchOn(owner, { at: Date.now() - 61_000 }), refusedWith('stale'));
    const { state } = await switchOn(owner, { seen });
    await switchOff(kabir, state.activation);
    await assert.rejects(switchOn(owner, { seen }), refusedWith('changed'));
    await assert.rejects(switchOn(owner, { seen: seen + 1 }), refusedWith('changed'));
    assert.equal((await status(owner)).state.on, false);
  });

  it('on while it’s on keeps the same activation, and every change is later than the one before', async () => {
    const a = (await switchOn(owner)).state;
    const again = await switchOn(owner);
    assert.equal(again.changed, false);
    assert.deepEqual(again.state, a);
    const times = [a.changed_at];
    for (let i = 0; i < 4; i++) {
      const { state } = await status(owner);
      const r = state.on ? await switchOff(owner, state.activation) : await switchOn(owner);
      assert.equal(r.state.version, state.version + 1);
      times.push(r.state.changed_at);
    }
    for (let i = 1; i < times.length; i++) assert.ok(times[i] > times[i - 1], times.join(' '));
    // Off when it's off already: no change, no new version.
    await allOff(owner);
    const { state } = await status(owner);
    const r = await switchOff(kabir, state.activation);
    assert.equal(r.changed, false);
    assert.deepEqual(r.state, state);
  });

  it('two offs at once make one change', async () => {
    const { state } = await switchOn(owner);
    const both = await Promise.all([switchOff(kabir, state.activation), switchOff(owner, state.activation)]);
    assert.deepEqual(both.map(r => r.changed).sort(), [false, true]);
    assert.equal((await status(owner)).state.version, state.version + 1);
  });

  it('the owner sees who changed it, when and which laptops heard; the off list only how many; others neither', async () => {
    const { state } = await switchOn(owner);
    const { state: off } = await switchOff(kabir, state.activation);
    const o = await status(owner);
    assert.deepEqual(o.may, { on: true, off: true });
    assert.deepEqual(o.changes.slice(0, 2), [
      { on: false, at: off.changed_at, by: 'Kabir', key: null },
      { on: true, at: state.changed_at, by: 'Udayan', key: null },
    ]);
    assert.equal(o.laptops.length, o.laptops_total);
    assert.deepEqual(o.off_list.map(p => p.name), ['Kabir']);
    const k = await status(kabir);
    assert.deepEqual(k.may, { on: false, off: true });
    assert.equal(k.laptops_total, o.laptops_total);
    for (const f of ['laptops', 'off_list', 'keys', 'changes']) assert.equal(k[f], undefined, f);
    for (const c of [meera, riya]) {
      const m = await status(c);
      assert.deepEqual(m.may, { on: false, off: false });
      assert.equal(m.state.on, false);
      assert.deepEqual(m.can_switch_off.map(p => p.name).sort(), ['Kabir', 'Udayan']);
      for (const f of ['laptops', 'laptops_heard', 'laptops_total', 'off_list', 'keys', 'changes']) assert.equal(m[f], undefined, f);
    }
  });

  it('a laptop counts as having heard only for the change it says, and starts over at the next', async () => {
    const { state } = await switchOn(owner);
    assert.equal((await status(owner)).laptops_heard, 0);
    assert.equal((await meera.call('mutation', api.heard, { version: state.version })).counted, true);
    assert.equal((await meera.call('mutation', api.heard, { version: state.version })).counted, true); // twice counts once
    assert.equal((await kabir.call('mutation', api.heard, { version: state.version - 1 })).counted, false);
    assert.equal((await kabir.call('mutation', api.heard, { version: state.version + 1 })).counted, false);
    const s = await status(owner);
    assert.equal(s.laptops_heard, 1);
    assert.deepEqual(s.laptops.filter(l => l.heard).map(l => l.id), [meera.identity.did]);
    await switchOff(kabir, state.activation);
    assert.equal((await status(owner)).laptops_heard, 0);
  });
});

// ---- The stop-only key, over real HTTP ----

describe('Code Red: a stop-only key for another tool', () => {
  let team, owner, site, clients;
  const KEY = 'tps_' + '0123456789abcdef'.repeat(2);
  const http = async (method, route, { key = KEY, body } = {}) => {
    const r = await fetch(`${site}${route}`, {
      method,
      headers: { ...(key === null ? {} : { authorization: key.startsWith('Basic') ? key : `Bearer ${key}` }) },
      ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
    });
    const text = await r.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: r.status, json, headers: r.headers, text };
  };
  before(async () => {
    team = await freshTeam();
    owner = team.owner;
    site = owner.site;
    clients = [owner];
    await setOnKey();
    await owner.call('mutation', api.addKey, { hash: sha256(KEY), name: 'Alfred' });
  });
  beforeEach(async () => {
    await admin().mutation(anyApi.devtools.clearLimits, {});
    await allOff(owner);
  });
  after(() => team.cleanup(clients));

  it('looks, stops, and the owner sees which key did', async () => {
    const { state } = await switchOn(owner);
    const look = await http('GET', '/code-red');
    assert.equal(look.status, 200);
    assert.equal(look.headers.get('cache-control'), 'no-store');
    assert.deepEqual(look.json, { changed: false, on: true, activation: state.activation, changed_at: state.changed_at });
    const off = await http('POST', '/code-red/off', { body: { activation: look.json.activation } });
    assert.equal(off.status, 200);
    assert.equal(off.json.changed, true);
    assert.equal(off.json.on, false);
    const s = await status(owner);
    assert.equal(s.state.on, false);
    assert.equal(s.state.changed_by, null);
    assert.equal(s.state.changed_by_key, 'Alfred');
    assert.equal(s.changes[0].key, 'Alfred');
    assert.ok(s.keys[0].used_at >= state.changed_at);
    // The same off again: off already, nothing changed.
    const twice = await http('POST', '/code-red/off', { body: { activation: look.json.activation } });
    assert.equal(twice.status, 200);
    assert.equal(twice.json.changed, false);
  });

  it('can’t switch it on, by any road', async () => {
    const { state } = await status(owner);
    for (const [method, route, body] of [
      ['POST', '/code-red/on', { on: true }],
      ['POST', '/code-red/on', undefined],
      ['PUT', '/code-red', { on: true }],
      ['POST', '/code-red', { on: true }],
      ['PATCH', '/code-red', { on: true }],
      ['POST', '/code-red/off', { on: true }],
      ['POST', '/code-red/off', { on: true, activation: state.activation ?? 'cr_' + '0'.repeat(24) }],
      ['GET', '/code-red?on=true', undefined],
    ]) {
      const r = await http(method, route, { body });
      assert.notEqual(r.json?.on, true, `${method} ${route}`);
      assert.equal((await status(owner)).state.on, false, `${method} ${route} → ${r.status}`);
    }
    // The key as a pass, and as an invite.
    const now = (await status(owner)).state;
    await assert.rejects(owner.convex.mutation(api.on, { pass: KEY, seen: now.version, at: Date.now() }), e => e.data?.code === 'no-pass');
    await assert.rejects(owner.convex.mutation(api.off, { pass: KEY, activation: 'cr_' + '0'.repeat(24) }), e => e.data?.code === 'no-pass');
    assert.equal((await owner.convex.query(api.status, { pass: KEY })).status, 'no-pass');
    const thief = new Client(tmpHome());
    clients.push(thief);
    await assert.rejects(thief.join(team.url, KEY, { name: 'Thief' }), refusedWith('bad-invite'));
    assert.deepEqual((await status(owner)).state, now);
  });

  it('an old off sent again after a newer on is told so, and changes nothing', async () => {
    const first = (await switchOn(owner)).state;
    const old = { body: JSON.stringify({ activation: first.activation }) };
    assert.equal((await http('POST', '/code-red/off', old)).json.changed, true);
    const second = (await switchOn(owner)).state;
    const late = await http('POST', '/code-red/off', old);
    assert.equal(late.status, 409);
    assert.equal(late.json.error, 'newer-on');
    assert.equal(late.json.changed, false);
    assert.equal(late.json.on, true);
    assert.deepEqual((await status(owner)).state, second);
  });

  it('a wrong, removed, malformed or missing key gets nowhere; an off that names nothing changes nothing', async () => {
    const { state } = await switchOn(owner);
    const body = { activation: state.activation };
    for (const key of ['tps_' + 'f'.repeat(32), 'tps_short', KEY.toUpperCase(), 'tp_' + '0'.repeat(32), 'Basic abc', '', null]) {
      for (const r of [await http('GET', '/code-red', { key }), await http('POST', '/code-red/off', { key, body })]) {
        assert.equal(r.status, 401, `${key}: ${r.text}`);
        assert.ok(!('on' in (r.json ?? {})) && !r.text.includes(state.activation), 'says nothing about the switch');
      }
    }
    for (const bad of [undefined, '', 'not json', '{}', 'null', { activation: 7 }, { activation: 'cr_x' }, { activation: state.activation, pad: 'x'.repeat(2000) }])
      assert.equal((await http('POST', '/code-red/off', { body: bad })).status, 400, JSON.stringify(bad)?.slice(0, 40));
    assert.equal((await status(owner)).state.on, true);
    const { keys } = await status(owner);
    const spare = 'tps_' + 'ab'.repeat(16);
    await owner.call('mutation', api.addKey, { hash: sha256(spare), name: 'Old tool' });
    await assert.rejects(owner.call('mutation', api.addKey, { hash: sha256(spare + 'x'), name: 'old TOOL' }), refusedWith('exists'));
    assert.equal((await http('GET', '/code-red', { key: spare })).status, 200);
    const mine = (await status(owner)).keys.find(k => !keys.some(x => x.id === k.id));
    await owner.call('mutation', api.removeKey, { id: mine.id });
    assert.equal((await http('POST', '/code-red/off', { key: spare, body })).status, 401);
    assert.equal((await status(owner)).state.on, true);
  });

  it('a flood of junk, late offs, or looks while it’s off is slowed down; while it’s on a real key can always look and stop it', async () => {
    const knock = {
      junk: () => http('GET', '/code-red', { key: 'tps_' + 'f'.repeat(32) }),
      'late offs': () => http('POST', '/code-red/off', { body: { activation: 'cr_' + '0'.repeat(24) } }),
      looks: () => http('GET', '/code-red'),
    };
    for (const what of Object.keys(knock)) {
      if (what !== 'looks') await switchOn(owner);
      let slowed = null;
      // Counted per minute, so a minute turning over mid-flood only means a few more knocks.
      for (let i = 0; i < 9 && !slowed; i++)
        slowed = (await Promise.all(Array.from({ length: 10 }, knock[what]))).find(r => r.status === 429);
      assert.ok(slowed, `${what}: never told to slow down`);
      assert.ok(Number(slowed.headers.get('retry-after')) >= 1);
      if (what === 'looks') await switchOn(owner);
      const looks = await Promise.all(Array.from({ length: 40 }, knock.looks));
      assert.deepEqual([...new Set(looks.map(r => r.status))], [200], `${what}: a look while it’s on was turned away`);
      const off = await http('POST', '/code-red/off', { body: { activation: looks[0].json.activation } });
      assert.equal(off.status, 200, off.text);
      assert.equal(off.json.changed, true);
      await admin().mutation(anyApi.devtools.clearLimits, {});
    }
  });

  it('the board keeps only the key’s hash', async () => {
    const [row] = await rows('codeRedKeys');
    assert.equal(row.hash, sha256(KEY));
    for (const t of ['codeRedKeys', 'codeRed', 'log', 'limits']) assert.ok(!JSON.stringify(await rows(t)).includes(KEY), t);
  });

  it('a key in a file never reaches the answerer: it’s taken out like any other secret', () => {
    const { text, count } = scrubbing.scrub(`the stop key is ${KEY} ok`);
    assert.ok(!text.includes(KEY), text);
    assert.equal(count, 1);
  });
});

// ---- The laptop ----

describe('Code Red: a laptop follows it', () => {
  const state = (on, changed_at, version = 1, more = {}) => ({ on, version, activation: 'cr_' + String(version).padStart(24, '0'), changed_at, changed_by: { id: 'p_k', name: 'Kabir' }, changed_by_key: null, ...more });
  /** A laptop whose board says whatever the test says. */
  function stub(dir, { answer = () => ({ status: 'ok', counted: true }) } = {}) {
    const subs = [];
    const calls = [];
    return {
      dir,
      pass: 'pass',
      identity: { did: 'd_1', pid: 'p_me', name: 'Udayan' },
      convex: {
        onUpdate(fn, args, onResult, onError) {
          const sub = { args, onResult, onError, open: true };
          subs.push(sub);
          return () => (sub.open = false);
        },
      },
      async call(kind, fn, args) {
        calls.push({ kind, args });
        return answer(kind, args);
      },
      subs,
      calls,
      say: r => subs.at(-1).onResult(r),
    };
  }
  after(() => {
    for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const made = [];
  const dirOf = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'telepathy-code-red-'));
    made.push(d);
    return d;
  };

  it('anything older than what it heard is ignored, after a restart too', async () => {
    const { followCodeRed } = await codeRed();
    const dir = dirOf();
    const c = stub(dir);
    const got = [];
    const stop = followCodeRed(c, s => got.push(s));
    c.say({ status: 'ok', state: state(false, 1000, 2) });
    c.say({ status: 'ok', state: state(true, 2000, 3) });
    c.say({ status: 'ok', state: state(false, 1000, 2) }); // the old off, late
    assert.deepEqual(got.map(s => [s.on, s.changed_at]), [[false, 1000], [true, 2000]]);
    assert.equal(got[1].changed_by.name, 'Kabir');
    stop();
    assert.equal(c.subs[0].open, false);
    c.say({ status: 'ok', state: state(false, 9000, 9) }); // after it stopped: nothing
    assert.equal(got.length, 2);

    // The same laptop, started again.
    const c2 = stub(dir);
    const got2 = [];
    followCodeRed(c2, s => got2.push(s));
    c2.say({ status: 'ok', state: state(false, 1000, 2) });
    assert.deepEqual(got2, []);
    c2.say({ status: 'ok', state: state(false, 3000, 4) });
    assert.deepEqual(got2.map(s => [s.on, s.changed_at]), [[false, 3000]]);
    // A board put back from a backup counts from a lower version, but its clock goes on: that off is heard.
    c2.say({ status: 'ok', state: state(true, 4000, 5) });
    c2.say({ status: 'ok', state: state(false, 5000, 2) });
    assert.equal(got2.at(-1).on, false);
    assert.equal(fs.statSync(path.join(dir, 'code-red.json')).mode & 0o777, 0o600);
  });

  it('a read that failed says nothing: never "off"', async () => {
    const { followCodeRed } = await codeRed();
    const c = stub(dirOf());
    const got = [];
    followCodeRed(c, s => got.push(s));
    c.say({ status: 'ok', state: state(true, 2000, 3) });
    for (const r of [undefined, null, {}, { status: 'no-pass' }, { status: 'cut-off' }, { status: 'pending' }, { status: 'ok' }]) c.say(r);
    c.subs[0].onError?.(new Error("Could not find public function for 'codeRed:live'"));
    assert.deepEqual(got.map(s => s.on), [true]);
  });

  it('every look asks the board again: an old answer Convex still holds is never read as the switch', async () => {
    const { readCodeRed, switchOffCodeRed } = await codeRed();
    let now = state(false, 1000, 1);
    // Convex's client answers a query it already holds an answer for from memory, however old.
    const held = new Map();
    const c = stub(dirOf(), {
      answer: (kind, args) => {
        if (kind === 'mutation') return { status: 'ok', changed: true, state: state(false, 3000, 3) };
        const k = JSON.stringify(args);
        if (!held.has(k)) held.set(k, { status: 'ok', may: { on: false, off: true }, can_switch_off: [], state: now });
        return held.get(k);
      },
    });
    assert.equal((await readCodeRed(c)).state.on, false);
    now = state(true, 2000, 2);
    assert.equal((await readCodeRed(c)).state.on, true);
    assert.equal((await switchOffCodeRed(c)).changed, true, 'the off was sent');
  });

  it('an off that met a newer on is never told as off; a board without Code Red says so', async () => {
    const { codeRedCommand, switchOffCodeRed, readCodeRed } = await codeRed();
    const base = { status: 'ok', may: { on: false, off: true }, can_switch_off: [] };
    const c = stub(dirOf(), {
      answer: kind => (kind === 'query' ? { ...base, state: state(true, 1000, 1) } : { status: 'ok', changed: false, state: state(true, 3000, 3) }),
    });
    const lost = await switchOffCodeRed(c);
    assert.deepEqual([lost.changed, lost.state.on], [false, true]);
    assert.deepEqual(c.calls.filter(x => x.kind === 'mutation').map(x => x.args.activation), [state(true, 1000, 1).activation], 'it named the one it saw');
    // What the command makes of it, in this process: said as a failure, and as still on.
    const { log } = console;
    const said = [];
    console.log = l => said.push(l);
    try {
      await codeRedCommand(c, ['off'], { json: true, out: o => said.push(JSON.stringify(o)), names: async () => () => null });
    } finally {
      console.log = log;
      assert.equal(process.exitCode, 1);
      process.exitCode = undefined;
    }
    assert.equal(said.length, 1);
    assert.deepEqual([JSON.parse(said[0]).code, JSON.parse(said[0]).code_red], ['newer-on', 'on']);
    const old = stub(dirOf(), {
      answer: () => {
        throw Object.assign(new Error("[CONVEX Q(codeRed:status)] Server Error Could not find public function for 'codeRed:status'. Did you forget to run `npx convex dev`?"), { code: 'error' });
      },
    });
    await assert.rejects(readCodeRed(old), refusedWith('old-board'));
    await assert.rejects(switchOffCodeRed(old), refusedWith('old-board'));
  });

  it('the helper tells every chat: on attaching, and at each change, once', async () => {
    let hear;
    const asked = [];
    const board = { status: 'ok', may: { on: true, off: true }, can_switch_off: [{ id: 'p_k', name: 'Kabir' }] };
    let lost = false; // someone switched it on again just before the off
    const backend = {
      joined: true,
      me: 'Udayan',
      pid: 'p_me',
      connect: (_, { onCodeRed }) => ((hear = onCodeRed), () => {}),
      people: async () => ({ people: [{ id: 'p_k', name: 'Kabir' }, { id: 'p_me', name: 'Udayan' }], devices: [] }),
      codeRed: {
        read: async () => ({ ...board, state: state(true, 1, 1) }),
        off: async () => {
          asked.push('off');
          return lost ? { changed: false, state: state(true, 4000, 4) } : { changed: true, state: state(false, 3000, 3, { changed_by: { id: 'p_me', name: 'Udayan' } }) };
        },
        heard: async () => ({ ...board, state: state(false, 3000, 3), laptops_heard: 2, laptops_total: 3, laptops: [{ id: 'd_1', person_id: 'p_me', heard: true }, { id: 'd_2', person_id: 'p_k', heard: false }, { id: 'd_3', person_id: 'p_k', heard: true }] }),
      },
    };
    const answerer = { list: () => [], pump: async () => {}, working: false, close: async () => {} };
    const hub = new line.LineHub({ home: dirOf(), backend, answerer }).start();
    try {
      const seat = session => {
        const events = [];
        const c = hub.attach({ session, pid: process.pid, emit: e => events.push(e) });
        return { red: () => events.filter(e => e.type === 'code-red'), result: req => events.find(e => e.type === 'result' && e.req === req), ...c };
      };
      const [a, b] = [seat('a'), seat('b')];
      assert.deepEqual([a.red(), b.red()], [[], []], 'nothing known yet, nothing said');
      hear(state(true, 2000, 2));
      await waitFor(() => a.red().length && b.red().length);
      const late = seat('late');
      for (const s of [a, b, late]) {
        assert.equal(s.red().length, 1);
        assert.equal(s.red()[0].on, true);
        assert.equal(s.red()[0].by, 'Kabir');
      }
      hear(state(true, 2000, 2)); // the line opened again: nothing new
      hear(state(false, 3000, 3));
      await waitFor(() => [a, b, late].every(s => s.red().at(-1).on === false));
      for (const s of [a, b, late]) assert.deepEqual(s.red().map(e => e.on), [true, false]);

      await a.onLine(JSON.stringify({ req: 1, op: 'code-red', do: 'off' }));
      assert.equal(a.result(1).ok, true);
      assert.deepEqual([a.result(1).code_red.on, a.result(1).code_red.changed, a.result(1).code_red.by_me], [false, true, true]);
      await a.onLine(JSON.stringify({ req: 2, op: 'code-red', do: 'on' }));
      assert.deepEqual([a.result(2).ok, a.result(2).code], [false, 'touch-id']);
      await a.onLine(JSON.stringify({ req: 3, op: 'code-red', do: 'status' }));
      assert.equal(a.result(3).code_red.on, true);
      await a.onLine(JSON.stringify({ req: 4, op: 'code-red', do: 'anything else' }));
      assert.ok(a.result(4));
      await a.onLine(JSON.stringify({ req: 5, op: 'code-red', do: 'heard' }));
      assert.deepEqual([a.result(5).code_red.laptops_heard, a.result(5).code_red.laptops_total, a.result(5).code_red.not_yet], [2, 3, ['Kabir (1 of 2 laptops)']], 'the one of Kabir’s that runs things may be the one that heard');
      const { asCodeRed } = await codeRed();
      const mine = heard => asCodeRed({ state: state(true, 1, 1), laptops: heard.map(h => ({ person_id: 'p_me', heard: h })) }, { me: 'p_me', name: () => 'Udayan' }).not_yet;
      assert.deepEqual([mine([false]), mine([true, false]), mine([false, false])], [['your laptop'], ['1 of your 2 laptops'], ['your 2 laptops']], 'your own isn’t called by your name');
      const { heardWords } = await import('../plugin/hooks/code-red.js');
      const agent = asCodeRed({ state: state(true, 1, 1), laptops_heard: 1, laptops_total: 2, laptops: [true, false].map(h => ({ person_id: 'p_s', heard: h })) }, { name: () => 'Studio Mac (Kabir Shah’s agent)' });
      assert.match(heardWords(agent), /Not yet: Studio Mac \(Kabir Shah’s agent\) \(1 of 2 laptops\)\./, 'a long name keeps its count');
      assert.deepEqual(asked, ['off'], 'only a plain off switches it: any program on the laptop can write here');
      lost = true;
      await a.onLine(JSON.stringify({ req: 6, op: 'code-red', do: 'off' }));
      assert.deepEqual([a.result(6).ok, a.result(6).code, a.result(6).code_red.on], [false, 'newer-on', true]);
    } finally {
      await hub.close();
    }
  });
});

// The stand-in finger can't show this: the real program's key has to need one. (Trying the real key would put a window on
// somebody's screen, so its rule is read here, and one real tap is checked by hand.)
it('Code Red: the real program’s key needs a finger, and its window says what it’s for', () => {
  const swift = fs.readFileSync(new URL('../src/touch-id.swift', import.meta.url), 'utf8');
  assert.match(swift, /SecAccessControlCreateWithFlags\(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, \[\.privateKeyUsage, \.biometryAny\]/);
  assert.equal(swift.match(/PrivateKey\(accessControl: rule\)/g).length, 1);
  assert.doesNotMatch(swift, /PrivateKey\(\)|AllowableReuseDuration|\.userPresence|\.devicePasscode/);
  assert.match(swift, /reason = "switch Code Red ON for \\\(team\)"/);
  assert.match(swift, /reason = "let teammates’ tasks run by themselves on this Mac" \+ \(tools\.isEmpty \? "" : ", with your \\\(named\)"\)/);
  assert.equal(swift.match(/localizedReason: reason/g).length, 1);
  // Only read by Apple's compiler, never run.
  if (process.platform !== 'darwin' || spawnSync('/usr/bin/xcode-select', ['-p']).status !== 0) return;
  const read = spawnSync('/usr/bin/swiftc', ['-typecheck', fileURLToPath(new URL('../src/touch-id.swift', import.meta.url))], { encoding: 'utf8' });
  assert.equal(read.status, 0, read.stderr);
});

describe('Code Red: laptops on a real board, and the command', () => {
  let team, owner, kabir, meera, clients, finger;
  /** On, with the finger of the stand-in on the owner's laptop. */
  const switchOn = async () => {
    const r = await run(owner.dir, ['on']);
    assert.equal(r.r?.code_red, 'on', r.out + r.err);
    return status(owner);
  };
  const shown = () => fs.readFileSync(path.join(finger, 'shown.txt'), 'utf8').trim().split('\n');
  /** `telepathy code-red ...` as its own process, on someone's laptop. `terminal`: in a terminal, or what passes for one. */
  const run = (home, words, { json = true, terminal = false } = {}) =>
    new Promise(resolve => {
      const line = [process.execPath, '--no-warnings', CLI, 'code-red', ...words, ...(json ? ['--json'] : [])];
      const [bin, ...args] = !terminal
        ? line
        : process.platform === 'darwin'
          ? ['script', '-q', '/dev/null', ...line]
          : ['script', '-qec', line.map(w => `'${w}'`).join(' '), '/dev/null'];
      const p = spawn(bin, args, { env: { ...process.env, TELEPATHY_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      p.stdout.on('data', d => (out += d));
      p.stderr.on('data', d => (err += d));
      p.on('close', code => {
        let r = null;
        try {
          r = JSON.parse(out.trim().split('\n').at(-1).replace(/^[^{]*/, '')); // a terminal puts its own marks first
        } catch {}
        resolve({ code, out, err, r });
      });
    });
  before(async () => {
    team = await freshTeam();
    owner = team.owner;
    kabir = await team.add('Kabir');
    meera = await team.add('Meera');
    clients = [owner, kabir, meera];
    await setOffList(owner, kabir, true);
    finger = standInTouch(owner.dir);
  });
  beforeEach(() => allOff(owner));
  after(() => team.cleanup(clients));

  it('the Mac that made the team puts its Touch ID key on the board; another laptop’s owner is told what to do', async () => {
    const none = await run(owner.dir, ['on']);
    assert.deepEqual([none.code, none.r.code], [1, 'touch-id'], none.out);
    assert.match(none.r.message, /Run telepathy setup on the computer that made this team/);
    // What setup keeps on that Mac: which board, and the board's own key.
    const { url, adminKey } = testDeployment();
    fs.mkdirSync(path.join(owner.dir, 'owner'), { recursive: true });
    fs.writeFileSync(path.join(owner.dir, 'setup.json'), JSON.stringify({ convex: { kind: 'self-hosted', url } }));
    fs.writeFileSync(path.join(owner.dir, 'owner', 'admin-key'), adminKey);
    await switchOn();
    assert.ok((await status(owner)).on_with.key.label);
    await allOff(owner);
    // The owner sees which Mac's key it is. If that Mac loses it, it says so, and no second key is made.
    const label = (await run(owner.dir, [])).r.on_key.name;
    const handle = path.join(owner.dir, 'touch-id', 'key');
    const kept = fs.readFileSync(handle);
    fs.rmSync(handle);
    const gone = await run(owner.dir, ['on']);
    assert.deepEqual([gone.r.code, gone.r.message.includes(`made on ${label}`), fs.existsSync(handle)], ['other-mac', true, false], gone.out);
    fs.writeFileSync(handle, kept);
    // Another Mac of the owner's: its own Touch ID isn't the one on the board.
    const second = new Client(tmpHome());
    clients.push(second);
    await second.join(url, await owner.invite({ kind: 'laptop' }));
    standInTouch(second.dir);
    const other = await run(second.dir, ['on']);
    assert.deepEqual([other.code, other.r.code, (await status(owner)).state.on], [1, 'other-mac', false], other.out);
    assert.ok(!fs.existsSync(path.join(second.dir, 'touch-id', 'key')), 'no key made there');
    await owner.removeDevice(second.identity.did);
  });

  it('a laptop hears each change live, still after its pass ran out, and the board counts that it heard', async () => {
    const b = backends.openBackend(meera.dir, meera);
    const got = [];
    let ready = false;
    const stop = b.connect(async () => {}, { onReady: () => (ready = true), onCodeRed: s => got.push(s) });
    try {
      await waitFor(() => ready && got.length > 0);
      const { state } = await switchOn(owner);
      await waitFor(() => got.at(-1)?.on === true, 2000);
      await waitFor(async () => (await status(owner)).laptops_heard === 1);
      await sleep(5500); // a pass lasts 4 s on this board
      const r = await switchOff(kabir, state.activation);
      await waitFor(() => got.at(-1)?.changed_at === r.state.changed_at, 3000);
      assert.equal(got.at(-1).on, false);
      assert.equal(got.at(-1).changed_by.name, 'Kabir');
      await waitFor(async () => (await status(owner)).laptops_heard === 1);
      const s = await b.codeRed.read();
      assert.deepEqual([s.state.on, s.can_switch_off.length], [false, 2]);
    } finally {
      stop();
    }
  });

  it('on, off and a look: who may, what changed, and who can stop it', async () => {
    const no = await run(kabir.dir, ['on']);
    assert.equal(no.code, 1);
    assert.equal(no.r.status, 'error');
    assert.equal(no.r.code, 'forbidden');

    // The owner's agent can make the window appear, from a shell or from a make-believe terminal. It can't answer it.
    fs.writeFileSync(path.join(finger, 'no'), '');
    for (const terminal of [false, true]) {
      const before = shown().length;
      const agent = await run(owner.dir, ['on'], { terminal });
      assert.deepEqual([agent.code, agent.r.code, (await status(owner)).state.on], [1, 'touch-id', false], agent.out);
      assert.equal(shown().length, before + 1);
    }
    fs.rmSync(path.join(finger, 'no'));
    const on = await run(owner.dir, ['on']);
    assert.equal(on.code, 0, on.out + on.err);
    assert.equal(shown().at(-1), 'switch Code Red ON for your team');
    assert.deepEqual([on.r.code_red, on.r.changed, on.r.by, on.r.by_me], ['on', true, 'Udayan', true]);

    const [look, refused] = await Promise.all([run(meera.dir, []), run(meera.dir, ['off'])]);
    assert.equal(look.r.code_red, 'on');
    assert.deepEqual([...look.r.can_switch_off].sort(), ['Kabir', 'Udayan']);
    for (const f of ['laptops_heard', 'off_list', 'keys', 'changes']) assert.equal(look.r[f], undefined, f);
    assert.equal(refused.code, 1);
    assert.equal(refused.r.code, 'forbidden');
    assert.equal((await status(owner)).state.on, true);

    // A slip of the finger changes nothing.
    const slip = await run(owner.dir, ['of']);
    assert.equal(slip.code, 1);
    assert.equal((await status(owner)).state.on, true);

    const off = await run(kabir.dir, ['off']);
    assert.equal(off.code, 0, off.out + off.err);
    assert.deepEqual([off.r.code_red, off.r.changed, off.r.by_me], ['off', true, true]);
    assert.equal(off.r.laptops_total, 3);
    assert.equal(off.r.laptops_heard, 0, 'no laptop is listening here, and the answer says so');
    const twice = await run(owner.dir, ['off']);
    assert.equal(twice.code, 0);
    assert.deepEqual([twice.r.code_red, twice.r.changed, twice.r.by], ['off', false, 'Kabir']);
    const words = await run(owner.dir, [], { json: false });
    assert.match(words.out, /Code Red is off\. Kabir switched it off/);
    assert.doesNotMatch(words.out, /All \d+ laptops/);
  });

  it('the off list and the keys, by the owner; a key is saved in a private file and never printed', async () => {
    assert.equal((await run(meera.dir, ['off-list', 'add', 'Meera'])).r.code, 'forbidden');
    assert.equal((await run(owner.dir, ['off-list', 'add', 'Meera'])).code, 0);
    assert.deepEqual((await run(owner.dir, ['off-list'])).r.can_switch_off.sort(), ['Kabir', 'Meera', 'Udayan']);
    assert.equal((await run(owner.dir, ['off-list', 'remove', 'Meera'])).code, 0);
    assert.deepEqual((await status(owner)).off_list.map(p => p.name), ['Kabir']);

    assert.equal((await run(meera.dir, ['keys', 'add', 'Mine'])).r.code, 'forbidden');
    assert.deepEqual(fs.existsSync(path.join(meera.dir, 'stop-keys')) ? fs.readdirSync(path.join(meera.dir, 'stop-keys')) : [], [], 'a refused key leaves no file');
    const made = await run(owner.dir, ['keys', 'add', 'Alfred']);
    assert.equal(made.code, 0, made.out + made.err);
    const dir = path.join(owner.dir, 'stop-keys');
    const [name] = fs.readdirSync(dir);
    const file = path.join(dir, name);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    const key = fs.readFileSync(file, 'utf8').trim();
    assert.match(key, /^tps_[0-9a-f]{32}$/);
    assert.ok(!(made.out + made.err).includes(key), 'never printed');
    assert.ok(made.out.includes(name), 'says where it is');
    const look = () => fetch(`${owner.site}/code-red`, { headers: { authorization: `Bearer ${key}` } });
    assert.equal((await look()).status, 200);
    const listed = await run(owner.dir, ['keys']);
    assert.ok(listed.out.includes('Alfred') && !listed.out.includes(key));
    assert.equal((await run(owner.dir, ['keys', 'remove', 'Alfred'])).code, 0);
    assert.equal((await look()).status, 401);
  });

  it('a board that doesn’t answer is "can’t tell", never off', async () => {
    const home = tmpHome();
    const identity = JSON.parse(fs.readFileSync(path.join(kabir.dir, 'identity.json'), 'utf8'));
    fs.writeFileSync(path.join(home, 'identity.json'), JSON.stringify({ ...identity, url: 'http://127.0.0.1:9' }), { mode: 0o600 });
    for (const x of await Promise.all([run(home, []), run(home, ['off']), run(home, ['off'], { json: false })])) {
      assert.equal(x.code, 1, x.out);
      if (x.r) {
        assert.equal(x.r.status, 'error');
        assert.equal(x.r.code, 'no-answer');
        assert.equal(x.r.code_red, 'unknown');
      }
      assert.match(x.out + x.err, /can’t tell/);
      assert.doesNotMatch(x.out + x.err, /Code Red is off/);
    }
    // The off list and the keys say what they don't know, not something about the switch.
    const [who, key, gone] = await Promise.all([run(home, ['off-list', 'add', 'Meera']), run(home, ['keys', 'add', 'Alfred']), run(home, ['keys', 'remove', 'Alfred'])]);
    for (const x of [who, key, gone]) {
      assert.deepEqual([x.code, x.r.code, x.r.code_red], [1, 'no-answer', undefined], x.out);
      assert.doesNotMatch(x.out, /Code Red is (on|off)/);
    }
    const [name] = fs.readdirSync(path.join(home, 'stop-keys'));
    assert.ok(key.r.message.includes(name), 'the key may work, so its file stays and its path is said');
  });
});
