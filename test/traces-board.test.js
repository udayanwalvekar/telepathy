// Traces, the board's side: one id follows a piece of work across laptops, and what each laptop did about a message is
// kept as structure only.
//   - a message's id is made from its trace, so its proof covers the trace; a message without one (an older laptop) still
//     goes, and gets one
//   - a reply stays in its parent's trace, even a parent from before traces
//   - who may read is the rule for messages: the two people in the conversation, and the team's owner; anyone else can't
//     tell a trace from one that doesn't exist
//   - nobody in a trace can crowd out what's in another conversation of it; "there is more" is said when there is, and only
//     then; that a card was left is for its person and the owner
//   - a record with words anywhere in it leaves none of them on the board
//   - a laptop records only its own work, on its own person's conversations, and can't replace another laptop's
//   - records run out with the messages (90 days), and their maker or the owner can take them off
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { ConvexClient } from 'convex/browser';
import { anyApi } from 'convex/server';
import { BoardSession, newBrowserKey, tokenFrom } from '../board/session.js';
import { timeline } from '../convex/spans.js';
import { Client } from '../src/client.js';
import { messageText, signText } from '../src/crypto.js';
import { admin, freshTeam, tmpHome } from './convex-helpers.js';

const hex = n => randomBytes(n).toString('hex');
const sha = s => createHash('sha256').update(s).digest('hex');
const newParent = (trace = hex(16)) => `00-${trace}-${hex(8)}-01`;
const midOf = tp => 'm_' + sha(`TP-TRACE-1\n${tp}`).slice(0, 24);
const derived = mid => sha(`TP-TRACE-0\n${mid}`).slice(0, 32);
const traceIn = tp => tp.split('-')[1];

let team, owner, kabir, riya, clients;

/** What a laptop sends, field by field, so each part can be left out or made wrong. */
async function send(c, to, text, { kind = 'note', replyTo = null, tp, mid, trace = tp } = {}) {
  const m = { id: mid ?? (tp ? midOf(tp) : `m_${hex(12)}`), from: c.identity.pid, from_device: c.identity.did, to: to.identity.pid, kind, text, reply_to: replyTo, sent_at: Date.now() };
  return c.call('mutation', anyApi.messages.send, {
    mid: m.id,
    to: m.to,
    kind,
    text,
    ...(replyTo ? { replyTo } : {}),
    sentAt: m.sent_at,
    sig: signText(c.identity.privateKey, messageText(m)),
    ...(trace !== undefined ? { trace } : {}),
  });
}
/** What the board says to this laptop, word for word (a client turns anything but "ok" into an error). */
async function one(c, id) {
  for (let i = 0; ; i++) {
    await c.me(); // its pass, renewed where it has run out
    const t = await admin().query('traces:one', { pass: c.pass, id });
    if (t.status !== 'no-pass' || i === 2) return t; // a pass here lasts 4 s, and this one ran out in between
  }
}
const record = (c, mid, r) => c.call('mutation', anyApi.traces.record, { mid, record: typeof r === 'string' ? r : JSON.stringify(r) });
const forget = (c, id) => c.call('mutation', anyApi.traces.forget, { id });
const dump = () => admin().query(anyApi.devtools.dump, {});
const work = (more = {}) => ({
  run: hex(8),
  part: 0,
  age: 3000,
  work: 'answer',
  ms: 2900,
  end: 'ok',
  why: null,
  model: 'sonnet',
  tokensIn: 1200,
  tokensOut: 80,
  steps: [
    [1, 0, 'wait', 0, 0, 40, 'ok'],
    [2, 0, 'start', 0, 40, 600, 'ok'],
    [3, 0, 'think', 0, 640, 900, 'ok'],
    [4, 0, 'tool', 'read', 1540, 12, 'ok'],
    [5, 0, 'tool', 'read', 1560, 3, 'refused'],
    [6, 0, 'send', 0, 2800, 100, 'ok'],
  ],
  lost: 0,
  ...more,
});
const code = want => e => e.code === want;

before(async () => {
  team = await freshTeam();
  owner = team.owner;
  kabir = await team.add('Kabir', { group: 'Product' });
  riya = await team.add('Riya', { group: 'Product' });
  clients = [owner, kabir, riya];
});
after(() => team.cleanup(clients));

describe('a message’s trace', () => {
  it('is the one its id was made from; a trace that doesn’t fit the id is refused', async () => {
    const tp = newParent();
    const q = await send(kabir, riya, 'When do sign-ups close?', { kind: 'question', tp });
    assert.equal(q.id, midOf(tp));
    assert.equal(q.trace, tp);
    const { messages } = await riya.call('query', anyApi.messages.pending);
    assert.equal(messages.find(m => m.id === q.id).trace, tp, 'the receiving laptop gets what it needs to check it');
    // Any other id, any other trace, or something that isn't one.
    await assert.rejects(send(kabir, riya, 'x', { tp, mid: `m_${hex(12)}` }), code('bad-request'));
    await assert.rejects(send(kabir, riya, 'x', { tp: newParent(), trace: newParent() }), code('bad-request'));
    const words = 'the launch is on 14 January';
    await assert.rejects(send(kabir, riya, 'x', { mid: midOf(words), trace: words }), code('bad-request'));
    const zero = `00-${'0'.repeat(32)}-${hex(8)}-01`;
    await assert.rejects(send(kabir, riya, 'x', { tp: zero }), code('bad-request'));
  });

  it('an older laptop’s message, sent without one, still goes and gets one worked out from its id', async () => {
    const m = await send(kabir, riya, 'from an older laptop');
    assert.equal(m.trace, derived(m.id));
    const t = await one(riya, m.id);
    assert.deepEqual([t.status, t.trace, t.messages.map(x => x.id)], ['ok', derived(m.id), [m.id]]);
  });

  it('a reply stays in its parent’s trace, whatever it’s signed with; the board’s log carries the id', async () => {
    const tp = newParent();
    const q = await send(kabir, riya, 'Which date?', { kind: 'question', tp });
    const same = newParent(traceIn(tp));
    const r1 = await send(riya, kabir, 'the 14th', { kind: 'result', replyTo: q.id, tp: same });
    assert.equal(r1.trace, same, 'signed in the same trace: kept with its proof');
    const r2 = await send(kabir, riya, 'thanks', { replyTo: r1.id, tp: newParent() });
    assert.equal(r2.trace, traceIn(tp), 'signed in another: it stays in its parent’s');
    const r3 = await send(riya, kabir, 'an older laptop’s reply', { replyTo: r2.id });
    assert.equal(r3.trace, traceIn(tp));
    const t = await one(kabir, traceIn(tp));
    assert.deepEqual(t.messages.map(m => m.id), [q.id, r1.id, r2.id, r3.id]);
    const { log } = await dump();
    const sent = log.filter(l => l.event === 'message.sent').map(l => JSON.parse(l.data));
    for (const id of [q.id, r1.id, r2.id, r3.id]) assert.equal(sent.find(s => s.mid === id).trace, traceIn(tp));
  });

  it('a message from before traces joins its own the first time it’s answered, and shows by its id before that', async () => {
    const m = await send(kabir, riya, 'sent before the update', { kind: 'question' });
    await admin().mutation(anyApi.devtools.untrace, { mid: m.id });
    assert.deepEqual((await one(kabir, m.id)).messages.map(x => x.id), [m.id]);
    assert.equal((await one(kabir, derived(m.id))).status, 'not-found', 'nothing files it yet');
    const r = await send(riya, kabir, 'answered after it', { kind: 'result', replyTo: m.id, tp: newParent(derived(m.id)) });
    const t = await one(kabir, derived(m.id));
    assert.deepEqual(t.messages.map(x => x.id), [m.id, r.id]);
    await send(kabir, riya, 'again', { replyTo: m.id });
    const { traceLinks } = await dump();
    assert.deepEqual(traceLinks.filter(l => l.mid === m.id).map(l => l.person).sort(), [kabir, riya].map(c => c.identity.pid).sort(), 'filed once for each of them');
  });
});

describe('who may read a trace', () => {
  let tp, q, r, run;
  before(async () => {
    tp = newParent();
    q = await send(kabir, riya, 'Private: is the offer letter out?', { kind: 'question', tp });
    run = work();
    await record(riya, q.id, run);
    r = await send(riya, kabir, 'Yes, since Monday', { kind: 'result', replyTo: q.id, tp: newParent(traceIn(tp)) });
  });

  it('a task’s trace says how the task stands, as its conversation does', async () => {
    await owner.setSettings({ rules: { messaging: [{ from: '*', to: '*' }], limits: { messages_per_hour: 1000, retention_days: 90 } } });
    const t = await send(kabir, riya, 'Please check the export', { kind: 'task' });
    const stands = async () => (await one(riya, t.id)).messages.map(m => m.task?.state ?? null);
    assert.deepEqual(await stands(), ['waiting']);
    await kabir.call('mutation', anyApi.tasks.cancel, { id: t.id });
    assert.deepEqual(await stands(), ['cancelled']);
    assert.ok(!('task' in (await one(kabir, q.id)).messages[0]), 'only a task has it');
  });

  it('the two people and the owner, by any message in it or by its id, with no words', async () => {
    for (const c of [kabir, riya, owner])
      for (const id of [q.id, r.id, traceIn(tp)]) {
        const t = await one(c, id);
        assert.equal(t.status, 'ok');
        assert.equal(t.trace, traceIn(tp));
        assert.deepEqual(t.messages.map(m => [m.id, m.kind, m.from, m.to]), [
          [q.id, 'question', kabir.identity.pid, riya.identity.pid],
          [r.id, 'result', riya.identity.pid, kabir.identity.pid],
        ]);
        assert.equal(t.runs.length, 1);
        assert.deepEqual([t.runs[0].by, t.runs[0].device, t.runs[0].mid], [riya.identity.pid, riya.identity.did, q.id]);
        assert.ok(!JSON.stringify(t).includes('offer letter') && !JSON.stringify(t).includes('Monday'));
      }
    const t = await one(kabir, q.id);
    const line = timeline(t);
    assert.deepEqual(line.items.map(i => i.type), ['message', 'work', 'message'], 'the page’s own layout reads it');
    assert.equal(line.items[1].steps.length, 6);
    assert.equal(t.messages[0].answered_by, r.id);
  });

  it('anyone else, by a message or by the trace: the same as one that doesn’t exist', async () => {
    const dev = await team.add('Dev', { group: 'Design', role: 'admin' });
    clients.push(dev);
    const nothing = await one(dev, hex(16));
    assert.equal(nothing.status, 'not-found');
    for (const id of [q.id, r.id, traceIn(tp), `m_${hex(12)}`, 'the offer letter', '0'.repeat(32), '']) assert.deepEqual(await one(dev, id), nothing, id);
    assert.equal((await forget(dev, traceIn(tp))).deleted, 0);
    await assert.rejects(forget(dev, q.id), code('not-found'));
    assert.equal((await one(kabir, q.id)).runs.length, 1);
  });

  it('a trace over two conversations: each person sees only theirs, the owner all of it', async () => {
    const trace = hex(16);
    const a = await send(kabir, riya, 'one', { kind: 'question', tp: newParent(trace) });
    // Riya asks someone else while working on it: the same trace, another conversation.
    const b = await send(riya, owner, 'two', { kind: 'question', tp: newParent(trace) });
    const c = await team.add('Sara', { group: 'Product' });
    clients.push(c);
    const d = await send(riya, c, 'three', { kind: 'question', tp: newParent(trace) });
    await record(riya, a.id, work());
    await record(c, d.id, work());
    const sees = async who => {
      const t = await one(who, trace);
      return [t.messages.map(m => m.id), t.runs.map(r => r.by), Object.values(t.laptops).map(l => l.person).sort()];
    };
    const pid = x => x.identity.pid;
    assert.deepEqual(await sees(kabir), [[a.id], [pid(riya)], [pid(kabir), pid(riya)].sort()]);
    assert.deepEqual(await sees(c), [[d.id], [pid(c)], [pid(riya), pid(c)].sort()]);
    assert.deepEqual(await sees(riya), [[a.id, b.id, d.id], [pid(riya), pid(c)], [pid(kabir), pid(riya), pid(c)].sort()]);
    assert.deepEqual(await sees(owner), [[a.id, b.id, d.id], [pid(riya), pid(c)], [pid(kabir), pid(riya), pid(c)].sort()]);
    // Another conversation's message is still not found by its own id, though the trace is one they're in.
    assert.equal((await one(kabir, d.id)).status, 'not-found');
  });

  it('a laptop’s name goes to its own person and the owner, not to a teammate; two of theirs are told apart', async () => {
    const second = new Client(tmpHome());
    clients.push(second);
    await second.join(team.url, await riya.invite({ kind: 'laptop' }), { label: 'Riya’s Mac mini' });
    await record(second, q.id, work());
    const theirs = async who => (await one(who, q.id)).laptops;
    for (const who of [riya, owner]) {
      const l = await theirs(who);
      assert.equal(l[riya.identity.did].label, 'Riya’s laptop');
      assert.equal(l[second.identity.did].label, 'Riya’s Mac mini');
    }
    const l = await theirs(kabir);
    assert.equal(l[kabir.identity.did].label, 'Kabir’s laptop');
    assert.ok(!JSON.stringify([l[riya.identity.did], l[second.identity.did]]).includes('Mac'));
    assert.deepEqual([l[riya.identity.did], l[second.identity.did]].map(x => [x.person, x.n, x.label]).sort((a, b) => a[1] - b[1]), [
      [riya.identity.pid, 1, undefined],
      [riya.identity.pid, 2, undefined],
    ]);
  });
});

describe('someone in a trace who puts a lot in it', () => {
  // Kabir asks two people in one turn. Riya, who has the trace's id from his question, fills it from a conversation he
  // isn't in, with ids that sort first.
  let trace, toRiya, toSara, sara, dev, answer, saras;
  const early = () => `00${hex(7)}`;
  before(async () => {
    [sara, dev] = [await team.add('Sara Rao', { group: 'Product' }), await team.add('Dev Nair', { group: 'Product' })];
    clients.push(sara, dev);
    await admin().mutation(anyApi.devtools.clearLimits, {});
    trace = hex(16);
    toRiya = await send(kabir, riya, 'one', { kind: 'question', tp: newParent(trace) });
    toSara = await send(kabir, sara, 'two', { kind: 'question', tp: newParent(trace) });
    let last;
    for (let i = 0; i < 101; i++) last = await send(riya, dev, `more ${i}`, { tp: newParent(trace) });
    for (let i = 0; i < 101; i++) await record(riya, last.id, work({ run: early(), steps: [] }));
    saras = work({ run: `ff${hex(7)}` });
    await record(sara, toSara.id, saras);
    answer = await send(sara, kabir, 'yes', { kind: 'result', replyTo: toSara.id });
  });

  it('takes nothing out of another conversation: its messages and its work all show, and nothing says there’s more', async () => {
    for (const id of [trace, toSara.id]) {
      const t = await one(kabir, id);
      assert.deepEqual([t.messages.map(m => m.id), t.runs.map(r => r.run), t.more], [[toRiya.id, toSara.id, answer.id], [saras.run], false], id);
    }
    const t = await one(sara, trace);
    assert.deepEqual([t.messages.map(m => m.id), t.runs.map(r => r.run), t.more], [[toSara.id, answer.id], [saras.run], false]);
  });

  it('the owner is told there’s more, and a question they ask about shows with its answer and its work', async () => {
    const t = await one(owner, toSara.id);
    assert.equal(t.more, true);
    for (const id of [toSara.id, answer.id]) assert.ok(t.messages.some(m => m.id === id), id);
    assert.ok(t.runs.some(r => r.run === saras.run));
  });

  it('in a conversation of his too: he’s told there’s more, and the other one stays whole', async () => {
    for (let i = 0; i < 101; i++) await record(riya, toRiya.id, work({ run: early(), steps: [] }));
    const t = await one(kabir, trace);
    assert.equal(t.more, true);
    assert.ok(t.runs.some(r => r.run === saras.run));
    assert.equal((await one(sara, trace)).more, false);
  });

  it('nor can she keep someone else from deleting what theirs recorded', async () => {
    assert.deepEqual(await forget(sara, trace), { ok: true, deleted: 1, more: false });
    assert.equal((await one(sara, trace)).runs.length, 0);
  });
});

describe('a record of work', () => {
  let q;
  beforeEach(async () => {
    q = await send(kabir, riya, 'How many signed up?', { kind: 'question', tp: newParent() });
  });

  it('comes back as it was, on the board’s clock, never before the message it’s about', async () => {
    const r = work({ age: 3000 });
    const t0 = Date.now();
    await record(riya, q.id, r);
    const t = await one(kabir, q.id);
    const [got] = t.runs;
    assert.deepEqual(
      [got.run, got.work, got.ms, got.end, got.why, got.model, got.tokensIn, got.tokensOut, got.lost, got.thread],
      [r.run, 'answer', 2900, 'ok', null, 'sonnet', 1200, 80, 0, t.messages[0].thread],
    );
    assert.deepEqual(got.steps, r.steps);
    assert.ok(got.at >= t.messages[0].at && got.at <= t0 + 2000, 'the message came less than 3 seconds ago');
  });

  it('sent again it’s replaced, not doubled, and keeps when it started; a long one comes back whole', async () => {
    const open = work({ end: 'open', ms: null, age: 0 });
    await record(riya, q.id, open);
    const first = (await one(kabir, q.id)).runs[0];
    assert.equal(first.end, 'open');
    await new Promise(r => setTimeout(r, 30));
    await record(riya, q.id, { ...open, end: 'ok', ms: 30, age: 0 });
    const t = await one(kabir, q.id);
    assert.deepEqual([t.runs.length, t.runs[0].end, t.runs[0].at], [1, 'ok', first.at]);
    const long = work({ steps: Array.from({ length: 100 }, (_, i) => [i + 1, 0, 'tool', 'Bash', i, 1, 'ok']), end: 'open' });
    await record(riya, q.id, long);
    await record(riya, q.id, { ...long, part: 1, end: 'ok', steps: [[101, 0, 'send', 0, 200, 5, 'ok']] });
    const whole = (await one(kabir, q.id)).runs.find(r => r.run === long.run);
    assert.deepEqual([whole.steps.length, whole.end, whole.steps.at(-1)[2]], [101, 'ok', 'send']);
  });

  it('with words anywhere in it, leaves none of them on the board', async () => {
    const W = 'PLANTED-the-launch-is-on-14-January-sk-live-51Habcdefghijkl';
    const nested = { say: W, deep: [{ [W]: W }] };
    const good = [1, 0, 'think', 0, 0, 5, 'ok'];
    const tries = [
      work({ work: W, why: W, model: W, note: W, [W]: W, extra: nested }),
      work({ steps: [[1, 0, W, W, 0, 5, 'ok'], [2, 0, 'tool', W, 1, 5, 'ok'], [3, 0, 'tool', `mcp__${W}__${W}`, 1, 5, 'ok']] }),
      work({ steps: [[1, 0, 'tool', 'read', 0, W, 'ok'], [2, 0, 'tool', 'read', W, 5, 'ok'], [W, W, W, W, W, W, W], [3, 0, 'tool', 'read', 0, 5, W]] }),
      work({ steps: [good, W, nested, [nested, W], [...good, W, nested], { ...good, [W]: W }] }),
      work({ steps: W, tokensIn: W, tokensOut: nested, ms: W, lost: W }),
      work({ steps: nested, why: nested, model: [W], work: { toString: W } }),
      work({ steps: [[2, 1, 'tool', nested, 0, 5, 'ok'], [3, 1, nested, 0, 0, 5, 'ok']] }),
    ];
    for (const r of tries) assert.deepEqual(await record(riya, q.id, r), { ok: true, kept: true });
    // Not a record at all: refused, and nothing kept.
    for (const r of [W, JSON.stringify(W), 'null', '[]', '{', work({ run: W }), work({ run: hex(16) }), work({ part: W }), work({ part: -1 }), work({ part: 100 }), work({ age: W }), work({ end: W }), work({ end: nested }), JSON.stringify(work({ pad: 'x'.repeat(20_000) }))])
      await assert.rejects(record(riya, q.id, r), code('bad-request'));
    await assert.rejects(record(riya, W, work()), code('not-found'));
    const all = JSON.stringify(await dump());
    for (const w of ['PLANTED', 'launch-is', '14-January', '51Hab']) assert.ok(!all.includes(w), w);
    const { traceRuns } = await dump();
    const rows = traceRuns.filter(r => r.mid === q.id);
    assert.equal(rows.length, tries.length);
    const FIELDS = ['_creationTime', '_id', 'at', 'by', 'device', 'end', 'lost', 'mid', 'model', 'ms', 'part', 'run', 'steps', 'thread', 'tokensIn', 'tokensOut', 'trace', 'why', 'work'];
    for (const r of rows) for (const k of Object.keys(r)) assert.ok(FIELDS.includes(k), k);
    // Left out, and counted.
    assert.equal(rows.find(r => r.run === tries[2].run).lost, 3);
    assert.deepEqual(JSON.parse(rows.find(r => r.run === tries[1].run).steps).map(s => [s[2], s[3]]), [['other', 0], ['tool', 'other'], ['tool', 'other']]);
  });

  it('only on a conversation its person is in, as itself, and never over another laptop’s', async () => {
    await assert.rejects(record(owner, q.id, work()), code('not-found')); // the owner reads it, but didn't work on it
    const { url } = await kabir.boardLink();
    const stranger = clients.find(c => ![owner, kabir, riya].includes(c));
    await assert.rejects(record(stranger, q.id, work()), code('not-found'));
    const r = work();
    await record(riya, q.id, r);
    await assert.rejects(record(kabir, q.id, { ...r, end: 'error' }), code('bad-request'));
    await assert.rejects(record(kabir, q.id, { ...r, part: 1, end: 'error' }), code('bad-request'));
    // Saying who did it changes nothing.
    await record(kabir, q.id, { ...work(), by: riya.identity.pid, device: riya.identity.did, trace: hex(16), thread: 'x', at: 1 });
    const t = await one(kabir, q.id);
    assert.deepEqual(t.runs.map(x => [x.by, x.end]).sort(), [[kabir.identity.pid, 'ok'], [riya.identity.pid, 'ok']].sort());

    // A browser reads traces, and does nothing else with them.
    const convex = new ConvexClient(team.url, { unsavedChangesWarning: false });
    try {
      const s = new BoardSession(convex, await newBrowserKey());
      await s.redeem(tokenFrom(new URL(url).hash), 'Test browser');
      await s.signIn();
      assert.equal((await s.read('traces:one', { id: q.id })).runs.length, 2);
      for (const [fn, args] of [['traces:record', { mid: q.id, record: JSON.stringify(work()) }], ['traces:forget', { id: q.id }]])
        await assert.rejects(convex.mutation(fn, { pass: s.pass, ...args }), e => e.data?.code === 'read-only', fn);
      s.close();
    } finally {
      await convex.close();
    }
    for (const fn of ['traces:record', 'traces:forget'])
      await assert.rejects(admin().mutation(fn, { pass: hex(32), ...(fn === 'traces:record' ? { mid: q.id, record: '{}' } : { id: q.id }) }), e => e.data?.code === 'no-pass', fn);
    assert.equal((await admin().query('traces:one', { pass: hex(32), id: q.id })).status, 'no-pass');
  });

  it('can be taken off the board by whoever’s laptop made it, or the owner; the messages stay', async () => {
    await record(riya, q.id, work());
    await record(riya, q.id, work({ work: 'card', steps: [] }));
    await record(kabir, q.id, work());
    assert.deepEqual(await forget(riya, q.id), { ok: true, deleted: 2, more: false });
    let t = await one(riya, q.id);
    assert.deepEqual(t.runs.map(r => r.by), [kabir.identity.pid]);
    assert.deepEqual(await forget(owner, t.trace), { ok: true, deleted: 1, more: false });
    t = await one(riya, q.id);
    assert.deepEqual([t.status, t.runs.length, t.messages.length], ['ok', 0, 1]);
  });

  it('that a laptop took a question is for its person and the owner, until there’s an answer', async () => {
    const asked = await send(kabir, riya, 'took?', { kind: 'question', tp: newParent() });
    await riya.claimAnswer(asked.id);
    const took = async c => {
      const t = await one(c, asked.id);
      return [t.messages[0].claimed_by, t.messages[0].claimed_at !== null, riya.identity.did in t.laptops];
    };
    assert.deepEqual(await took(kabir), [null, false, false], 'she may have it wait for her OK, and say no');
    for (const c of [riya, owner]) assert.deepEqual(await took(c), [riya.identity.did, true, true]);
    await send(riya, kabir, 'yes', { kind: 'result', replyTo: asked.id });
    assert.deepEqual(await took(kabir), [riya.identity.did, true, true]);
  });

  it('that a card was left for someone is theirs and the owner’s to know, before an answer and after', async () => {
    const asked = await send(kabir, riya, 'may I ask?', { kind: 'question', tp: newParent() });
    await record(riya, asked.id, work({ work: 'card', steps: [] }));
    const cards = async c => {
      const t = await one(c, asked.id);
      return [t.runs.filter(r => r.work === 'card').length, riya.identity.did in t.laptops, t.more];
    };
    assert.deepEqual(await cards(kabir), [0, false, false]);
    for (const c of [riya, owner]) assert.deepEqual(await cards(c), [1, true, false]);
    // Work that sorts after a card still shows, and the answer changes nothing about the card.
    await record(riya, asked.id, work({ work: 'run' }));
    await send(riya, kabir, 'yes', { kind: 'result', replyTo: asked.id });
    assert.deepEqual((await one(kabir, asked.id)).runs.map(r => r.work), ['run']);
    // However many there are, nothing says so.
    for (let i = 0; i < 101; i++) await record(riya, asked.id, work({ work: 'card', steps: [] }));
    assert.deepEqual([await cards(kabir), (await cards(riya))[2]], [[0, true, false], true]);
  });

  it('six hundred an hour from one laptop, then no more until the hour is over', async () => {
    const key = `trace:${riya.identity.did}`;
    await record(riya, q.id, work());
    await admin().mutation(anyApi.devtools.setLimit, { key, count: 599 });
    await record(riya, q.id, work()); // the six hundredth
    await assert.rejects(record(riya, q.id, work()), e => e.code === 'limit' && e.retryAfter > 0 && e.retryAfter <= 3600_000);
    await record(kabir, q.id, work()); // another laptop has its own
    await admin().mutation(anyApi.devtools.clearLimits, {});
    await record(riya, q.id, work());
  });
});

describe('after 90 days', () => {
  it('a trace goes with its messages', async () => {
    const q = await send(kabir, riya, 'old by then', { kind: 'question', tp: newParent() });
    await record(riya, q.id, work());
    await admin().mutation(anyApi.crons.sweep, { now: Date.now() + 89 * 86_400_000 });
    for (const c of clients) c.pass = null; // the sweep months ahead ended every pass
    assert.equal((await one(kabir, q.id)).runs.length, 1);
    for (let i = 0; i < 4; i++) await admin().mutation(anyApi.crons.sweep, { now: Date.now() + 91 * 86_400_000 });
    const left = await dump();
    assert.deepEqual([left.traceLinks.length, left.traceRuns.length, left.messages.length], [0, 0, 0]);
  });
});
