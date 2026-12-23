// Traces on one laptop (src/trace.js), with a made-up board: the ids messages carry, what an answer leaves behind, and
// what never does. The answerer runs the real Claude Code against a stand-in model on this computer (no tokens).
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRecord, isTrace, joinParts, readTraceparent } from '../convex/spans.js';
import { Answerer } from '../src/answerer.js';
import { Client } from '../src/client.js';
import { derivedTrace, messageText, newId, newKeyPair, newTraceparent, traceMid, traceOf, verifyText } from '../src/crypto.js';
import { LineHub } from '../src/line.js';
import { DEFAULT_LOCKS, writeLocks } from '../src/locks.js';
import { TRACE_NOTICE, Tracer, keepTurn, markTold, setTrace, traceForSend, traceState } from '../src/trace.js';
import './no-keychain.js';
import { startStandin, toolResults } from './standin-model.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const NEEDS_CLAUDE = spawnSync('claude', ['--version']).status === 0 ? {} : { skip: 'Claude Code isn’t installed here' };
const made = [];
const tmp = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-trace-')));
  made.push(d);
  return d;
};
after(() => made.forEach(d => fs.rmSync(d, { recursive: true, force: true })));
const waitFor = async (ok, ms = 8000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 10));
  }
};
const toldHome = () => {
  const home = tmp();
  markTold(home);
  return home;
};
const waiting = home => {
  try {
    return fs.readdirSync(path.join(home, 'traces')).filter(f => f.endsWith('.json')).sort();
  } catch {
    return [];
  }
};
const onDisk = home => waiting(home).map(f => fs.readFileSync(path.join(home, 'traces', f), 'utf8'));

/** A board that keeps what it's given; `away` makes every record fail the way a lost connection does. */
function madeUpBoard() {
  const b = { records: [], sent: [], claimed: [], away: null };
  b.backend = {
    joined: true,
    me: 'Udayan',
    people: async () => ({
      people: [{ id: 'p_udayan', name: 'Udayan', role: 'owner' }, { id: 'p_kabir', name: 'Kabir', role: 'member' }],
      devices: [{ id: 'd_kabir', person_id: 'p_kabir' }],
    }),
    settings: async () => ({ guidelines: '', goals: [] }),
    claimAnswer: async id => (b.claimed.push(id), true),
    send: async (to, text, opts) => (b.sent.push({ to, text, ...opts }), { id: newId('m_') }),
    recordTrace: async (mid, record) => {
      if (b.away) throw b.away;
      b.records.push({ mid, record });
      return { ok: true };
    },
    connect: (onMessage, { onReady }) => ((b.arrives = onMessage), setTimeout(onReady, 0), () => {}),
  };
  return b;
}
const question = (text, more = {}) => {
  const tp = newTraceparent();
  return { id: traceMid(tp), trace: readTraceparent(tp).trace, from: 'p_kabir', from_device: 'd_kabir', from_name: 'Kabir', to: 'p_udayan', kind: 'question', text, sent_at: Date.now(), verified: true, ...more };
};
const joined = b => joinParts(b.records.map(r => ({ ...r.record, at: 1 })))[0];

describe('traces: the id a message carries', () => {
  it('a message’s own id is made from its trace, so the proof covers it; one that doesn’t match is ignored', () => {
    const trace = 'ab'.repeat(16);
    const tp = newTraceparent(trace);
    const id = traceMid(tp);
    assert.match(id, /^m_[0-9a-f]{24}$/);
    assert.equal(traceOf({ id, trace: tp }), trace);
    assert.notEqual(traceMid(newTraceparent(trace)), id, 'two messages of one trace have their own ids');
    // The board hands over another message's trace, or one it made up: the message's own id says no.
    const other = newTraceparent();
    assert.equal(traceOf({ id, trace: other }), derivedTrace(id));
    // The board worked it out (an older laptop, or a reply to one): taken as it says.
    assert.equal(traceOf({ id, trace }), trace);
    assert.equal(traceOf({ id }), derivedTrace(id));
    assert.ok(isTrace(derivedTrace(id)));
  });

  const sender = handle => {
    const c = new Client(tmp());
    c.identity = { ...newKeyPair(), pid: newId('p_'), did: newId('d_') };
    const calls = [];
    c.call = async (_kind, _fn, args) => {
      calls.push(args);
      return handle?.(args) ?? { id: args.mid, trace: args.trace ?? null };
    };
    return { c, calls };
  };

  it('every message sent carries a trace, a reply its parent’s, under the same proof as before', async () => {
    const { c, calls } = sender();
    const to = newId('p_');
    const a = await c.send(to, 'hello');
    const b = await c.send(to, 'again', { kind: 'result', replyTo: a.id, trace: a.trace });
    assert.equal(b.trace, a.trace);
    for (const x of calls) {
      assert.equal(traceMid(x.trace), x.mid);
      const m = { id: x.mid, from: c.identity.pid, from_device: c.identity.did, to, kind: x.kind, text: x.text, reply_to: x.replyTo ?? null, sent_at: x.sentAt };
      assert.ok(verifyText(c.identity.publicKey, messageText(m), x.sig), 'the proof an older laptop checks');
    }
  });

  it('a board from before traces gets the same message without it, and isn’t asked again', async () => {
    const { c, calls } = sender(args => {
      if ('trace' in args) throw new Error('ArgumentValidationError: Object contains extra field `trace` that is not in the validator.');
    });
    const to = newId('p_');
    const a = await c.send(to, 'one');
    await c.send(to, 'two');
    assert.deepEqual(calls.map(x => 'trace' in x), [true, false, false]);
    const [first, second] = calls;
    assert.deepEqual([second.mid, second.sig, second.sentAt], [first.mid, first.sig, first.sentAt], 'the same message, once');
    assert.equal(a.trace, derivedTrace(a.id));
    // Any other refusal is the person's to hear.
    const strict = sender(() => {
      throw Object.assign(new Error('The team’s rules don’t allow it'), { code: 'rules' });
    });
    await assert.rejects(strict.c.send(to, 'no'), { code: 'rules' });
    assert.equal(strict.calls.length, 1);
  });

  it('what arrives is handed on with its trace checked', async () => {
    const { c } = sender();
    const from = { ...newKeyPair(), pid: newId('p_'), did: newId('d_') };
    c.verify = async () => ({ ok: true });
    const got = [];
    const tp = newTraceparent();
    const m = { id: traceMid(tp), trace: tp, from: from.pid, from_device: from.did, to: c.identity.pid, kind: 'note', text: 'x', sent_at: Date.now() };
    await c.receive(m, x => got.push(x));
    const id = newId('m_');
    await c.receive({ ...m, id, trace: tp }, x => got.push(x));
    assert.deepEqual(got.map(x => x.trace), [readTraceparent(tp).trace, derivedTrace(id)]);
  });

  it('a message sent from a run joins the run’s trace, else its chat’s turn, else starts its own', () => {
    const home = toldHome();
    const tp = newTraceparent();
    assert.equal(traceForSend(home, {}, [process.pid]), null);
    keepTurn(home, process.pid);
    const turn = traceForSend(home, {}, [1, process.pid]);
    assert.ok(isTrace(turn));
    assert.equal(traceForSend(home, {}, [process.pid]), turn, 'the whole turn shares it');
    assert.equal(traceForSend(home, { TRACEPARENT: tp }, [process.pid]), readTraceparent(tp).trace);
    assert.equal(traceForSend(home, { TRACEPARENT: 'words' }, [process.pid]), turn);
    assert.equal(traceForSend(home, {}, [1]), null, 'another program’s');
    keepTurn(home, process.pid);
    assert.notEqual(traceForSend(home, {}, [process.pid]), turn, 'the next turn is another trace');
    // A chat that ended leaves nothing.
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    fs.writeFileSync(path.join(home, 'turns', `${gone}.json`), '{}');
    keepTurn(home, process.pid);
    assert.deepEqual(fs.readdirSync(path.join(home, 'turns')), [`${process.pid}.json`]);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(home, 'turns', `${process.pid}.json`)))), ['trace', 'at']);
  });
});

describe('traces: what is recorded, and when', () => {
  it('while this laptop keeps no traces, nothing says which messages one chat turn sent: each send is on its own', () => {
    const tp = newTraceparent();
    const turns = home => (fs.existsSync(path.join(home, 'turns')) ? fs.readdirSync(path.join(home, 'turns')) : []);
    const alone = home => {
      keepTurn(home, process.pid);
      for (const env of [{}, { TRACEPARENT: tp }]) assert.equal(traceForSend(home, env, [process.pid]), null);
      assert.deepEqual(turns(home), []);
    };
    const home = tmp();
    alone(home); // not told yet
    markTold(home);
    keepTurn(home, process.pid);
    assert.ok(isTrace(traceForSend(home, {}, [process.pid])));
    setTrace(home, false); // in the middle of that turn
    alone(home);
  });

  it('nothing before the person was told, nothing once it’s off; the run still carries its id', async () => {
    const home = tmp();
    const b = madeUpBoard();
    const tracer = new Tracer({ home, backend: b.backend });
    const q = question('?');
    const go = () => {
      const run = tracer.start({ mid: q.id, trace: q.trace, work: 'run' });
      assert.equal(readTraceparent(run.traceparent).trace, q.trace);
      run.step('tool', { tool: 'Bash' }).end('ok');
      run.follow({ type: 'system', subtype: 'init' });
      return run;
    };
    assert.deepEqual(traceState(home), { on: true, team: true, told: null, recording: false });
    go().finish('ok');
    assert.deepEqual([waiting(home), b.records], [[], []]);
    markTold(home, 5);
    markTold(home, 9);
    assert.deepEqual(traceState(home), { on: true, team: true, told: 5, recording: true });
    b.away = new Error('offline');
    go().finish('ok');
    assert.equal(waiting(home).length, 1);
    const during = go();
    setTrace(home, false);
    assert.deepEqual([waiting(home), traceState(home).recording], [[], false], 'off deletes what waited');
    during.finish('ok');
    go().finish('ok');
    b.away = null;
    await tracer.flush();
    assert.deepEqual([waiting(home), b.records], [[], []]);
    assert.equal(setTrace(home, true).recording, true);
    go().finish('ok');
    await waitFor(() => b.records.length === 1 && !waiting(home).length);
  });

  it('from Claude Code’s stream: thinking and tools, side by side and inside a helper agent, with how each ended, and no words', async () => {
    const home = toldHome();
    const b = madeUpBoard();
    let now = 1_000_000;
    const tracer = new Tracer({ home, backend: b.backend, now: () => now });
    const q = question('MARKED');
    const run = tracer.start({ mid: q.id, trace: q.trace, work: 'run' });
    const say = (ms, ev) => ((now += ms), run.follow(ev));
    const calls = (id, ...c) => ({ type: 'assistant', message: { id, content: c.map(([tid, name]) => ({ type: 'tool_use', id: tid, name, input: { command: 'MARKED' } })) } });
    const back = (tid, content, is_error) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: tid, content, is_error }] } });
    run.step('start');
    say(100, { type: 'system', subtype: 'init', model: 'claude-MARKED-opus-9' });
    say(1000, { type: 'assistant', message: { id: 'a', content: [{ type: 'text', text: 'MARKED' }] } });
    say(500, calls('a', ['t1', 'Bash'], ['t2', 'mcp__MARKED__do']));
    say(200, back('t2', [{ type: 'text', text: 'MARKED€' }], true));
    say(300, back('t1', 'MARKED'));
    say(400, calls('b', ['t3', 'Task']));
    say(50, { type: 'user', parent_tool_use_id: 't3', message: { content: [{ type: 'text', text: 'MARKED' }] } });
    say(50, { ...calls('c', ['t4', 'MARKED-tool']), parent_tool_use_id: 't3' });
    say(50, { ...back('t4', 'x'), parent_tool_use_id: 't3' });
    say(50, back('t3', 'MARKED'));
    say(600, calls('d', ['t5', 'Write']));
    say(10, back('t5', 'MARKED', true));
    say(90, { type: 'assistant', message: { id: 'e', content: [{ type: 'text', text: 'MARKED' }] } });
    say(5, { type: 'result', result: 'MARKED', is_error: false, permission_denials: [{ tool_name: 'Write', tool_use_id: 't5' }], usage: { input_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 5, output_tokens: 6 } });
    for (const odd of [null, 7, {}, { type: 'assistant' }, { type: 'user', message: 'MARKED' }, { type: 'result', permission_denials: [null] }]) run.follow(odd);
    run.finish('MARKED went wrong', { why: 'MARKED' });
    await waitFor(() => b.records.length === 1);
    const r = joined(b);
    const n = r.steps.map(s => [s[2], s[3], s[1], s[4], s[5], s[6]]);
    assert.deepEqual(n, [
      ['start', 0, 0, 0, 100, 'ok'],
      ['think', 0, 0, 100, 1500, 'ok'],
      ['tool', 'Bash', 0, 1600, 500, 'ok'],
      ['tool', 'connector', 0, 1600, 200, 'error'],
      ['think', 0, 0, 2100, 400, 'ok'],
      ['tool', 'Agent', 0, 2500, 200, 'ok'],
      ['think', 0, 6, 2600, 0, 'ok'],
      ['tool', 'other', 6, 2600, 50, 'ok'],
      ['think', 0, 6, 2650, 50, 'ok'],
      ['think', 0, 0, 2700, 600, 'ok'],
      ['tool', 'Write', 0, 3300, 10, 'refused'],
      ['think', 0, 0, 3310, 90, 'ok'],
    ]);
    assert.ok(b.records.every(x => x.record.steps.every(x => x.length === 7)), 'not even the size of what came back');
    assert.deepEqual([r.end, r.why, r.model, r.tokensIn, r.tokensOut, r.ms], ['error', 'other', 'opus', 12, 6, 3405]);
    assert.doesNotMatch(JSON.stringify(b.records), /MARKED/);
  });

  it('a long run goes up in parts of 100 steps as it goes; a held one goes only when it ends', async () => {
    const home = toldHome();
    const b = madeUpBoard();
    const tracer = new Tracer({ home, backend: b.backend });
    const q = question('?');
    const run = tracer.start({ mid: q.id, trace: q.trace, work: 'run' });
    for (let i = 0; i < 230; i++) run.step('tool', { tool: 'Read' }).end();
    await waitFor(() => b.records.length === 2);
    assert.equal(run.parts.flat().length, 30, 'what went up isn’t kept');
    assert.deepEqual(b.records.map(r => [r.record.part, r.record.steps.length, r.record.end]), [[0, 100, 'open'], [1, 100, 'open']]);
    run.finish('ok');
    await waitFor(() => b.records.length === 3 && !waiting(home).length);
    const r = joined(b);
    assert.deepEqual([r.steps.length, r.end, r.lost, new Set(r.steps.map(s => s[0])).size], [230, 'ok', 0, 230]);

    b.records.length = 0;
    const held = tracer.start({ mid: q.id, trace: q.trace, work: 'run', hold: true });
    for (let i = 0; i < 130; i++) held.step('think').end();
    await tracer.flush();
    assert.deepEqual([b.records.length, waiting(home).length], [0, 2]);
    held.finish('ok');
    await waitFor(() => b.records.length === 2 && !waiting(home).length);

    // Past what a run may keep (this one is in its last part), steps are counted.
    b.records.length = 0;
    const endless = tracer.start({ mid: q.id, trace: q.trace, work: 'run' });
    endless.first = 99;
    for (let i = 0; i < 150; i++) endless.step('other').end();
    endless.finish('ok');
    await waitFor(() => b.records.some(r => r.record.end === 'ok'));
    assert.deepEqual([b.records.at(-1).record.part, joined(b).steps.length, joined(b).lost], [99, 100, 50]);
  });

  it('the board away: records wait on disk, through a restart, and go once; private to this user; no more than 500', async () => {
    const home = toldHome();
    const b = madeUpBoard();
    b.away = Object.assign(new Error('Slow down'), { code: 'limit' });
    const q = question('?');
    const first = new Tracer({ home, backend: b.backend });
    first.start({ mid: q.id, trace: q.trace, work: 'answer', since: Date.now() - 60_000 }).finish('ok');
    await waitFor(() => !first.flushing);
    b.away = null;
    await first.flush();
    assert.deepEqual([b.records.length, waiting(home).length], [0, 1], 'told to slow down: it does');
    assert.equal(fs.statSync(path.join(home, 'traces')).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(home, 'traces', waiting(home)[0])).mode & 0o777, 0o600);
    b.away = null;
    const next = new Tracer({ home, backend: b.backend }); // the next helper
    await Promise.all([next.flush(), next.flush()]);
    await next.flush();
    assert.deepEqual([b.records.length, waiting(home).length], [1, 0]);
    assert.ok(b.records[0].record.age >= 60_000 && b.records[0].record.age < 70_000, 'it says how long ago it began');
    // Refused for good, or a board from before traces: it doesn't wait for ever.
    for (const e of [Object.assign(new Error('x'), { code: 'not-found' }), new Error('Could not find public function for traces:record'), Object.assign(new Error('x'), { code: 'old-board' })]) {
      b.away = e;
      next.start({ mid: q.id, work: 'card' }).finish('ok');
      await waitFor(() => !waiting(home).length);
    }
    // The connection is down: it waits here, not inside a call that would say "a moment ago" when it gets there.
    b.away = null;
    b.records.length = 0;
    let up = false;
    b.backend.connected = () => up;
    next.start({ mid: q.id, work: 'card' }).finish('ok');
    await next.flush();
    assert.deepEqual([b.records.length, waiting(home).length], [0, 1]);
    up = true;
    await next.flush();
    assert.deepEqual([b.records.length, waiting(home).length], [1, 0]);
    // Too many, or too old: the oldest go.
    b.away = new Error('offline');
    for (let i = 0; i < 510; i++) next.start({ mid: q.id, work: 'card' }).finish('ok');
    const old = path.join(home, 'traces', waiting(home)[0]);
    fs.utimesSync(old, new Date(Date.now() - 8 * 86_400_000), new Date(Date.now() - 8 * 86_400_000));
    await waitFor(() => !next.flushing);
    await next.flush();
    assert.equal(waiting(home).length, 500);
    assert.equal(fs.existsSync(old), false);
  });

  it('a program that died in the middle: its record is closed as that and sent; a draft’s goes on waiting; one whose person says yes first is dropped', async () => {
    const home = toldHome();
    const q = question('?');
    const script = path.join(tmp(), 'dies.mjs');
    fs.writeFileSync(
      script,
      `import { Tracer } from ${JSON.stringify(path.join(ROOT, 'src/trace.js'))};
       const t = new Tracer({ home: ${JSON.stringify(home)}, backend: {} });
       const a = t.start({ mid: ${JSON.stringify(q.id)}, trace: ${JSON.stringify(q.trace)}, work: 'answer', hold: true });
       a.step('wait').end(); a.step('start');
       const d = t.start({ mid: ${JSON.stringify(q.id)}, trace: ${JSON.stringify(q.trace)}, work: 'answer', hold: true });
       d.step('think').end(); d.wait();
       const asks = t.start({ mid: ${JSON.stringify(q.id)}, trace: ${JSON.stringify(q.trace)}, work: 'answer', onlySent: true });
       asks.step('wait').end();
       console.log(a.id, d.id);
       process.kill(process.pid, 'SIGKILL');`,
    );
    const [died, draft] = spawnSync(process.execPath, [script], { encoding: 'utf8' }).stdout.trim().split(' ');
    const b = madeUpBoard();
    const tracer = new Tracer({ home, backend: b.backend });
    // One this program is in the middle of is left alone.
    const mine = tracer.start({ mid: q.id, trace: q.trace, work: 'answer' });
    tracer.recover();
    await tracer.flush();
    assert.deepEqual(b.records.map(r => [r.record.run, r.record.end, r.record.why, r.record.steps.length]), [[died, 'stopped', 'helper-stopped', 1]]);
    assert.deepEqual(waiting(home), [`${draft}.0.json`, `${mine.id}.0.json`].sort());
    assert.equal(tracer.resume('0123456789abcdef'), null);
    const again = tracer.resume(draft);
    assert.equal(readTraceparent(again.traceparent).trace, q.trace);
    again.step('send').end();
    again.finish('ok');
    await waitFor(() => b.records.length === 2);
    assert.deepEqual(b.records[1].record.steps.map(s => [s[0], s[2]]), [[1, 'think'], [2, 'send']]);
  });

  it('turned off in the middle of a run: its file goes and no step writes it again', async () => {
    const home = toldHome();
    const b = madeUpBoard();
    const run = new Tracer({ home, backend: b.backend }).start({ mid: question('?').id, work: 'answer', hold: true });
    run.step('wait').end();
    assert.equal(waiting(home).length, 1);
    setTrace(home, false);
    run.step('think').end();
    assert.deepEqual(waiting(home), []);
    run.finish('ok');
    assert.deepEqual([b.records, waiting(home)], [[], []]);
  });

  it('a fault in a trace never reaches the work', async () => {
    const home = toldHome();
    fs.writeFileSync(path.join(home, 'traces'), 'a file where the folder should be');
    const tracer = new Tracer({ home, backend: { recordTrace: () => { throw new Error('broken'); } } });
    const run = tracer.start({ mid: question('?').id, work: 'run' });
    run.step('tool', { tool: {} }).end('ok');
    run.step(null).end(null);
    run.follow({ type: 'assistant', message: { content: 'x' } });
    run.readerLog(null);
    run.wait();
    run.finish();
    run.finish('ok');
    run.drop();
    tracer.recover();
    await tracer.flush();
    assert.ok(readTraceparent(tracer.start({ mid: undefined }).traceparent));
  });
});

describe('traces: an answer, with the real Claude Code', NEEDS_CLAUDE, () => {
  const MARK = 'PURPLE-ELEPHANT-SENTENCE';
  let standin, folder;
  const steps = [];
  const reader = (tool, input) => ({ tool: `mcp__telepathy-reader__${tool}`, input });
  before(async () => {
    standin = await startStandin(body => steps[Math.min(toolResults(body).length, steps.length - 1)]);
    folder = path.join(tmp(), `${MARK}-folder`);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, `${MARK}.md`), `${MARK} in a file.\n`);
    fs.writeFileSync(path.join(folder, '.env'), `${MARK}=1\n`);
  });
  after(() => standin?.close());

  /** An answerer whose Claude also writes down the TRACEPARENT it was started with; every state of its trace files is seen. */
  const answerer = (home, b, locks = {}, more = {}) => {
    writeLocks(home, { ...DEFAULT_LOCKS, folders: [folder], model: 'haiku', ...locks });
    const envFile = path.join(tmp(), 'env');
    const shim = path.join(tmp(), 'claude.sh');
    fs.writeFileSync(shim, `#!/bin/sh\nprintf %s "$TRACEPARENT" > '${envFile}'\nexec claude "$@"\n`, { mode: 0o755 });
    const a = new Answerer({ home, backend: b.backend, claude: [shim], extraEnv: standin.env, allowApiKey: true, runBase: tmp(), ...more });
    a.seen = new Set();
    const look = setInterval(() => onDisk(home).forEach(x => a.seen.add(x)), 3);
    look.unref();
    a.stopLooking = () => clearInterval(look);
    a.traceparent = () => fs.readFileSync(envFile, 'utf8');
    return a;
  };

  it('waits, starts, thinks, reads and sends, each timed; the same trace in the run and on the reply; refusals told from failures; no words anywhere', async () => {
    const home = toldHome();
    const b = madeUpBoard();
    steps.splice(0, steps.length, reader('read', { path: path.join(folder, `${MARK}.md`) }), reader('read', { path: path.join(folder, `${MARK}-gone.md`) }), reader('read', { path: path.join(folder, '.env') }), reader('search', { query: MARK }), { text: `${MARK}: the answer.` });
    const a = answerer(home, b);
    const q = question(`What about ${MARK}?`, { queued_at: Date.now() - 2000 });
    const out = await a.handle(q);
    assert.equal(out.record.status, 'sent', out.record.error);
    await waitFor(() => b.records.length === 1 && !waiting(home).length);
    a.stopLooking();
    assert.equal(readTraceparent(a.traceparent()).trace, q.trace, 'the run’s own environment has the question’s trace');
    assert.deepEqual([b.sent[0].replyTo, b.sent[0].trace], [q.id, q.trace]);
    assert.equal(b.records[0].mid, q.id);
    const r = b.records[0].record;
    assert.deepEqual([r.work, r.end, r.why, r.model, r.part, r.lost], ['answer', 'ok', null, 'haiku', 0, 0]);
    assert.deepEqual(
      r.steps.map(s => [s[2], s[3], s[6]]),
      [['wait', 0, 'ok'], ['start', 0, 'ok'], ['think', 0, 'ok'], ['tool', 'read', 'ok'], ['think', 0, 'ok'], ['tool', 'read', 'error'], ['think', 0, 'ok'], ['tool', 'read', 'refused'], ['think', 0, 'ok'], ['tool', 'search', 'ok'], ['think', 0, 'ok'], ['send', 0, 'ok']],
    );
    assert.ok(r.steps[0][5] >= 2000, 'it waited its turn');
    assert.ok(r.tokensOut > 0 && r.ms >= 2000);
    assert.deepEqual(checkRecord(r), r, 'the board’s own check changes nothing');
    assert.ok(a.seen.size > 5, `the files were looked at as they changed (${a.seen.size})`);
    for (const x of [...a.seen, JSON.stringify(b.records)]) assert.doesNotMatch(x, /ELEPHANT|Kabir|answer\b.*the|\.md|folder/i);
  });

  it('a run that fails says how in fixed words, never the error’s own', async () => {
    const home = toldHome();
    const b = madeUpBoard();
    const a = answerer(home, b, {}, { claude: [path.join(tmp(), `${MARK}-no-such-program`)] });
    const out = await a.handle(question('?'));
    assert.match(out.record.error, new RegExp(MARK));
    await waitFor(() => b.records.length === 1);
    a.stopLooking();
    assert.deepEqual([b.records[0].record.end, b.records[0].record.why], ['error', 'claude']);
    // The board refuses the answer itself.
    steps.splice(0, steps.length, { text: 'ok' });
    b.backend.send = async () => {
      throw new Error(`${MARK} was refused`);
    };
    const c = answerer(home, b);
    assert.equal((await c.handle(question('?'))).record.status, 'failed');
    // Out of time.
    const slow = answerer(home, b, {}, { timeoutMs: 30 });
    assert.equal((await slow.handle(question('?'))).record.status, 'failed');
    await waitFor(() => b.records.length === 3);
    for (const x of [c, slow]) x.stopLooking();
    assert.deepEqual(b.records.slice(1).map(r => [r.record.end, r.record.why, r.record.steps.at(-1)[2], r.record.steps.at(-1)[6]]), [['error', 'other', 'send', 'stopped'], ['timeout', 'timeout', 'start', 'timeout']]);
    for (const x of [...a.seen, ...c.seen, ...slow.seen, JSON.stringify(b.records)]) assert.doesNotMatch(x, /ELEPHANT/);
  });

  it('a draft: nothing goes up until its person sends it, from whatever program; not sent, its record is gone', async () => {
    const home = toldHome();
    const b = madeUpBoard();
    steps.splice(0, steps.length, { text: 'A draft.' });
    const a = answerer(home, b, { mode: 'approve' });
    const [q1, q2] = [question('1?'), question('2?')];
    for (const q of [q1, q2]) assert.equal((await a.handle(q)).record.status, 'draft');
    a.stopLooking();
    a.tracer.recover();
    await a.tracer.flush();
    assert.deepEqual([b.records.length, waiting(home).length], [0, 2]);
    await new Promise(r => setTimeout(r, 60));
    // `telepathy answers send` is another program: a new answerer on the same folder.
    const other = new Answerer({ home, backend: b.backend });
    await other.sendDraft(q1.id, 'Edited.');
    other.dropDraft(q2.id);
    await waitFor(() => !waiting(home).length);
    assert.deepEqual(b.records.map(r => r.mid), [q1.id]);
    const { steps: s, end } = b.records[0].record;
    assert.deepEqual([end, s.slice(-2).map(x => x[2])], ['ok', ['approve', 'send']]);
    assert.ok(s.at(-2)[5] >= 50, 'how long it waited for its person');
    assert.equal(b.sent[0].trace, q1.trace);
  });

  it('a draft that never came to be (the run failed): nothing goes up either; a Send that fails and is tried again says the wait once', async () => {
    const home = toldHome();
    const b = madeUpBoard();
    const broken = answerer(home, b, { mode: 'approve' }, { claude: [path.join(tmp(), 'no-such-program')] });
    assert.equal((await broken.handle(question('?'))).record.status, 'failed');
    broken.stopLooking();
    await broken.tracer.flush();
    assert.deepEqual([b.records, waiting(home)], [[], []]);

    steps.splice(0, steps.length, { text: 'A draft.' });
    const a = answerer(home, b, { mode: 'approve' });
    const q = question('?');
    assert.equal((await a.handle(q)).record.status, 'draft');
    a.stopLooking();
    const { send } = b.backend;
    b.backend.send = async () => {
      throw new Error('away');
    };
    await assert.rejects(a.sendDraft(q.id));
    b.backend.send = send;
    await a.sendDraft(q.id);
    await waitFor(() => b.records.length === 1);
    assert.deepEqual(b.records[0].record.steps.slice(-2).map(x => x[2]), ['approve', 'send']);
    assert.equal(b.records[0].record.steps.filter(x => x[2] === 'approve').length, 1);
  });

  it('before the person was told, and with it off, an answer goes as ever and leaves nothing', async () => {
    steps.splice(0, steps.length, { text: 'ok' });
    for (const home of [tmp(), tmp()]) {
      if (home === made.at(-1)) setTrace(home, false);
      const b = madeUpBoard();
      const a = answerer(home, b);
      const q = question('?');
      assert.equal((await a.handle(q)).record.status, 'sent');
      a.stopLooking();
      assert.deepEqual([a.seen.size, waiting(home).length, b.records.length], [0, 0, 0]);
      assert.deepEqual([readTraceparent(a.traceparent()).trace, b.sent[0].trace], [q.trace, q.trace]);
    }
  });
});

describe('traces: the helper every chat shares', () => {
  const hub = (home, b) => new LineHub({ home, backend: b.backend, tickMs: 50, isChatAlive: () => true }).start();
  const chat = h => {
    const events = [];
    const c = h.attach({ session: `chat-${events.length}-${Math.random().toString(36).slice(2)}`, pid: process.pid, emit: e => events.push(e) });
    return { ...c, events, notes: () => events.filter(e => e.type === 'view').at(-1)?.notes ?? [] };
  };

  it('says once that it keeps traces, on a card with only Done; recording starts when a chat says the card is on screen, not when it’s sent there', async () => {
    const home = tmp();
    const b = madeUpBoard();
    const h = hub(home, b);
    assert.equal(traceState(home).told, null, 'no chat open yet: nobody was told');
    await waitFor(() => b.arrives);
    await b.arrives(question('early?'));
    await waitFor(() => h.inbox.note(h.inbox.view().find(n => n.kind === 'question')?.id ?? 'x'));
    const c = chat(h);
    const card = c.notes().find(n => n.id === 't_trace');
    assert.deepEqual([card.board_line, card.text, card.verified], ['trace', TRACE_NOTICE, false]);
    // An add-on from before traces draws it cut short and doesn't say it did: Done there isn't being told.
    assert.equal(traceState(home).recording, false, 'sent to a chat isn’t seen');
    await c.onLine(JSON.stringify({ req: 8, op: 'take', id: card.id, how: 'read' }));
    await c.onLine(JSON.stringify({ req: 9, op: 'done', id: card.id, how: 'read' }));
    assert.equal(traceState(home).recording, false);
    await h.close();
    const h2 = hub(home, b);
    const c2 = chat(h2);
    assert.ok(c2.notes().some(n => n.id === 't_trace'), 'so it comes back');
    await c2.onLine(JSON.stringify({ req: 1, op: 'shown', id: 'n_other' }));
    assert.equal(traceState(home).recording, false);
    await c2.onLine(JSON.stringify({ req: 2, op: 'shown', id: card.id }));
    assert.equal(traceState(home).recording, true);
    assert.deepEqual(b.records, [], 'what came before isn’t recorded');
    await c2.onLine(JSON.stringify({ req: 3, op: 'take', id: card.id, how: 'read' }));
    await c2.onLine(JSON.stringify({ req: 4, op: 'done', id: card.id, how: 'read' }));
    await h2.close();
    const again = hub(home, b);
    assert.equal(chat(again).notes().some(n => n.id === 't_trace'), false, 'once');
    await again.close();
  });

  it('a question or task that becomes a card is recorded as left for its person, with no reason; a note, a line of the board’s and one with a bad proof aren’t', async () => {
    const home = toldHome();
    const b = madeUpBoard();
    const h = hub(home, b);
    await waitFor(() => b.arrives);
    const asked = question('MARKED?'); // no folders picked: it isn't answered, it's shown
    const task = question('MARKED', { kind: 'task' });
    for (const m of [asked, task, question('n', { kind: 'note' }), question('l', { kind: 'note', board_line: 'joined', verified: false }), question('bad', { kind: 'task', verified: false })]) await b.arrives(m);
    await b.arrives(task); // the board sends it again: one card, one record
    await waitFor(() => b.records.length === 2 && h.inbox.view().length === 5);
    await new Promise(r => setTimeout(r, 200));
    assert.deepEqual(b.records.map(r => r.mid).sort(), [asked.id, task.id].sort());
    for (const { record: r } of b.records) assert.deepEqual([r.work, r.end, r.why, r.steps, r.model], ['card', 'ok', null, [], null]);
    assert.doesNotMatch(JSON.stringify(b.records), /MARKED|no-folders/);
    // A reply from its card goes in the question's trace.
    const c = chat(h);
    await c.onLine(JSON.stringify({ req: 1, op: 'reply', id: asked.id, text: 'yes' }));
    assert.deepEqual([b.sent[0].replyTo, b.sent[0].trace], [asked.id, asked.trace]);
    await h.close();
  });

  it('a turn in a chat gives what it sends one id, and tells the board nothing', async () => {
    const home = toldHome();
    const b = madeUpBoard();
    const h = hub(home, b);
    const c = chat(h);
    await c.onLine(JSON.stringify({ req: 1, op: 'turn' }));
    assert.equal(c.events.find(e => e.req === 1).ok, true);
    assert.equal(fs.readdirSync(path.join(home, 'turns')).length, 1);
    await new Promise(r => setTimeout(r, 200));
    assert.deepEqual([b.records, b.sent, waiting(home)], [[], [], []]);
    await h.close();
  });

  it('a record the board couldn’t take goes on a later tick', async () => {
    const home = toldHome();
    const b = madeUpBoard();
    b.away = new Error('offline');
    const h = hub(home, b);
    await waitFor(() => b.arrives);
    await b.arrives(question('do it', { kind: 'task' }));
    await waitFor(() => waiting(home).length === 1);
    b.away = null;
    await waitFor(() => b.records.length === 1 && !waiting(home).length);
    await h.close();
  });
});
