// The board's trace view, the part that works out what to show (board/trace.js), on made-up views in the board's shape:
// every state, whose laptop is whose, where each bar sits, folding, and a laptop that was away for hours.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FOLD_STEPS, lasted, layout, namer, titleOf } from '../board/trace.js';

const T0 = 1_800_000_000_000;
const NAMES = { p_meera: 'Meera', p_kabir: 'Kabir', p_studio: 'Studio Mac (Meera Iyer’s agent)' };
const LAPTOPS = { d_m: { person: 'p_meera', n: 1 }, d_k: { person: 'p_kabir', n: 1 } };
const sayAs = (me, laptops = LAPTOPS) => namer({ me, name: id => NAMES[id], laptops });
const msg = (id, more = {}) => ({ id, thread: 'k', kind: 'question', from: 'p_kabir', to: 'p_meera', from_device: 'd_k', reply_to: null, at: T0, delivered_at: T0 + 200, claimed_by: null, claimed_at: null, answered_by: null, ...more });
const step = (n, step, at, ms, end = 'ok', { tool = 0, inside = 0 } = {}) => [n, inside, step, tool, at, ms, end];
const run = (more = {}) => ({ mid: 'q', thread: 'k', by: 'p_meera', device: 'd_m', run: 'r1', at: T0 + 1000, work: 'answer', ms: 4000, end: 'ok', why: null, model: null, tokensIn: null, tokensOut: null, steps: [], lost: 0, ...more });
const view = (messages, runs = [], more = false) => ({ messages, runs, laptops: LAPTOPS, more });
const rows = l => l.stretches.flatMap(s => s.rows);
const reply = (more = {}) => msg('a', { kind: 'note', from: 'p_meera', to: 'p_kabir', from_device: 'd_m', reply_to: 'q', at: T0 + 5000, ...more });
const NOW = T0 + 60_000;

describe('a trace on the board', () => {
  it('reads in the order things happened: asked, reached, answered with its steps, replied', () => {
    const v = view([msg('q', { answered_by: 'a' }), reply()], [run({ steps: [step(1, 'start', 0, 900), step(2, 'tool', 940, 60, 'ok', { tool: 'read' }), step(3, 'think', 1000, 3000)] })]);
    const say = sayAs('p_meera');
    const l = layout(v, { now: NOW, say });
    assert.deepEqual(rows(l).map(r => [r.type, r.title]), [
      ['message', 'Kabir asked you a question'],
      ['reached', 'Reached your laptop'],
      ['work', 'Answered on your laptop'],
      ['step', 'Started Claude'],
      ['step', 'Read a file'],
      ['step', 'Thought'],
      ['message', 'You answered Kabir'],
      ['reached', 'Reached Kabir’s laptop'],
    ]);
    assert.equal(titleOf(v, say), 'Kabir’s question');
    assert.deepEqual(rows(l)[4].detail, []);
    assert.equal(l.outcome, 'Answered in 5.0 s');
    assert.equal(l.live, false);
  });

  it('places each bar inside the whole time', () => {
    const l = layout(view([msg('q', { delivered_at: T0 }), reply({ delivered_at: T0 + 5000 })], [run({ steps: [step(1, 'think', 1000, 2000)] })]), { now: NOW, say: sayAs('p_meera') });
    const [work, thought] = [rows(l).find(r => r.type === 'work'), rows(l).find(r => r.type === 'step')];
    assert.deepEqual([work.x, work.w], [20, 80]);
    assert.deepEqual([thought.x, thought.w], [40, 40]);
    for (const r of rows(l)) assert.ok(r.x >= 0 && r.x + r.w <= 100.0001, r.key);
  });

  it('a question a laptop took and nothing more: not a failure, and it may be waiting for that person', () => {
    const v = view([msg('q', { claimed_by: 'd_m', claimed_at: T0 + 300 })]);
    for (const now of [T0 + 5000, T0 + 3600_000]) {
      const work = rows(layout(v, { now, say: sayAs('p_kabir') })).find(r => r.type === 'work');
      assert.equal(work.title, 'Took the question on Meera’s laptop');
      assert.deepEqual(work.detail, ['Nothing more heard yet. It may be waiting for Meera’s OK.']);
      assert.equal(work.warn, undefined);
      assert.equal(work.bad, false);
      assert.equal(layout(v, { now, say: sayAs('p_kabir') }).outcome, 'No answer yet');
    }
    assert.match(rows(layout(v, { now: NOW, say: sayAs('p_meera') })).find(r => r.type === 'work').detail[0], /waiting for your OK\.$/);
  });

  it('answered with no record says so, and a message nobody worked on says where it is', () => {
    const l = layout(view([msg('q', { claimed_by: 'd_m', claimed_at: T0 + 300, answered_by: 'a' }), reply()]), { now: NOW, say: sayAs('p_kabir') });
    const work = rows(l).find(r => r.type === 'work');
    assert.deepEqual([work.title, work.detail, work.bad, l.nothing], ['Answered on Meera’s laptop', ['No steps recorded'], false, null]);
    const nothing = (...m) => layout(view(m), { now: NOW, say: sayAs('p_kabir') }).nothing;
    assert.equal(nothing(msg('q', { delivered_at: null })), 'It hasn’t reached Meera’s laptop yet. The steps show here once it does.');
    assert.deepEqual(rows(layout(view([msg('q', { delivered_at: null })]), { now: NOW, say: sayAs('p_kabir') }))[0].detail, ['from your laptop'], 'and the row doesn’t say it too');
    assert.equal(nothing(msg('q')), 'It reached Meera’s laptop. No steps there yet.');
    assert.equal(nothing(msg('q', { answered_by: 'a' }), reply()), 'No steps recorded for this one.');
    assert.equal(nothing(msg('q', { kind: 'note' }), reply()), 'No steps recorded for this one.');
    assert.equal(nothing(msg('q', { kind: 'task', task: { state: 'failed', why: 'stopped' } })), 'No steps recorded for this one.', 'over, so none will come');
  });

  it('a card is left for its person, not shown to them, and isn’t work', () => {
    const v = view([msg('q')], [run({ work: 'card', ms: 0 })]);
    const card = me => rows(layout(v, { now: NOW, say: sayAs(me) })).find(r => r.type === 'work');
    assert.deepEqual([card('p_meera').title, card('p_meera').detail], ['Left for you', ['on your laptop']]);
    assert.deepEqual([card('p_owner').title, card('p_owner').detail], ['Left for Meera', ['on Meera’s laptop']], 'the team’s owner');
    // The board leaves the card out for whoever asked: to them it reached the laptop, and that's all.
    const asker = layout(view([msg('q')]), { now: NOW, say: sayAs('p_kabir') });
    assert.deepEqual([rows(asker).map(r => r.type), asker.nothing], [['message', 'reached'], 'It reached Meera’s laptop. No steps there yet.']);
  });

  it('who asked isn’t told a laptop took it until there’s an answer: the board leaves that out for them', () => {
    const l = layout(view([msg('q', { claimed_by: null, claimed_at: null })]), { now: NOW, say: sayAs('p_kabir') });
    assert.deepEqual([rows(l).map(r => r.type), l.nothing, l.outcome], [['message', 'reached'], 'It reached Meera’s laptop. No steps there yet.', 'No answer yet']);
  });

  it('says why work ended badly, in words', () => {
    const say = sayAs('p_kabir');
    const of = r => rows(layout(view([msg('q')], [run(r)]), { now: NOW, say })).find(x => x.type === 'work');
    assert.deepEqual([of({ end: 'timeout' }).title, of({ end: 'timeout' }).warn, of({ end: 'timeout' }).bad], ['Didn’t answer on Meera’s laptop', 'It ran out of time', true]);
    assert.equal(of({ end: 'error', why: 'no-login' }).warn, 'Meera’s answerer isn’t signed in to Claude');
    assert.equal(of({ end: 'stopped', why: 'locks' }).warn, 'Stopped for safety: its limits weren’t all in place');
    // What wasn't allowed on the way to an answer is said quietly; inside work that failed it's part of the failure.
    const refused = r => rows(layout(view([msg('q')], [run({ steps: [step(1, 'tool', 0, 30, 'refused', { tool: 'read' })], ...r })]), { now: NOW, say })).find(x => x.type === 'step');
    assert.deepEqual([refused().warn, refused().bad, refused().quiet], ['not allowed', false, true]);
    assert.deepEqual([refused({ end: 'timeout' }).bad, refused({ end: 'timeout' }).quiet], [true, false]);
  });

  it('work still going counts up; not heard of for five minutes, it isn’t called going, nor failed', () => {
    const v = view([msg('q', { kind: 'task' })], [run({ work: 'run', ms: null, end: 'open', steps: [step(1, 'start', 0, 800), step(2, 'think', 830, -1, 'open')] })]);
    const going = layout(v, { now: T0 + 11_000, say: sayAs('p_kabir') });
    assert.equal(going.live, true);
    assert.deepEqual(rows(going).filter(r => r.type === 'work').map(r => [r.title, r.took]), [['Doing the task on Meera’s laptop', 10_000]]);
    const silent = layout(v, { now: T0 + 3600_000, say: sayAs('p_kabir') });
    const work = rows(silent).find(r => r.type === 'work');
    assert.equal(silent.live, false);
    assert.deepEqual([work.detail, work.bad], [['Nothing heard since'], false]);
    assert.deepEqual([going.outcome, silent.outcome], ['Still going', 'No result yet']);
  });

  it('folds a long run, says how many are left and if any went wrong, and opens it', () => {
    const steps = Array.from({ length: 30 }, (_, i) => step(i + 1, 'tool', i * 100, 90, i === 20 ? 'error' : 'ok', { tool: 'Read' }));
    const v = view([msg('q')], [run({ steps })]);
    const shut = rows(layout(v, { now: NOW, say: sayAs('p_kabir') }));
    assert.equal(shut.filter(r => r.type === 'step').length, FOLD_STEPS);
    const more = shut.find(r => r.type === 'more');
    assert.equal(more.title, 'Show 22 more steps, 1 of them didn’t go well');
    const open = rows(layout(v, { now: NOW, say: sayAs('p_kabir'), unfolded: new Set([more.run]) }));
    assert.equal(open.filter(r => r.type === 'step').length, 30);
    assert.equal(open.find(r => r.type === 'more').title, 'Show fewer steps');
  });

  it('a step inside another sits under it', () => {
    const steps = [step(1, 'tool', 0, 900, 'ok', { tool: 'Agent' }), step(2, 'tool', 100, 90, 'ok', { tool: 'Read', inside: 1 })];
    assert.deepEqual(rows(layout(view([msg('q')], [run({ steps })]), { now: NOW, say: sayAs('p_kabir') })).filter(r => r.type === 'step').map(r => r.depth), [0, 1]);
  });

  it('a laptop that was away for hours starts a new stretch, and the wait is said', () => {
    const night = 9 * 3600_000;
    const l = layout(view([msg('q', { delivered_at: T0 + night }), reply({ at: T0 + night + 6000, delivered_at: null })], [run({ at: T0 + night + 500 })]), { now: T0 + night + 9000, say: sayAs('p_kabir') });
    assert.deepEqual(l.stretches.map(s => s.gap), [null, night]);
    assert.equal(l.stretches[1].total, 6000);
    const reached = l.stretches[1].rows[0];
    assert.deepEqual([reached.type, reached.took, reached.unmarked], ['reached', night, true]);
    assert.deepEqual(rows(l).at(-1).detail, ['from Meera’s laptop', 'not yet on your laptop']);
    const soon = layout(view([msg('q')]), { now: NOW, say: sayAs('p_kabir') });
    assert.equal(rows(soon)[1].unmarked, false);
  });

  it('the line under the title says what came of it', () => {
    const of = (m, runs = [], now = NOW) => layout(view(m, runs), { now, say: sayAs('p_kabir') }).outcome;
    const answered = msg('q', { answered_by: 'a' });
    const task = more => msg('q', { kind: 'task', ...more });
    assert.equal(of([answered, reply({ at: T0 + 8100 })]), 'Answered in 8.1 s');
    assert.equal(of([answered, reply({ at: T0 + 185_000 })]), 'Answered in 3 min 5 s');
    assert.equal(of([answered]), 'Answered', 'its answer is past the first part of a long trace');
    // Answered by hand after the laptop's own try failed: it was answered.
    assert.equal(of([answered, reply()], [run({ end: 'error', why: 'claude' })]), 'Answered in 5.0 s');
    assert.equal(of([msg('q')], [run({ ms: null, end: 'open', steps: [step(1, 'think', 0, -1, 'open')] })], T0 + 9000), 'Still answering');
    assert.equal(of([msg('q')], [run({ end: 'error', why: 'claude' })]), 'Didn’t answer');
    assert.equal(of([msg('q')]), 'No answer yet');
    // Shown to its person as a card isn't an answer, nor a try at one.
    assert.equal(of([msg('q')], [run({ work: 'card' })]), 'No answer yet');
    assert.equal(of([task({ answered_by: 'a' }), reply({ kind: 'result', at: T0 + 13_500 })]), 'Done in 13.5 s');
    assert.equal(of([task()], [run({ work: 'run', end: 'timeout' })]), 'Didn’t finish');
    assert.equal(of([task()]), 'No result yet', 'a board that keeps no task records');
    // With a record, the board's own word for how it stands, the one its conversation shows: never "No result yet" on a
    // task that was stopped or called off.
    const stands = (state, more = {}, runs = []) => of([task({ task: { state, at: T0 + 9000, how: null, why: null, result: null, ...more } })], runs);
    assert.equal(stands('failed', { why: 'stopped' }), 'Stopped before it finished');
    assert.equal(stands('failed', { why: 'stopped' }, [run({ work: 'run', end: 'stopped', why: 'stopped' })]), 'Stopped before it finished');
    assert.deepEqual([stands('cancelled'), stands('blocked'), stands('expired'), stands('waiting'), stands('running', { how: 'laptop' })], ['Cancelled', 'Blocked', 'Nobody took it within 3 days', 'Not started yet', 'Meera’s laptop is doing it']);
    assert.equal(stands('done'), 'Done', 'said done in the terminal, with no result sent');
    // One its person couldn't finish ends through a reply, so it's answered too: never "Done in 9.0 s".
    for (const [state, says] of [['blocked', 'Blocked'], ['failed', 'Didn’t finish'], ['done', 'Done in 5.0 s']])
      assert.equal(of([task({ answered_by: 'a', task: { state, at: T0 + 5000, how: 'command', why: null, result: 'a' } }), reply({ kind: 'result' })]), says);
    assert.equal(of([msg('q', { kind: 'note', delivered_at: null }), reply({ delivered_at: null })]), '5.0 s from start to end');
  });

  it('says lengths in seconds, and tokens as one number', () => {
    assert.deepEqual([0, 49, 50, 420, 8100, 59_949, 59_950, 185_000].map(lasted), ['under 0.1 s', 'under 0.1 s', '0.1 s', '0.4 s', '8.1 s', '59.9 s', '1 min', '3 min 5 s']);
    const work = rows(layout(view([msg('q')], [run({ model: 'sonnet', tokensIn: 18_240, tokensOut: 312, lost: 3 })]), { now: NOW, say: sayAs('p_kabir') })).find(r => r.type === 'work');
    assert.deepEqual(work.detail, ['Claude Sonnet', '18,552 tokens', '3 steps left out']);
  });

  it('two laptops of one person are told apart, and a name only shows where the board gave it', () => {
    const two = { d_1: { person: 'p_kabir', n: 1 }, d_2: { person: 'p_kabir', n: 2 }, d_m: { person: 'p_meera', n: 1, label: 'Meera’s MacBook' } };
    const say = sayAs('p_meera', two);
    assert.equal(say.laptop('d_2', 'p_kabir'), 'Kabir’s laptop 2');
    assert.equal(say.laptop('d_m', 'p_meera'), 'Meera’s MacBook');
    assert.equal(say.laptop('d_gone', 'p_kabir'), 'Kabir’s laptop');
    assert.equal(say.who('p_studio'), 'Studio Mac (Meera Iyer’s agent)');
    assert.equal(say.whose('p_studio'), 'Studio Mac’s');
  });
});
