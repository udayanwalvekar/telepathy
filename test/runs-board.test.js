// Runs on the board (convex/runs.ts): while Code Red is on, a person's laptop may do a task by itself. On a real board:
//   - a run starts only on the board's yes: every reason for a no, one taker (a chat, the other laptop, another run),
//     two at once and ten an hour on one laptop
//   - it goes on only while the board keeps saying yes: an off, a newer on, a cancel, a lapsed lease or two hours end it,
//     and after a no it stays no
//   - its result ends it and the task in one write; after an off nothing it says goes out
//   - every run and its task reach an end somebody hears, also when the laptop goes quiet; a task its laptop couldn't
//     finish can still be taken by its person
//   - only the laptop that started a run can touch it
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { anyApi, makeFunctionReference } from 'convex/server';
import { Client } from '../src/client.js';
import { sha256 } from '../src/crypto.js';
import { listTasks, releaseTask, setTasksFrom, takeTask } from '../src/tasks.js';
import { admin, freshTeam, takeBoardLines, testDeployment, tmpHome, waitFor } from './convex-helpers.js';
import { finger } from './touch-id-standin.mjs';

const api = anyApi.runs;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const HOUR = 3600_000;
const LEASE = 20_000;
const newRid = () => 'r_' + randomBytes(12).toString('hex');
const refusedWith = code => e => {
  assert.equal(e.code, code, `${e.code}: ${e.message}`);
  return true;
};

// ---- What a laptop asks, called as it calls it ----
const start = (c, id, rid = newRid(), over = {}) => c.call('mutation', api.start, { id, rid, at: Date.now(), ...over });
const renew = (c, rid) => c.call('mutation', api.renew, { rid });
const ended = (c, rid, gone, why = 'other') => c.call('mutation', api.ended, { rid, gone, why });
const giveBack = (c, rid) => c.call('mutation', api.giveBack, { rid });
/** A run that was let start: its id. */
async function going(c, id, rid = newRid()) {
  const r = await start(c, id, rid);
  assert.equal(r.ok, true, JSON.stringify(r));
  return rid;
}
/** A table's rows as the project's owner sees them in Convex's own dashboard (a laptop's client may answer the same
 * question twice from memory). */
async function rows(table) {
  const out = [];
  for (let cursor = null; ; ) {
    const r = await admin().query(makeFunctionReference('_system/cli/tableData'), { table, order: 'asc', paginationOpts: { numItems: 200, cursor } });
    out.push(...r.page);
    if (r.isDone) return out;
    cursor = r.continueCursor;
  }
}
let touch; // switches it on with the owner's finger (a stand-in's)
const red = async () => (await rows('codeRed'))[0] ?? { on: false, version: 0 };
/** Switches it on (if it isn't), and says which activation is on. */
async function redOn() {
  const now = await red();
  if (now.on) return now;
  await touch();
  return red();
}
/** Switches it off (if it's on), and says which activation ended. */
async function redOff() {
  const now = await red();
  if (now.on) await owner.call('mutation', anyApi.codeRed.off, { activation: now.activation });
  return now;
}
const run = async rid => (await rows('runs')).find(r => r.rid === rid) ?? null;
const age = (rid, ms) => admin().mutation(anyApi.devtools.ageRun, { rid, ms });
/** Settings only a test board honours, for as long as `f` takes. */
async function withEnv(vars, f) {
  const { url, adminKey } = testDeployment();
  const set = async changes => {
    const r = await fetch(`${url}/api/update_environment_variables`, {
      method: 'POST',
      headers: { authorization: `Convex ${adminKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ changes }),
    });
    assert.ok(r.ok, `setting ${changes.map(c => c.name)}: ${r.status} ${await r.text()}`);
  };
  await set(Object.entries(vars).map(([name, value]) => ({ name, value: String(value) })));
  try {
    return await f();
  } finally {
    await set(Object.keys(vars).map(name => ({ name })));
  }
}

let team, owner, kabir, kabir2, meera;
const all = [];
const RULES = { messaging: [{ from: '*', to: '*' }], limits: { messages_per_hour: 5000, retention_days: 90 } };
before(async () => {
  team = await freshTeam();
  owner = team.owner;
  touch = finger({
    board: testDeployment().url,
    status: () => owner.call('query', anyApi.codeRed.status),
    on: a => owner.call('mutation', anyApi.codeRed.on, a),
    setKey: a => admin().mutation(anyApi.codeRed.setOnKey, a),
  });
  kabir = await team.add('Kabir', { group: 'Product' });
  meera = await team.add('Meera', { group: 'Product' });
  kabir2 = new Client(tmpHome());
  assert.equal((await kabir2.join(team.url, await kabir.invite({ kind: 'laptop' }), { label: 'Kabir’s Mac mini' })).status, 'active');
  await takeBoardLines(kabir);
  all.push(owner, kabir, kabir2, meera);
  for (const c of all) await c.people();
  await owner.setSettings({ rules: RULES });
});
after(() => team?.cleanup(all));
/** Each test starts with Code Red on, no run going, and none in the last hour. */
beforeEach(async () => {
  for (const r of await rows('runs')) {
    if (['running', 'stopping'].includes(r.state)) await ended(all.find(c => c.identity.did === r.did), r.rid, true);
    if (r.startedAt > Date.now() - HOUR) await age(r.rid, 3 * HOUR);
  }
  await redOn();
});

const give = async (text = 'Fix the flaky coupon test', to = 'Kabir', from = owner) => (await from.send(to, text, { kind: 'task' })).id;
const taskOf = async id => (await rows('messages')).find(m => m.mid === id);
/** The task as its sender sees it (a new question each time, so the answer is the board's). */
let asked = 100;
const sent = async () => (await listTasks(owner, { limit: ++asked })).tasks;
const seen = async id => {
  const { state, how, why, result } = (await sent()).find(t => t.id === id).task;
  return { state, how, why, result };
};
const result = (c, id, rid, ends = 'done', text = 'Coupon test fixed.') => c.send(owner.identity.pid, text, { kind: 'result', replyTo: id, session: rid, ends });
const replies = async id => (await rows('messages')).filter(m => m.replyTo === id);

describe('a run starts only on the board’s yes', () => {
  it('yes: the task is taken and the run is made; its sender sees it running, and nothing says which run', async () => {
    const { activation } = await redOn();
    const id = await give();
    const rid = newRid();
    assert.deepEqual(await start(kabir, id, rid), { ok: true, lease_ms: LEASE, run_ms: 2 * HOUR, activation });
    const m = await taskOf(id);
    assert.deepEqual([m.taskState, m.taskHow, m.taskBy, m.taskChat], ['running', 'laptop', kabir.identity.did, rid]);
    const r = await run(rid);
    assert.deepEqual(
      [r.mid, r.from, r.pid, r.did, r.activation, r.state, r.endedAt, r.why],
      [id, owner.identity.pid, kabir.identity.pid, kabir.identity.did, activation, 'running', undefined, undefined],
    );
    assert.equal(r.leaseUntil - r.startedAt, LEASE);
    assert.deepEqual(await seen(id), { state: 'running', how: 'laptop', why: null, result: null });
    assert.equal(JSON.stringify(await sent()).includes(rid), false);
  });

  it('Code Red is off: no, and the task still waits for its person', async () => {
    await redOff();
    const id = await give();
    assert.deepEqual(await start(kabir, id), { ok: false, why: 'code-red-off' });
    assert.equal((await seen(id)).state, 'waiting');
    assert.equal((await rows('runs')).some(r => r.mid === id), false);
  });

  it('only a task to this person: not someone else’s, a note, or one that isn’t there', async () => {
    const hers = await give('For Meera', 'Meera');
    const note = (await owner.send('Kabir', 'A plain note')).id;
    for (const id of [hers, note, 'm_' + '0'.repeat(24)]) assert.deepEqual(await start(kabir, id), { ok: false, why: 'not-found' });
    // Its sender can't start it either.
    assert.deepEqual(await start(owner, hers), { ok: false, why: 'not-found' });
  });

  it('one taker: a chat, the other laptop or another run has it, or it has ended', async () => {
    const id = await give();
    assert.equal((await takeTask(kabir, id, 'claude', 'chat-1')).ok, true);
    assert.deepEqual(await start(kabir, id), { ok: false, why: 'another-chat', state: 'running' });
    assert.deepEqual(await start(kabir2, id), { ok: false, why: 'other-laptop', state: 'running' });
    await releaseTask(kabir, id, 'chat-1');
    await going(kabir2, id);
    assert.deepEqual(await start(kabir2, id), { ok: false, why: 'another-chat', state: 'running' });
    assert.deepEqual(await start(kabir, id), { ok: false, why: 'other-laptop', state: 'running' });
    assert.deepEqual(await takeTask(kabir2, id, 'claude', 'chat-1'), { ok: false, why: 'another-chat', state: 'running', how: 'laptop' });
    assert.deepEqual(await takeTask(kabir, id, 'claude', 'chat-1'), { ok: false, why: 'other-laptop', state: 'running', how: 'laptop' });
    await owner.call('mutation', anyApi.tasks.cancel, { id });
    assert.deepEqual(await start(kabir, id), { ok: false, why: 'ended', state: 'cancelled' });
  });

  it('a run is never taken over: not by a chat that says the holder is gone, not by a reply from one', async () => {
    const id = await give('Fix the flaky coupon test');
    const rid = await going(kabir, id);
    // Not even one that names the run itself as the chat it checked is gone.
    for (const takeOver of [null, 'chat-2', rid]) {
      const r = await takeTask(kabir, id, 'claude', 'chat-1', takeOver);
      assert.deepEqual([r.ok, r.why, r.how, r.holder], [false, 'another-chat', 'laptop', undefined]);
      await assert.rejects(kabir.send(owner.identity.pid, 'I did it', { kind: 'result', replyTo: id, session: 'chat-1', ends: 'done', ...(takeOver ? { takeOver } : {}) }), refusedWith('taken'));
    }
    assert.equal((await run(rid)).state, 'running');
    assert.equal((await renew(kabir, rid)).ok, true);
  });

  it('both laptops and a chat ask at once: exactly one gets it, ten times in a row', async () => {
    for (let i = 0; i < 10; i++) {
      const id = await give(`Race ${i}`);
      const rids = [newRid(), newRid()];
      const all3 = await Promise.all([start(kabir, id, rids[0]), start(kabir2, id, rids[1]), takeTask(kabir, id, 'claude', 'chat-1')]);
      assert.equal(all3.filter(r => r.ok).length, 1, JSON.stringify(all3));
      for (const [j, c] of [kabir, kabir2].entries())
        if (all3[j].ok) {
          await ended(c, rids[j], true);
          await age(rids[j], 3 * HOUR);
        } else assert.equal(await run(rids[j]), null, 'a no leaves no run');
    }
  });

  it('what was sent before Code Red went on waits for its person, also after a chat took it and gave it back', async () => {
    await redOff();
    const id = await give();
    await redOn();
    assert.deepEqual(await start(kabir, id), { ok: false, why: 'before-code-red' });
    await takeTask(kabir, id, 'claude', 'chat-1');
    await releaseTask(kabir, id, 'chat-1');
    assert.ok((await taskOf(id)).taskAt > (await red()).changedAt, 'the task changed after the on');
    assert.deepEqual(await start(kabir, id), { ok: false, why: 'before-code-red' });
  });

  it('a task that has waited too long (a day; a moment on this test board) waits for its person', async () => {
    const id = await give();
    await sleep(60);
    await withEnv({ TELEPATHY_TASK_AGE_MS: 50 }, async () => assert.deepEqual(await start(kabir, id), { ok: false, why: 'too-old' }));
    await going(kabir, id);
  });

  it('its sender may no longer give this person tasks: by their list, by the team’s rules, or not on the team', async () => {
    const id = await give();
    await setTasksFrom(kabir, [meera.identity.pid]);
    assert.deepEqual(await start(kabir, id), { ok: false, why: 'sender' });
    await setTasksFrom(kabir, null);
    await owner.setSettings({ rules: { ...RULES, messaging: [{ from: '*', to: '*', kinds: ['note', 'question', 'result'] }] } });
    try {
      assert.deepEqual(await start(kabir, id), { ok: false, why: 'sender' });
      // To yourself always goes.
      await going(kabir, await give('Rebuild my index', 'me', kabir));
    } finally {
      await owner.setSettings({ rules: RULES });
    }
    const vikram = await team.add('Vikram');
    all.push(vikram);
    const his = await give('From Vikram', 'Kabir', vikram);
    await owner.removePerson(vikram.identity.pid);
    assert.deepEqual(await start(kabir, his), { ok: false, why: 'sender' });
    await going(kabir, id);
  });

  it('the laptop it was sent from was cut off: no, also when it was the person’s own', async () => {
    const lost = new Client(tmpHome());
    await lost.join(team.url, await kabir.invite({ kind: 'laptop' }), { label: 'Lost laptop' });
    await takeBoardLines(kabir);
    all.push(lost);
    const toMeera = await give('Sent before it was lost', 'Meera', lost);
    const toSelf = await give('To myself', 'me', lost);
    await kabir.removeDevice(lost.identity.did);
    assert.deepEqual(await start(meera, toMeera), { ok: false, why: 'sender' });
    assert.deepEqual(await start(kabir, toSelf), { ok: false, why: 'sender' });
  });

  it('an ask that waited more than a minute, or an id that isn’t a run’s, starts nothing', async () => {
    const id = await give();
    await assert.rejects(start(kabir, id, newRid(), { at: Date.now() - 61_000 }), refusedWith('stale'));
    for (const rid of ['', 'chat-1', 'r_1', 'r_' + 'Z'.repeat(24)]) await assert.rejects(start(kabir, id, rid), refusedWith('bad-request'));
    assert.equal((await seen(id)).state, 'waiting');
  });

  it('the same run asking again hears the same yes, once; nobody else can use its id', async () => {
    const id = await give();
    const other = await give('Another task');
    const rid = newRid();
    const first = await start(kabir, id, rid);
    assert.deepEqual(await start(kabir, id, rid), first);
    assert.equal((await rows('runs')).filter(r => r.rid === rid).length, 1);
    await assert.rejects(start(kabir2, id, rid), refusedWith('exists'));
    await assert.rejects(start(kabir, other, rid), refusedWith('exists'));
    // Told to stop, then a newer on: the old run's ask isn't a way back.
    await redOff();
    assert.deepEqual(await start(kabir, id, rid), { ok: false, why: 'code-red-off' });
    await redOn();
    assert.deepEqual(await start(kabir, id, rid), { ok: false, why: 'ended', state: 'running' });
    await ended(kabir, rid, true);
    assert.deepEqual(await start(kabir, id, rid), { ok: false, why: 'ended', state: 'failed' });
  });

  it('two at once on one laptop, one that’s still stopping included; the other laptop has its own two', async () => {
    const a = await going(kabir, await give('One'));
    await going(kabir, await give('Two'));
    const third = await give('Three');
    assert.deepEqual(await start(kabir, third), { ok: false, why: 'busy' });
    assert.equal((await seen(third)).state, 'waiting');
    // The switch goes off and on: both are stopping, and still there as far as anyone knows.
    await redOff();
    await redOn();
    const after = await give('Four');
    assert.equal((await run(a)).state, 'stopping');
    assert.deepEqual(await start(kabir, after), { ok: false, why: 'busy' });
    await ended(kabir, a, true);
    await going(kabir, after);
    await going(kabir2, await give('Five'));
  });

  it('ten an hour on one laptop: the next is told when, and one that was given back doesn’t count', async () => {
    const back = await going(kabir, await give('Never started'));
    await giveBack(kabir, back);
    const rids = [];
    for (let i = 0; i < 10; i++) {
      rids.push(await going(kabir, await give(`Quick ${i}`)));
      await ended(kabir, rids[i], true);
    }
    await age(rids[0], HOUR / 2);
    const id = await give('The eleventh');
    const no = await start(kabir, id);
    assert.deepEqual([no.ok, no.why], [false, 'limit']);
    assert.ok(no.retry_ms > HOUR / 2 - 120_000 && no.retry_ms <= HOUR / 2, `${no.retry_ms}`);
    assert.equal((await seen(id)).state, 'waiting');
    await going(kabir2, await give('The other laptop has its own ten'));
    await age(rids[0], HOUR / 2);
    await going(kabir, id);
  });
});

describe('a run goes on only while the board keeps saying yes', () => {
  it('each renewal gives it one more lease, from now', async () => {
    const rid = await going(kabir, await give());
    const first = await run(rid);
    await sleep(50);
    assert.deepEqual(await renew(kabir, rid), { ok: true, lease_ms: LEASE });
    const r = await run(rid);
    assert.ok(r.leaseUntil >= first.leaseUntil + 50);
    assert.equal(r.leaseUntil - r.renewedAt, LEASE);
    assert.equal(r.startedAt, first.startedAt);
  });

  it('only the laptop that started it: someone else’s, or the person’s other one, can’t renew it, end it or give it back', async () => {
    const id = await give();
    const rid = await going(kabir, id);
    const was = await run(rid);
    for (const c of [kabir2, owner, meera]) {
      await assert.rejects(renew(c, rid), refusedWith('not-found'));
      await assert.rejects(ended(c, rid, true), refusedWith('not-found'));
      await assert.rejects(giveBack(c, rid), refusedWith('not-found'));
    }
    await assert.rejects(result(kabir2, id, rid), refusedWith('taken'));
    assert.deepEqual(await run(rid), was);
    assert.equal((await seen(id)).state, 'running');
  });

  it('after an off: no, and still no after a newer on', async () => {
    const rid = await going(kabir, await give());
    await redOff();
    assert.deepEqual(await renew(kabir, rid), { ok: false, why: 'code-red-off' });
    await redOn();
    assert.deepEqual(await renew(kabir, rid), { ok: false, why: 'code-red-off' });
    assert.equal((await run(rid)).state, 'stopping');
  });

  it('its sender cancels the task: the next renewal says so, its result goes nowhere, and it stays cancelled', async () => {
    const id = await give();
    const rid = await going(kabir, id);
    assert.equal((await owner.call('mutation', anyApi.tasks.cancel, { id })).ok, true);
    // A result just before that renewal: nothing goes out.
    await assert.rejects(result(kabir, id, rid), refusedWith('ended'));
    assert.deepEqual(await renew(kabir, rid), { ok: false, why: 'cancelled' });
    assert.deepEqual(await renew(kabir, rid), { ok: false, why: 'cancelled' });
    assert.deepEqual(await ended(kabir, rid, true, 'other'), { ok: true, state: 'stopped' });
    assert.equal((await run(rid)).why, 'cancelled');
    assert.deepEqual(await seen(id), { state: 'cancelled', how: 'laptop', why: null, result: null });
    assert.deepEqual(await replies(id), []);
  });

  it('a lease that lapsed can’t be renewed, and a result long after it is refused', async () => {
    await withEnv({ TELEPATHY_LEASE_MS: 1500 }, async () => {
      const id = await give();
      const rid = newRid();
      assert.equal((await start(kabir, id, rid)).lease_ms, 1500);
      await sleep(1600);
      assert.deepEqual(await renew(kabir, rid), { ok: false, why: 'lease' });
      assert.deepEqual(await start(kabir, id, rid), { ok: false, why: 'ended', state: 'running' });
      await sleep(500); // the few seconds a result on its way still has, shortened with the lease
      await assert.rejects(result(kabir, id, rid), refusedWith('stopped'));
      assert.deepEqual(await replies(id), []);
      await ended(kabir, rid, true, 'lease');
    });
  });

  it('two hours are the most a run gets', async () => {
    const rid = await going(kabir, await give());
    await age(rid, 2 * HOUR);
    assert.deepEqual(await renew(kabir, rid), { ok: false, why: 'time' });
    assert.deepEqual([(await run(rid)).state, (await run(rid)).why], ['stopping', 'time']);
  });
});

describe('a run’s result', () => {
  it('goes to the sender and ends the run and the task, in one write', async () => {
    const id = await give();
    const rid = await going(kabir, id);
    const m = await result(kabir, id, rid);
    assert.deepEqual(await seen(id), { state: 'done', how: 'laptop', why: null, result: m.id });
    const r = await run(rid);
    assert.equal(r.state, 'done');
    assert.ok(r.endedAt >= r.startedAt);
    assert.deepEqual((await replies(id)).map(x => x.mid), [m.id]);
    // It's over: no renewal, no second result, and an end said late changes nothing.
    assert.deepEqual(await renew(kabir, rid), { ok: false, why: 'other' });
    await assert.rejects(result(kabir, id, rid), refusedWith('ended'));
    assert.deepEqual(await ended(kabir, rid, true), { ok: true, state: 'done' });
    assert.equal((await run(rid)).state, 'done');
    assert.equal((await giveBack(kabir, rid)).ok, false);
  });

  it('after an off nothing it says goes out: not its result, not without saying how it ended, not without its name, not after a newer on', async () => {
    const id = await give();
    const rid = await going(kabir, id);
    await redOff();
    const me = owner.identity.pid;
    const tries = async () => {
      await assert.rejects(result(kabir, id, rid), refusedWith('stopped'));
      await assert.rejects(kabir.send(me, 'Words', { kind: 'note', replyTo: id, session: rid }), refusedWith('bad-request'));
      await assert.rejects(kabir.send(me, 'Words', { kind: 'result', replyTo: id, ends: 'done' }), refusedWith('taken'));
      await assert.rejects(kabir.send(me, 'Words', { kind: 'result', replyTo: id }), refusedWith('taken'));
    };
    await tries();
    await redOn();
    await tries();
    assert.equal((await seen(id)).state, 'running');
    await ended(kabir, rid, true, 'code-red-off');
    // Its task has ended too now: still nothing from it, not even as plain words.
    await assert.rejects(result(kabir, id, rid), refusedWith('ended'));
    await assert.rejects(kabir.send(me, 'Words', { kind: 'note', replyTo: id, session: rid }), refusedWith('ended'));
    assert.deepEqual(await replies(id), []);
  });

  it('the off and the result at the same moment, ten times: either it went out before the off, or nothing did', async () => {
    let out = 0;
    for (let i = 0; i < 10; i++) {
      await redOn();
      const id = await give(`Close call ${i}`);
      const rid = await going(kabir, id);
      const [went] = await Promise.all([
        result(kabir, id, rid).then(() => true, e => (assert.equal(e.code, 'stopped', e.message), false)),
        redOff(),
      ]);
      const [msgs, r] = [await replies(id), await run(rid)];
      assert.deepEqual([msgs.length, r.state], went ? [1, 'done'] : [0, 'stopping']);
      if (went) assert.ok(r.endedAt <= (await red()).changedAt, 'the result was written before the off');
      else await ended(kabir, rid, true);
      await age(rid, 3 * HOUR);
      out += went;
    }
    console.log(`the result went out first ${out} times of 10`);
  });

  it('a made-up run, or one that has another task, ends nothing', async () => {
    const id = await give();
    const rid = await going(kabir, await give('The run’s own task'));
    for (const chat of [newRid(), rid]) await assert.rejects(result(kabir, id, chat), refusedWith('stopped'));
    assert.equal((await seen(id)).state, 'waiting');
    assert.equal((await run(rid)).state, 'running');
  });
});

describe('every run ends, and somebody hears', () => {
  it('stopped, and nothing of it is left: the task didn’t finish; said twice, the same', async () => {
    const id = await give();
    const rid = await going(kabir, id);
    await redOff();
    for (let i = 0; i < 2; i++) assert.deepEqual(await ended(kabir, rid, true, 'person'), { ok: true, state: 'stopped' });
    const r = await run(rid);
    assert.deepEqual([r.state, r.why], ['stopped', 'code-red-off'], 'why the board stopped it comes first');
    assert.deepEqual(await seen(id), { state: 'failed', how: 'laptop', why: 'stopped', result: null });
    assert.equal((await taskOf(id)).open, false, 'off the “waiting for you” count');
  });

  it('stopped, but something may be left: nobody knows; when the laptop sees it’s gone, that settles it', async () => {
    const id = await give();
    const rid = await going(kabir, id);
    for (let i = 0; i < 2; i++) assert.deepEqual(await ended(kabir, rid, false, 'person'), { ok: true, state: 'unknown' });
    assert.deepEqual([(await run(rid)).why, await seen(id)], ['person', { state: 'unknown', how: 'laptop', why: 'run-lost', result: null }]);
    assert.equal((await giveBack(kabir, rid)).ok, false);
    assert.deepEqual(await ended(kabir, rid, true, 'a word nobody knows'), { ok: true, state: 'stopped' });
    assert.deepEqual([(await run(rid)).why, (await seen(id)).state, (await seen(id)).why], ['other', 'failed', 'stopped']);
  });

  it('the laptop goes quiet: a while after its lease lapsed the board says nobody knows how it ended, and a late word settles it', async () => {
    await withEnv({ TELEPATHY_LEASE_MS: 2000 }, async () => {
      const quiet = await give('Goes quiet');
      const kept = await give('Stays in touch');
      const a = await going(kabir, quiet);
      const b = await going(kabir2, kept);
      // The other one keeps asking, past the time the first check was set for (2 s of lease and 6 s more).
      const until = Date.now() + 9000;
      while (Date.now() < until) {
        assert.equal((await renew(kabir2, b)).ok, true);
        await sleep(300);
      }
      await waitFor(async () => (await run(a)).state === 'unknown', 10_000);
      assert.deepEqual([(await run(a)).why, await seen(quiet)], ['run-lost', { state: 'unknown', how: 'laptop', why: 'run-lost', result: null }]);
      assert.deepEqual(await renew(kabir, a), { ok: false, why: 'run-lost' });
      await assert.rejects(result(kabir, quiet, a), refusedWith('stopped'));
      assert.deepEqual(await ended(kabir, a, true, 'helper-stopped'), { ok: true, state: 'stopped' });
      assert.deepEqual([(await run(a)).why, (await seen(quiet)).state], ['helper-stopped', 'failed']);
      // The one in touch went on, and its own result ends it; the check still to come changes nothing.
      await renew(kabir2, b);
      await result(kabir2, kept, b);
      await admin().mutation(anyApi.runs.check, { rid: b });
      assert.deepEqual([(await run(b)).state, (await seen(kept)).state], ['done', 'done']);
    });
  });

  it('a run that was told to stop and never heard from again ends the same way', async () => {
    await withEnv({ TELEPATHY_LEASE_MS: 500 }, async () => {
      const id = await give();
      const rid = await going(kabir, id);
      await redOff();
      assert.equal((await run(rid)).state, 'stopping');
      await waitFor(async () => (await run(rid)).state === 'unknown', 15_000);
      assert.equal((await seen(id)).why, 'run-lost');
    });
  });

  it('a run the laptop never started: its row goes and the task waits again, for a run or a chat', async () => {
    const id = await give();
    const rid = await going(kabir, id);
    assert.deepEqual(await giveBack(kabir, rid), { ok: true });
    assert.equal(await run(rid), null);
    const m = await taskOf(id);
    assert.deepEqual([m.taskState, m.taskHow, m.taskBy, m.taskChat, m.taskWhy], ['waiting', undefined, undefined, undefined, undefined]);
    await assert.rejects(giveBack(kabir, rid), refusedWith('not-found'));
    await going(kabir2, id);
    // Cancelled before it was given back: it stays cancelled.
    const gone = await give('Called off');
    const r2 = await going(kabir, gone);
    await owner.call('mutation', anyApi.tasks.cancel, { id: gone });
    assert.deepEqual(await giveBack(kabir, r2), { ok: true });
    assert.equal((await seen(gone)).state, 'cancelled');
  });
});

describe('what the laptop couldn’t finish, its person can still take', () => {
  it('didn’t finish, blocked or nobody knows: Ask Claude takes it on either laptop, and its own end replaces the old one', async () => {
    const failed = await give('Didn’t finish');
    await ended(kabir, await going(kabir, failed), true);
    const unknown = await give('Nobody knows');
    await ended(kabir, await going(kabir, unknown), false);
    const blocked = await give('Blocked');
    await result(kabir, blocked, await going(kabir, blocked), 'blocked', 'I need the staging password first.');
    for (const [id, c] of [[failed, kabir], [unknown, kabir2], [blocked, kabir2]]) {
      assert.equal((await takeTask(c, id, 'claude', 'chat-1')).ok, true, id);
      assert.deepEqual(await seen(id), { state: 'running', how: 'claude', why: null, result: null });
      const m = await c.send(owner.identity.pid, 'Done by hand.', { kind: 'result', replyTo: id, session: 'chat-1', ends: 'done' });
      assert.deepEqual(await seen(id), { state: 'done', how: 'claude', why: null, result: m.id });
    }
  });

  it('once its person has it, a late word from the run changes nothing, and a cancel leaves no old reason behind', async () => {
    const id = await give();
    const rid = await going(kabir, id);
    await ended(kabir, rid, false);
    await takeTask(kabir, id, 'command', 'chat-1');
    assert.deepEqual(await ended(kabir, rid, true), { ok: true, state: 'stopped' });
    assert.deepEqual(await seen(id), { state: 'running', how: 'command', why: null, result: null });
    await owner.call('mutation', anyApi.tasks.cancel, { id });
    assert.deepEqual(await seen(id), { state: 'cancelled', how: 'command', why: null, result: null });
  });

  it('one that’s done, or that its person ended themselves, can’t be taken again', async () => {
    const done = await give('Done');
    await result(kabir, done, await going(kabir, done));
    assert.deepEqual(await takeTask(kabir, done, 'claude', 'chat-1'), { ok: false, why: 'ended', state: 'done' });
    const byHand = await give('By hand');
    await kabir.send(owner.identity.pid, 'Can’t do this one', { kind: 'result', replyTo: byHand, ends: 'failed' });
    assert.deepEqual(await takeTask(kabir, byHand, 'claude', 'chat-1'), { ok: false, why: 'ended', state: 'failed' });
  });
});

describe('switching Code Red off stops every run it let start, in the same write', () => {
  const three = async () => {
    const rids = [await going(kabir, await give('A')), await going(kabir2, await give('B')), await going(meera, await give('C', 'Meera'))];
    const done = await give('Finished before');
    const finished = await going(kabir, done);
    await result(kabir, done, finished);
    return { rids, finished };
  };
  const states = async rids => {
    const by = new Map((await rows('runs')).map(r => [r.rid, [r.state, r.why]]));
    return rids.map(r => by.get(r));
  };
  const stopping = ['stopping', 'code-red-off'];

  it('the owner’s off', async () => {
    const { rids, finished } = await three();
    await redOff();
    assert.deepEqual(await states([...rids, finished]), [stopping, stopping, stopping, ['done', undefined]]);
  });

  it('a stop-only key’s off, over HTTP; one that names an older Code Red stops nothing', async () => {
    const key = 'tps_' + '0123456789abcdef'.repeat(2);
    await owner.call('mutation', anyApi.codeRed.addKey, { hash: sha256(key), name: 'Pager' });
    const off = async activation =>
      (await fetch(`${owner.site}/code-red/off`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ activation }) })).status;
    const old = await redOff();
    const { activation } = await redOn();
    const { rids, finished } = await three();
    assert.equal(await off(old.activation), 409);
    assert.deepEqual(await states(rids), rids.map(() => ['running', undefined]));
    assert.equal(await off(activation), 200);
    assert.deepEqual(await states([...rids, finished]), [stopping, stopping, stopping, ['done', undefined]]);
  });
});

describe('what my laptops ran', () => {
  it('mine only, newest first, which laptop, how each ended, and no one’s words', async () => {
    const one = await give('Secret words of the first');
    const a = await going(kabir, one);
    await ended(kabir, a, true, 'person');
    const two = await give('Second');
    const b = await going(kabir2, two);
    const hers = await going(meera, await give('Hers', 'Meera'));
    const r = await kabir.call('query', api.list, { limit: 2 });
    assert.deepEqual(
      r.runs.map(x => [x.rid, x.mid, x.from, x.state, x.why, x.here]),
      [[b, two, owner.identity.pid, 'running', null, false], [a, one, owner.identity.pid, 'stopped', 'person', true]],
    );
    assert.ok(r.runs[1].ended_at >= r.runs[1].started_at);
    assert.equal(r.runs[0].ended_at, null);
    assert.equal(JSON.stringify(r).includes('Secret words'), false);
    const more = await kabir.call('query', api.list, { limit: 100 });
    assert.equal(more.runs.some(x => x.rid === hers), false);
  });

  it('a week later the sweep trims them, and how the task ended stays', async () => {
    const id = await give('Old one');
    const rid = await going(kabir, id);
    await ended(kabir, rid, true, 'person');
    await admin().mutation(anyApi.crons.sweep, { now: Date.now() + 6 * 24 * HOUR });
    assert.equal((await run(rid))?.state, 'stopped');
    await admin().mutation(anyApi.crons.sweep, { now: Date.now() + 7 * 24 * HOUR + 60_000 });
    assert.equal(await run(rid), null);
    assert.equal((await rows('messages')).find(m => m.mid === id)?.taskState, 'failed');
  });
});
