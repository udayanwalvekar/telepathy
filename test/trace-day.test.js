// The owner's day of traces, and the owner's switch for the whole team.
//   - a day is added up from structure only: what didn't finish, the slowest steps, what failed on the way, and what's new
//     since the day before, by what went wrong and where rather than by how many
//   - only the owner gets it; the names people typed for their laptops never appear
//   - one card a day, in the morning, on the first of the owner's laptops with a chat open; none for a day without work,
//     and gone when the day it calls yesterday is over
//   - off for the team: the board keeps nothing from any laptop, laptops keep nothing, and nobody is told that they do
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { anyApi } from 'convex/server';
import { addUp, changes } from '../convex/digest.js';
import { layout, namer } from '../board/trace.js';
import { Client } from '../src/client.js';
import { runReader } from '../convex/runReader.js';
import { LineHub } from '../src/line.js';
import { TRACE_NOTICE, Tracer, heardTeam, markTold, setTrace, traceState } from '../src/trace.js';
import { askTeam, traceNotice } from '../src/trace-cli.js';
import { dayCard, dayFacts, dayText, dayTimes, readDay } from '../src/trace-day.js';
import { admin, freshTeam, tmpHome, waitFor } from './convex-helpers.js';
import { ROOT } from './sandbox.js';

const hex = n => randomBytes(n).toString('hex');
const made = [];
const tmp = () => (made.push(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-day-'))), made.at(-1));
after(() => made.forEach(d => fs.rmSync(d, { recursive: true, force: true })));

const T = new Date(2026, 11, 22, 10, 30).getTime();
let n = 0;
const run = (more = {}) => ({ run: `r${++n}`, trace: hex(16), device: 'd_k', by: 'p_k', work: 'answer', at: T + n, ms: 10_000, end: 'ok', why: null, tokensIn: 10, tokensOut: 5, steps: [[1, 0, 'think', 0, 0, 4000, 'ok']], ...more });
const NAMES = { p_u: 'Udayan', p_k: 'Kabir', p_r: 'Riya' };
const name = id => NAMES[id] ?? 'someone';
const LAPTOPS = { d_k: { person: 'p_k', n: 1, of: 2 }, d_k2: { person: 'p_k', n: 2, of: 2 }, d_r: { person: 'p_r', n: 1, of: 1 }, d_u: { person: 'p_u', n: 1, of: 1 } };
const read = (word, day, was = []) => ({ ...dayTimes(word, T), status: 'ok', day: { ...addUp(day), laptops: LAPTOPS, more: false }, was: { ...addUp(was), laptops: LAPTOPS, more: false } });

describe('a day added up', () => {
  it('counts what ended, groups what didn’t finish by laptop, work and reason, and leaves cards and a person’s wait out', () => {
    const signedOut = [run({ end: 'error', why: 'no-login', device: 'd_r', by: 'p_r', at: T + 1, trace: 'a'.repeat(32) }), run({ end: 'error', why: 'no-login', device: 'd_r', by: 'p_r', at: T + 9000, trace: 'b'.repeat(32) })];
    const d = addUp([
      run(), run({ ms: 12_000 }), run({ ms: 3_614_000, steps: [[1, 0, 'think', 0, 0, 13_000, 'ok'], [2, 0, 'approve', 0, 14_000, 3_600_000, 'ok']] }),
      run({ work: 'run', steps: [[1, 0, 'tool', 'Bash', 0, 41_000, 'ok'], [2, 0, 'tool', 'Bash', 0, 5, 'error'], [3, 0, 'tool', 'Bash', 0, 5, 'error'], [4, 0, 'tool', 'read', 0, 5, 'refused']] }),
      run({ work: 'run', end: 'timeout' }), run({ end: 'open' }), run({ work: 'card', ms: 0, steps: [] }), ...signedOut,
    ]);
    assert.deepEqual([d.answered, d.ran, d.other, d.going, d.failed], [3, 1, 0, 1, 3]);
    assert.deepEqual(d.failures.map(f => [f.device, f.work, f.why, f.n, f.trace[0]]), [['d_r', 'answer', 'no-login', 2, 'b'], ['d_k', 'run', 'timeout', 1, d.failures[1].trace[0]]], 'most often first, with the latest one to look at');
    assert.deepEqual([d.slowest[0].tool, d.slowest[0].ms, d.slowest[1].ms], ['Bash', 41_000, 13_000], 'an hour waiting for Send isn’t a slow step');
    assert.equal(d.typical_answer_ms, 12_000, 'nor part of how long an answer takes');
    assert.equal(d.typical_run_ms, null, 'one task says nothing about what’s typical');
    assert.deepEqual(d.steps_failed, [{ step: 'tool', tool: 'Bash', end: 'error', n: 2 }, { step: 'tool', tool: 'read', end: 'refused', n: 1 }]);
  });

  it('what changed is which failures are new or gone, never how many there were; a small difference in time is no news', () => {
    const slow = ms => [run({ ms }), run({ ms }), run({ ms })];
    const before = addUp([...slow(8000), run({ end: 'error', why: 'claude' }), run({ end: 'timeout' })]);
    const c = changes(addUp([...slow(20_000), run({ end: 'error', why: 'claude' }), run({ end: 'error', why: 'claude' }), run({ end: 'error', why: 'claude', device: 'd_k2' })]), before);
    assert.deepEqual([c.new.map(f => [f.device, f.why]), c.gone.map(f => [f.device, f.why])], [[['d_k2', 'claude']], [['d_k', 'timeout']]]);
    assert.deepEqual(c.times, [{ work: 'answer', ms: 20_000, was: 8000 }]);
    assert.deepEqual(changes(addUp(slow(9000)), before).times, []);
    assert.equal(changes(addUp(slow(1)), addUp([])), null, 'no work the day before: nothing to compare with');
  });

  it('today is held against yesterday by the same time, yesterday against the whole day before', () => {
    const t = dayTimes('today', T);
    assert.deepEqual([t.date, t.from, t.to], ['2026-12-22', new Date(2026, 11, 22).getTime(), T]);
    assert.deepEqual(t.before, { from: new Date(2026, 11, 21).getTime(), to: new Date(2026, 11, 21, 10, 30).getTime() });
    const y = dayTimes('yesterday', T);
    assert.deepEqual([y.date, y.from, y.to, y.before.to], ['2026-12-21', new Date(2026, 11, 21).getTime(), new Date(2026, 11, 22).getTime(), y.from]);
  });

  it('a day is the one on the owner’s clock, also when the clocks change: 23 or 25 hours, midnight to midnight', () => {
    const zone = process.env.TZ;
    process.env.TZ = 'America/New_York'; // forward on 8 March 2026, back on 1 November
    try {
      const day = (word, ...at) => {
        const t = dayTimes(word, new Date(...at).getTime());
        return [t.date, (t.to - t.from) / 3600_000, (t.before.to - t.before.from) / 3600_000, new Date(t.from).getHours()];
      };
      assert.deepEqual(day('yesterday', 2026, 10, 2, 9), ['2026-11-01', 25, 24, 0]);
      assert.deepEqual(day('yesterday', 2026, 2, 9, 9), ['2026-03-08', 23, 24, 0]);
      assert.deepEqual(day('today', 2026, 10, 2, 9), ['2026-11-02', 9, 10, 0], 'and yesterday by nine o’clock, not by nine hours');
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it('in words: what didn’t finish and where, what’s new, the slowest steps; names, never what someone called a laptop', () => {
    const bad = { end: 'error', why: 'no-login', device: 'd_r', by: 'p_r', trace: 'c'.repeat(32) };
    const r = read('today', [run(), run(bad), run(bad), run({ end: 'timeout', device: 'd_k2' }), run({ end: 'error', why: 'claude', device: 'd_u', by: 'p_u' })], [run(), run({ end: 'timeout', device: 'd_k2' }), run({ end: 'stopped' })]);
    const words = dayText(r, { name, me: 'p_u' });
    for (const s of [
      /^Today, Tuesday,? 22 December\n1 question answered\. 4 didn’t finish\.\n/,
      /An answer couldn’t start on Riya’s laptop, which isn’t signed in to Claude, twice\n {4}telepathy trace c{32}/,
      /An answer ran out of time on Kabir’s laptop 2\n/,
      /An answer got no reply from Claude on your laptop\n/,
      /4\.0 s {2}Thought, on Riya’s laptop\n/,
      /Compared with yesterday by this time\n {2}1 question answered then, and 2 didn’t finish\./,
      /New: an answer couldn’t start on Riya’s laptop/,
      /Gone: an answer was stopped on Kabir’s laptop 1/,
    ]) assert.match(words, s);
    assert.doesNotMatch(words, /New: an answer ran out of time/);
    assert.match(words, /Only what was recorded: not laptops with traces off/);
    const f = dayFacts(r, name);
    assert.deepEqual([f.day, f.answered, f.didnt_finish, f.failures[0].times, f.failures[0].laptop, f.failures[0].last_trace, f.since_the_day_before.didnt_finish], ['2026-12-22', 1, 4, 2, 'Riya’s laptop', 'c'.repeat(32), 2]);
    assert.match(dayText(read('today', []), { name }), /Nobody’s agent did any work yet today/);
    assert.match(dayText(read('yesterday', [run()]), { name }), /1 question answered\. No failures recorded\.[^]*Nothing to compare with/);
  });

  it('an agent’s laptop goes by the agent’s name, without whose agent it is', () => {
    const agent = id => (id === 'p_k' ? 'Alfred (Udayan’s agent)' : name(id));
    const r = read('yesterday', [run({ end: 'timeout' })]);
    assert.match(dayCard(r, { name: agent }), /An answer ran out of time on Alfred’s laptop 1\..*on Alfred’s laptop 1\./);
    assert.match(dayText(r, { name: agent }), /An answer ran out of time on Alfred’s laptop 1\n/);
  });

  it('two failures are never the same sentence: the laptop and the kind of work are always in it', () => {
    const say = (day, was) => dayText(read('today', day, was), { name }).split('\n').filter(l => /^ {2}(New|Gone): /.test(l));
    const signedOut = device => run({ end: 'error', why: 'no-login', device });
    const both = say([run(), signedOut('d_k'), signedOut('d_k2')], [run()]);
    assert.equal(new Set(both).size, 2, both.join());
    const other = say([run(), signedOut('d_k'), run({ work: 'run', end: 'timeout' })], [run(), signedOut('d_k2'), run({ end: 'timeout' })]);
    assert.equal(new Set(other.map(l => l.replace(/^ {2}(New|Gone): /, ''))).size, 4, other.join());
    const every = ['no-login', 'claude', 'timeout', 'stopped', 'helper-stopped', 'locks', 'other'].flatMap(why => ['answer', 'run', 'other'].flatMap(work => ['d_k', 'd_k2', 'd_r'].map(device => run({ end: 'error', why, work, device, by: LAPTOPS[device].person }))));
    const words = every.map(x => dayFacts(read('today', [x]), name).failures[0].words);
    assert.equal(new Set(words).size, every.length);
  });

  it('the card: what’s new comes before what isn’t, no more than a few sentences; a good day is short, and claims no more than was recorded', () => {
    const slow = { end: 'timeout', device: 'd_k2' };
    const r = read('yesterday', [run(), run(), run(slow), run(slow), run(slow), run({ end: 'error', why: 'locks' }), run({ end: 'error', why: 'locks' }), run({ end: 'error', why: 'claude' })], [run(slow), run({ end: 'error', why: 'locks' })]);
    assert.equal(
      dayCard(r, { name, me: 'p_u' }),
      'Yesterday’s traces show 2 questions answered. 6 didn’t finish. New: an answer got no reply from Claude on Kabir’s laptop 1. An answer ran out of time on Kabir’s laptop 2, 3 times. And 1 other problem. Slowest step: thought, 4.0 s, on Kabir’s laptop 1. To see it all, ask your Claude, or run: telepathy trace yesterday',
    );
    assert.equal(dayCard(read('yesterday', [run()]), { name }), 'Yesterday’s traces show 1 question answered. No failures recorded. Slowest step: thought, 4.0 s, on Kabir’s laptop 1. To see it all, ask your Claude, or run: telepathy trace yesterday');
    const stopped = read('yesterday', [run({ end: 'stopped', why: 'helper-stopped' })]);
    assert.match(dayCard(stopped, { name }), /^Yesterday’s traces show no finished work\. 1 didn’t finish\. An answer was cut off when Telepathy stopped on Kabir’s laptop 1\. Slowest/);
  });
});

/** A board made up for the helper: what it adds up per day, which days its one laptop took, and the team's switch. */
function madeUpBoard({ day = [run({ end: 'timeout' })], role = 'owner' } = {}) {
  const b = { asked: [], taken: new Set(), records: [], seen: [], people: [], day };
  b.backend = {
    joined: true,
    me: 'Udayan',
    pid: 'p_u',
    people: async () => ({ people: [{ id: 'p_u', name: 'Udayan', role }, ...b.people], devices: [] }),
    seen: async id => void b.seen.push(id),
    recordTrace: async (mid, r) => (b.records.push(r), { ok: true }),
    traceDay: async (from, to) => (b.asked.push([from, to]), { status: 'ok', ...addUp(b.day), laptops: {}, more: false }),
    takeTraceDay: async d => (b.taken.add(d), { mine: true }),
    connect: (_onMessage, { onReady, onTraces }) => ((b.team = onTraces), setTimeout(onReady, 0), () => {}),
  };
  return b;
}
const hub = (b, home, now) => new LineHub({ home, backend: b.backend, tickMs: 20, isChatAlive: () => true, now }).start();
const chat = h => {
  const events = [];
  const c = h.attach({ session: `chat-${hex(4)}`, pid: process.pid, emit: e => events.push(e) });
  return { ...c, notes: () => events.filter(e => e.type === 'view').at(-1)?.notes ?? [] };
};
const told = () => {
  const home = tmp();
  markTold(home);
  return home;
};
const settle = () => new Promise(r => setTimeout(r, 150));

describe('whose work a person sees', () => {
  it('“not for the owner” takes nothing from anyone else: only the owner is asked about, and never for their own', async () => {
    const asked = [];
    const no = { mayRead: async (_c, _me, thread) => thread !== 'closed', ownerSeesRuns: async (_c, me, run) => (asked.push([me.pid, run.by, run.thread]), false) };
    const see = async (me, by, thread = 't') => {
      const sees = runReader(null, me, no);
      return [await sees.run({ by, thread }), await sees.asOwner(by)];
    };
    const owner = { pid: 'p_u', role: 'owner' };
    for (const role of ['member', 'admin']) {
      assert.deepEqual(await see({ pid: 'p_k', role }, 'p_k'), [true, false], `${role}: their own`);
      assert.deepEqual(await see({ pid: 'p_k', role }, 'p_r'), [true, false], `${role}: the teammate who answered them`);
      assert.deepEqual(await see({ pid: 'p_k', role }, 'p_r', 'closed'), [false, false], `${role}: a conversation that isn’t theirs`);
    }
    assert.deepEqual(await see(owner, 'p_u'), [true, true]);
    assert.deepEqual(asked, []);
    assert.deepEqual(await see(owner, 'p_r'), [false, false]);
    assert.deepEqual(asked, [['p_u', 'p_r', 't'], ['p_u', 'p_r', '']]);
  });
});

describe('the owner’s card', () => {
  it('one in the morning about yesterday, on the first laptop with a chat open, and it tells the board nothing when it’s done', async () => {
    const b = madeUpBoard();
    let now = new Date(2026, 11, 22, 7, 59).getTime();
    const h = hub(b, told(), () => now);
    const c = chat(h);
    await settle();
    assert.deepEqual([b.asked.length, b.taken.size, c.notes()], [0, 0, []], 'not before the morning');
    b.people = [{ id: 'p_k', name: 'Kabir', role: 'member' }]; // on the team since this helper started
    now = new Date(2026, 11, 22, 8, 1).getTime();
    await waitFor(() => c.notes().length === 1);
    const card = c.notes()[0];
    assert.deepEqual([card.id, card.board_line, card.verified], ['t_day_2026-12-21', 'trace-day', false]);
    assert.match(card.text, /^Yesterday’s traces show no finished work\. 1 didn’t finish\. An answer ran out of time on Kabir’s laptop\./);
    assert.deepEqual(b.asked[0], [new Date(2026, 11, 21).getTime(), new Date(2026, 11, 22).getTime()]);

    // Another of the owner's laptops, later: the day is taken, so it doesn't even ask what was in it.
    const other = hub({ backend: { ...b.backend, takeTraceDay: async () => ({ mine: false }) } }, told(), () => now + 3600_000);
    const c2 = chat(other);
    await settle();
    assert.deepEqual([c2.notes(), b.asked.length], [[], 2]);
    await other.close();

    for (const op of ['take', 'done']) await c.onLine(JSON.stringify({ req: 1, op, id: card.id, how: 'read' }));
    await settle();
    assert.deepEqual([c.notes(), b.seen], [[], []]);
    now = new Date(2026, 11, 23, 9, 0).getTime();
    await waitFor(() => c.notes()[0]?.id === 't_day_2026-12-22');
    await h.close();
  });

  it('a card nobody dealt with goes at midnight, and a day without work doesn’t keep it up', async () => {
    const b = madeUpBoard();
    let now = new Date(2026, 11, 22, 9, 0).getTime();
    const home = told();
    let h = hub(b, home, () => now);
    let c = chat(h);
    await waitFor(() => c.notes().length === 1);
    b.day = [];
    now = new Date(2026, 11, 23, 0, 1).getTime();
    await waitFor(() => !c.notes().length);
    // And with the laptop shut at midnight.
    b.day = [run()];
    now = new Date(2026, 11, 24, 9, 0).getTime();
    await waitFor(() => c.notes().length === 1);
    await h.close();
    b.day = [];
    now = new Date(2026, 11, 26, 9, 0).getTime();
    h = hub(b, home, () => now);
    c = chat(h);
    assert.deepEqual(c.notes(), []);
    await h.close();
  });

  it('a board that’s away is asked again a while later, one from before this only after hours; a day once taken is still told', async () => {
    const b = madeUpBoard();
    let now = new Date(2026, 11, 22, 9, 0).getTime();
    const { traceDay } = b.backend;
    let tries = 0;
    const fail = code => (b.backend.traceDay = async () => (tries++, Promise.reject(Object.assign(new Error(code), { code }))));
    fail('offline');
    const h = hub(b, told(), () => now);
    const c = chat(h);
    await waitFor(() => tries > 0);
    await settle();
    const first = tries; // yesterday and the day before are asked for together
    fail('old-board');
    now += 16 * 60_000;
    await waitFor(() => tries > first);
    await settle();
    const second = tries;
    now += 60 * 60_000;
    await settle();
    assert.deepEqual([tries, c.notes()], [second, []]);
    b.backend.traceDay = traceDay;
    now += 6 * 3600_000;
    await waitFor(() => c.notes().length === 1);
    await h.close();
  });

  it('no card with no chat open, for anyone but the owner, for a day without work, or while the team has traces off', async () => {
    const now = () => new Date(2026, 11, 22, 9, 0).getTime();
    const alone = madeUpBoard();
    const h = hub(alone, told(), now);
    await settle();
    assert.equal(alone.asked.length, 0);
    await h.close();
    for (const [b, off] of [[madeUpBoard({ role: 'admin' })], [madeUpBoard({ day: [] })], [madeUpBoard(), true]]) {
      const home = told();
      if (off) heardTeam(home, false);
      const h = hub(b, home, now);
      const c = chat(h);
      await settle();
      assert.deepEqual(c.notes(), []);
      await h.close();
    }
  });
});

describe('off for the whole team, on a laptop', () => {
  it('nothing is kept and what waited goes; on again, it carries on; the person’s own switch stays theirs', () => {
    const home = told();
    const b = madeUpBoard();
    const tracer = new Tracer({ home, backend: b.backend });
    const mid = `m_${hex(12)}`;
    const held = tracer.start({ mid, work: 'answer', hold: true });
    held.step('wait').end();
    assert.equal(fs.readdirSync(path.join(home, 'traces')).length, 1);
    heardTeam(home, false);
    assert.equal(fs.existsSync(path.join(home, 'traces')), false);
    const files = () => (fs.existsSync(path.join(home, 'traces')) ? fs.readdirSync(path.join(home, 'traces')) : []);
    held.follow({ type: 'result', usage: {} });
    assert.deepEqual(files(), [], 'what Claude says after the switch brings nothing back');
    held.step('think').end();
    held.finish('ok');
    tracer.start({ mid, work: 'run' }).finish('ok');
    assert.deepEqual(files(), []);
    assert.deepEqual(b.records, []);
    assert.deepEqual(traceState(home), { on: true, team: false, told: traceState(home).told, recording: false });
    setTrace(home, false);
    heardTeam(home, true);
    assert.deepEqual([traceState(home).on, traceState(home).team, traceState(home).recording], [false, true, false], 'theirs is still off');
    setTrace(home, true);
    assert.equal(traceState(home).recording, true);
    // Someone who turns theirs on while the team's are off hasn't been told anything yet.
    const later = tmp();
    heardTeam(later, false);
    setTrace(later, true);
    heardTeam(later, true);
    assert.deepEqual([traceState(later).told, traceNotice(later)], [null, TRACE_NOTICE]);
  });

  it('nobody is told that traces are kept while they aren’t; turned on later, they are, before anything is', async () => {
    const home = tmp();
    const b = madeUpBoard({ role: 'member' });
    const h = hub(b, home);
    const c = chat(h);
    await settle();
    assert.deepEqual(c.notes(), [], 'the board hasn’t said yet');
    b.team(false);
    assert.equal(traceNotice(home), null, 'nor in a terminal');
    await settle();
    assert.deepEqual(c.notes(), []);
    b.team(null); // a board that couldn't say, just now: what it said before holds
    await settle();
    assert.deepEqual([c.notes(), traceState(home).team], [[], false]);
    b.team(true);
    await waitFor(() => c.notes().length === 1);
    assert.equal(c.notes()[0].text, TRACE_NOTICE);
    b.team(false); // off again before anyone looked
    await waitFor(() => !c.notes().length);
    await h.close();
  });
});

const cli = (home, args) =>
  new Promise(resolve => {
    const p = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'src', 'cli.js'), ...args], { env: { ...process.env, TELEPATHY_HOME: home } });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', d => (stdout += d));
    p.stderr.on('data', d => (stderr += d));
    p.on('close', code => {
      let json = null;
      try {
        json = JSON.parse(stdout.trim().split('\n').at(-1));
      } catch {}
      resolve({ code, stdout, stderr, json });
    });
  });

describe('on a real board', () => {
  let team, owner, kabir, riya, alfred;
  const record = (c, mid, more = {}) =>
    c.call('mutation', anyApi.traces.record, { mid, record: JSON.stringify({ run: hex(8), part: 0, age: 1000, work: 'answer', ms: 900, end: 'ok', why: null, model: 'haiku', tokensIn: 5, tokensOut: 5, steps: [[1, 0, 'think', 0, 0, 700, 'ok']], lost: 0, ...more }) });
  const rows = async () => (await admin().query(anyApi.devtools.dump, {})).traceRuns.length;
  before(async () => {
    team = await freshTeam();
    owner = team.owner;
    [kabir, riya] = [await team.add('Kabir'), await team.add('Riya')];
    alfred = await team.add('Alfred', { kind: 'agent' });
  });
  after(() => team.cleanup([owner, kabir, riya, alfred]));

  it('the owner sees everyone’s day, by time; anyone else, an admin or the owner’s own agent, is refused', async () => {
    const q = await kabir.send(riya.identity.pid, 'SECRET-WORDS?', { kind: 'question' });
    const start = Date.now() - 60_000;
    await record(riya, q.id, { end: 'error', why: 'no-login', ms: 20 });
    // One long piece of work in two parts is one piece of work.
    const long = { run: hex(8), steps: Array.from({ length: 100 }, (_, i) => [i + 1, 0, 'tool', 'Bash', i, 1, 'ok']) };
    await record(riya, q.id, { ...long, end: 'open' });
    await record(riya, q.id, { ...long, part: 1, steps: [[101, 0, 'tool', 'Bash', 100, 55_000, 'error']] });
    await new Promise(r => setTimeout(r, 30));
    const middle = Date.now();
    await new Promise(r => setTimeout(r, 30));
    await record(kabir, q.id, { work: 'other' });
    const all = await owner.traceDay(start, Date.now() + 1000);
    assert.deepEqual([all.answered, all.other, all.failed, all.going, all.more], [1, 1, 1, 0, false]);
    assert.deepEqual([all.slowest[0].ms, all.slowest[0].device, all.steps_failed], [55_000, riya.identity.did, [{ step: 'tool', tool: 'Bash', end: 'error', n: 1 }]]);
    assert.deepEqual(all.laptops[riya.identity.did], { person: riya.identity.pid, n: 1, of: 1 });
    const later = await owner.traceDay(middle, Date.now() + 1000);
    assert.deepEqual([later.answered, later.other, later.failed], [0, 1, 0]);
    assert.doesNotMatch(JSON.stringify(all), /SECRET|laptop’s|Riya|Kabir/);
    // Riya's second laptop goes by the same number in the day and in the trace the day points to.
    const second = new Client(tmpHome());
    await second.join(team.url, await riya.invite({ kind: 'laptop' }), { label: 'Riya’s Mac mini' });
    const q2 = await kabir.send(riya.identity.pid, 'again?', { kind: 'question' });
    await record(second, q2.id, { end: 'timeout' });
    const of = (await owner.traceDay(start, Date.now() + 1000)).laptops[second.identity.did];
    assert.deepEqual([of, (await kabir.trace(q2.id)).laptops[second.identity.did].n], [{ person: riya.identity.pid, n: 2, of: 2 }, 2]);
    await second.close();
    for (const c of [kabir, riya, alfred]) await assert.rejects(c.traceDay(start, Date.now()), e => e.code === 'forbidden');
    await assert.rejects(owner.traceDay(start, start + 27 * 3600_000), e => e.code === 'bad-request', 'a day at a time');
    assert.equal((await readDay((from, to) => owner.traceDay(from, to), 'today')).day.failed, 2);

    const day = await cli(owner.dir, ['trace', 'today', '--json']);
    assert.deepEqual([day.code, day.json?.failures.map(f => f.laptop).sort(), day.json?.recording], [0, ['Riya’s laptop 1', 'Riya’s laptop 2'], true], day.stdout + day.stderr);
    assert.match((await cli(owner.dir, ['trace', 'today'])).stdout, /An answer couldn’t start on Riya’s laptop 1, which isn’t signed in to Claude/);
    const no = await cli(kabir.dir, ['trace', 'today']);
    assert.deepEqual([no.code, /Only the team’s owner/.test(no.stderr)], [1, true], no.stdout + no.stderr);
  });

  it('a helper that stops between taking the day and making the card still shows it; one dealt with doesn’t come back', async () => {
    const nine = new Date().setHours(9, 0, 0, 0);
    const home = told();
    const b = madeUpBoard();
    b.backend.takeTraceDay = d => (b.taken.add(d), owner.takeTraceDay(d));
    const { traceDay } = b.backend;
    let asked = 0;
    b.backend.traceDay = () => (asked++, new Promise(() => {})); // no answer before it stops
    let h = hub(b, home, () => nine);
    chat(h);
    await waitFor(() => asked > 0);
    await h.close();
    b.backend.traceDay = traceDay;
    h = hub(b, home, () => nine);
    let c = chat(h);
    await waitFor(() => c.notes().length === 1);
    for (const op of ['take', 'done']) await c.onLine(JSON.stringify({ req: 1, op, id: c.notes()[0].id, how: 'read' }));
    await waitFor(() => !c.notes().length);
    await h.close();
    b.asked.length = 0;
    h = hub(b, home, () => nine);
    c = chat(h);
    await settle();
    assert.deepEqual([c.notes(), b.asked], [[], []], 'started again after Done: no card, and nothing asked');
    await h.close();
  });

  it('a day’s card goes to one laptop, which may ask again; not another, not an earlier day, and a clock far ahead can’t use up the days to come', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const other = new Client(tmpHome());
    await other.join(team.url, await owner.invite({ kind: 'laptop' }), { label: 'Udayan’s Mac mini' });
    const say = [];
    for (const [c, d] of [[owner, today], [other, today], [owner, today], [owner, '2026-01-01'], [other, '2026-01-01']]) say.push((await c.takeTraceDay(d)).mine);
    assert.deepEqual(say, [true, false, true, false, false]);
    await other.close();
    await assert.rejects(owner.takeTraceDay('2099-01-01'), e => e.code === 'bad-request');
    await assert.rejects(kabir.takeTraceDay(today), e => e.code === 'forbidden');
  });

  it('only the owner turns traces off for everyone; then nothing is kept, every laptop hears, and the page and command say so', async () => {
    const heard = [];
    await kabir.me();
    const stop = kabir.followTraces(on => heard.push(on));
    await waitFor(() => heard.length === 1);
    for (const c of [kabir, alfred]) await assert.rejects(c.setTraceTeam(false), e => e.code === 'forbidden');
    const no = await cli(kabir.dir, ['trace', 'team', 'off']);
    assert.match(no.stderr, /Only the team’s owner can turn traces on or off for everyone\. On your own laptop: telepathy trace off/);

    const off = await cli(owner.dir, ['trace', 'team', 'off']);
    assert.match(off.stdout, /^Traces are off for the whole team\./, off.stderr);
    await waitFor(() => heard.at(-1) === false);
    stop();
    const q = await kabir.send(riya.identity.pid, 'and now?', { kind: 'question' });
    const had = await rows();
    assert.deepEqual(await record(riya, q.id), { ok: true, kept: false }, 'no error, so a laptop that hasn’t heard doesn’t try again');
    assert.equal(await rows(), had);

    const home = tmp();
    await askTeam(kabir, home);
    assert.deepEqual([traceState(home).team, traceNotice(home)], [false, null]);
    const view = await kabir.trace(q.id);
    assert.equal(view.recording, false);
    const say = namer({ me: null, name, laptops: view.laptops });
    assert.equal(layout(view, { say }).nothing, 'Traces are off for the whole team, so there are no steps to show.');
    assert.match((await cli(kabir.dir, ['trace', q.id])).stdout, /Traces are off for the whole team, so no new steps are kept\./);
    const status = await cli(riya.dir, ['trace', 'team', '--json']);
    assert.deepEqual([status.json.on, status.json.by_name], [false, 'Udayan'], status.stdout + status.stderr);
    assert.match((await cli(owner.dir, ['trace', 'today'])).stdout, /Traces are off for the whole team/);

    assert.equal((await cli(owner.dir, ['trace', 'team', 'on', '--json'])).json.on, true);
    assert.deepEqual(await record(riya, q.id), { ok: true, kept: true });
  });
});
