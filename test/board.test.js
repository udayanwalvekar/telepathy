// Step 4's checks (plan.html): the board in a browser.
//   - its link carries the token only in the fragment, and the page is served by the team's own project
//   - a browser can't see anything before its pairing code is approved
//   - a link works once and runs out; so does a waiting code
//   - a person sees only conversations they're in, on every read and live update, even with other people's ids
//   - the board in a browser only reads: it can't send, take delivery, approve, invite or make links
//   - a cut-off browser's live view ends at once
//   - a new note costs the board a handful of reads, not the history (counted by Convex's own logs)
// The browser side runs board/session.js, the same code the page runs, on Node's WebCrypto.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { ConvexClient, ConvexHttpClient } from 'convex/browser';
import { anyApi } from 'convex/server';
import { BoardSession, newBrowserKey, tokenFrom } from '../board/session.js';
import { sha256 } from '../src/crypto.js';
import { buildBoard } from '../scripts/build-board.js';
import fs from 'node:fs';
import { admin, freshTeam, testDeployment, waitFor } from './convex-helpers.js';

const LINK_MS = 5 * 60_000;
const PAIR_MS = 15 * 60_000;

let team, owner, anmol, dev, gita, clients;
const convexes = [];
const sessions = [];

/** A browser: its own Convex connection and key. Opens `laptop`'s board with a fresh link. */
async function browser(laptop, { p256 = false, approve = true } = {}) {
  const { url } = await laptop.boardLink();
  const token = tokenFrom(new URL(url).hash);
  const convex = new ConvexClient(team.url, { unsavedChangesWarning: false });
  convexes.push(convex);
  const ended = [];
  const s = new BoardSession(convex, await newBrowserKey({ forceP256: p256 }), { onEnd: why => ended.push({ why, at: Date.now() }) });
  sessions.push(s);
  const out = await s.redeem(token, 'Test browser');
  if (approve) {
    await laptop.approve(out.pairCode);
    await s.signIn();
  }
  return { s, out, ended, url, token };
}

/** Every key a live view hands back, until `ms` pass. */
function collect(s, fn, args, ms = 600) {
  const seen = [];
  const w = s.watch(fn, args, res => seen.push(res));
  return new Promise(r =>
    setTimeout(() => {
      w.close();
      r(seen);
    }, ms),
  );
}

before(async () => {
  team = await freshTeam();
  owner = team.owner;
  anmol = await team.add('Anmol', { group: 'Product' });
  dev = await team.add('Dev', { group: 'Design' });
  gita = await team.add('Gita', { role: 'guest' });
  clients = [owner, anmol, dev, gita];
  await owner.send('Anmol', 'Is the Groot change live?', { kind: 'question' });
  await anmol.send('Dev', 'Can you look at the new header?');
  await dev.send('Udayan', 'Private: the offer letter for Priya is in Drive', { kind: 'note' });
  await dev.send('Udayan', 'Which date do sign-ups close?', { kind: 'question' });
});
after(async () => {
  for (const s of sessions) s.close();
  for (const c of convexes) await c.close();
  await team.cleanup(clients);
});

describe('Step 4: the board in a browser', () => {
  it("its link carries the token only in the fragment, and the team's own project serves the page", async () => {
    const { url, expiresAt } = await owner.boardLink();
    const u = new URL(url);
    assert.equal(u.pathname, '/board');
    assert.equal(u.search, '');
    assert.match(u.hash, /^#t=[A-Za-z0-9_-]{32}$/);
    assert.ok(expiresAt - Date.now() <= LINK_MS && expiresAt - Date.now() > LINK_MS - 10_000);
    const res = await fetch(`${u.origin}/board`);
    assert.equal(res.status, 200);
    const csp = res.headers.get('content-security-policy');
    assert.match(csp, /script-src 'sha256-[^']+'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    const html = await res.text();
    assert.ok(html.includes(`content="${testDeployment().url}"`), 'the page talks to this project');
    // The page in the project is the one board/ builds today.
    const { ts } = await buildBoard();
    assert.equal(fs.readFileSync(new URL('../convex/boardPage.ts', import.meta.url), 'utf8'), ts, 'run npm run build:board');
  });

  it("a browser can't see anything before its pairing code is approved", async () => {
    const b = await browser(owner, { approve: false });
    assert.match(b.out.pairCode, /^\d{3}-\d{3}$/);
    // It can't sign in, so it has no pass, and without one every read and write is refused.
    await assert.rejects(b.s.signIn(), e => e.code === 'pending');
    const http = new ConvexHttpClient(team.url);
    const pass = randomBytes(32).toString('hex');
    const t = [owner.identity.pid, dev.identity.pid].sort().join('|');
    for (const [fn, args] of [
      ['board:start', {}],
      ['board:threads', { scope: 'mine' }],
      ['board:threads', { scope: 'team' }],
      ['board:changes', { scope: 'mine', since: 0 }],
      ['board:waiting', {}],
      ['board:history', { thread: t }],
      ['board:tail', { thread: t, from: 0 }],
      ['board:one', { id: 'm_' + '0'.repeat(24) }],
    ])
      assert.equal((await http.query(fn, { pass, ...args })).status, 'no-pass', fn);
    for (const [fn, args] of [
      ['board:markSeen', { thread: t, upTo: 1 }],
      ['board:signOut', {}],
      ['board:makeLink', { hash: '0'.repeat(64) }],
    ])
      await assert.rejects(http.mutation(fn, { pass, ...args }), e => e.data?.code === 'no-pass', fn);
    // Asking "am I approved?" says only that, and only to the holder of the browser's key.
    let st = null;
    const stop = await b.s.watchApproval(r => (st = r));
    await waitFor(() => st);
    assert.deepEqual([st.status, st.pairCode], ['pending', b.out.pairCode]);
    assert.equal((await http.query('board:pairing', { did: b.s.key.did, sig: 'AAAA' })).status, 'unknown');
    // Nobody else can approve someone's browser: not a member, not an admin, not even the owner for another person.
    const a2 = await browser(anmol, { approve: false });
    await assert.rejects(owner.approve(a2.out.pairCode), e => e.code === 'forbidden');
    await assert.rejects(dev.approve(b.out.pairCode), e => e.code === 'forbidden');
    // Its own person approves it from their laptop: the waiting browser hears it at once, and can sign in.
    const t0 = Date.now();
    await owner.approve(b.out.pairCode);
    await waitFor(() => st.status === 'active', 2000);
    assert.ok(Date.now() - t0 < 1000, `approval took ${Date.now() - t0} ms to reach the browser`);
    stop();
    await b.s.signIn();
    const me = await b.s.read('board:start');
    assert.equal(me.me.name, 'Udayan');
    assert.equal(me.device.kind, 'browser');
  });

  it('a browser without Ed25519 signs in the same way with an ECDSA P-256 key', async () => {
    const b = await browser(dev, { p256: true });
    assert.equal(b.s.key.alg, 'p256');
    assert.equal((await b.s.read('board:start')).me.name, 'Dev');
  });

  it('a link works once and runs out after five minutes; a waiting code runs out after fifteen', async () => {
    const first = await browser(owner, { approve: false });
    // The same link again, from another browser, gets nobody in.
    const convex = new ConvexClient(team.url, { unsavedChangesWarning: false });
    convexes.push(convex);
    const other = new BoardSession(convex, await newBrowserKey());
    await assert.rejects(other.redeem(first.token), e => e.code === 'bad-link');
    // A fresh link, five minutes old, gets nobody in either.
    const { url } = await owner.boardLink();
    const token = tokenFrom(new URL(url).hash);
    await admin().mutation(anyApi.devtools.age, { link: sha256(token), ms: LINK_MS + 1000 });
    await assert.rejects(other.redeem(token), e => e.code === 'bad-link');
    // A wrong token, too.
    await assert.rejects(other.redeem('x'.repeat(32)), e => e.code === 'bad-link');
    // A code nobody approved within fifteen minutes can't be approved later by mistake.
    await admin().mutation(anyApi.devtools.age, { did: first.s.key.did, ms: PAIR_MS + 1000 });
    await assert.rejects(owner.approve(first.out.pairCode), e => e.code === 'not-found');
  });

  it("a person sees only conversations they're in, on every read and live update, even with other people's ids", async () => {
    const b = await browser(anmol);
    const A = anmol.identity.pid;
    const U = owner.identity.pid;
    const D = dev.identity.pid;
    const theirs = [U, D].sort().join('|');
    const mineKeys = (await b.s.read('board:threads', { scope: 'mine' })).threads.map(t => t.key);
    assert.deepEqual(mineKeys.sort(), [[A, U].sort().join('|'), [A, D].sort().join('|')].sort());
    // Everyone's list is the owner's alone.
    assert.equal((await b.s.read('board:threads', { scope: 'team' })).status, 'forbidden');
    assert.equal((await b.s.read('board:changes', { scope: 'team', since: 0 })).status, 'forbidden');
    // Someone else's conversation, its ids written either way round, or made up: nothing comes back.
    for (const key of [theirs, `${D}|${U}`, `${U}|${D}`, `${theirs}|${A}`, `${A}|${theirs}`, 'p_x|p_y', '']) {
      for (const [fn, args] of [
        ['board:history', { thread: key }],
        ['board:tail', { thread: key, from: 0 }],
      ]) {
        const r = await b.s.read(fn, args);
        assert.notEqual(r.status, 'ok', `${fn} ${key}`);
        assert.equal(r.messages.length, 0);
      }
      await assert.rejects(b.s.write('board:markSeen', { thread: key, upTo: 99 }), e => e.code === 'forbidden', key);
    }
    // A message of theirs by its id looks the same as one that doesn't exist.
    const devToU = (await owner.between(D)).messages[0];
    assert.equal((await b.s.read('board:one', { id: devToU.id })).status, 'not-found');
    // What waits on Anmol is Anmol's: Udayan's question to him, not Dev's question to Udayan.
    const w = await b.s.read('board:waiting');
    assert.deepEqual(w.items.map(i => i.text), ['Is the Groot change live?']);

    // Live: while Dev writes to Udayan, Anmol's live views never hand over anything of theirs.
    const since = 0;
    const seen = collect(b.s, 'board:changes', { scope: 'mine', since }, 900);
    const tailSeen = collect(b.s, 'board:tail', { thread: [A, U].sort().join('|'), from: 0 }, 900);
    const waitSeen = collect(b.s, 'board:waiting', {}, 900);
    await new Promise(r => setTimeout(r, 150));
    await dev.send('Udayan', 'Live and private: the salary numbers', { kind: 'question' });
    await dev.send('Udayan', 'And another one');
    const [changes, tails, waits] = await Promise.all([seen, tailSeen, waitSeen]);
    assert.ok(changes.length >= 1 && tails.length >= 1 && waits.length >= 1);
    for (const r of changes) for (const t of r.threads) assert.ok(t.key.split('|').includes(A), t.key);
    for (const r of tails) for (const m of r.messages) assert.ok([m.from, m.to].includes(A), m.text);
    for (const r of waits) for (const i of r.items) assert.ok(!/salary/.test(i.text), i.text);

    // The owner reads everyone's (his pick), and his own list still holds only his.
    const ob = await browser(owner);
    const all = (await ob.s.read('board:threads', { scope: 'team' })).threads.map(t => t.key);
    assert.ok(all.includes(theirs) && all.includes([A, D].sort().join('|')));
    const his = (await ob.s.read('board:threads', { scope: 'mine' })).threads.map(t => t.key);
    assert.ok(his.every(k => k.split('|').includes(U)));
    assert.ok((await ob.s.read('board:history', { thread: [A, D].sort().join('|') })).messages.length > 0);
    // Reading someone else's conversation marks nothing seen for him or them.
    await assert.rejects(ob.s.write('board:markSeen', { thread: [A, D].sort().join('|'), upTo: 9 }), e => e.code === 'forbidden');
  });

  it('the board in a browser only reads: it can’t send, take delivery, approve, invite or make links', async () => {
    const b = await browser(owner);
    const pending = await browser(owner, { approve: false });
    const send = { mid: 'm_' + randomBytes(12).toString('hex'), to: anmol.identity.pid, kind: 'note', text: 'from a browser', sentAt: Date.now(), sig: 'x' };
    for (const [fn, args] of [
      ['messages:send', send],
      ['messages:ack', { id: 'm_' + '0'.repeat(24) }],
      ['team:approve', { id: pending.out.pairCode }],
      ['team:invite', { hash: '1'.repeat(64), kind: 'person', name: 'Someone' }],
      ['team:removeDevice', { id: dev.identity.did }],
      ['team:setSettings', { guidelines: 'x' }],
      ['board:makeLink', { hash: '2'.repeat(64) }],
    ])
      await assert.rejects(b.s.write(fn, args), e => e.code === 'read-only', fn);
    // Opening the board marks nothing as having reached a laptop.
    const q = (await b.s.read('board:waiting')).items.find(i => /sign-ups close/.test(i.text));
    const msg = (await b.s.read('board:history', { thread: q.thread })).messages.find(m => m.id === q.id);
    assert.equal(msg.delivered_at, null);
  });

  it("a cut-off browser's live view ends at once", async () => {
    const b = await browser(anmol);
    const A = anmol.identity.pid;
    let ready = 0;
    for (const [fn, args] of [
      ['board:changes', { scope: 'mine', since: 0 }],
      ['board:tail', { thread: [A, owner.identity.pid].sort().join('|'), from: 0 }],
      ['board:waiting', {}],
    ])
      b.s.watch(fn, args, () => ready++);
    await waitFor(() => ready >= 3);
    const t0 = Date.now();
    await anmol.removeDevice(b.s.key.did);
    await waitFor(() => b.ended.length > 0, 2000);
    const ms = b.ended[0].at - t0;
    console.log(`# the cut-off browser's live views ended ${ms} ms after its laptop cut it off`);
    assert.ok(ms < 1000, `cut-off took ${ms} ms`);
    assert.equal(b.ended[0].why, 'cut-off');
    assert.equal(b.s.watches.size, 0, 'every live view stopped');
    await assert.rejects(b.s.signIn(), e => e.code === 'cut-off');
    // Signing out from the page does the same to that browser alone.
    const c = await browser(anmol);
    await c.s.write('board:signOut');
    await assert.rejects(c.s.signIn(), e => e.code === 'cut-off');
    assert.equal((await anmol.me()).person.name, 'Anmol', 'the laptop is untouched');
  });

  it('a new note costs the board a handful of reads, not the history (counted by Convex itself)', async () => {
    const U = owner.identity.pid;
    const D = dev.identity.pid;
    const key = [U, D].sort().join('|');
    // A long conversation: 120 more notes, every one taken by Dev's laptop.
    for (let i = 0; i < 120; i++) await owner.send('Dev', `Note ${i}: ${'words '.repeat(20)}`);
    let all = [];
    for (let before; ; ) {
      const r = await dev.between(U, before);
      all = r.messages.concat(all);
      if (!r.more) break;
      before = r.messages[0].sent_at;
    }
    for (const m of all) if (m.to === D) await dev.call('mutation', anyApi.messages.ack, { id: m.id });
    assert.ok(all.length >= 120, `${all.length} messages in the conversation`);

    // The board opens it the way the page does: one page, then a live tail from just after it.
    const b = await browser(owner);
    const page = await b.s.read('board:history', { thread: key });
    const last = page.messages.at(-1).seq;
    let tail = [];
    b.s.watch('board:tail', { thread: key, from: last + 1 }, r => (tail = r.messages));
    let list = [];
    const newest = Math.max(...(await b.s.read('board:threads', { scope: 'mine' })).threads.map(t => t.last_at));
    b.s.watch('board:changes', { scope: 'mine', since: newest - 5000 }, r => (list = r.threads));
    await new Promise(r => setTimeout(r, 400));
    const cursor = await logCursor();

    await dev.send('Udayan', 'One new note');
    await waitFor(() => tail.some(m => m.text === 'One new note'), 3000);
    await waitFor(() => list.some(t => t.preview === 'One new note'), 3000);
    const runs = await logsSince(cursor, es => es.some(e => e.identifier === 'board:tail') && es.some(e => e.identifier === 'board:changes'));
    const tailRuns = runs.filter(e => e.identifier === 'board:tail');
    const listRuns = runs.filter(e => e.identifier === 'board:changes');
    const docs = es => Math.max(...es.map(e => e.usageStats.databaseReadDocuments));
    const bytes = es => Math.max(...es.map(e => e.usageStats.databaseReadBytes));
    // The pass, the browser and the person (3), plus what's new: the note, or the one changed conversation.
    console.log(`# reads on a new note with ${all.length + 1} messages in the conversation: live tail ${docs(tailRuns)} documents (${bytes(tailRuns)} bytes), live list ${docs(listRuns)} documents (${bytes(listRuns)} bytes); one page of history ${page.messages.length} messages`);
    assert.ok(docs(tailRuns) <= 5, `the live tail read ${docs(tailRuns)} documents`);
    assert.ok(docs(listRuns) <= 6, `the live list read ${docs(listRuns)} documents`);
  });
});

async function logCursor() {
  const { url, adminKey } = testDeployment();
  const r = await fetch(`${url}/api/stream_function_logs?cursor=0`, { headers: { authorization: `Convex ${adminKey}` } });
  return (await r.json()).newCursor;
}
/** Convex's own record of each function run since `cursor`, with what it read. Waits until `enough` holds. */
async function logsSince(cursor, enough, ms = 5000) {
  const { url, adminKey } = testDeployment();
  const end = Date.now() + ms;
  let entries = [];
  while (Date.now() < end) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 800);
    try {
      const r = await fetch(`${url}/api/stream_function_logs?cursor=${cursor}`, { headers: { authorization: `Convex ${adminKey}` }, signal: ctl.signal });
      const j = await r.json();
      entries = entries.concat(j.entries.filter(e => e.kind === 'Completion' && e.udfType === 'Query'));
      cursor = j.newCursor;
    } catch {
      // nothing new within the wait
    } finally {
      clearTimeout(t);
    }
    if (enough(entries)) {
      await new Promise(r => setTimeout(r, 200));
      return entries;
    }
  }
  throw new Error('no log entries for the board’s live views');
}
