// Traces, end to end (test/traces-live.mjs openWorld): two laptops as separate programs with their own Telepathy folders,
// the real helper, a chat attached to it, the real Claude Code as the answerer (pointed at a stand-in model on this
// computer), on the real board. The checks:
//   - one question from one laptop, answered by another laptop's answerer, is one trace: the ask, the answer run with
//     its steps, the reply; timed and in order; the same id at the send, in the run's environment, on the result and in
//     the board's log; the same to `telepathy trace`, to the board page's own session and layout code
//   - words never get in: a marked sentence and a made-up key planted everywhere words can come from are in no row, no
//     file on the laptop and no output, and every value kept is a number, an id or a word from a fixed list
//   - nothing before the person was told, nothing with traces off, nothing at all for a person's own chat, nothing about
//     a draft until its person sends it
//   - a third person gets nothing; `telepathy trace forget` takes the records away
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ENDS, MODELS, STEPS, TOOLS, WHYS, WORK, timeline } from '../convex/spans.js';
import { TRACE_NOTICE } from '../src/trace.js';
import { MARK, cli, hasClaude, openWorld, planted, rawBoard, settledTrace, sleep, watchFolder } from './traces-live.mjs';
import { waitFor } from './convex-helpers.js';

const NEEDS_CLAUDE = hasClaude ? {} : { skip: 'Claude Code isn’t installed here' };
const SLOW = 60_000; // how long to wait for something to happen on a busy computer; what must then be true is the check
const hex = traceparent => /^00-([0-9a-f]{32})-[0-9a-f]{16}-01$/.exec(traceparent ?? '')?.[1];
const files = dir => {
  try {
    return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => f.name);
  } catch {
    return [];
  }
};

describe('traces: one question followed across two laptops', NEEDS_CLAUDE, () => {
  let w, chat, asked, reply, trace, disk;
  const never = []; // questions no record may exist for: looked at again at the very end, however slow the computer
  const ask = async (words = 'When is launch?') => {
    const r = await cli(w.kabir.dir, ['ask', 'Riya', words, '--json']);
    assert.equal(r.json?.ok, true, r.stdout + r.stderr);
    return r.json;
  };
  const runsAbout = async mid => (await rawBoard()).traceRuns.filter(r => r.mid === mid);
  const riyasTraces = () => path.join(w.riya.dir, 'traces');

  before(async () => {
    w = await openWorld();
  });
  after(async () => {
    disk?.stop();
    await w?.close();
  });

  it('before Riya has been told, her laptop answers and records nothing', async () => {
    await w.ensureHelper(w.riya); // running, with no chat open to tell her in
    w.plan.steps = [{ text: 'On 14 January.' }];
    const q = await ask();
    await w.answerTo(q.id);
    never.push(q.id);
    await sleep(1500);
    const board = await rawBoard();
    assert.deepEqual(board.traceRuns, []);
    assert.deepEqual(files(riyasTraces()), []);
    // The messages still share a trace; it only says her laptop took the question.
    const t = await w.kabir.trace(q.id);
    assert.deepEqual([t.messages.map(m => m.kind), t.runs], [['question', 'result'], []]);
    // The run still carries the id, for whatever it starts.
    assert.equal(hex(w.shimEnvs().at(-1).TRACEPARENT), q.trace);
  });

  it('a chat opens: Riya is told what is kept, once, before anything is', async () => {
    chat = await w.chat(w.riya);
    await waitFor(() => chat.view().some(n => n.id === 't_trace'), SLOW);
    const card = chat.view().find(n => n.id === 't_trace');
    assert.equal(card.board_line, 'trace');
    assert.equal(card.text, TRACE_NOTICE);
    assert.match(card.text, /never any words/i);
    assert.match(card.text, /telepathy trace off/);
    const status = async () => (await cli(w.riya.dir, ['trace', 'status', '--json'])).json;
    assert.equal((await status()).recording, false, 'on its way to a chat isn’t on her screen');
    // The add-on says so once it has drawn it.
    await chat.ask({ op: 'shown', id: 't_trace' });
    assert.equal((await status()).recording, true);
    // Done, as the add-on does it: take, then done.
    for (const op of ['take', 'done']) assert.equal((await chat.ask({ op, id: 't_trace', how: 'read' })).ok, true);
    await waitFor(() => !chat.view().some(n => n.id === 't_trace'), SLOW);
    const again = await w.chat(w.riya);
    await sleep(300);
    assert.equal(again.view().some(n => n.id === 't_trace'), false, 'told once');
    await again.close();
  });

  it('A’s ask, B’s answer run with its steps, and the reply: one trace, timed, in order', async () => {
    disk = watchFolder(riyasTraces());
    w.plan.steps = w.wordy;
    const before = Date.now();
    asked = await ask(`When is launch? The phrase is ${MARK}.`);
    reply = await w.answerTo(asked.id);
    trace = await settledTrace(w.kabir, asked.id);
    const took = Date.now() - before;

    assert.equal(trace.status, 'ok');
    assert.deepEqual(trace.messages.map(m => [m.id, m.kind, m.from, m.to, m.reply_to]), [
      [asked.id, 'question', w.kabir.identity.pid, w.riya.identity.pid, null],
      [reply.mid, 'result', w.riya.identity.pid, w.kabir.identity.pid, asked.id],
    ]);
    assert.equal(trace.runs.length, 1, JSON.stringify(trace.runs));
    const [run] = trace.runs;
    assert.deepEqual([run.mid, run.by, run.device, run.work, run.end, run.why ?? null, run.model], [asked.id, w.riya.identity.pid, w.riya.identity.did, 'answer', 'ok', null, 'haiku']);
    assert.ok(run.tokensIn >= 1 && run.tokensOut >= 1, `tokens ${run.tokensIn}/${run.tokensOut}`);
    assert.equal(run.lost, 0);

    const steps = timeline(trace).items.find(i => i.type === 'work').steps;
    const did = steps.map(s => (s.step === 'tool' ? s.tool : s.step));
    assert.deepEqual(did.filter(s => s !== 'think'), ['wait', 'start', 'list', 'read', 'read', 'search', 'search', 'read', 'read', 'other', 'send'], did.join(' '));
    // The reader's own refusal, a file that isn't there and a tool that doesn't exist, each as it ended.
    const tools = steps.filter(s => s.step === 'tool');
    assert.deepEqual(tools.map(s => s.end), ['ok', 'ok', 'ok', 'ok', 'ok', 'refused', 'error', 'error']);
    // The model paused 60 ms each time it was asked: nine times, all seen. Together, not each: on a busy laptop the helper
    // hears late that a tool is done, and that much of the next thought counts as the tool's.
    const thought = steps.filter(s => s.step === 'think');
    assert.ok(thought.length >= 9, `${thought.length} times`);
    assert.ok(thought.reduce((ms, s) => ms + s.ms, 0) >= 9 * 50, thought.map(s => s.ms).join(' '));

    // In order, every step timed and inside the run; the run after the ask; the reply inside the run.
    let last = 0;
    for (const s of steps) {
      assert.ok(s.at >= last, `${s.step} starts after the one before`);
      assert.ok(s.ms !== null && s.end !== 'open', `${s.step} ended and was timed`);
      assert.ok(s.at + s.ms <= run.ms + 50, `${s.step} is inside the run`);
      last = s.at;
    }
    const [q, a] = trace.messages;
    assert.ok(q.at <= run.at && run.at <= a.at && a.at <= run.at + run.ms + 250, JSON.stringify([q.at, run.at, run.ms, a.at]));
    assert.ok(q.delivered_at >= q.at && q.claimed_at >= q.at && q.claimed_by === w.riya.identity.did);
    assert.ok(run.ms > 500 && run.ms <= took, `${run.ms} of ${took} ms`);
    const t = timeline(trace);
    assert.deepEqual(t.items.map(i => (i.type === 'message' ? i.message.kind : i.work.work)), ['question', 'answer', 'result']);
    assert.ok(t.total >= run.ms && t.total <= took + 250);
  });

  it('the same id at the send, in the run’s environment, on the result and in the board’s log', async () => {
    const board = await rawBoard();
    const id = asked.trace;
    assert.match(id, /^[0-9a-f]{32}$/);
    const q = board.messages.find(m => m.mid === asked.id);
    assert.equal(hex(q.trace), id, 'signed by Kabir’s laptop');
    assert.equal(hex(w.shimEnvs().at(-1).TRACEPARENT), id, 'in the run’s environment');
    assert.equal(hex(reply.trace), id, 'signed by Riya’s laptop on the result');
    assert.notEqual(reply.trace, q.trace, 'each message its own place in it');
    assert.equal(trace.trace, id);
    const logged = board.log.filter(l => l.event === 'message.sent').map(l => JSON.parse(l.data));
    assert.deepEqual(logged.filter(l => l.trace === id).map(l => l.mid), [asked.id, reply.mid]);
    assert.deepEqual([...new Set(board.traceLinks.filter(l => l.trace === id).map(l => l.mid))], [asked.id, reply.mid]);
  });

  it('`telepathy trace` shows it to both people and the owner, and the board page reads and lays out the same', async () => {
    for (const who of [w.kabir, w.riya, w.owner]) {
      for (const ref of [asked.id, reply.mid, asked.trace]) {
        const r = await cli(who.dir, ['trace', ref, '--json']);
        assert.equal(r.code, 0, r.stdout + r.stderr);
        assert.equal(r.json.trace, asked.trace);
        assert.deepEqual(r.json.items.map(i => i.kind ?? i.work), ['question', 'answer', 'result']);
      }
      const plain = await cli(who.dir, ['trace', asked.id]);
      assert.equal(plain.code, 0, plain.stderr);
      for (const s of [/(Kabir|You) asked (Riya|you) a question/, /on (Riya’s|your) laptop/, /(Riya|You) answered (Kabir|you)/, /Read a file/, /Searched the files/, /not allowed/, /Sent the answer/]) assert.match(plain.stdout, s);
      assert.doesNotMatch(plain.stdout, /Riya’s laptop’s|Kabir’s laptop’s/);
    }
    // The page: its own session code, in Kabir's browser, and its own layout.
    const page = await w.browser(w.kabir);
    try {
      const v = await page.read('traces:one', { id: asked.id });
      const items = timeline(v).items;
      assert.deepEqual(items.map(i => (i.type === 'message' ? i.message.kind : i.work.work)), ['question', 'answer', 'result']);
      assert.equal(items[1].steps.length, trace.runs[0].steps.length);
      // Riya's laptop's name is what Riya typed: Kabir isn't shown it.
      assert.equal(v.laptops[w.riya.identity.did].label, undefined);
      assert.equal(v.laptops[w.kabir.identity.did].label, 'Kabir’s laptop');
      assert.deepEqual(Object.keys(v.messages[0]).filter(k => /text|sig|preview/.test(k)), []);
    } finally {
      await page.close();
    }
  });

  it('no words: the marked sentence and the key are in no row, no file on the laptop and no output', async () => {
    const board = await rawBoard();
    // They really were there to be caught: in the conversation, in what the model was handed, in the laptop's own log.
    assert.ok(planted(board.messages.find(m => m.mid === asked.id).text).length >= 3);
    assert.ok(planted(fs.readFileSync(path.join(w.riya.dir, 'answerer', 'reads.jsonl'), 'utf8')).length >= 3);
    const row = board.traceRuns.filter(r => r.mid === asked.id);
    assert.equal(row.length, 1);
    assert.deepEqual(planted(JSON.stringify([board.traceRuns, board.traceLinks])), []);
    // The laptop: every version of every file in its traces folder, seen while the run went on.
    const kept = disk.seen();
    assert.ok(kept.some(f => f.text.includes(asked.id)), `the record did wait there (${kept.length} versions seen)`);
    assert.deepEqual(planted(JSON.stringify(kept)), []);
    for (const f of ['traces.json', 'turns']) {
      const at = path.join(w.riya.dir, f);
      if (fs.existsSync(at) && fs.statSync(at).isFile()) assert.deepEqual(planted(fs.readFileSync(at, 'utf8')), []);
    }
    await waitFor(() => !files(riyasTraces()).length, SLOW); // sent: nothing left behind
    for (const who of [w.kabir, w.riya, w.owner])
      for (const args of [['trace', asked.id], ['trace', asked.id, '--json'], ['trace', 'status', '--json']]) {
        const r = await cli(who.dir, args);
        assert.deepEqual(planted(r.stdout + r.stderr), [], args.join(' '));
      }
    // And nothing it could be hiding in: each value kept is a number, an id, or a word from the lists in spans.js.
    const words = new Set([...WORK, ...STEPS, ...TOOLS, ...ENDS, ...WHYS, ...MODELS]);
    const fixed = /^(m_[0-9a-f]{24}|[pd]_[0-9a-f]{24}|p_[0-9a-f]{24}\|p_[0-9a-f]{24}|[0-9a-f]{16}|[0-9a-f]{32})$/;
    const known = new Set(['_id', '_creationTime', 'trace', 'person', 'mid', 'thread', 'by', 'device', 'run', 'part', 'at', 'work', 'ms', 'end', 'why', 'model', 'tokensIn', 'tokensOut', 'steps', 'lost']);
    for (const r of [...board.traceRuns, ...board.traceLinks])
      for (const [k, v] of Object.entries(r)) {
        assert.ok(known.has(k), `a field nobody expects: ${k}`);
        if (k === '_id' || typeof v === 'number') continue;
        for (const x of k === 'steps' ? JSON.parse(v).flat() : [v]) assert.ok(typeof x === 'number' || words.has(x) || fixed.test(x), `${k}: ${x}`);
      }
  });

  it('a run that fails with words in its error keeps a fixed word for why, never the error', async () => {
    w.failNext(true);
    const q = await ask();
    await waitFor(() => chat.view().some(n => n.id === q.id), SLOW); // the question comes back to Riya as a card
    w.failNext(false);
    assert.ok(planted(chat.view().find(n => n.id === q.id).answer_error).length > 0, 'Riya sees the error itself, on her laptop');
    const t = await settledTrace(w.kabir, q.id);
    const run = t.runs.find(r => r.work === 'answer');
    assert.deepEqual([run.end, run.why], ['error', 'claude']);
    assert.deepEqual(timeline(t).items.find(i => i.work?.work === 'answer').steps.filter(s => s.step === 'tool').map(s => [s.tool, s.end]), [['read', 'error']]);
    assert.ok(MODELS.includes(run.model ?? 'other'));
    const board = await rawBoard();
    assert.deepEqual(planted(JSON.stringify([board.traceRuns, board.traceLinks])), []);
    assert.deepEqual(planted(JSON.stringify(disk.seen())), []);
    assert.deepEqual(planted((await cli(w.kabir.dir, ['trace', q.id])).stdout), []);
  });

  it('a question her locks don’t let it answer: shown to her, and whoever asked isn’t told that it was', async () => {
    assert.equal((await cli(w.riya.dir, ['locks', 'ask', 'Dev'])).code, 0);
    const q = await ask();
    await waitFor(() => chat.view().some(n => n.id === q.id), SLOW);
    assert.equal((await cli(w.riya.dir, ['locks', 'ask', 'everyone'])).code, 0);
    const t = await settledTrace(w.riya, q.id);
    assert.deepEqual(t.runs.map(r => [r.work, r.end, r.why ?? null, r.steps]), [['card', 'ok', null, []]]);
    assert.deepEqual((await w.kabir.trace(q.id)).runs, []);
    assert.doesNotMatch((await cli(w.kabir.dir, ['trace', q.id])).stdout, /lock|allow|left for/i);
  });

  it('approve mode: nothing about the draft goes to the board until Riya sends it, and nothing at all if she doesn’t', async () => {
    assert.equal((await cli(w.riya.dir, ['locks', 'mode', 'approve'])).code, 0);
    w.plan.steps = [{ text: 'On 14 January.' }];
    const q = await ask();
    await waitFor(() => chat.view().some(n => n.kind === 'draft' && n.question_id === q.id), SLOW);
    await sleep(800);
    assert.deepEqual(await runsAbout(q.id), [], 'a draft waits: nobody else hears');
    assert.equal((await chat.ask({ op: 'send-draft', id: `a_${q.id}` })).ok, true);
    const t = await settledTrace(w.kabir, q.id);
    const steps = timeline(t).items.find(i => i.type === 'work').steps;
    const wait = steps.find(s => s.step === 'approve');
    assert.ok(wait.ms >= 700, `waited for her OK: ${wait.ms} ms`);
    assert.deepEqual(steps.slice(-2).map(s => s.step), ['approve', 'send']);

    const q2 = await ask();
    await waitFor(() => chat.view().some(n => n.kind === 'draft' && n.question_id === q2.id), SLOW);
    assert.equal((await chat.ask({ op: 'drop-draft', id: `a_${q2.id}` })).ok, true);
    await sleep(800);
    never.push(q2.id);
    assert.deepEqual(await runsAbout(q2.id), []);
    assert.equal(files(riyasTraces()).length, 0, 'and it’s gone from her laptop');
    assert.equal((await cli(w.riya.dir, ['locks', 'mode', 'send'])).code, 0);
  });

  it('a person’s own chat sends nothing: turns come and go, the board stays as it was', async () => {
    const mine = await w.chat(w.riya);
    await sleep(500);
    // Signing in again (this test board's passes last seconds) is the line itself, not the chat: left out.
    const still = b => {
      const { sessions, nonces, limits, ...rest } = b;
      return { ...rest, limits: limits.filter(l => /^(trace|send):/.test(l.key)) };
    };
    const one = still(await rawBoard());
    for (let i = 0; i < 4; i++) {
      assert.equal((await mine.ask({ op: 'turn' })).ok, true);
      const r = await mine.run([process.execPath, '-e', `console.log(${JSON.stringify(MARK)})`]);
      assert.equal(r.code, 0);
    }
    await sleep(11_000); // past the helper's own ten-second round
    assert.deepEqual(still(await rawBoard()), one);
    assert.deepEqual(files(riyasTraces()), []);
    // What the laptop keeps of a turn is an id and a time.
    for (const f of files(path.join(w.riya.dir, 'turns'))) {
      const t = JSON.parse(fs.readFileSync(path.join(w.riya.dir, 'turns', f), 'utf8'));
      assert.deepEqual(Object.keys(t).sort(), ['at', 'trace']);
      assert.match(t.trace, /^[0-9a-f]{32}$/);
    }
    await mine.close();
  });

  it('what one turn sends is one trace, the next turn is another, and a run’s own id wins', async () => {
    const mine = await w.chat(w.riya);
    const node = args => [process.execPath, '--no-warnings', path.join(import.meta.dirname, '..', 'src', 'cli.js'), ...args, '--json'];
    const send = async (who, env) => JSON.parse((await mine.run(node(['send', who, 'Moving the launch to the 15th.']), env)).stdout.trim().split('\n').at(-1));
    await mine.ask({ op: 'turn' });
    const [a, b] = [await send('Kabir'), await send('Dev')];
    assert.match(a.trace, /^[0-9a-f]{32}$/);
    assert.equal(a.trace, b.trace);
    await mine.ask({ op: 'turn' });
    const c = await send('Kabir');
    assert.notEqual(c.trace, a.trace);
    const run = `00-${'ab12'.repeat(8)}-${'cd34'.repeat(4)}-01`;
    assert.equal((await send('Kabir', { TRACEPARENT: run })).trace, 'ab12'.repeat(8));
    // Two people were told in one turn: each sees their own half, Riya and the owner both.
    const sees = async who => (await who.trace(a.trace)).messages.map(m => m.id);
    assert.deepEqual(await sees(w.kabir), [a.id]);
    assert.deepEqual(await sees(w.dev), [b.id]);
    assert.deepEqual(await sees(w.riya), [a.id, b.id]);
    assert.deepEqual(await sees(w.owner), [a.id, b.id]);
    await mine.close();
  });

  it('someone who isn’t in the conversation gets nothing, by command, by program or in a browser', async () => {
    for (const ref of [asked.id, reply.mid, asked.trace]) {
      await assert.rejects(w.dev.trace(ref), e => e.code === 'not-found');
      const r = await cli(w.dev.dir, ['trace', ref, '--json']);
      assert.notEqual(r.code, 0);
      assert.match(r.json.message, /in your conversations/, 'said in words');
      const none = await cli(w.dev.dir, ['trace', ref.startsWith('m_') ? `m_${'0a'.repeat(12)}` : '0a'.repeat(16), '--json']);
      assert.deepEqual(r.json, none.json, 'not yours and not there look the same');
    }
    const page = await w.browser(w.dev);
    try {
      const { status, trace: id, messages, runs, laptops, more } = await page.read('traces:one', { id: asked.id });
      assert.deepEqual([status, id, messages, runs, laptops, more], ['not-found', null, [], [], {}, false]);
    } finally {
      await page.close();
    }
    const f = await cli(w.dev.dir, ['trace', 'forget', asked.id, '--json']);
    assert.notEqual(f.code, 0);
    assert.equal((await runsAbout(asked.id)).length, 1);
  });

  it('`telepathy trace forget` takes the run’s record away: Riya’s laptop made it, so Riya can; Kabir can’t', async () => {
    const k = await cli(w.kabir.dir, ['trace', 'forget', asked.id, '--json']);
    assert.equal((await runsAbout(asked.id)).length, 1, `Kabir's changes nothing: ${k.stdout}`);
    const r = await cli(w.riya.dir, ['trace', 'forget', asked.id, '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.deleted, 1);
    assert.deepEqual(await runsAbout(asked.id), []);
    const t = await w.kabir.trace(asked.id);
    assert.deepEqual([t.status, t.messages.length, t.runs], ['ok', 2, []], 'the messages are still a trace');
  });

  it('`telepathy trace off`: answers go on, nothing is recorded; on again, it is', async () => {
    assert.equal((await cli(w.riya.dir, ['trace', 'off'])).code, 0);
    const q = await ask();
    await w.answerTo(q.id);
    never.push(q.id);
    await sleep(1000);
    assert.deepEqual(await runsAbout(q.id), []);
    assert.deepEqual(files(riyasTraces()), []);
    assert.equal((await cli(w.riya.dir, ['trace', 'status', '--json'])).json.recording, false);
    assert.equal((await cli(w.riya.dir, ['trace', 'on'])).code, 0);
    const q2 = await ask();
    const t = (await w.answerTo(q2.id), await settledTrace(w.kabir, q2.id));
    assert.deepEqual(t.runs.map(r => [r.work, r.end]), [['answer', 'ok']]);
    // A later answer's record has arrived, so an earlier one had its time: still nothing for the untold, dropped and off ones.
    assert.equal(never.length, 3);
    for (const id of never) assert.deepEqual(await runsAbout(id), []);
  });
});
