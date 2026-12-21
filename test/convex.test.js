// Step 1's checks on Convex (plan.html, version 3): a note reaches the other person live in under a second;
// a note sent while a laptop is off arrives when it's back; a replayed sign-in, a forged proof and a message
// breaking the rules are refused; another laptop waits for approval; a lost laptop is cut off at once and its
// live line hears it; a message changed on the server fails the receiving laptop's own check; every function
// refuses a caller without a pass.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { ConvexHttpClient } from 'convex/browser';
import { anyApi } from 'convex/server';
import { Client } from '../src/client.js';
import { sha256, signInText, signText } from '../src/crypto.js';
import { admin, freshTeam, tmpHome, waitFor } from './convex-helpers.js';

let team, owner, anmol, guest, dev, clients;
before(async () => {
  team = await freshTeam();
  owner = team.owner;
  anmol = await team.add('Anmol', { group: 'Product' });
  guest = await team.add('Gita', { role: 'guest' });
  dev = await team.add('Dev', { group: 'Design' });
  clients = [owner, anmol, guest, dev];
});
after(() => team.cleanup(clients));

describe('Telepathy on Convex: keys, passes, rules and the live line', () => {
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
    let stop = dev.connect(m => got.push(m));
    await waitFor(() => got.length === 1);
    stop();
    assert.equal(got[0].text, 'Sent while your laptop was off');
    await new Promise(r => setTimeout(r, 200));
    const again = [];
    let ready = false;
    stop = dev.connect(m => again.push(m), { onReady: () => (ready = true) });
    await waitFor(() => ready);
    await new Promise(r => setTimeout(r, 200));
    stop();
    assert.equal(again.length, 0);
  });

  it('a replayed sign-in is refused, and so is one with a forged proof', async () => {
    const c = new ConvexHttpClient(team.url);
    const passHash = sha256(randomBytes(32).toString('hex'));
    const time = Date.now();
    const nonce = randomBytes(16).toString('hex');
    const args = { did: anmol.identity.did, passHash, time, nonce };
    const sig = signText(anmol.identity.privateKey, signInText(args));
    await c.mutation(anyApi.auth.signIn, { ...args, sig });
    await assert.rejects(c.mutation(anyApi.auth.signIn, { ...args, sig }), e => e.data?.code === 'replay');
    const forged = signText(guest.identity.privateKey, signInText({ ...args, nonce: randomBytes(16).toString('hex') }));
    await assert.rejects(
      c.mutation(anyApi.auth.signIn, { ...args, nonce: randomBytes(16).toString('hex'), sig: forged }),
      e => e.data?.code === 'bad-proof',
    );
  });

  it('every function refuses a caller without a valid pass', async () => {
    const c = new ConvexHttpClient(team.url);
    const pass = randomBytes(32).toString('hex');
    for (const fn of ['team:me', 'team:people', 'team:devices', 'team:getSettings', 'messages:pending'])
      assert.equal((await c.query(fn, { pass })).status, 'no-pass', fn);
    await assert.rejects(c.query('messages:between', { pass, with: 'x' }).then(r => (r.status === 'no-pass' ? Promise.reject({ data: { code: 'no-pass' } }) : r)), e => e.data?.code === 'no-pass');
    const writes = [
      ['messages:send', { mid: 'm_' + '0'.repeat(24), to: owner.identity.pid, kind: 'note', text: 'x', sentAt: Date.now(), sig: 'x' }],
      ['messages:ack', { id: 'x' }],
      ['team:invite', { hash: '0'.repeat(64), kind: 'person', name: 'x' }],
      ['team:approve', { id: 'x' }],
      ['team:removeDevice', { id: 'x' }],
      ['team:removePerson', { id: 'x' }],
      ['team:setSettings', { guidelines: 'x' }],
    ];
    for (const [fn, args] of writes) await assert.rejects(c.mutation(fn, { pass, ...args }), e => e.data?.code === 'no-pass', fn);
  });

  it('messages breaking the rules are refused: a guest sends, a task across groups', async () => {
    await assert.rejects(guest.send('Udayan', 'hi'), e => e.code === 'rules' && /Guests can read but never send/.test(e.message));
    await assert.rejects(anmol.send('Dev', 'do this', { kind: 'task' }), e => e.code === 'rules');
    const { rules } = await owner.settings();
    rules.messaging.push({ from: 'group:Product', to: 'group:Design', kinds: ['task'] });
    await owner.setSettings({ rules });
    assert.equal((await anmol.send('Dev', 'do this', { kind: 'task' })).kind, 'task');
    await assert.rejects(anmol.setSettings({ rules }), e => e.code === 'forbidden');
  });

  it("the team's limit on messages an hour is enforced", async () => {
    const { rules } = await owner.settings();
    await owner.setSettings({ rules: { ...rules, limits: { ...rules.limits, messages_per_hour: 1 } } });
    await assert.rejects(anmol.send('Udayan', 'over the limit'), e => e.code === 'limit');
    await owner.setSettings({ rules });
  });

  it('another laptop waits for approval; a lost laptop is cut off at once and its live line hears it', async () => {
    const code = await anmol.invite({ kind: 'laptop' });
    const second = new Client(tmpHome());
    clients.push(second);
    const out = await second.join(team.url, code);
    assert.equal(out.status, 'pending');
    assert.match(out.pairCode, /^\d{3}-\d{3}$/);
    await assert.rejects(second.me(), e => e.code === 'pending');
    // Someone else can't approve Anmol's laptop; Anmol can, from the laptop he already has, by its code.
    await assert.rejects(guest.approve(out.pairCode), e => e.code === 'forbidden');
    await anmol.approve(out.pairCode);
    assert.equal((await second.me()).person.name, 'Anmol');

    let closed = null;
    let ready = false;
    second.connect(() => {}, { onReady: () => (ready = true), onClose: c => (closed = c) });
    await waitFor(() => ready);
    const t0 = Date.now();
    await anmol.removeDevice(second.identity.did);
    await waitFor(() => closed !== null);
    assert.ok(Date.now() - t0 < 1000, `cut-off took ${Date.now() - t0} ms`);
    assert.equal(closed, 4003);
    second.pass = null;
    await assert.rejects(second.me(), e => e.code === 'cut-off');
  });

  it("a message changed on the server fails the receiving laptop's own check", async () => {
    const m = await owner.send('Anmol', 'Ship it on Friday');
    await admin().mutation(anyApi.devtools.tamper, { mid: m.id, text: 'Ship it today' });
    const got = [];
    const stop = anmol.connect(x => got.push(x));
    await waitFor(() => got.some(x => x.id === m.id));
    stop();
    const changed = got.find(x => x.id === m.id);
    assert.equal(changed.text, 'Ship it today');
    assert.equal(changed.verified, false);
  });

  it('a forwarded invite gets nobody in: the stranger waits, and the code on their screen is not the one approved', async () => {
    const code = await owner.invite({ name: 'Priya' });
    const stranger = new Client(tmpHome());
    clients.push(stranger);
    const out = await stranger.join(team.url, code);
    assert.equal(out.status, 'pending');
    await assert.rejects(stranger.me(), e => e.code === 'pending');
    await assert.rejects(stranger.send('Udayan', 'hi'), e => e.code === 'pending');
    // A member can't let a new person in, and a code nobody shows approves nothing.
    await assert.rejects(anmol.approve(out.pairCode), e => e.code === 'forbidden');
    await assert.rejects(owner.approve('000-000' === out.pairCode ? '111-111' : '000-000'), e => e.code === 'not-found');
  });

  it('an invite works once', async () => {
    const code = await owner.invite({ name: 'Once' });
    const a = new Client(tmpHome());
    const b = new Client(tmpHome());
    clients.push(a, b);
    await a.join(team.url, code);
    await assert.rejects(b.join(team.url, code), e => e.code === 'bad-invite');
  });

  it("removing a person cuts off every laptop of theirs and their agents", async () => {
    const code = await dev.invite({ kind: 'agent', name: "Dev's agent" });
    const agent = new Client(tmpHome());
    clients.push(agent);
    const out = await agent.join(team.url, code);
    // Dev approves his own agent; the agent itself can't approve anything or change the rules.
    await dev.approve(out.pairCode);
    await assert.rejects(agent.setSettings({ guidelines: 'x' }), e => e.code === 'forbidden');
    assert.equal((await agent.me()).person.agent_of, dev.identity.pid);
    await owner.removePerson(dev.identity.pid);
    dev.pass = null;
    agent.pass = null;
    await assert.rejects(dev.me(), e => e.code === 'cut-off');
    await assert.rejects(agent.me(), e => e.code === 'cut-off');
  });

  it('a pass ends on time and the laptop renews it without dropping its live line', async () => {
    // This test board's passes last 4 seconds (TELEPATHY_PASS_MS); real ones last 12 hours.
    const got = [];
    let ready = false;
    const stop = anmol.connect(m => got.push(m), { onReady: () => (ready = true) });
    await waitFor(() => ready);
    const oldPass = anmol.pass;
    await new Promise(r => setTimeout(r, 6000));
    const c = new ConvexHttpClient(team.url);
    assert.equal((await c.query('team:me', { pass: oldPass })).status, 'no-pass');
    await owner.send('Anmol', 'Still there after the pass ended?');
    await waitFor(() => got.some(m => m.text === 'Still there after the pass ended?'), 5000);
    stop();
  });
});
