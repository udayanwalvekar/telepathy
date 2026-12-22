// What each person lets the team do with them, the board's side (convex/consent.ts), on a real board:
//   - who is asked what: the team's own email gets the team's list with one OK; everyone else answers each line, and
//     nothing is on for them until they do. The email decides only that, and a lookalike of the team's never does
//   - a no is held by the board, not by the laptop asking: the owner reading (every way there is to read), tasks, a run
//     of one, answers, what an agent did, read receipts. The team's own no is as strong
//   - the two people in a conversation always read it, and an agent follows its person
//   - only the owner sets what the team asks for; everyone changes only their own; a browser changes nothing
//   - the owner hears one line of the board's own per change, in fixed words that are true
//   - someone who joined before anyone was asked keeps what applied then, and is asked once the owner said the ending
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { ConvexClient } from 'convex/browser';
import { anyApi, makeFunctionReference } from 'convex/server';
import { BoardSession, newBrowserKey, tokenFrom } from '../board/session.js';
import { IDS, TODAY, cleanDomain, cleanEmail, isInside, isPublicMail } from '../convex/permissions.js';
import { Client, boardWords } from '../src/client.js';
import { messageText, signText } from '../src/crypto.js';
import { listTasks, takeTask } from '../src/tasks.js';
import { admin, freshTeam, takeBoardLines, testDeployment, tmpHome, waitFor } from './convex-helpers.js';
import { finger } from './touch-id-standin.mjs';

const hex = n => randomBytes(n).toString('hex');
const pid = c => c.identity.pid;
const keyOf = (a, b) => [pid(a), pid(b)].sort().join('|');
const without = (...ids) => IDS.filter(id => !ids.includes(id));
const RULES = { messaging: [{ from: '*', to: '*' }], limits: { messages_per_hour: 5000, retention_days: 90 } };
const refusedWith = (code, words) => e => {
  assert.equal(e.code ?? e.data?.code, code, `${e.code}: ${e.message}`);
  if (words) assert.match(e.message, words);
  return true;
};

// ---- What a person's laptop does, called as it calls it ----
const say = (c, how, x = {}) => c.setPermissions({ how, terms: 0, ...x });
const no = (c, ...ids) => say(c, 'change', { no: ids });
const yes = (c, ...ids) => say(c, 'change', { yes: ids });
/** The board's own answer to this person, word for word, and never one the laptop remembered. */
async function ask(c, fn, args = {}) {
  for (let i = 0; ; i++) {
    if (!c.pass || i) await c.signIn();
    const out = await admin().query(fn, { pass: c.pass, ...args });
    if (out.status !== 'no-pass' || i) return out;
  }
}
const mine = c => ask(c, anyApi.consent.mine);
/** Which permissions are on for this person now. */
const on = async c => (await mine(c)).items.filter(i => i.on).map(i => i.id);
/** Whether they still have to be asked, how, what applies meanwhile. */
const stands = async c => {
  const p = await mine(c);
  return { needed: p.needed, news: p.news, inside: p.inside, state: p.state, on: p.items.filter(i => i.on).map(i => i.id) };
};
/** Goes through the whole list, as someone the team doesn't know: yes to all but `not`. */
async function answer(c, { not = [], ...more } = {}) {
  const p = await mine(c);
  const asks = p.items.filter(i => i.team).map(i => i.id);
  return c.setPermissions({ how: 'checklist', terms: p.terms, yes: asks.filter(id => !not.includes(id)), no: asks.filter(id => not.includes(id)), ...more });
}
/** A table's rows, as the owner of the Convex project sees them there. */
async function rows(table) {
  const out = [];
  for (let cursor = null; ; ) {
    const r = await admin().query(makeFunctionReference('_system/cli/tableData'), { table, order: 'asc', paginationOpts: { numItems: 200, cursor } });
    out.push(...r.page);
    if (r.isDone) return out;
    cursor = r.continueCursor;
  }
}
/** The board's lines about permissions waiting for this laptop, oldest first; taken, so each is counted once. */
async function boardLines(c) {
  const { messages } = await ask(c, anyApi.messages.pending);
  await takeBoardLines(c);
  return messages.filter(m => m.system === 'permissions');
}
const texts = async c => (await boardLines(c)).map(m => m.text);

let team, owner;
const all = [];
/** A new team with the owner's email ending said (`domains`), and any task between anyone. */
async function newTeam(domains = ['acme.com']) {
  team = await freshTeam();
  owner = team.owner;
  all.splice(0, all.length, owner);
  await owner.setSettings({ rules: RULES });
  if (domains) await owner.setTeamPermissions({ domains });
}
const closeTeam = () => team?.cleanup(all);
async function add(name, opts) {
  const c = await team.add(name, opts);
  all.push(c);
  return c;
}
/** An agent of this person's own, on the team as a member. */
async function agentOf(c, name) {
  const a = new Client(tmpHome());
  all.push(a);
  await a.join(team.url, await c.invite({ kind: 'agent', name }), { label: `${name}’s Mac` });
  await takeBoardLines(c);
  return a;
}
/** A laptop from before anyone was asked: it doesn't say it can ask its person. */
async function joinBefore(name, opts = {}) {
  const c = new Client(tmpHome());
  all.push(c);
  await c.join(team.url, await owner.invite({ name, ...opts }), { label: `${name}’s laptop`, version: '0.1.6', can: [] });
  await takeBoardLines(owner);
  return c;
}
const everyoneNow = async () => Object.fromEntries((await ask(owner, anyApi.consent.everyone)).people.map(p => [p.name, p]));
// Changes are counted per person and hour; the tests make more than anyone would.
beforeEach(() => admin().mutation(anyApi.devtools.clearLimits, {}));

describe('who is asked what', () => {
  before(() => newTeam(null));
  after(closeTeam);

  it('the owner says the team’s email ending once, first; "none" is an answer too', async () => {
    assert.equal((await stands(owner)).needed, 'domain');
    assert.deepEqual((await stands(owner)).on, IDS, 'nobody asks the owner what they allow');
    await owner.setTeamPermissions({ domains: [] });
    assert.equal((await stands(owner)).needed, null);
    assert.deepEqual((await owner.setTeamPermissions({ domains: ['@Acme.com ', 'acme.com', 'acme.in'] })).domains, ['acme.com', 'acme.in']);
    assert.equal((await stands(owner)).needed, null);
  });

  it('the team’s own email: the team’s list with one OK, and nothing on before it', async () => {
    const meera = await add('Meera', { email: ' Meera@ACME.com ', unasked: true });
    assert.deepEqual(await stands(meera), { needed: 'summary', news: [], inside: true, state: 'waiting', on: [] });
    assert.equal((await mine(meera)).email, 'meera@acme.com');
    // The email is the inviter's word: until Meera answers, the board does none of it to them.
    const waiting = (await everyoneNow()).Meera;
    assert.deepEqual([waiting.inside, waiting.answered, waiting.no, waiting.not_yet], [true, false, [], IDS]);
    await assert.rejects(owner.send('Meera', 'fix the coupon test', { kind: 'task' }), /hasn’t said yet whether teammates may give them tasks/);
    const q = await owner.send('Meera', 'when is launch?', { kind: 'question' });
    await assert.rejects(meera.claimAnswer(q.id), refusedWith('not-agreed', /^You haven’t said yet/));
    assert.deepEqual(await say(meera, 'summary', { terms: (await mine(meera)).terms, emailOk: true }), { ok: true, no: [] });
    assert.deepEqual(await stands(meera), { needed: null, news: [], inside: true, state: 'agreed', on: IDS });
    assert.deepEqual(await texts(owner), [], 'nothing they don’t allow: nothing to tell');
  });

  it('someone else’s email, or none on the invite: the list, and nothing is on until they answer', async () => {
    for (const [name, email] of [['Sam', 'sam@outside.io'], ['Lee', undefined]]) {
      const c = await add(name, { email, unasked: true });
      assert.deepEqual(await stands(c), { needed: 'checklist', news: [], inside: false, state: 'waiting', on: [] }, name);
      const p = (await everyoneNow())[name];
      assert.deepEqual([p.email, p.inside, p.answered, p.no, p.not_yet], [email ?? null, false, false, [], IDS], name);
      // Only what they tick.
      await answer(c, { not: ['owner-reads', 'code-red'] });
      assert.deepEqual(await stands(c), { needed: null, news: [], inside: false, state: 'agreed', on: without('owner-reads', 'code-red') }, name);
      assert.deepEqual((await texts(owner)), [`${name} doesn’t allow: the owner reading their conversations, tasks running by themselves`]);
    }
  });

  it('"that isn’t my email": they go through the list, and their own list stays theirs', async () => {
    const tara = await add('Tara', { email: 'tara@acme.com', unasked: true });
    const { terms } = await mine(tara);
    await assert.rejects(say(tara, 'summary', { terms, emailOk: false }), refusedWith('checklist'));
    assert.equal((await mine(tara)).state, 'waiting');
    await answer(tara, { not: ['receipts'], emailOk: false });
    assert.deepEqual(await stands(tara), { needed: null, news: [], inside: false, state: 'agreed', on: without('receipts') });
    const p = (await everyoneNow()).Tara;
    assert.deepEqual([p.email_ok, p.inside, p.no], [false, false, ['receipts']]);
    await takeBoardLines(owner);
  });

  it('nothing but the whole list lets an outsider in: not OK to the team’s, not part of it, not a doubled or made-up line', async () => {
    const zoe = await add('Zoe', { email: 'zoe@outside.io', unasked: true });
    const { terms } = await mine(zoe);
    const tries = [
      ['summary', {}, 'checklist'],
      ['summary', { emailOk: true }, 'checklist'],
      ['checklist', {}, 'bad-request'],
      ['checklist', { yes: IDS.slice(1) }, 'bad-request'],
      ['checklist', { yes: IDS.slice(1), no: IDS.slice(1, 2) }, 'bad-request'],
      ['checklist', { yes: IDS, no: ['receipts'] }, 'bad-request'],
      ['checklist', { yes: [...IDS, 'receipts'] }, 'bad-request'],
      ['checklist', { yes: [...IDS, 'read-my-mail'] }, 'bad-request'],
      ['checklist', { yes: [...IDS.slice(1), 'constructor'] }, 'bad-request'],
      ['change', {}, 'bad-request'],
      ['change', { yes: ['read-my-mail'] }, 'bad-request'],
      // "Nothing new to me" isn't an answer to a list they were never shown.
      ['news', {}, 'checklist'],
      ['news', { yes: IDS }, 'checklist'],
    ];
    for (const [how, x, code] of tries) await assert.rejects(say(zoe, how, { terms, ...x }), refusedWith(code), `${how} ${JSON.stringify(x)}`);
    assert.deepEqual(await stands(zoe), { needed: 'checklist', news: [], inside: false, state: 'waiting', on: [] });
  });

  it('changing one line before going through the list turns on that one, and the list is still asked', async () => {
    const bo = await add('Bo', { email: 'bo@outside.io', unasked: true });
    await no(bo, 'receipts');
    await yes(bo, 'answers');
    assert.deepEqual(await stands(bo), { needed: 'checklist', news: [], inside: false, state: 'waiting', on: ['answers'] });
    assert.deepEqual(await texts(owner), ['Bo doesn’t allow: read receipts']);
    // Four of the six are still off for them, so the owner isn't told they allow everything.
    await yes(bo, 'receipts');
    assert.deepEqual(await texts(owner), ['Bo now allows: read receipts']);
  });

  it('a lookalike or a sub-domain of the team’s ending isn’t the team’s, and a letter from another alphabet isn’t taken', async () => {
    const outside = ['x@acme.com.evil.io', 'x@sub.acme.com', 'x@evil-acme.com', 'x@acme.co', 'x@acme.comm', 'acme.com@evil.io', '"acme.com"@evil.io'].filter(cleanEmail);
    assert.equal(outside.length, 6);
    for (const [i, email] of outside.entries()) {
      const c = await add(`Guest ${i}`, { email, unasked: true });
      assert.deepEqual([(await stands(c)).needed, await on(c)], ['checklist', []], email);
    }
    const yan = await add('Yan', { unasked: true });
    for (const email of ['x@аcme.com', 'x@acme.com@acme.com', 'Yan <yan@acme.com>', 'yan', '@acme.com', 'yan@acme', 'yan@acme.com\nx@y.io', '']) {
      await assert.rejects(owner.setEmail(pid(yan), email), refusedWith('bad-request'), email);
      await assert.rejects(owner.call('mutation', anyApi.team.invite, { hash: hex(32), kind: 'person', name: 'X', instant: true, email }), refusedWith('bad-request'), email);
    }
    assert.equal((await mine(yan)).email, null);
    assert.equal(isInside('x@acme.com', ['acme.com']), true);
    for (const [e, d] of [['x@acme.com', []], [null, ['acme.com']], ['', ['']], ['acme.com', ['acme.com.']]]) assert.equal(isInside(e, d), false);
  });

  it('an ending anyone can have (gmail.com) can’t be the team’s, nor something that isn’t an ending; what was there stays', async () => {
    for (const d of ['gmail.com', '@Gmail.com', 'googlemail.com', 'outlook.com', 'yahoo.co.in', 'yahoo.co.id', 'icloud.com', 'comcast.net', 't-online.de', 'users.noreply.github.com', 'privaterelay.appleid.com'])
      await assert.rejects(owner.setTeamPermissions({ domains: ['acme.com', d], off: ['receipts'] }), refusedWith('public-mail'), d);
    for (const d of ['acme', 'sam@acme.com', 'https://acme.com', 'аcme.com', '*.acme.com', '', 'acme.com evil.io'])
      await assert.rejects(owner.setTeamPermissions({ domains: [d], off: ['receipts'] }), refusedWith('bad-request'), d);
    const e = await ask(owner, anyApi.consent.everyone);
    assert.deepEqual([e.domains, e.off], [['acme.com', 'acme.in'], []], 'refused whole: the tick sent with it didn’t change either');
    assert.deepEqual(['ACME.com.', '@acme.com', 'acme.com '].map(cleanDomain), ['acme.com', 'acme.com', 'acme.com']);
    assert.equal(isPublicMail('acme.com'), false);
  });

  it('what the team asks for changed while they were choosing: they look again', async () => {
    const outsider = await add('Ravi', { email: 'ravi@outside.io', unasked: true });
    const insider = await add('Uma', { email: 'uma@acme.com', unasked: true });
    const { terms } = await mine(outsider);
    await owner.setTeamPermissions({ off: ['code-red'] });
    await assert.rejects(say(outsider, 'checklist', { terms, yes: IDS }), refusedWith('changed'));
    await assert.rejects(say(insider, 'summary', { terms }), refusedWith('changed'));
    for (const c of [outsider, insider]) assert.equal((await mine(c)).state, 'waiting');
    await answer(outsider);
    await say(insider, 'summary', { terms: (await mine(insider)).terms });
    for (const c of [outsider, insider]) assert.deepEqual((await stands(c)).on, without('code-red'));
    // Saying again what's already so isn't a change: nobody is asked again.
    const now = (await mine(insider)).terms;
    await owner.setTeamPermissions({ off: ['code-red'], on: ['receipts'] });
    assert.equal((await mine(insider)).terms, now);
    await owner.setTeamPermissions({ on: ['code-red'] });
  });
});

describe('the owner reads a conversation only when both people in it allow that', () => {
  let sam, meera, kabir, samsAgent, ownersAgent, key, hidden;
  /** Every way there is to read other people's conversations, as the owner's laptop or browser asks. */
  const reads = async (id = hidden.id, k = key) => ({
    history: (await ask(owner, anyApi.board.history, { thread: k })).status,
    tail: (await ask(owner, anyApi.board.tail, { thread: k, from: 0 })).status,
    one: (await ask(owner, anyApi.board.one, { id })).status,
    trace: (await ask(owner, anyApi.traces.one, { id })).status,
    threads: (await ask(owner, anyApi.board.threads, { scope: 'team' })).threads.some(t => t.key === k),
    changes: (await ask(owner, anyApi.board.changes, { scope: 'team', since: 0 })).threads.some(t => t.key === k),
  });
  const SHUT = { history: 'forbidden', tail: 'forbidden', one: 'not-found', trace: 'not-found', threads: false, changes: false };
  const OPEN = { history: 'ok', tail: 'ok', one: 'ok', trace: 'ok', threads: true, changes: true };
  before(async () => {
    await newTeam();
    sam = await add('Sam', { email: 'sam@outside.io', unasked: true });
    meera = await add('Meera', { email: 'meera@acme.com' });
    kabir = await add('Kabir', { email: 'kabir@acme.com' });
    await answer(sam, { not: ['owner-reads'] });
    samsAgent = await agentOf(sam, 'Scout');
    ownersAgent = await agentOf(owner, 'Alfred');
    key = keyOf(sam, meera);
    hidden = await meera.send('Sam', 'the surprise party is on Friday');
  });
  after(closeTeam);

  it('refused in every way there is to read one, and the preview and the words are nowhere in what the owner gets', async () => {
    assert.deepEqual(await reads(), SHUT);
    for (const [fn, args] of [
      [anyApi.board.threads, { scope: 'team' }],
      [anyApi.board.changes, { scope: 'team', since: 0 }],
      [anyApi.board.history, { thread: key }],
      [anyApi.board.tail, { thread: key, from: 0 }],
      [anyApi.board.one, { id: hidden.id }],
      [anyApi.board.waiting, {}],
      [anyApi.messages.between, { with: pid(sam) }],
      [anyApi.tasks.list, { everyone: true }],
      [anyApi.messages.receipts, { since: 0 }],
    ])
      assert.doesNotMatch(JSON.stringify(await ask(owner, fn, args)), /surprise party/);
    // One they may not read looks the same as one that isn't there.
    assert.deepEqual(await ask(owner, anyApi.board.one, { id: hidden.id }), await ask(owner, anyApi.board.one, { id: 'm_' + '0'.repeat(24) }));
    // The two in it read it as always, and nobody else on the team ever did.
    for (const c of [sam, meera]) assert.equal((await ask(c, anyApi.board.history, { thread: key })).messages.length, 1);
    assert.equal((await ask(kabir, anyApi.board.history, { thread: key })).status, 'forbidden');
  });

  it('either person’s no is enough; ticked again, the owner reads it again', async () => {
    await no(meera, 'owner-reads');
    await yes(sam, 'owner-reads');
    assert.deepEqual(await reads(), SHUT, 'Meera’s no');
    await yes(meera, 'owner-reads');
    assert.deepEqual(await reads(), OPEN);
    assert.equal((await ask(owner, anyApi.board.history, { thread: key })).messages[0].text, 'the surprise party is on Friday');
    await no(sam, 'owner-reads');
    assert.deepEqual(await reads(), SHUT, 'Sam’s no');
    // A conversation between two others who both allow it is there all along.
    await kabir.send('Meera', 'the build is green');
    assert.equal((await ask(owner, anyApi.board.history, { thread: keyOf(kabir, meera) })).status, 'ok');
  });

  it('a conversation open on the owner’s screen closes the moment one of them says no', async () => {
    await yes(sam, 'owner-reads');
    const heard = [];
    await owner.signIn();
    const stop = owner.convex.onUpdate(anyApi.board.tail, { pass: owner.pass, thread: key, from: 0 }, r => heard.push([r.status, r.messages.length]));
    try {
      await waitFor(() => heard.at(-1)?.[0] === 'ok');
      await no(sam, 'owner-reads');
      await waitFor(() => heard.at(-1)?.[0] !== 'ok');
      assert.deepEqual(heard.at(-1), ['forbidden', 0]);
    } finally {
      stop();
    }
  });

  it('the owner still reads their own, and their own agent’s', async () => {
    const own = await sam.send('Udayan', 'to you, not to the team');
    assert.deepEqual(await reads(own.id, keyOf(sam, owner)), OPEN);
    const toAgent = await sam.send('Alfred', 'is the export done?');
    assert.deepEqual(await reads(toAgent.id, keyOf(sam, ownersAgent)), OPEN);
  });

  it('an agent follows its person: Sam’s agent is as closed as Sam, and its choices aren’t its own to change', async () => {
    const m = await kabir.send('Scout', 'please look at the coupon page');
    assert.deepEqual(await reads(m.id, keyOf(kabir, samsAgent)), SHUT);
    const own = await sam.send('Scout', 'a note to my own agent');
    assert.deepEqual(await reads(own.id, keyOf(sam, samsAgent)), SHUT);
    const p = await mine(samsAgent);
    assert.deepEqual([p.agent_of, p.needed, p.is_owner, p.items.filter(i => i.on).map(i => i.id)], ['Sam', null, false, without('owner-reads')]);
    await assert.rejects(yes(samsAgent, 'owner-reads'), refusedWith('forbidden'));
    // The owner's own agent isn't the owner: it reads only what it's in.
    assert.equal((await ask(ownersAgent, anyApi.board.history, { thread: keyOf(kabir, meera) })).status, 'forbidden');
    assert.equal((await ask(ownersAgent, anyApi.board.threads, { scope: 'team' })).status, 'forbidden');
    assert.equal((await ask(ownersAgent, anyApi.consent.everyone)).status, 'forbidden');
    assert.equal((await mine(ownersAgent)).is_owner, false);
  });

  it('someone who hasn’t answered yet is as closed as a no, and so is someone who left after theirs', async () => {
    const nia = await add('Nia', { email: 'nia@outside.io', unasked: true });
    const m = await kabir.send(pid(nia), 'welcome');
    assert.deepEqual(await reads(m.id, keyOf(kabir, nia)), SHUT);
    await answer(nia, { not: ['owner-reads'] });
    await owner.removePerson(pid(nia));
    assert.deepEqual(await reads(m.id, keyOf(kabir, nia)), SHUT, 'leaving doesn’t open what they had closed');
  });

  it('made-up and turned-round names of a conversation get the owner nothing', async () => {
    const turned = key.split('|').reverse().join('|');
    for (const thread of [turned, `${key} `, key.toUpperCase(), `${pid(sam)}|`, '', `${pid(owner)}|${key}`])
      assert.deepEqual(await ask(owner, anyApi.board.history, { thread }), { status: 'forbidden', messages: [], more: false }, thread);
  });
});

describe('what’s left out of the owner’s lists never makes a page short or hides something older', () => {
  const open = [];
  const shut = [];
  const visible = new Set();
  before(async () => {
    await newTeam();
    for (let i = 0; i < 14; i++) {
      const c = await add(`Person ${String.fromCharCode(65 + i)}`, { email: `p${i}@acme.com` });
      if (i < 10) open.push(c);
      else {
        await no(c, 'owner-reads');
        shut.push(c);
      }
    }
    // 45 conversations the owner may read, then 40 they may not, all newer.
    for (const [i, a] of open.entries())
      for (const b of open.slice(i + 1)) {
        await a.send(pid(b), 'a task anyone may read', { kind: 'task' });
        visible.add(keyOf(a, b));
      }
    for (const a of shut) for (const b of open) await a.send(pid(b), 'a task between the two of them', { kind: 'task' });
  });
  after(closeTeam);

  it('conversations: a full first page, then the rest, each once', async () => {
    // The owner's own with each person are there too (the board's lines to them), whatever the person said.
    const every = [...visible, ...[...open, ...shut].map(c => keyOf(owner, c))].sort();
    assert.equal(every.length, 59);
    const one = await ask(owner, anyApi.board.threads, { scope: 'team' });
    assert.deepEqual([one.threads.length, one.more], [40, true]);
    const two = await ask(owner, anyApi.board.threads, { scope: 'team', before: one.threads.at(-1).last_at });
    assert.deepEqual([two.threads.length, two.more], [19, false]);
    assert.deepEqual([...one.threads, ...two.threads].map(t => t.key).sort(), every);
    const live = await ask(owner, anyApi.board.changes, { scope: 'team', since: 0 });
    // The live list holds the newest 50, and says it's full.
    assert.deepEqual([live.threads.map(t => t.key), live.full], [[...one.threads, ...two.threads].slice(0, 50).map(t => t.key), true]);
  });

  it('tasks: the same', async () => {
    const list = async more => (await ask(owner, anyApi.tasks.list, { everyone: true, ...more })).tasks;
    assert.equal((await list()).length, 30);
    const every = await list({ limit: 100 });
    assert.deepEqual(every.map(t => t.thread).sort(), [...visible].sort());
    assert.ok(every.every(t => t.text === 'a task anyone may read'));
    assert.equal((await list({ limit: 100, with: pid(open[0]) })).length, 9);
    assert.deepEqual(await list({ limit: 100, with: pid(shut[0]) }), []);
  });
});

describe('what an agent did, and records of it', () => {
  let sam, meera, kabir;
  const midOf = tp => 'm_' + createHash('sha256').update(`TP-TRACE-1\n${tp}`).digest('hex').slice(0, 24);
  const newParent = (trace = hex(16)) => `00-${trace}-${hex(8)}-01`;
  /** A question in a trace this test names, so several conversations can be in one. */
  async function question(c, to, text, tp) {
    const m = { id: midOf(tp), from: pid(c), from_device: c.identity.did, to: pid(to), kind: 'question', text, reply_to: null, sent_at: Date.now() };
    return c.call('mutation', anyApi.messages.send, { mid: m.id, to: m.to, kind: m.kind, text, sentAt: m.sent_at, sig: signText(c.identity.privateKey, messageText(m)), trace: tp });
  }
  const worked = (c, mid, work = 'answer') =>
    c.call('mutation', anyApi.traces.record, { mid, record: JSON.stringify({ run: hex(8), part: 0, age: 3000, work, ms: 2900, end: 'ok', why: null, model: 'sonnet', tokensIn: 1, tokensOut: 1, steps: [[1, 0, 'think', 0, 0, 40, 'ok']], lost: 0 }) });
  const seen = async (c, id) => {
    const t = await ask(c, anyApi.traces.one, { id });
    return { status: t.status, messages: t.messages.map(m => m.id), by: t.runs.map(r => r.by).sort(), took: t.messages.some(m => m.claimed_by) };
  };
  const NOTHING = { status: 'not-found', messages: [], by: [], took: false };
  before(async () => {
    await newTeam();
    sam = await add('Sam', { email: 'sam@outside.io', unasked: true });
    meera = await add('Meera', { email: 'meera@acme.com' });
    kabir = await add('Kabir', { email: 'kabir@acme.com' });
  });
  after(closeTeam);

  it('the owner sees the messages and not what Sam’s agent did; the other person in the conversation still sees it', async () => {
    await answer(sam, { not: ['owner-traces'] });
    const q = await question(kabir, sam, 'when is launch?', newParent());
    await sam.claimAnswer(q.id);
    const a = await sam.send(pid(kabir), 'on the 14th', { kind: 'result', replyTo: q.id });
    await worked(sam, q.id);
    await worked(kabir, a.id);
    const both = [pid(sam), pid(kabir)].sort();
    assert.deepEqual(await seen(owner, q.id), { status: 'ok', messages: [q.id, a.id], by: [pid(kabir)], took: false });
    for (const c of [sam, kabir]) assert.deepEqual(await seen(c, q.id), { status: 'ok', messages: [q.id, a.id], by: both, took: true });
    assert.equal(JSON.stringify(await ask(owner, anyApi.traces.one, { id: q.id })).split(sam.identity.did).length - 1, 2, 'Sam’s laptop is named only as what sent the answer');
    await yes(sam, 'owner-traces');
    assert.deepEqual(await seen(owner, q.id), { status: 'ok', messages: [q.id, a.id], by: both, took: true });
    // About the owner's own question, the owner is the other person in the conversation.
    await no(sam, 'owner-traces');
    const own = await question(owner, sam, 'and the price?', newParent());
    await worked(sam, own.id);
    assert.deepEqual((await seen(owner, own.id)).by, [pid(sam)]);
  });

  it('a conversation the owner may not read has no trace for them, by a message’s id or the trace’s', async () => {
    await no(sam, 'owner-reads');
    const tp = newParent();
    const trace = tp.split('-')[1];
    const q = await question(kabir, sam, 'a secret question', tp);
    await worked(sam, q.id);
    for (const id of [q.id, trace]) assert.deepEqual(await seen(owner, id), NOTHING);
    // One trace across two conversations: the owner gets only the part they may read.
    const open = await question(kabir, meera, 'the same, to Meera', newParent(trace));
    await worked(meera, open.id);
    assert.deepEqual(await seen(owner, trace), { status: 'ok', messages: [open.id], by: [pid(meera)], took: false });
    assert.equal((await seen(kabir, trace)).messages.length, 2);
  });

  it('nor can the owner delete records there, or learn that there are some', async () => {
    const tp = newParent();
    const q = await question(kabir, sam, 'another secret question', tp);
    await worked(sam, q.id);
    await owner.call('mutation', anyApi.traces.forget, { id: q.id }).then(r => assert.equal(r.deleted, 0), () => {});
    await owner.call('mutation', anyApi.traces.forget, { id: tp.split('-')[1] }).then(r => assert.equal(r.deleted, 0), () => {});
    assert.equal((await rows('traceRuns')).filter(r => r.mid === q.id).length, 1, 'Sam’s record is still there');
    assert.equal((await sam.call('mutation', anyApi.traces.forget, { id: q.id })).deleted, 1, 'it’s Sam’s to delete');
  });
});

describe('tasks', () => {
  let sam, meera, kabir;
  before(async () => {
    await newTeam();
    sam = await add('Sam', { email: 'sam@outside.io', unasked: true });
    meera = await add('Meera', { email: 'meera@acme.com' });
    kabir = await add('Kabir', { email: 'kabir@acme.com' });
  });
  after(closeTeam);

  it('one to someone who said no is turned away in plain words, from anyone, and nothing of it is kept', async () => {
    await answer(sam, { not: ['tasks'] });
    const had = (await rows('messages')).length;
    for (const c of [meera, owner, await agentOf(kabir, 'Mac')])
      await assert.rejects(c.send(pid(sam), 'fix the coupon test', { kind: 'task' }), refusedWith('not-agreed', /^Sam doesn’t take tasks from teammates\. Send it as a note instead\.$/));
    assert.equal((await rows('messages')).filter(m => m.kind === 'task').length, 0);
    await meera.send('Sam', 'could you fix the coupon test?');
    assert.ok((await rows('messages')).length > had, 'a note still goes');
    // An agent takes no more tasks than its person does.
    const scout = await agentOf(sam, 'Scout');
    await assert.rejects(meera.send(pid(scout), 'x', { kind: 'task' }), refusedWith('not-agreed'));
    await yes(sam, 'tasks');
    await meera.send('Sam', 'fix the coupon test', { kind: 'task' });
    await meera.send(pid(scout), 'fix the coupon test', { kind: 'task' });
  });

  it('a person and their own agents aren’t teammates to each other: those tasks always go', async () => {
    const [mini, studio] = [await agentOf(kabir, 'Mini'), await agentOf(kabir, 'Studio')];
    await no(kabir, 'tasks');
    for (const [from, to] of [[kabir, mini], [mini, kabir], [mini, studio]]) await from.send(pid(to), 'render the clip', { kind: 'task' });
    for (const to of [kabir, mini]) await assert.rejects((await agentOf(meera, `Bot ${pid(to).slice(2, 6)}`)).send(pid(to), 'x', { kind: 'task' }), refusedWith('not-agreed'), 'someone else’s agent is a teammate');
    await yes(kabir, 'tasks');
  });

  it('to someone who hasn’t answered yet: turned away too, and nobody says they refused', async () => {
    const nia = await add('Nia', { email: 'nia@outside.io', unasked: true });
    await assert.rejects(meera.send(pid(nia), 'x', { kind: 'task' }), refusedWith('not-agreed', /^Nia hasn’t said yet whether teammates may give them tasks\./));
  });

  it('one to yourself always goes, also when you or the whole team take none', async () => {
    await no(kabir, 'tasks');
    await kabir.send('me', 'rebuild my index', { kind: 'task' });
    await owner.setTeamPermissions({ off: ['tasks'] });
    await meera.send('me', 'rebuild my index', { kind: 'task' });
    // It's the team's choice then, not Meera's, and the words say so.
    await assert.rejects(owner.send(pid(meera), 'x', { kind: 'task' }), refusedWith('not-agreed', /^Your team doesn’t give each other’s agents tasks\./));
    await owner.setTeamPermissions({ on: ['tasks'] });
    await owner.send(pid(meera), 'x', { kind: 'task' });
    await yes(kabir, 'tasks');
  });

  it('the owner’s list of everyone’s tasks leaves out who they may not read', async () => {
    const t = await meera.send('Sam', 'only for Sam', { kind: 'task' });
    const has = async more => (await ask(owner, anyApi.tasks.list, { everyone: true, limit: 100, ...more })).tasks.some(x => x.id === t.id);
    assert.equal(await has(), true);
    await no(sam, 'owner-reads');
    assert.deepEqual([await has(), await has({ with: pid(sam) }), await has({ with: pid(meera) })], [false, false, false]);
    assert.ok((await listTasks(sam)).tasks.some(x => x.id === t.id));
    assert.equal((await ask(meera, anyApi.tasks.list, { everyone: true })).status, 'forbidden');
    await yes(sam, 'owner-reads');
    assert.equal(await has({ with: pid(sam) }), true);
  });
});

describe('a task running by itself', () => {
  let sam, meera, kabir, touch;
  const api = anyApi.runs;
  const newRid = () => 'r_' + hex(12);
  const start = (c, id, rid = newRid()) => c.call('mutation', api.start, { id, rid, at: Date.now() });
  const renew = (c, rid) => c.call('mutation', api.renew, { rid });
  const run = async rid => (await rows('runs')).find(r => r.rid === rid);
  const give = async (to, from = owner) => (await from.send(pid(to), 'fix the coupon test', { kind: 'task' })).id;
  const may = async (from, to) => (await admin().query(anyApi.devtools.mayRunNow, { from: pid(from), to: pid(to) }))?.why ?? null;
  const redOff = async () => {
    const { state } = await ask(owner, anyApi.codeRed.live);
    if (state.on) await owner.call('mutation', anyApi.codeRed.off, { activation: state.activation });
  };
  /** A run of this person's that's going: its id. */
  async function going(c) {
    const rid = newRid();
    const r = await start(c, await give(c), rid);
    assert.equal(r.ok, true, JSON.stringify(r));
    return rid;
  }
  before(async () => {
    await newTeam();
    touch = finger({
      board: testDeployment().url,
      status: () => ask(owner, anyApi.codeRed.status),
      on: a => owner.call('mutation', anyApi.codeRed.on, a),
      setKey: a => admin().mutation(anyApi.codeRed.setOnKey, a),
    });
    sam = await add('Sam', { email: 'sam@outside.io', unasked: true });
    meera = await add('Meera', { email: 'meera@acme.com', unasked: true });
    kabir = await add('Kabir', { email: 'kabir@acme.com' });
  });
  after(closeTeam);
  // No run left from the test before: two at once is a laptop's limit.
  beforeEach(async () => {
    for (const r of await rows('runs')) if (['running', 'stopping'].includes(r.state)) await all.find(c => c.identity.did === r.did).call('mutation', api.ended, { rid: r.rid, gone: true, why: 'other' });
  });

  it('whether it may, in each state someone can be in', async () => {
    assert.equal(await may(kabir, meera), 'not-asked', 'the team’s own, before their OK');
    await say(meera, 'summary', { terms: (await mine(meera)).terms, emailOk: true });
    assert.equal(await may(kabir, meera), null, 'and after it');
    assert.equal(await may(kabir, sam), 'not-asked', 'anyone else, before they answer');
    assert.equal(await may(sam, sam), 'not-asked', 'their own task too: it’s their laptop');
    await answer(sam);
    assert.equal(await may(kabir, sam), null);
    await no(sam, 'code-red');
    assert.deepEqual([await may(kabir, sam), await may(sam, sam)], ['not-agreed', 'not-agreed']);
    await yes(sam, 'code-red');
    await no(sam, 'tasks');
    assert.deepEqual([await may(kabir, sam), await may(sam, sam)], ['not-agreed', null], 'no tasks from teammates; one to yourself runs');
    await yes(sam, 'tasks');
    const scout = await agentOf(sam, 'Scout');
    assert.equal(await may(kabir, scout), null);
    await no(sam, 'code-red');
    assert.deepEqual([await may(kabir, scout), await may(sam, scout)], ['not-agreed', 'not-agreed'], 'an agent follows its person');
    await yes(sam, 'code-red');
    await no(sam, 'tasks');
    assert.deepEqual([await may(kabir, scout), await may(sam, scout), await may(scout, sam)], ['not-agreed', null, null], 'your own agent’s tasks are your own');
    await yes(sam, 'tasks');
    for (const id of ['code-red', 'tasks']) {
      await owner.setTeamPermissions({ off: [id] });
      assert.deepEqual([await may(kabir, sam), await may(kabir, meera), await may(owner, owner)], ['team-off', 'team-off', id === 'tasks' ? null : 'team-off']);
      await owner.setTeamPermissions({ on: [id] });
    }
    // Nobody may ask this about a team's real board.
    await assert.rejects(new ConvexClient(team.url, { unsavedChangesWarning: false }).query(anyApi.devtools.mayRunNow, { from: pid(kabir), to: pid(sam) }));
  });

  it('a start is refused after an untick, and the task waits as a card; ticked again, it runs', async () => {
    await touch();
    const id = await give(sam);
    await no(sam, 'code-red');
    assert.deepEqual(await start(sam, id), { ok: false, why: 'not-agreed' });
    assert.equal((await rows('runs')).some(r => r.mid === id), false);
    assert.equal((await rows('messages')).find(m => m.mid === id).taskState, 'waiting');
    await yes(sam, 'code-red');
    assert.equal((await start(sam, id)).ok, true);
  });

  it('someone from before anyone was asked keeps their runs until they say no', async () => {
    await touch();
    const old = await joinBefore('Omar', { email: 'omar@outside.io' });
    assert.equal((await start(old, await give(old))).ok, true);
    const next = await give(old);
    await no(old, 'code-red');
    assert.deepEqual(await start(old, next), { ok: false, why: 'not-agreed' });
  });

  it('runs the owner asks for later wait for each person’s yes, the team’s own too', async () => {
    await touch();
    await owner.setTeamPermissions({ off: ['code-red'] });
    const uma = await add('Uma', { email: 'uma@acme.com' });
    await owner.setTeamPermissions({ on: ['code-red'] });
    const id = await give(uma);
    assert.deepEqual(await start(uma, id), { ok: false, why: 'not-asked' });
    await say(uma, 'news', { terms: (await mine(uma)).terms });
    assert.equal((await start(uma, id)).ok, true);
  });

  it('one the whole team turned off is told so', async () => {
    await touch();
    const id = await give(kabir);
    await owner.setTeamPermissions({ off: ['code-red'] });
    assert.deepEqual(await start(kabir, id), { ok: false, why: 'team-off' });
    await owner.setTeamPermissions({ on: ['code-red'] });
    assert.equal((await start(kabir, id)).ok, true);
  });

  it('one that’s going ends at its next renewal: their own untick says so, and the team’s off says that instead', async () => {
    await touch();
    for (const id of ['code-red', 'tasks'])
      for (const [why, off, back] of [
        ['not-agreed', () => no(kabir, id), () => yes(kabir, id)],
        ['team-off', () => owner.setTeamPermissions({ off: [id] }), () => owner.setTeamPermissions({ on: [id] })],
      ]) {
        const rid = await going(kabir);
        assert.equal((await renew(kabir, rid)).ok, true);
        await off();
        assert.deepEqual(await renew(kabir, rid), { ok: false, why }, `${id} ${why}`);
        await back();
        assert.deepEqual(await renew(kabir, rid), { ok: false, why }, 'ticked again, a stopped run stays stopped');
        assert.deepEqual(await kabir.call('mutation', api.ended, { rid, gone: true, why: 'other' }), { ok: true, state: 'stopped' });
        const r = await run(rid);
        assert.deepEqual([r.state, r.why], ['stopped', why], 'the run ends with that reason');
        assert.equal((await ask(kabir, api.list, { limit: 5 })).runs.find(x => x.rid === rid).why, why, 'and its person can look it up');
      }
  });

  it('nothing a run says goes out once its person or the team said no, and its laptop is told which', async () => {
    await touch();
    for (const [why, off, back] of [
      ['not-agreed', () => no(kabir, 'code-red'), () => yes(kabir, 'code-red')],
      ['team-off', () => owner.setTeamPermissions({ off: ['code-red'] }), () => owner.setTeamPermissions({ on: ['code-red'] })],
    ]) {
      const id = await give(kabir);
      const rid = newRid();
      assert.equal((await start(kabir, id, rid)).ok, true);
      await off();
      try {
        await assert.rejects(kabir.send(pid(owner), 'Done.', { kind: 'result', replyTo: id, session: rid, ends: 'done' }), e => refusedWith('stopped')(e) && (assert.equal(e.why, why), true));
        assert.equal((await rows('messages')).some(m => m.replyTo === id), false);
      } finally {
        await back();
        await kabir.call('mutation', api.ended, { rid, gone: true, why: 'other' });
      }
    }
  });

  it('Code Red being off is the reason given first, whatever they allow', async () => {
    await touch();
    const id = await give(sam);
    await redOff();
    await no(sam, 'code-red', 'tasks');
    assert.deepEqual(await start(sam, id), { ok: false, why: 'code-red-off' });
    await owner.setTeamPermissions({ off: ['code-red'] });
    assert.deepEqual(await start(sam, id), { ok: false, why: 'code-red-off' });
    await owner.setTeamPermissions({ on: ['code-red'] });
    await yes(sam, 'code-red', 'tasks');
    // The same in a run that's going.
    await touch();
    const rid = await going(sam);
    await redOff();
    await no(sam, 'code-red');
    assert.deepEqual(await renew(sam, rid), { ok: false, why: 'code-red-off' });
    await yes(sam, 'code-red');
  });
});

describe('answers', () => {
  let sam, sam2, meera;
  const ask1 = async (to = sam) => (await meera.send(pid(to), 'when is launch?', { kind: 'question' })).id;
  before(async () => {
    await newTeam();
    sam = await add('Sam', { email: 'sam@outside.io', unasked: true });
    meera = await add('Meera', { email: 'meera@acme.com' });
    sam2 = new Client(tmpHome());
    all.push(sam2);
    await sam2.join(team.url, await sam.invite({ kind: 'laptop' }), { label: 'Sam’s Mac mini' });
  });
  after(closeTeam);

  it('by itself only when they allow it; a draft that waits for them always', async () => {
    const id = await ask1();
    await assert.rejects(sam.claimAnswer(id), refusedWith('not-agreed', /^You haven’t said yet/));
    await answer(sam, { not: ['answers'] });
    await assert.rejects(sam.claimAnswer(id), refusedWith('not-agreed', /^You don’t let your agent answer by itself, so this one waits for you/));
    await assert.rejects(sam.claimAnswer(id, { draft: false }), refusedWith('not-agreed'));
    assert.equal((await rows('messages')).find(m => m.mid === id).claimedBy, undefined, 'a refused one takes nothing');
    assert.equal(await sam.claimAnswer(id, { draft: true }), true);
    assert.equal(await sam2.claimAnswer(id, { draft: true }), false, 'still one laptop each');
    await yes(sam, 'answers');
    assert.equal(await sam2.claimAnswer(await ask1()), true);
    // Somebody else's question isn't theirs to take, whatever they allow.
    assert.equal(await meera.claimAnswer(id, { draft: true }), false);
  });

  it('their agent follows them, and the team’s off holds for everyone, without saying it was their own choice', async () => {
    const scout = await agentOf(sam, 'Scout');
    await no(sam, 'answers');
    const id = await ask1(scout);
    await assert.rejects(scout.claimAnswer(id), refusedWith('not-agreed'));
    assert.equal(await scout.claimAnswer(id, { draft: true }), true);
    await yes(sam, 'answers');
    await owner.setTeamPermissions({ off: ['answers'] });
    const next = await ask1();
    await assert.rejects(sam.claimAnswer(next), refusedWith('not-agreed', /^Your team doesn’t let agents answer by themselves/));
    assert.equal(await sam.claimAnswer(next, { draft: true }), true);
    await owner.setTeamPermissions({ on: ['answers'] });
    assert.equal(await sam.claimAnswer(await ask1()), true);
  });
});

describe('read receipts', () => {
  let sam, meera;
  before(async () => {
    await newTeam();
    sam = await add('Sam', { email: 'sam@outside.io', unasked: true });
    meera = await add('Meera', { email: 'meera@acme.com' });
    await answer(sam, { not: ['receipts'] });
  });
  after(closeTeam);

  it('off: neither the sender nor the owner can tell a note was read, from any answer the board gives; its reader still can', async () => {
    const note = await meera.send('Sam', 'have you seen this?');
    await sam.markSeen(note.id, 'read');
    const at = (await rows('messages')).find(m => m.mid === note.id).seenAt;
    assert.ok(at);
    const thread = keyOf(sam, meera);
    const looks = c =>
      Promise.all([
        ask(c, anyApi.board.history, { thread }),
        ask(c, anyApi.board.tail, { thread, from: 0 }),
        ask(c, anyApi.board.one, { id: note.id }),
        ask(c, anyApi.board.threads, { scope: c === owner ? 'team' : 'mine' }),
        ask(c, anyApi.messages.between, { with: pid(sam) }),
        ask(c, anyApi.messages.receipts, { since: 0 }),
        ask(c, anyApi.traces.one, { id: note.id }),
      ]);
    for (const c of [meera, owner]) {
      const got = await looks(c);
      assert.deepEqual([got[2].message.seen_at, got[2].message.seen_how], [null, null]);
      assert.deepEqual(got[5].receipts, []);
      assert.equal(JSON.stringify(got).includes(String(at)), false, `${c === owner ? 'the owner' : 'the sender'} gets the time it was read somewhere`);
    }
    assert.deepEqual((await ask(sam, anyApi.board.one, { id: note.id })).message.seen_how, 'read');
    // The reader's side of a note from someone who does tell: unchanged.
    const back = await sam.send('Meera', 'yes');
    await meera.markSeen(back.id, 'replied');
    assert.equal((await ask(sam, anyApi.board.one, { id: back.id })).message.seen_how, 'replied');
    assert.deepEqual((await ask(sam, anyApi.messages.receipts, { since: 0 })).receipts.map(r => [r.id, r.how]), [[back.id, 'replied']]);
  });

  it('on again: the next one read is told, one read while it was off never is, and one left out never hides one that isn’t', async () => {
    const before = await meera.send('Sam', 'read before Sam changed it');
    await sam.markSeen(before.id, 'claude');
    await yes(sam, 'receipts');
    const kabir = await add('Kabir', { email: 'kabir@acme.com' });
    await no(kabir, 'receipts');
    const quiet = await meera.send(pid(kabir), 'one he keeps to himself');
    const told = await meera.send('Sam', 'one he tells');
    await kabir.markSeen(quiet.id, 'read');
    await sam.markSeen(told.id, 'read');
    const got = await ask(meera, anyApi.messages.receipts, { since: 0 });
    assert.ok(got.receipts.some(r => r.id === told.id));
    for (const id of [quiet.id, before.id]) {
      assert.equal(got.receipts.some(r => r.id === id), false);
      for (const c of [meera, owner]) assert.equal((await ask(c, anyApi.board.one, { id })).message.seen_at, null);
    }
    assert.equal(got.last, (await rows('messages')).find(m => m.mid === told.id).seenAt, 'and the laptop goes on from the last one it was told of');
  });

  it('more of them left out than one answer looks through: the laptop still gets to the one after them', async () => {
    const [mia, raj] = [await add('Mia', { email: 'mia@acme.com' }), await add('Raj', { email: 'raj@acme.com' })];
    await no(raj, 'receipts');
    for (let i = 0; i < 205; i++) await raj.markSeen((await mia.send(pid(raj), `note ${i}`)).id, 'read');
    const told = await mia.send(pid(sam), 'the one after them');
    await sam.markSeen(told.id, 'read');
    const heard = [];
    let since = 0;
    for (let i = 0; i < 5; i++) {
      const r = await ask(mia, anyApi.messages.receipts, { since });
      heard.push(...r.receipts.map(x => x.id));
      since = r.last;
      if (!r.more) break;
    }
    assert.deepEqual(heard, [told.id]);
  });

  it('their own agent’s follow theirs', async () => {
    const scout = await agentOf(sam, 'Scout');
    await no(sam, 'receipts');
    const note = await meera.send(pid(scout), 'for the agent');
    await scout.markSeen(note.id, 'claude');
    assert.equal((await ask(meera, anyApi.board.one, { id: note.id })).message.seen_how, null);
    await yes(sam, 'receipts');
  });
});

describe('the owner’s side', () => {
  let sam, meera, ada;
  before(async () => {
    await newTeam();
    sam = await add('Sam', { email: 'sam@outside.io', unasked: true });
    meera = await add('Meera', { email: 'meera@acme.com' });
    ada = await add('Ada', { email: 'ada@acme.com', role: 'admin' });
    await answer(sam);
  });
  after(closeTeam);

  it('what the owner turns off is off for everyone, whatever they ticked, and comes back as each left it', async () => {
    await no(meera, 'receipts');
    await owner.setTeamPermissions({ off: ['receipts', 'answers'] });
    for (const c of [sam, meera, ada]) assert.deepEqual(await on(c), without('receipts', 'answers'));
    await yes(sam, 'receipts');
    assert.deepEqual(await on(sam), without('receipts', 'answers'), 'their own yes can’t lift it');
    const p = (await mine(sam)).items.find(i => i.id === 'receipts');
    assert.deepEqual([p.on, p.team, p.no], [false, false, false], 'and it’s never shown as a choice');
    await owner.setTeamPermissions({ on: ['receipts', 'answers'] });
    assert.deepEqual([await on(sam), await on(meera)], [IDS, without('receipts')]);
    for (const c of [sam, meera]) assert.equal((await mine(c)).needed, null, 'they’ve answered both before');
    await yes(meera, 'receipts');
    await takeBoardLines(owner);
  });

  it('one the owner turns on later is asked first, whatever someone’s email, and it’s off meanwhile; the team’s own say OK to it at once', async () => {
    await owner.setTeamPermissions({ off: ['code-red'] });
    const uma = await add('Uma', { email: 'uma@acme.com' });
    const lee = await add('Lee', { email: 'lee@outside.io' });
    await owner.setTeamPermissions({ on: ['code-red'] });
    assert.deepEqual(await stands(uma), { needed: 'news', news: ['code-red'], inside: true, state: 'agreed', on: without('code-red') });
    assert.deepEqual(await stands(lee), { needed: 'news', news: ['code-red'], inside: false, state: 'agreed', on: without('code-red') });
    for (const name of ['Uma', 'Lee']) assert.deepEqual((await everyoneNow())[name].not_yet, ['code-red']);
    const { terms } = await mine(lee);
    await assert.rejects(say(lee, 'news', { terms }), refusedWith('bad-request'), 'an outsider says yes or no');
    await assert.rejects(say(lee, 'news', { terms, yes: ['code-red', 'answers'] }), refusedWith('bad-request'), 'and only about what’s new');
    await assert.rejects(say(lee, 'news', { terms: terms - 1, yes: ['code-red'] }), refusedWith('changed'));
    assert.deepEqual(await on(lee), without('code-red'));
    await say(lee, 'news', { terms, yes: ['code-red'] });
    await say(uma, 'news', { terms });
    for (const c of [uma, lee]) assert.deepEqual(await stands(c), { needed: null, news: [], inside: c === uma, state: 'agreed', on: IDS });
  });

  it('someone who said OK and isn’t one of the team’s own any more keeps what they said OK to, and is asked about what’s new', async () => {
    await owner.setTeamPermissions({ domains: ['acme.com', 'acme.in'], off: ['owner-traces'] });
    const left = {
      'says the email isn’t theirs': [await add('Tom', { email: 'tom@acme.com' }), c => say(c, 'change', { yes: ['answers'], emailOk: false })],
      'is given another email': [await add('Ola', { email: 'ola@acme.com' }), c => ada.setEmail(pid(c), 'ola@elsewhere.io')],
      'has an ending the owner took off': [await add('Pia', { email: 'pia@acme.in' }), () => owner.setTeamPermissions({ domains: ['acme.com'] })],
    };
    for (const [why, [c, change]] of Object.entries(left)) {
      await change(c);
      assert.deepEqual(await stands(c), { needed: null, news: [], inside: false, state: 'agreed', on: without('owner-traces') }, why);
    }
    await owner.setTeamPermissions({ on: ['owner-traces'] });
    for (const [why, [c]] of Object.entries(left)) {
      assert.deepEqual(await stands(c), { needed: 'news', news: ['owner-traces'], inside: false, state: 'agreed', on: without('owner-traces') }, why);
      const { terms } = await mine(c);
      await assert.rejects(say(c, 'news', { terms }), refusedWith('bad-request'), 'told isn’t enough: yes or no');
      await say(c, 'news', { terms, no: ['owner-traces'] });
      assert.deepEqual(await stands(c), { needed: null, news: [], inside: false, state: 'agreed', on: without('owner-traces') }, why);
    }
    await takeBoardLines(owner);
  });

  it('only the owner says what the team asks for and its endings, and sees what everyone chose', async () => {
    const had = JSON.stringify((await ask(owner, anyApi.consent.everyone)).asks);
    for (const c of [ada, meera, sam, await agentOf(owner, 'Alfred')]) {
      for (const x of [{ off: ['receipts'] }, { on: ['receipts'] }, { domains: ['evil.io'] }, {}]) await assert.rejects(c.setTeamPermissions(x), refusedWith('forbidden'));
      assert.deepEqual(await ask(c, anyApi.consent.everyone), { status: 'forbidden' });
    }
    const e = await ask(owner, anyApi.consent.everyone);
    assert.deepEqual([JSON.stringify(e.asks), e.domains], [had, ['acme.com']]);
    assert.ok(e.people.some(p => p.name === 'Sam' && p.email === 'sam@outside.io'));
    assert.equal(e.people.some(p => p.name === 'Alfred'), false, 'an agent has no choices of its own');
    // Nobody else on the team is shown an email.
    for (const [fn, args] of [[anyApi.team.people, {}], [anyApi.board.start, {}], [anyApi.team.me, {}], [anyApi.team.devices, {}], [anyApi.team.getSettings, {}]])
      for (const c of [ada, meera]) assert.doesNotMatch(JSON.stringify(await ask(c, fn, args)), /@|outside\.io/);
    for (const x of [{ on: ['made-up'] }, { on: ['receipts'], off: ['receipts'] }, { off: ['receipts', 'receipts'] }]) await assert.rejects(owner.setTeamPermissions(x), refusedWith('bad-request'));
  });

  it('an admin may put in someone’s email; a member may not, and no answer anyone gave changes with it', async () => {
    const kim = await add('Kim', { unasked: true });
    await assert.rejects(meera.setEmail(pid(kim), 'kim@acme.com'), refusedWith('forbidden'));
    await assert.rejects(ada.setEmail('p_' + '0'.repeat(24), 'kim@acme.com'), refusedWith('no-person'));
    assert.deepEqual(await ada.setEmail(pid(kim), 'Kim@acme.com'), { ok: true, email: 'kim@acme.com', inside: true });
    assert.deepEqual([(await mine(kim)).needed, await on(kim)], ['summary', []], 'an admin’s word turns nothing on for Kim');
    await ada.setEmail(pid(kim), 'kim@outside.io');
    assert.deepEqual([(await mine(kim)).needed, await on(kim)], ['checklist', []]);
    await answer(kim, { not: ['tasks', 'owner-reads'], emailOk: true });
    await ada.setEmail(pid(kim), 'kim@acme.com');
    assert.deepEqual([await on(kim), (await mine(kim)).needed], [without('tasks', 'owner-reads'), null], 'they answered: it stays');
    const p = (await everyoneNow()).Kim;
    assert.deepEqual([p.email, p.no], ['kim@acme.com', ['owner-reads', 'tasks']]);
    assert.equal(p.email_ok, null, 'Kim never said this address is theirs');
    // And the other way: the team's own, given another email, keeps what they said OK to.
    await ada.setEmail(pid(meera), 'meera@elsewhere.io');
    assert.deepEqual(await on(meera), IDS);
    await ada.setEmail(pid(meera), 'meera@acme.com');
  });

  it('the owner hears one line per real change, in fixed words, and their laptop says it in its own', async () => {
    await takeBoardLines(owner);
    await no(sam, 'owner-reads', 'code-red');
    await no(sam, 'owner-reads'); // said again: nothing changed
    await yes(sam, 'answers'); // a yes to what was on: nothing they don't allow changed
    await yes(sam, 'owner-reads');
    await say(sam, 'change', { yes: ['code-red'] });
    const got = await boardLines(owner);
    assert.deepEqual(got.map(m => m.text), [
      'Sam doesn’t allow: the owner reading their conversations, tasks running by themselves',
      'Sam doesn’t allow: tasks running by themselves',
      'Sam now allows everything the team asks for',
    ]);
    for (const m of got) assert.deepEqual([m.kind, m.from, m.to, m.sig, boardWords(m, () => 'Sam')], ['note', pid(sam), pid(owner), '', 'Sam changed what they allow']);
    // The owner's own changes tell nobody, and nobody but the owner hears of anyone's.
    await no(owner, 'answers');
    await yes(owner, 'answers');
    for (const c of [owner, meera, ada]) assert.deepEqual(await texts(c), []);
  });

  it('a browser with the board open can look, and change nothing', async () => {
    const { url } = await owner.boardLink();
    const convex = new ConvexClient(team.url, { unsavedChangesWarning: false });
    try {
      const s = new BoardSession(convex, await newBrowserKey());
      await s.redeem(tokenFrom(new URL(url).hash), 'Test browser');
      await s.signIn();
      assert.equal((await s.read('consent:mine')).is_owner, true);
      const was = JSON.stringify(await rows('consents'));
      for (const [fn, args] of [
        ['consent:set', { how: 'change', terms: 0, no: ['answers'] }],
        ['consent:setTeam', { off: ['answers'] }],
        ['consent:setTeam', { domains: ['evil.io'] }],
        ['consent:setEmail', { id: pid(sam), email: 'sam@acme.com' }],
        ['messages:claimAnswer', { id: 'm_' + '0'.repeat(24), draft: true }],
      ])
        await assert.rejects(convex.mutation(fn, { pass: s.pass, ...args }), e => e.data?.code === 'read-only', fn);
      assert.equal(JSON.stringify(await rows('consents')), was);
      s.close();
    } finally {
      await convex.close();
    }
    for (const fn of ['consent:mine', 'consent:everyone']) assert.equal((await admin().query(fn, { pass: hex(32) })).status, 'no-pass');
    await assert.rejects(admin().mutation('consent:set', { pass: hex(32), how: 'change', terms: 0, no: ['answers'] }), e => e.data?.code === 'no-pass');
  });

  it('someone changing their mind over and over is slowed down after thirty in an hour', async () => {
    for (let i = 0; i < 30; i++) await (i % 2 ? yes : no)(ada, 'receipts');
    await assert.rejects(no(ada, 'receipts'), refusedWith('limit'));
    assert.deepEqual(await on(ada), IDS);
    await yes(meera, 'receipts'); // someone else isn't
  });
});

describe('someone who joined before anyone was asked', () => {
  let omar, zoya;
  before(() => newTeam(null));
  after(closeTeam);

  it('keeps what applied then, and isn’t asked while the owner hasn’t said the team’s ending', async () => {
    omar = await joinBefore('Omar');
    zoya = await joinBefore('Zoya', { email: 'zoya@acme.com' });
    for (const c of [omar, zoya]) assert.deepEqual(await stands(c), { needed: null, news: [], inside: false, state: 'before', on: TODAY });
    assert.deepEqual(TODAY, IDS, 'a laptop runs tasks by itself only once its own person turned it on for that; that the owner sees traces was said on each');
    // Everything they had works as it did.
    const t = await owner.send('Omar', 'fix the coupon test', { kind: 'task' });
    assert.equal((await takeTask(omar, t.id, 'claude', 'chat-1')).ok, true);
    const q = await owner.send('Omar', 'when is launch?', { kind: 'question' });
    assert.equal(await omar.claimAnswer(q.id), true);
    const m = await omar.send('Zoya', 'hello');
    assert.equal((await ask(owner, anyApi.board.history, { thread: m.thread ?? keyOf(omar, zoya) })).status, 'ok');
    const p = (await everyoneNow()).Omar;
    assert.deepEqual([p.answered, p.no, p.not_yet], [false, [], []]);
  });

  it('once the owner has: the team’s own people get the team’s list with one OK, anyone else the whole list, and until then nothing is lost', async () => {
    await owner.setTeamPermissions({ domains: ['acme.com'] });
    // Her email is the team's, and still nothing new is on before her OK.
    assert.deepEqual(await stands(zoya), { needed: 'summary', news: [], inside: true, state: 'before', on: TODAY });
    assert.deepEqual(await stands(omar), { needed: 'checklist', news: [], inside: false, state: 'before', on: TODAY });
    await assert.rejects(say(omar, 'summary', { terms: (await mine(omar)).terms }), refusedWith('checklist'));
    // Changing one thing isn't going through the list: they're still asked.
    await no(omar, 'receipts');
    assert.deepEqual(await stands(omar), { needed: 'checklist', news: [], inside: false, state: 'before', on: TODAY.filter(id => id !== 'receipts') });
    await answer(omar, { not: ['receipts', 'code-red'] });
    assert.deepEqual(await stands(omar), { needed: null, news: [], inside: false, state: 'agreed', on: without('receipts', 'code-red') });
  });

  it('someone the board has no record of at all is the same', async () => {
    const lost = await joinBefore('Isha');
    const row = (await rows('consents')).find(r => r.pid === pid(lost));
    // Taken out the way the project's owner would, in Convex's dashboard.
    await admin().mutation(makeFunctionReference('_system/frontend/deleteDocuments'), { toDelete: [{ tableName: 'consents', id: row._id }] });
    assert.equal((await rows('consents')).some(r => r.pid === pid(lost)), false);
    assert.deepEqual(await stands(lost), { needed: 'checklist', news: [], inside: false, state: 'before', on: TODAY });
    await answer(lost, { not: ['answers'] });
    assert.deepEqual(await on(lost), without('answers'));
  });
});

describe('the owner’s day of traces', () => {
  before(() => newTeam(['acme.com']));
  after(closeTeam);

  it('the owner’s day leaves out the runs of anyone who said no to that, and says nothing of them', async () => {
    const [kabir, sam] = [await team.add('Kabir'), await team.add('Sam', { email: 'sam@outside.io' })];
    const work = (c, mid, more) =>
      c.call('mutation', anyApi.traces.record, {
        mid,
        record: JSON.stringify({ run: randomBytes(8).toString('hex'), part: 0, age: 1000, work: 'answer', ms: 900, end: 'ok', why: null, model: 'haiku', tokensIn: 5, tokensOut: 5, steps: [[1, 0, 'think', 0, 0, 700, 'ok']], lost: 0, ...more }),
      });
    const from = Date.now() - 60_000;
    const toSam = await kabir.send(sam.identity.pid, 'Is it live?', { kind: 'question' });
    const toKabir = await sam.send(kabir.identity.pid, 'Is yours?', { kind: 'question' });
    await work(sam, toSam.id, { end: 'error', why: 'no-login' });
    await work(kabir, toKabir.id, {});
    const day = () => owner.traceDay(from, Date.now() + 1000);
    assert.deepEqual([(await day()).answered, (await day()).failed], [1, 1]);
    const say = async (c, yes, no) => c.setPermissions({ how: 'change', terms: (await c.permissions()).terms, yes, no });
    await say(sam, [], ['owner-traces']);
    const without = await day();
    assert.deepEqual([without.answered, without.failed, without.failures], [1, 0, []]);
    assert.ok(!JSON.stringify(without).includes(sam.identity.pid) && !JSON.stringify(without).includes(sam.identity.did));
    // The owner asks Sam something: they see that conversation, but not that Sam's agent left the question on a card.
    const asked = await owner.send(sam.identity.pid, 'And yours?', { kind: 'question' });
    await work(sam, asked.id, { work: 'card', ms: 0, steps: [] });
    const seen = await owner.trace(asked.id);
    assert.deepEqual([seen.messages.length, seen.runs.length], [1, 0]);
    // Deleting what the owner may delete leaves Sam's alone, and says nothing of it.
    assert.equal((await owner.forgetTrace(toSam.id)).deleted, 0);
    // A conversation the owner may not read has nothing in it for the day either, whoever did the work.
    await say(sam, ['owner-traces'], ['owner-reads']);
    assert.deepEqual([(await day()).answered, (await day()).failed], [0, 0]);
    await say(sam, ['owner-reads'], []);
    assert.deepEqual([(await day()).answered, (await day()).failed], [1, 1]);
  });
});
