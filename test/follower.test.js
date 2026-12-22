// How a laptop follows its person's own records (src/client.js follower), against a stand-in board that pages like the
// real one: tasks (convex/tasks.ts updates) and read receipts (convex/messages.ts receipts). The same on a real board, for
// tasks, is in tasks.test.js.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
// A namespace import: run against older code, a missing piece fails its own test rather than the whole file.
import * as client from '../src/client.js';

const PAGE = 50;
const NOW = 1_800_000_000_000;

/** A board that answers every open read again after each write, at most fifty rows from a time on. */
function board(kind) {
  const rows = [];
  const reads = new Set();
  const answer = since => {
    const got = rows.filter(r => r.at > since).sort((a, b) => a.at - b.at).slice(0, PAGE);
    const more = got.length === PAGE;
    const last = got.at(-1)?.at ?? since;
    return { status: 'ok', [kind]: got.map(r => ({ ...r })), more, last: kind === 'tasks' && more ? Math.max(since, last - 1) : last };
  };
  let asked = 0;
  return {
    write: (...more) => {
      rows.push(...more);
      for (const r of [...reads]) r.tell();
    },
    open: () => reads.size,
    asked: () => asked,
    onUpdate(_fn, { since }, cb) {
      if (++asked > 500) throw new Error('it never stops asking');
      const read = { tell: () => setImmediate(() => reads.has(read) && cb(answer(since))) };
      reads.add(read);
      read.tell();
      return () => reads.delete(read);
    },
  };
}

function follow(b, kind, cursor) {
  const heard = [];
  let kept = cursor;
  const c = { pass: 'p', convex: b, cursor: () => cursor, keepCursor: (_n, at) => (kept = at) };
  const f = client.follower(c, 'fn', kind, kind, r => (kind === 'tasks' ? `${r.id}:${r.at}` : r.id), r => heard.push(r.id), () => false);
  f.open();
  return { heard, kept: () => kept, close: f.close };
}
const settle = async () => {
  for (let i = 0; i < 400; i++) await new Promise(setImmediate);
};
const burst = (n, at) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, at: at(i) }));

for (const kind of ['tasks', 'receipts'])
  describe(`following ${kind}`, () => {
    for (const n of [45, 49, 50, 51, 55, 120])
      it(`after ${n} changes in a few seconds, what comes next is heard, late or not, each once`, async () => {
        const b = board(kind);
        b.write(...burst(n, i => NOW - 10_000 + i * 50));
        const l = follow(b, kind, NOW);
        await settle();
        assert.equal(l.heard.length, n, 'the ones from the last seconds');
        b.write({ id: 'late', at: NOW - 9_975 }); // among the first of them
        await settle();
        b.write({ id: 'now', at: NOW + 1000 });
        await settle();
        assert.deepEqual(l.heard.slice(n), ['late', 'now']);
        assert.equal(l.kept(), NOW + 1000);
        l.close();
        assert.equal(b.open(), 0, 'nothing stays open');
      });

    it('a day of changes to catch up on: all of them, once, and few reads stay open', async () => {
      const b = board(kind);
      b.write(...burst(700, i => NOW - 700_000 + i * 1000));
      const l = follow(b, kind, NOW - 24 * 3600_000);
      await settle();
      assert.deepEqual([l.heard.length, new Set(l.heard).size, l.kept()], [700, 700, NOW - 1000]);
      assert.ok(b.open() <= 2, `${b.open()} open`);
      l.close();
    });

    it('a whole page at one moment never makes it ask forever', async () => {
      const b = board(kind);
      b.write(...burst(PAGE, () => NOW - 5000));
      const l = follow(b, kind, NOW);
      await settle();
      b.write({ id: 'now', at: NOW + 1 });
      await settle();
      assert.ok(l.heard.includes('now'));
      assert.ok(b.asked() < 20, `${b.asked()} reads`);
      l.close();
    });
  });
