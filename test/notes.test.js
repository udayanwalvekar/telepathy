// Agent notes' small gaps, closed (Udayan, 22 Dec 2026: "Build everything that AgentNotes has into this, as is"):
//   - read receipts: Read, Reply or Ask Claude on a card tells the board, and the chat that sent the note hears it
//     ("Kabir read your note") within 2 s; looking at the board marks nothing as seen
//   - Later comes back early when the same person sends a newer note, and a quiet line says when it's back
//   - a note that looks like it has a key in it is refused before it's kept
//   - the owner reads anyone's conversation from Claude (the command); nobody else can
//   - names are matched forgivingly, and never guessed
//   - the skill says a note goes right away, with no preview
import './no-keychain.js';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { anyApi } from 'convex/server';
// Namespace imports: run against older code, a missing piece fails its own test rather than the whole file.
import * as core from '../plugin/hooks/core.js';
import { Client } from '../src/client.js';
import { Inbox } from '../src/inbox.js';
import * as line from '../src/line.js';
import * as join from '../src/setup/join.js';
import { admin, freshTeam, waitFor } from './convex-helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const made = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'telepathy-test-'));
  made.push(d);
  return d;
};
const closers = [];
after(() => {
  closers.splice(0).forEach(c => c());
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** One open chat on a laptop's helper, as the add-on sees it: `pid` is its Claude Code process. */
function chat(home, session, pid) {
  const input = new PassThrough();
  const output = new PassThrough();
  const events = [];
  let buf = '';
  output.on('data', d => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      events.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  line.runLine({ home, session, pid, input, output, onExit: () => {}, signals: false });
  let req = 0;
  closers.push(() => input.end());
  return {
    events,
    view: () => events.filter(e => e.type === 'view').at(-1)?.notes ?? [],
    putOff: () => events.filter(e => e.type === 'view').at(-1)?.put_off ?? [],
    state: () => events.filter(e => e.type === 'line').at(-1)?.state,
    receipts: () => events.filter(e => e.type === 'receipt'),
    async ask(cmd) {
      const r = ++req;
      input.write(JSON.stringify({ ...cmd, req: r }) + '\n');
      await waitFor(() => events.some(e => e.type === 'result' && e.req === r));
      return events.find(e => e.type === 'result' && e.req === r);
    },
  };
}

/** Runs the command as a person (or their agent) on a laptop, and reads its JSON. */
function cli(home, args) {
  const r = spawnSync(process.execPath, ['--no-warnings', path.join(ROOT, 'src', 'cli.js'), ...args, '--json'], {
    env: { ...process.env, TELEPATHY_HOME: home },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const last = r.stdout.trim().split('\n').at(-1);
  return { code: r.status, json: last ? JSON.parse(last) : null, stderr: r.stderr };
}

describe('names are forgiving, and never guessed', () => {
  const people = [
    { id: 'p_1', name: 'Udayan Walvekar' },
    { id: 'p_2', name: 'Madhav Rao' },
    { id: 'p_3', name: 'Kabir Shah' },
    { id: 'p_4', name: 'Kabir Mehta' },
    { id: 'p_5', name: 'José Álvarez' },
    { id: 'p_6', name: 'Meera Iyer' },
    { id: 'p_7', name: 'Madhuri Sen' },
  ];
  const c = new Client(tmp());
  c.identity = { pid: 'p_1' };
  c._people = { people };
  const who = async typed => (await c.findPerson(typed)).name;

  it('a first name or full name in any case, accents off, "@" or "’s" around it, "ji" after it', async () => {
    assert.equal(await who('MADHAV'), 'Madhav Rao');
    assert.equal(await who('madhav rao'), 'Madhav Rao');
    assert.equal(await who('Madhavji'), 'Madhav Rao');
    assert.equal(await who('madhav ji'), 'Madhav Rao');
    assert.equal(await who('jose'), 'José Álvarez');
    assert.equal(await who('@meera'), 'Meera Iyer');
    assert.equal(await who('Meera’s'), 'Meera Iyer');
    assert.equal(await who('kabir shah'), 'Kabir Shah');
    assert.equal(await who('p_6'), 'Meera Iyer');
  });

  it('the start of a first name, five letters or more, when only one name starts that way', async () => {
    assert.equal(await who('madha'), 'Madhav Rao');
    assert.equal(await who('madhu'), 'Madhuri Sen');
    await assert.rejects(c.findPerson('madh'), e => e.code === 'no-person' && /Nobody on the team matches "madh"/.test(e.message));
  });

  it('two people match: it asks which, naming them; nobody matches: it says who is on the team', async () => {
    await assert.rejects(c.findPerson('kabir'), e => e.code === 'no-person' && /More than one person matches "kabir": Kabir Shah, Kabir Mehta/.test(e.message));
    await assert.rejects(c.findPerson('Vikram'), e => /Nobody on the team matches "Vikram"\. On the team: Udayan Walvekar, Madhav Rao/.test(e.message));
  });

  it('teammates first, then you: "me", or your own name when it’s nobody else’s', async () => {
    assert.equal(await who('me'), 'Udayan Walvekar');
    assert.equal(await who('udayan'), 'Udayan Walvekar');
  });
});

describe('a note that looks like it has a key in it is refused at send', () => {
  let team, owner, kabir;
  before(async () => {
    team = await freshTeam();
    owner = team.owner;
    kabir = await team.add('Kabir');
  });
  after(() => team.cleanup([owner, kabir]));

  // Made-up keys, put together here so no file in the repo holds one whole.
  const fakes = {
    'Anthropic key': 'sk-' + 'ant-api03-' + 'Q'.repeat(40),
    'AWS key': 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP',
    'GitHub token': 'gh' + 'p_' + 'a1B2'.repeat(10),
    JWT: 'ey' + 'JhbGciOiJIUzI1NiJ9.' + 'ey' + 'JzdWIiOiIxMjM0NTY3ODkwIn0.' + 'abcdefghijklmnop',
    'private key': '-----BEGIN ' + 'PRIVATE KEY-----\nMIIEvQ\n-----END ' + 'PRIVATE KEY-----',
    'Telepathy invite': 'tp' + '_' + '0123456789abcdef'.repeat(2),
    'secret value': 'pass' + 'word: hunter22',
  };

  it('each kind is refused with what it looked like, and nothing is kept', async () => {
    for (const [kind, key] of Object.entries(fakes))
      await assert.rejects(
        owner.send('Kabir', `Here you go: ${key} (for the staging deploy)`),
        e => e.code === 'secret' && e.message.includes(`(${kind})`) && /Share keys and passwords another way/.test(e.message),
        kind,
      );
    const { messages } = await kabir.call('query', anyApi.messages.pending);
    assert.equal(messages.length, 0, 'none of them reached the board');
  });

  it('ordinary words about passwords and tokens go through, and so does an answer with its secrets already taken out', async () => {
    for (const text of ['My password: changed it this morning', 'The token expired yesterday, can you renew it?', 'Key changes: [removed: AWS key] and api_key = [removed: secret value]'])
      assert.ok((await owner.send('Kabir', text)).id, text);
  });
});

describe('read receipts: the chat that sent a note hears when it’s dealt with in Claude', () => {
  let team, owner, kabir, meera, sender, other, k;
  before(async () => {
    team = await freshTeam();
    owner = team.owner;
    kabir = await team.add('Kabir');
    meera = await team.add('Meera');
    // Udayan has two chats open; the note goes from the first. Kabir has one.
    sender = chat(owner.dir, 'chat-u1', process.ppid);
    other = chat(owner.dir, 'chat-u2', process.pid);
    k = chat(kabir.dir, 'chat-k1', process.pid);
    await waitFor(() => sender.state() === 'live' && other.state() === 'live' && k.state() === 'live');
  });
  after(() => team.cleanup([owner, kabir, meera]));

  const send = async text => {
    const m = await owner.send('Kabir', text, { chat: process.ppid });
    await waitFor(() => k.view().some(n => n.id === m.id));
    return m;
  };

  it('Read on Kabir’s card: "Kabir read your note" in the chat that sent it within 2 s, and in no other chat', async () => {
    const m = await send('The cut is up');
    const t0 = Date.now();
    assert.equal((await k.ask({ op: 'take', id: m.id, how: 'read' })).ok, true);
    await waitFor(() => sender.receipts().some(r => r.id === m.id), 2000);
    const ms = Date.now() - t0;
    const r = sender.receipts().find(x => x.id === m.id);
    assert.deepEqual([r.how, r.to_name, core.receiptWords(r)], ['read', 'Kabir', 'Kabir read your note']);
    assert.ok(ms < 2000, `took ${ms} ms`);
    await sleep(500);
    assert.equal(other.receipts().length, 0, 'the other chat isn’t told');
    // Done after Read tells nobody twice.
    assert.equal((await k.ask({ op: 'done', id: m.id, how: 'read' })).ok, true);
    await sleep(500);
    assert.equal(sender.receipts().filter(x => x.id === m.id).length, 1);
  });

  it('Reply says "replied", Ask Claude says "handed to Claude"; Later and a reply box left open say nothing', async () => {
    const replied = await send('Is staging up?');
    assert.equal((await k.ask({ op: 'take', id: replied.id, how: 'reply' })).ok, true);
    await sleep(400);
    assert.equal(sender.receipts().some(r => r.id === replied.id), false, 'opening the reply box isn’t reading it');
    assert.equal((await k.ask({ op: 'reply', id: replied.id, text: 'Yes, since 10.' })).ok, true);
    await waitFor(() => sender.receipts().some(r => r.id === replied.id), 2000);

    const asked = await send('Have a look at the pricing copy');
    assert.equal((await k.ask({ op: 'take', id: asked.id, how: 'ask' })).ok, true);
    assert.equal((await k.ask({ op: 'done', id: asked.id, how: 'ask' })).ok, true);
    await waitFor(() => sender.receipts().some(r => r.id === asked.id), 2000);

    const later = await send('No rush on this one');
    assert.equal((await k.ask({ op: 'later', id: later.id })).ok, true);
    await sleep(800);
    assert.equal(sender.receipts().some(r => r.id === later.id), false);

    const by = id => sender.receipts().find(r => r.id === id);
    assert.deepEqual([core.receiptWords(by(replied.id)), core.receiptWords(by(asked.id))], ['Kabir replied to your note', 'Kabir handed your note to Claude']);
  });

  it('the board keeps how and when, and counts only what was dealt with in Claude as seen; looking marks nothing', async () => {
    const thread = [owner.identity.pid, kabir.identity.pid].sort().join('|');
    const { messages } = await owner.history(thread);
    const toKabir = messages.filter(m => m.to === kabir.identity.pid);
    assert.deepEqual(
      toKabir.map(m => m.seen_how),
      ['read', 'replied', 'claude', null],
    );
    const unseen = async () => (await kabir.threads()).threads.find(t => t.key === thread).unseen;
    assert.equal(await unseen(), 1, 'the one put off is still new');
    // A board page from before 0.1.3 still asks to mark the conversation seen: nothing changes.
    await kabir.call('mutation', anyApi.board.markSeen, { thread, upTo: 99 });
    assert.equal(await unseen(), 1);
    // The owner reading someone else's conversation marks nothing either.
    await kabir.send('Meera', 'Lunch at 1?');
    const km = [kabir.identity.pid, meera.identity.pid].sort().join('|');
    await owner.history(km);
    assert.equal((await meera.threads()).threads.find(t => t.key === km).unseen, 1);
  });

  it('only the person a note is to can mark it, and a note whose proof didn’t check out tells nobody', async () => {
    const m = await kabir.send('Meera', 'Standup moved to 11');
    await assert.rejects(owner.markSeen(m.id, 'read'), e => e.code === 'not-found');
    assert.equal(line.receiptFor({ id: m.id, kind: 'note', verified: false }, 'read'), null);
    // An answer card tells the asker only when the person sends words: Reply, or Send on a draft. Done and Don't send don't.
    assert.equal(line.receiptFor({ id: 'a_x', kind: 'answered', question_id: 'm_q', verified: true }, 'read'), null);
    assert.equal(line.receiptFor({ id: 'a_y', kind: 'draft', question_id: 'm_r', verified: true }, 'read'), null);
    assert.deepEqual(line.receiptFor({ id: 'a_x', kind: 'answered', question_id: 'm_q', verified: true }, 'replied'), { id: 'm_q', how: 'replied' });
  });
});

describe('from the command too: a reply counts as dealt with, and a send says who it really went to', () => {
  let team, owner, kabir, pranavi;
  before(async () => {
    team = await freshTeam();
    owner = team.owner;
    kabir = await team.add('Kabir');
    pranavi = await team.add('Pranavi Sen');
  });
  after(() => team.cleanup([owner, kabir, pranavi]));

  it('"telepathy reply" (Codex, a reply typed in Claude, an older add-on) tells the sender "replied"', async () => {
    const m = await kabir.send('Udayan', 'Can I merge the pricing branch?');
    const r = cli(owner.dir, ['reply', 'Kabir', 'Yes, go ahead']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual([r.json.reply_to, r.json.to_name], [m.id, 'Kabir']);
    const thread = [owner.identity.pid, kabir.identity.pid].sort().join('|');
    assert.equal((await kabir.history(thread)).messages.find(x => x.id === m.id).seen_how, 'replied');
  });

  it('"tell Pranav ..." when only Pranavi is on the team: it goes, and the answer names Pranavi Sen', async () => {
    const r = cli(owner.dir, ['send', 'Pranav', 'The deck is ready']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual([r.json.to, r.json.to_name], [pranavi.identity.pid, 'Pranavi Sen']);
    const words = spawnSync(process.execPath, ['--no-warnings', path.join(ROOT, 'src', 'cli.js'), 'ask', 'Pranav', 'Is the deck ready?'], {
      env: { ...process.env, TELEPATHY_HOME: owner.dir },
      encoding: 'utf8',
    }).stdout.trim();
    assert.equal(words, 'Sent to Pranavi Sen (question).');
  });
});

describe('after the upgrade: what the old board counted as seen keeps counting, and nothing drifts', () => {
  let team, owner, kabir;
  before(async () => {
    team = await freshTeam();
    owner = team.owner;
    kabir = await team.add('Kabir');
  });
  after(() => team.cleanup([owner, kabir]));

  it('two notes opened on the old board, one dealt with in Claude since: one is still new, and no one is told twice', async () => {
    const sent = [];
    for (const t of ['one', 'two', 'three']) sent.push(await owner.send('Kabir', `Note ${t}`));
    const thread = [owner.identity.pid, kabir.identity.pid].sort().join('|');
    const side = owner.identity.pid < kabir.identity.pid ? 'b' : 'a';
    // The board before: Kabir opened the conversation with two notes in it. Then, after the upgrade, Note two was dealt
    // with in Claude, which counted it again.
    await admin().mutation(anyApi.devtools.oldSeen, { thread, [side]: 2 });
    await kabir.markSeen(sent[1].id, 'read');
    const unseen = async () => (await kabir.threads()).threads.find(t => t.key === thread).unseen;
    assert.equal(await unseen(), 0, 'before the backfill the count has drifted');
    await admin().mutation(anyApi.crons.sweep, {});
    assert.equal(await unseen(), 1, 'Note three is still new');
    const { messages } = await owner.history(thread);
    const one = messages.find(m => m.id === sent[0].id);
    assert.ok(one.seen_at, 'Note one counts as seen');
    assert.equal(one.seen_how, null, 'but nobody says it was read in Claude');
    // Dealing with Note one in Claude now changes nothing and tells no one: it was already seen.
    assert.equal((await kabir.markSeen(sent[0].id, 'read')).first, false);
    assert.equal(await unseen(), 1);
  });
});

describe('Later comes back early, and a quiet line says when it’s back', () => {
  const at = Date.UTC(2026, 11, 22, 8, 30);
  const note = (id, from, sentAt) => ({ id, from, from_name: from === 'p_k' ? 'Kabir Shah' : 'Meera Iyer', kind: 'note', text: 'x', reply_to: null, sent_at: sentAt, verified: true });

  it('a newer note from the same person brings a note put off back at once; one from someone else doesn’t', () => {
    let now = at;
    const box = new Inbox(tmp(), { session: 'chat-1', now: () => now });
    box.add(note('m_a', 'p_k', at));
    assert.equal(box.later('m_a', at + 3600_000), true);
    assert.deepEqual(box.view().map(n => n.id), []);
    assert.deepEqual(box.putOff().map(p => [p.id, p.until]), [['m_a', at + 3600_000]]);
    now = at + 60_000;
    box.add(note('m_b', 'p_m', at + 60_000));
    assert.deepEqual(box.view().map(n => n.id), ['m_b'], 'Meera’s note doesn’t bring Kabir’s back');
    box.add(note('m_c', 'p_k', at + 120_000));
    assert.deepEqual(box.view().map(n => n.id), ['m_a', 'm_b', 'm_c'], 'Kabir’s newer note brings his back');
    assert.deepEqual(box.putOff(), []);
  });

  it('the line by the prompt says whose and when, and goes once nothing is put off', () => {
    const now = at;
    assert.equal(core.laterLine([{ from_name: 'Kabir Shah', until: now + 42 * 60_000 }], now), '◷ Kabir’s note is back in 42 min, sooner if they send another');
    assert.equal(core.laterLine([{ from_name: 'Kabir Shah', until: now + 90 * 60_000 }, { from_name: 'Meera Iyer', until: now + 30 * 60_000 }], now), '◷ 2 notes put off: the first is back in 30 min');
    assert.equal(core.laterLine([], now), null);
  });

  it('each chat is told what’s put off, so its add-on can say so', async () => {
    const home = tmp();
    const box = new Inbox(path.join(home, 'inbox'), { session: 'x' });
    box.add(note('m_d', 'p_k', Date.now()));
    box.later('m_d');
    const fake = { joined: true, me: 'Udayan', connect: () => () => {}, people: async () => ({ people: [{ id: 'p_k', name: 'Kabir Shah' }] }) };
    const input = new PassThrough();
    const output = new PassThrough();
    const events = [];
    output.on('data', d => String(d).split('\n').filter(Boolean).forEach(l => events.push(JSON.parse(l))));
    line.runLine({ home, session: 'chat-x', input, output, onExit: () => {}, signals: false, backend: fake });
    closers.push(() => input.end());
    await waitFor(() => events.some(e => e.type === 'view' && e.put_off?.length === 1));
    assert.equal(events.filter(e => e.type === 'view').at(-1).put_off[0].from_name, 'Kabir Shah');
  });
});

describe('the owner reads anyone’s conversation from Claude; nobody else can', () => {
  let team, owner, kabir, meera, dev;
  before(async () => {
    team = await freshTeam();
    owner = team.owner;
    kabir = await team.add('Kabir');
    meera = await team.add('Meera');
    dev = await team.add('Dev');
    await kabir.send('Meera', 'The pricing page is ready for you');
    await meera.send('Kabir', 'Thanks, looking now');
  });
  after(() => team.cleanup([owner, kabir, meera, dev]));

  it('"what did Kabir send Meera?": the owner gets who sent what, and when', () => {
    const r = cli(owner.dir, ['read', 'Kabir', '--with', 'Meera']);
    assert.equal(r.code, 0, r.stderr + JSON.stringify(r.json));
    assert.deepEqual(r.json.between.map(p => p.name), ['Kabir', 'Meera']);
    assert.deepEqual(
      r.json.messages.map(m => [m.from_name, m.to_name, m.kind]),
      [
        ['Kabir', 'Meera', 'note'],
        ['Meera', 'Kabir', 'note'],
      ],
    );
    assert.equal('text' in r.json.messages[0], false, 'no words without --text');
  });

  it('the owner’s laptop checks each message’s own proof in someone else’s conversation too', async () => {
    const { messages } = await owner.history([kabir.identity.pid, meera.identity.pid].sort().join('|'));
    for (const m of messages) assert.equal((await owner.verify(m, { incoming: false, anyone: true })).ok, true);
  });

  it('the whole team’s conversations, for the owner', () => {
    const r = cli(owner.dir, ['inbox', '--everyone']);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.json.conversations.some(t => t.names.includes('Kabir') && t.names.includes('Meera')), JSON.stringify(r.json));
  });

  it('anyone else is refused, in plain words', () => {
    for (const args of [['read', 'Kabir', '--with', 'Meera'], ['inbox', '--everyone']]) {
      const r = cli(dev.dir, args);
      assert.equal(r.code, 1);
      assert.equal(r.json.code, 'forbidden');
      assert.match(r.json.message, /Only the team’s owner can read conversations they aren’t in/);
    }
  });

  it('everyone who joins is told the owner can read every note; the owner is told so too', async () => {
    assert.equal(await join.ownerReadsAll(kabir, (await kabir.me()).person), 'Udayan, the team’s owner, can read every note on the board, yours included.');
    assert.equal(await join.ownerReadsAll(owner, (await owner.me()).person), 'As the team’s owner, you can read every note on the board.');
  });
});

describe('the skill', () => {
  it('says a note goes right away, with no preview, then one line saying who it went to and what it said', () => {
    const skill = fs.readFileSync(path.join(ROOT, 'plugin', 'skills', 'telepathy', 'SKILL.md'), 'utf8');
    assert.match(skill, /send it right away: their asking is the yes\. Don[’']t show them the words first or ask them to confirm\./);
    assert.match(skill, /Then say in one line who it went to and\s+what it said/);
  });
});
