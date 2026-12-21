// Step 1's checks (plan.html): two people get a note in under a second; a cut-off laptop, a replayed request and
// a message breaking a rule are refused; a note sent while a laptop is off arrives when it's back; a message the
// server changed fails the receiver's own check.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/server/app.js';
import { Client } from '../src/client.js';
import { signRequest } from '../src/crypto.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'telepathy-test-'));
const waitFor = async (ok, ms = 3000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 10));
  }
};

let srv, url, owner, anmol, guest, design;
before(async () => {
  srv = createServer();
  const invite = srv.ownerInvite();
  url = `http://127.0.0.1:${await srv.listen(0)}`;
  owner = new Client(tmp());
  await owner.join(url, invite, { name: 'Udayan' });
  const add = async (name, extra = {}) => {
    const c = new Client(tmp());
    const { invite } = await owner.request('POST', '/invites', { name, ...extra });
    await c.join(url, invite);
    return c;
  };
  anmol = await add('Anmol', { group: 'Product' });
  guest = await add('Gita', { role: 'guest' });
  design = await add('Dev', { group: 'Design' });
});
after(() => srv.close());

describe('step 1: the server, keys, laptop approval, rules and the live line', () => {
  it('the first start makes one owner invite, and only once', () => {
    assert.equal(srv.ownerInvite(), null);
  });

  it('a note reaches the other person live in under a second, with its proof checked', async () => {
    const got = [];
    let ready = false;
    const stop = anmol.connect(m => got.push(m), { onReady: () => (ready = true) });
    await waitFor(() => ready);
    const t0 = Date.now();
    await owner.send('Anmol', 'Is the Groot change live?');
    await waitFor(() => got.length === 1);
    const ms = Date.now() - t0;
    stop();
    assert.ok(ms < 1000, `took ${ms} ms`);
    assert.equal(got[0].text, 'Is the Groot change live?');
    assert.equal(got[0].verified, true);
  });

  it('a note sent while the laptop is off arrives when it comes back, once', async () => {
    await owner.send('Dev', 'Sent while your laptop was off');
    const got = [];
    let ready = false;
    let stop = design.connect(m => got.push(m), { onReady: () => (ready = true) });
    await waitFor(() => ready && got.length === 1);
    stop();
    assert.equal(got[0].text, 'Sent while your laptop was off');
    // Acknowledged, so the next connection doesn't get it again.
    await new Promise(r => setTimeout(r, 100));
    const again = [];
    ready = false;
    stop = design.connect(m => again.push(m), { onReady: () => (ready = true) });
    await waitFor(() => ready);
    stop();
    assert.equal(again.length, 0);
  });

  it('a replayed request is refused', async () => {
    const headers = signRequest(anmol.identity, { method: 'GET', path: '/me', body: '' });
    const first = await fetch(url + '/me', { headers });
    assert.equal(first.status, 200);
    const replay = await fetch(url + '/me', { headers });
    assert.equal(replay.status, 401);
    assert.match((await replay.json()).error, /already sent once/);
  });

  it('a request with a forged proof is refused', async () => {
    const headers = signRequest({ ...anmol.identity, privateKey: guest.identity.privateKey }, { method: 'GET', path: '/me' });
    const res = await fetch(url + '/me', { headers });
    assert.equal(res.status, 401);
  });

  it('messages breaking the rules are refused: a guest sends, a task across groups', async () => {
    await assert.rejects(guest.send('Udayan', 'hi'), e => e.status === 403 && /Guests can read but never send/.test(e.message));
    await assert.rejects(anmol.send('Dev', 'do this', { kind: 'task' }), e => e.status === 403);
    // The owner widens tasks to everyone: now it goes.
    const { rules } = await owner.request('GET', '/rules');
    rules.messaging.push({ from: 'group:Product', to: 'group:Design', kinds: ['task'] });
    await owner.request('PUT', '/rules', { rules });
    const m = await anmol.send('Dev', 'do this', { kind: 'task' });
    assert.equal(m.kind, 'task');
    // Only the owner or an admin changes rules.
    await assert.rejects(anmol.request('PUT', '/rules', { rules }), e => e.status === 403);
  });

  it('the team limit on messages an hour is enforced', async () => {
    const { rules } = await owner.request('GET', '/rules');
    await owner.request('PUT', '/rules', { rules: { ...rules, limits: { notes_per_hour: 1 } } });
    await assert.rejects(anmol.send('Udayan', 'over the limit'), e => e.status === 429);
    await owner.request('PUT', '/rules', { rules });
  });

  it('another laptop for the same person waits for approval; a lost laptop is cut off at once', async () => {
    const { invite } = await anmol.request('POST', '/invites', { kind: 'laptop' });
    const second = new Client(tmp());
    const out = await second.join(url, invite);
    assert.equal(out.device.status, 'pending');
    await assert.rejects(second.request('GET', '/me'), e => e.status === 403 && /waiting/.test(e.message));
    await assert.rejects(anmol.request('POST', '/devices/approve', { id: out.device.id }), e => e.status === 403);
    await owner.request('POST', '/devices/approve', { id: out.device.id });
    assert.equal((await second.request('GET', '/me')).person.name, 'Anmol');

    // Its live line is open when it's cut off: the line closes and it never knocks again.
    let closed = null;
    let ready = false;
    second.connect(() => {}, { onReady: () => (ready = true), onClose: c => (closed = c) });
    await waitFor(() => ready);
    await anmol.request('POST', '/devices/remove', { id: out.device.id });
    await waitFor(() => closed !== null);
    assert.equal(closed, 4003);
    await assert.rejects(second.request('GET', '/me'), e => e.status === 403 && /cut off/.test(e.message));
  });

  it("a message the server changed fails the receiving laptop's own check", async () => {
    const m = await owner.send('Anmol', 'Ship it on Friday');
    srv.db.prepare('update messages set text = ? where id = ?').run('Ship it today', m.id);
    const got = [];
    let ready = false;
    const stop = anmol.connect(x => got.push(x), { onReady: () => (ready = true) });
    await waitFor(() => ready && got.some(x => x.id === m.id));
    stop();
    const changed = got.find(x => x.id === m.id);
    assert.equal(changed.text, 'Ship it today');
    assert.equal(changed.verified, false);
  });

  it('an invite works once', async () => {
    const { invite } = await owner.request('POST', '/invites', { name: 'Once' });
    await new Client(tmp()).join(url, invite);
    await assert.rejects(new Client(tmp()).join(url, invite), e => e.status === 403);
  });
});
