// The board page's own small decisions (board/words.js): where a day starts, what has a trace, and who hasn't heard Code Red.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { notHeard, startsDay, traceOf } from '../board/words.js';

describe('the board page, its own words', () => {
  it('each day is headed once, also after a line the board wrote itself ("… joined from …")', () => {
    const at = (d, h) => new Date(2026, 11, d, h).getTime();
    const list = [{ system: 'joined', sent_at: at(21, 23) }, { sent_at: at(22, 9) }, { system: 'joined', sent_at: at(22, 10) }, { sent_at: at(22, 11) }, { sent_at: at(22, 12) }];
    assert.deepEqual(list.map((_, i) => startsDay(list, i)), [true, true, false, false, false]);
  });

  it('a task has a trace whatever became of it, like a question; a plain note has nothing behind it', () => {
    const of = m => traceOf({ kind: 'note', reply_to: null, ...m });
    for (const state of ['waiting', 'taken', 'done', 'failed', 'cancelled', 'unknown']) assert.equal(of({ kind: 'task', task: { state } }), 'task', state);
    assert.deepEqual([of({ kind: 'task' }), of({ kind: 'question' }), of({ kind: 'result' }), of({ reply_to: 'm_1' }), of({})], ['task', 'question', 'answer', 'reply', null]);
  });

  it('who hasn’t heard Code Red: how many of a person’s laptops, when others of theirs did', () => {
    const people = { me: { name: 'Meera' }, k: { name: 'Kabir' }, v: { name: 'Vikram' }, s: { name: 'Studio Mac', agent: true } };
    const say = rows => notHeard(rows.map(([person_id, heard]) => ({ person_id, heard })), { me: 'me', person: id => people[id] });
    assert.deepEqual(say([['me', true], ['k', true], ['k', false], ['v', false], ['s', false]]), ['1 of Kabir’s 2 laptops', 'Vikram’s laptop', 'Studio Mac']);
    assert.deepEqual(say([['k', false], ['k', false], ['me', false], ['me', true]]), ['Kabir’s 2 laptops', '1 of your 2 laptops']);
    assert.deepEqual(say([['me', false]]), ['your laptop']);
    assert.deepEqual(say([['k', true]]), []);
  });
});
