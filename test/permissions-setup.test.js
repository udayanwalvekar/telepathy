// What people let the team do, from setup and join to `telepathy permissions`: the real `telepathy` program, run the way
// an agent runs it (--json) and in a real terminal (a hidden tmux, 80 columns), as throwaway people on a brand-new local
// Convex server. And a laptop of today joining a production board from before people were asked: nothing is.
// Screens are saved when TELEPATHY_CAPTURE_DIR is set.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IDS } from '../convex/permissions.js';
import { rules, yes } from '../src/auto.js';
import { Client } from '../src/client.js';
import { detectEmail } from '../src/setup/common.js';
import { parsePeople } from '../src/setup/owner.js';
import { allowedWords, heard, parseTeam as parse } from '../src/setup/permissions.js';
import { TRACE_NOTICE } from '../src/trace.js';
import { backendBinary, freshBackend } from './fresh-backend.js';
import { CLI, ROOT, person } from './sandbox.js';

const noBackend = !backendBinary() && 'no Convex backend binary cached';
const TEAM_SOURCE = '@udayanwalvekar/telepathy@9.9.9';
const parseTeam = (text, who) => parse(parsePeople(text), who);

describe('who’s on it, with emails', () => {
  it('reads a name with an email in any of the ways people type it, and the owner’s own', () => {
    assert.deepEqual(parseTeam('you <me@acme.com>, Meera <meera@acme.com>, Sam sam@outside.io, Kabir'), {
      people: ['Meera', 'Sam', 'Kabir'],
      emails: { Meera: 'meera@acme.com', Sam: 'sam@outside.io' },
      email: 'me@acme.com',
      bad: [],
    });
    assert.deepEqual(parseTeam('Sam (sam@Outside.io)\nmeera.shah@acme.com').emails, { Sam: 'sam@outside.io', 'Meera Shah': 'meera.shah@acme.com' });
    // The owner by the email they were offered, or by their own name with one: never invited to their own board.
    assert.deepEqual([parseTeam('me@acme.com, Kabir', { suggested: 'me@acme.com' }).email, parseTeam('Udayan <u@acme.com>', { me: 'udayan' }).email], ['me@acme.com', 'u@acme.com']);
    assert.deepEqual(parseTeam('you, Kabir'), { people: ['Kabir'], emails: {}, email: null, bad: [] });
  });

  it('names alone work as they always did', () => {
    for (const [text, names] of [
      ['Kabir, Vikram and Meera', ['Kabir', 'Vikram', 'Meera']],
      ['Kabir;  Vikram Shah\nGita (design)', ['Kabir', 'Vikram Shah', 'Gita (design)']],
      ['none', []],
      ['', []],
    ])
      assert.deepEqual(parseTeam(text), { people: names, emails: {}, email: null, bad: [] }, text);
  });

  it('names an email that isn’t one, and two people run together', () => {
    assert.deepEqual(parseTeam('Meera <meera@acme>, Sam <>, Kabir').bad, ['“meera@acme” isn’t an email address', '“Sam <>” isn’t an email address']);
    assert.match(parseTeam('a@acme.com b@acme.com').bad[0], /has two emails: put a comma/);
    // A lookalike letter never passes for the team's ending.
    assert.equal(parseTeam('Meera <meera@аcme.com>').bad.length, 1);
  });

  it('suggests a work email before a public one, and never GitHub’s stand-in', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-email-'));
    const was = process.env.HOME;
    const git = e => fs.writeFileSync(path.join(home, '.gitconfig'), `[user]\n\temail = ${e}\n`);
    const claude = e => fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: e } }));
    try {
      process.env.HOME = home;
      assert.equal(detectEmail(), null);
      git('me@gmail.com');
      assert.equal(detectEmail(), 'me@gmail.com');
      claude('Me@Acme.com');
      assert.equal(detectEmail(), 'me@acme.com');
      git('123+me@users.noreply.github.com');
      claude('me@gmail.com');
      assert.equal(detectEmail(), 'me@gmail.com');
    } finally {
      process.env.HOME = was;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('what was said, so far', () => {
  it('keeps earlier answers, takes the newest, and counts one named both ways as not answered', () => {
    const one = heard({ terms: 3 }, { yes: 'answers, tasks' });
    assert.deepEqual(one, { terms: 3, answers: { answers: true, tasks: true } });
    assert.deepEqual(heard(one, { no: 'tasks', emailOk: true }), { terms: 3, answers: { answers: true, tasks: false }, email: true });
    assert.deepEqual(heard(one, { yes: 'tasks', no: 'tasks receipts' }).answers, { answers: true, receipts: false });
    assert.deepEqual(heard({}, { ok: true, notMine: true }), { ok: true, email: false });
  });

  it('says what someone allows in the board’s own words', () => {
    const p = no => ({ owner: 'Udayan', team: 'Acme', items: IDS.map(id => ({ id, on: !no.includes(id), team: true, no: no.includes(id) })) });
    assert.equal(allowedWords(p([])), 'You allow everything the team asks for. Udayan can see this. To change it: telepathy permissions, or ask your agent.');
    assert.match(allowedWords(p(['owner-reads', 'code-red'])), /except the owner reading your conversations and tasks running by themselves\. Udayan can see this/);
    // The line about traces is said in many places, to people who said no too: it has to be true for both.
    assert.match(TRACE_NOTICE, /can see it, and so can your team’s owner, unless you said no to that\./);
    assert.match(allowedWords(p(IDS)), /You allow none of what the team asks for\. You still send and get notes\./);
  });
});

const hasTmux = spawnSync('tmux', ['-V']).status === 0;
const COLS = 80;

describe('a team that asks people', { skip: noBackend }, () => {
  let backend, owner;
  const people = [];
  const clients = [];
  const line = {};
  const from = ['--source', ROOT];
  const newPerson = name => (people.push(person(name)), people.at(-1));
  const join = (p, ...args) => p.run(['join', ...args, '--json', ...from]);
  const everyone = async () => (await owner.run(['permissions', 'everyone', '--json'])).json;
  const locksOf = p => JSON.parse(fs.readFileSync(path.join(p.tp, 'locks.json'), 'utf8'));
  const setup = (...args) => owner.run(['setup', '--json', ...from, '--team-source', TEAM_SOURCE, '--no-board', ...args]);

  before(async () => {
    backend = await freshBackend();
    owner = newPerson('udayan');
    fs.writeFileSync(path.join(owner.home, '.gitconfig'), '[user]\n\temail = udayan@gmail.com\n');
    fs.writeFileSync(path.join(owner.home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'udayan@acme.com', accountUuid: 'not-this' } }));
  });
  after(async () => {
    tmux('kill-server');
    for (const c of clients) await c.close().catch(() => {});
    for (const p of people) p.cleanup();
    await backend?.stop();
  });

  it('“who’s on it” offers the owner’s likely work email, uses it for nothing by itself, and names a bad one', async () => {
    let r = await setup('--convex-url', backend.url, '--convex-admin-key', backend.adminKey, '--name', 'Udayan', '--team', 'Acme', '--use', 'software');
    assert.equal(r.json?.question?.id, 'people', r.stdout + r.stderr);
    assert.equal(r.json.question.suggestion, 'you <udayan@acme.com>');
    assert.match(r.json.then, /suggests udayan@acme\.com for them: offer it, and pass it only if they say it’s theirs/);
    assert.ok(!fs.readFileSync(path.join(owner.tp, 'setup.json'), 'utf8').includes('acme.com'), 'not kept without their word');
    r = await setup('--people', 'you <udayan@acme.com>, Meera <meera@acme>');
    assert.equal(r.json?.question?.id, 'people');
    assert.match(r.json.question.problem, /“meera@acme” isn’t an email address/);
  });

  it('four questions, no fifth: the owner’s ending is the team’s, and each line carries its person’s email', async () => {
    const team = 'you <udayan@acme.com>, Meera <meera@acme.com>, Riya <riya@acme.com>, Tara <tara@acme.com>, Sam sam@outside.io, Kabir, Vik <vik@outside.io>';
    const r = await setup('--people', team, '--answers', 'send');
    assert.equal(r.json?.status, 'done', r.stdout + r.stderr);
    for (const i of r.json.invites) line[i.name] = i.line;
    assert.deepEqual(r.json.invites.map(i => [i.name, i.email]), [['Meera', 'meera@acme.com'], ['Riya', 'riya@acme.com'], ['Tara', 'tara@acme.com'], ['Sam', 'sam@outside.io'], ['Kabir', undefined], ['Vik', 'vik@outside.io']]);
    assert.ok(r.json.tell_person.some(t => /People with an email at acme\.com see what the team asks for and say OK\. Anyone else goes through it line by line/.test(t)), JSON.stringify(r.json.tell_person));
    const all = await everyone();
    assert.deepEqual(all.domains, ['acme.com']);
    assert.equal(all.people[0].email, 'udayan@acme.com');
    assert.equal((await owner.run(['permissions', '--json'])).json.needed, null, 'the owner isn’t asked again');
  });

  it('someone with the team’s own email: every line, one OK, and then their two questions', async () => {
    const meera = newPerson('meera');
    // An OK to something nobody has shown them isn't one.
    let r = await join(meera, line.Meera, '--agree', '--answers', 'send');
    assert.equal(r.json?.status, 'needs-answer', r.stdout + r.stderr);
    const q = r.json.question;
    assert.deepEqual([q.id, q.flag, q.email, q.team, q.many], ['permissions', '--agree', 'meera@acme.com', 'Acme', undefined]);
    assert.match(q.problem, /Show them the list first/);
    assert.deepEqual(q.items.map(i => i.id), IDS);
    for (const i of q.items) assert.ok(i.label && i.detail && i.ticked === true, JSON.stringify(i));
    assert.equal(q.items[0].label, 'Udayan can read your conversations with teammates');
    assert.match(r.json.then, /Show the person every line.*Don’t answer for them/);
    r = await join(meera, '--agree');
    assert.equal(r.json?.question?.id, 'folders', r.stdout + r.stderr);
    // Kept for the next run, which has another question to answer and never asks this one again.
    assert.equal(JSON.parse(fs.readFileSync(path.join(meera.tp, 'join.json'), 'utf8')).given.permissions.ok, true);
    r = await join(meera);
    assert.equal(r.json?.question?.id, 'folders', r.stdout + r.stderr);
    r = await join(meera, '--no-folders');
    assert.equal(r.json?.status, 'done', r.stdout + r.stderr);
    assert.equal(r.json.answers, 'send', 'the answer given on the first run was kept');
    assert.deepEqual(r.json.permissions, { allow: IDS, dont_allow: [] });
    assert.ok(r.json.tell_person.some(t => t === 'You allow everything the team asks for. Udayan can see this. To change it: telepathy permissions, or ask your agent.'), JSON.stringify(r.json.tell_person));
    assert.ok(!r.json.tell_person.some(t => /can read every note on the board/.test(t)), 'said once, in the list');
  });

  it('“that isn’t my email” means the list, and one OK isn’t enough any more', async () => {
    const riya = newPerson('riya');
    await join(riya, line.Riya);
    let r = await join(riya, '--not-my-email');
    assert.equal(r.json?.question?.many, true, r.stdout + r.stderr);
    r = await join(riya, '--agree');
    assert.equal(r.json?.status, 'needs-answer');
    r = await join(riya, '--allow', IDS.join(), '--dont-allow', '', '--no-folders', '--answers', 'send');
    assert.equal(r.json?.status, 'done', r.stdout + r.stderr);
    const row = (await everyone()).people.find(p => p.name === 'Riya');
    assert.deepEqual([row.inside, row.email_ok, row.answered, row.no], [false, false, true, []]);
  });

  let sam;
  it('anyone else goes through the list: no shortcut, every line named, and a no to “answers by itself” answers that question too', async () => {
    sam = newPerson('sam');
    let r = await join(sam, line.Sam, '--answers', 'send', '--no-folders');
    assert.deepEqual([r.json?.question?.id, r.json?.question?.many, r.json?.question?.flag], ['permissions', true, '--allow'], r.stdout + r.stderr);
    assert.match(r.json.then, /never tick for them/);
    r = await join(sam, '--agree');
    assert.match(r.json?.question?.problem, /One OK is only for people with the team’s own email/);
    r = await join(sam, '--allow', 'tasks,receipts,lunch');
    assert.match(r.json.question.problem, /Not on the list: lunch/);
    assert.match(r.json.question.problem, /Missing: owner-reads, answers, code-red, owner-traces/);
    assert.match(r.json.question.problem, /sam@outside\.io is their email: --email-ok or --not-my-email/);
    assert.ok(!fs.existsSync(path.join(sam.tp, 'locks.json')), 'nothing was settled meanwhile');
    // Nothing on the board counts as a yes from Sam yet.
    assert.equal((await everyone()).people.find(p => p.name === 'Sam').answered, false);
    const names = JSON.parse(fs.readFileSync(path.join(sam.tp, 'join.json'), 'utf8'));
    delete names.given.permissions.answers.lunch;
    fs.writeFileSync(path.join(sam.tp, 'join.json'), JSON.stringify(names));
    r = await join(sam, '--allow', 'owner-traces', '--dont-allow', 'owner-reads,answers,code-red', '--email-ok');
    assert.equal(r.json?.status, 'done', r.stdout + r.stderr);
    assert.deepEqual(r.json.permissions, { allow: ['tasks', 'owner-traces', 'receipts'], dont_allow: ['owner-reads', 'answers', 'code-red'] });
    assert.equal(r.json.answers, 'approve', 'not asked “send or approve”: they said no to it going by itself');
    assert.equal(locksOf(sam).mode, 'approve');
    const told = r.json.tell_person.join('\n');
    assert.match(told, /except the owner reading your conversations, your agent answering by itself and tasks running by themselves\. Udayan can see this/);
    assert.match(told, /Each answer waits for you to send it, because you don’t let your agent answer by itself/);
    const row = (await everyone()).people.find(p => p.name === 'Sam');
    assert.deepEqual([row.inside, row.email_ok, row.answered, row.no], [false, true, true, ['owner-reads', 'answers', 'code-red']]);
  });

  it('another laptop of theirs isn’t asked what they already answered', async () => {
    const inv = await sam.run(['invite', '--laptop', '--json']);
    const second = newPerson('samtwo');
    const r = await join(second, inv.json.line, '--no-folders', '--answers', 'send');
    assert.equal(r.json?.status, 'done', r.stdout + r.stderr);
    assert.equal(r.json.answers, 'approve');
    assert.deepEqual(r.json.permissions.dont_allow, ['owner-reads', 'answers', 'code-red']);
  });

  it('the team’s list changed while they were choosing: they’re asked again, with the new one', async () => {
    const kabir = newPerson('kabir');
    let r = await join(kabir, line.Kabir, '--no-folders', '--answers', 'send');
    assert.equal(r.json?.question?.email, null, 'no email on the invite: nothing to confirm');
    let t = await owner.run(['permissions', 'team', 'off', 'receipts', '--json']);
    assert.deepEqual(t.json?.off, ['receipts'], t.stdout + t.stderr);
    r = await join(kabir, '--allow', IDS.join());
    assert.match(r.json?.question?.problem, /changed since the list was shown/, r.stdout + r.stderr);
    assert.deepEqual(r.json.question.items.map(i => i.id), IDS.filter(i => i !== 'receipts'), 'what the team doesn’t ask for is never a choice');
    r = await join(kabir, '--allow', IDS.filter(i => i !== 'receipts').join());
    assert.equal(r.json?.status, 'done', r.stdout + r.stderr);
    t = await owner.run(['permissions', 'team', 'on', 'receipts']);
    assert.equal(t.code, 0, t.stderr);
    // Now it's new to Kabir, and to nobody who has said something about it.
    r = await kabir.run(['permissions', '--json']);
    assert.deepEqual([r.json.needed, r.json.news], ['news', ['receipts']]);
    const { terms } = r.json;
    assert.ok(Number.isInteger(terms) && r.json.then.includes(`answer --terms ${terms} --yes`), r.stdout);
    r = await kabir.run(['permissions', 'agree', '--terms', String(terms), '--json']);
    assert.equal(r.json.status, 'needs-answer', 'someone with their own list says yes or no to each');
    // An answer that names no list, or an older one, changes nothing and shows the list as it is now.
    for (const old of [[], ['--terms', String(terms - 1)]]) {
      r = await kabir.run(['permissions', 'answer', ...old, '--yes', '', '--no', 'receipts', '--json']);
      assert.equal(r.json?.status, 'needs-answer', r.stdout + r.stderr);
      assert.ok(r.json.then.includes(`--terms ${terms}`), r.stdout);
      assert.equal((await kabir.run(['permissions', '--json'])).json.needed, 'news');
    }
    r = await kabir.run(['permissions', 'answer', '--terms', String(terms), '--yes', '', '--no', 'receipts', '--json']);
    assert.deepEqual([r.json?.ok, r.json?.dont_allow, r.json?.needed], [true, ['receipts'], null], r.stdout + r.stderr);
  });

  it('telepathy permissions: see it, change it, and the owner sees who allows what', async () => {
    const meera = people.find(p => p.name === 'meera');
    let r = await meera.run(['permissions']);
    assert.match(r.stdout, /What you let Acme do/);
    assert.match(r.stdout, /✓ owner-reads   Udayan can read your conversations with teammates/);
    assert.doesNotMatch(r.stdout, /\x1b\[/);
    r = await meera.run(['permissions', 'no', 'tasks', '--json']);
    assert.deepEqual(r.json.dont_allow, ['tasks'], r.stdout + r.stderr);
    r = await meera.run(['permissions', 'yes', 'code-red', 'tasks']);
    assert.match(r.stdout, /You allow everything the team asks for\./);
    assert.match(r.stdout, /This laptop isn’t turned on for that yet.*telepathy runs on/);
    r = await meera.run(['permissions', 'no', 'lunch', '--json']);
    assert.match(r.json.message, /isn’t one of them\. They are: owner-reads, answers/);
    for (const args of [['everyone'], ['team', 'off', 'tasks'], ['domain', 'outside.io'], ['email', 'Sam', 'sam@acme.com']]) {
      r = await meera.run(['permissions', ...args, '--json']);
      assert.deepEqual([r.code, r.json?.code], [1, 'forbidden'], args.join(' ') + r.stdout + r.stderr);
    }
    r = await owner.run(['permissions', 'everyone']);
    assert.match(r.stdout, /Your team’s email: @acme\.com/);
    assert.match(r.stdout, /Meera \(meera@acme\.com\)\n  Allows everything the team asks for/);
    assert.match(r.stdout, /Sam \(sam@outside\.io, not the team’s email\)\n  Doesn’t allow: the owner reading their conversations, their agent answering by itself, tasks running by themselves/);
    assert.match(r.stdout, /Riya \(riya@acme\.com, which they say isn’t theirs\)/);
    // Refused by Sam's no, the owner hears that, not that only the owner may.
    r = await owner.run(['read', 'Sam', '--with', 'Meera', '--json']);
    assert.deepEqual([r.code, r.json.code], [1, 'forbidden'], r.stdout + r.stderr);
    assert.match(r.json.message, /One of them doesn’t let you read their conversations/);
    // A task that runs by itself looks, and changes nothing, however it's said.
    const inRun = (...args) => meera.run(['permissions', ...args, '--json'], { extraEnv: { TELEPATHY_RUN: 'r_' + '0'.repeat(24) } });
    const was = (await meera.run(['permissions', '--json'])).stdout;
    for (const args of [['no', 'tasks'], ['yes', 'code-red'], ['agree'], ['answer', '--yes', 'tasks'], ['auto', 'on', 'Udayan'], ['auto', 'off', 'Udayan'], ['--agree'], ['--allow', 'tasks'], ['--dont-allow', 'tasks'], ['--yes', 'tasks'], ['--no', 'tasks'], ['--email-ok'], ['--not-my-email'], ['auto', '--kind', 'task']]) {
      r = await inRun(...args);
      assert.deepEqual([r.code, r.json?.code], [1, 'in-a-run'], args.join(' ') + r.stdout + r.stderr);
    }
    assert.equal((await inRun()).stdout, was);
    assert.deepEqual((await inRun('auto')).json, { rules: [], asks: [] });
  });

  it('the owner names the team’s endings and someone’s email later, and gmail.com can’t be one', async () => {
    let r = await owner.run(['permissions', 'domain', 'gmail.com', '--json']);
    assert.equal(r.json.code, 'public-mail');
    r = await owner.run(['permissions', 'domain', 'acme.com,', '@Acme.in', '--json']);
    assert.deepEqual(r.json.domains, ['acme.com', 'acme.in'], r.stdout + r.stderr);
    r = await owner.run(['permissions', 'email', 'Kabir', 'kabir@acme.in', '--json']);
    assert.deepEqual([r.json.name, r.json.email, r.json.inside], ['Kabir', 'kabir@acme.in', true], r.stdout + r.stderr);
    r = await owner.run(['invite', 'Gita', '--email', 'gita@acme', '--json']);
    assert.match(r.json.message, /“gita@acme” isn’t an email address\. No invite made\./);
    r = await owner.run(['invite', 'Gita', '--email', 'Gita@acme.com', '--json']);
    assert.equal(r.json.email, 'gita@acme.com');
  });

  it('setup again: names alone keep the emails and the lines, a new email makes a new line, and the endings stay as the owner set them', async () => {
    const invites = () => JSON.parse(fs.readFileSync(path.join(owner.tp, 'owner', 'invites.json'), 'utf8'));
    const was = invites();
    let r = await setup('--people', 'Meera, Riya, Tara, Sam, Kabir, Vik');
    assert.equal(r.json?.status, 'done', r.stdout + r.stderr);
    assert.deepEqual([invites().Tara.line, invites().Vik.line], [was.Tara.line, was.Vik.line]);
    assert.deepEqual((await everyone()).domains, ['acme.com', 'acme.in']);
    r = await setup('--people', 'Meera, Riya, Tara <tara@outside.io>, Sam <sam@sam.dev>, Kabir, Vik');
    assert.notEqual(invites().Tara.line, was.Tara.line);
    assert.equal(invites().Vik.line, was.Vik.line);
    [line.Tara, line.Vik] = [invites().Tara.line, invites().Vik.line];
    const used = await join(newPerson('late'), was.Tara.line);
    assert.equal(used.json?.status, 'error', 'the old line stopped working');
    assert.equal((await everyone()).people.find(p => p.name === 'Sam').email, 'sam@sam.dev', 'someone already in gets theirs on the board');
    assert.deepEqual((await everyone()).domains, ['acme.com', 'acme.in']);
  });

  it('by itself for one teammate: the second Send asks, with the command that says yes; on and off; never over a no', async () => {
    const kabir = people.find(p => p.name === 'kabir');
    const kc = new Client(kabir.tp);
    const mc = new Client(people.find(p => p.name === 'meera').tp);
    clients.push(kc, mc);
    const docs = path.join(fs.realpathSync(kabir.home), 'docs');
    fs.mkdirSync(docs);
    await kabir.run(['locks', 'folders', 'add', docs]);
    await kabir.run(['locks', 'mode', 'approve']);
    const id = mc.identity.pid;
    // One yes before this, then a draft that waits for Kabir's Send.
    yes(kabir.tp, { kind: 'answer', from: id, folders: [docs] });
    const q = await mc.send(kc.identity.pid, 'Which day did it go live?', { kind: 'question' });
    fs.mkdirSync(path.join(kabir.tp, 'answers'), { recursive: true });
    fs.writeFileSync(path.join(kabir.tp, 'answers', `${q.id}.json`), JSON.stringify({ qid: q.id, status: 'draft', from: id, from_name: 'Meera', question: 'Which day did it go live?', answer: 'Monday.', files: ['docs/a.md'], folders: [docs], mode: 'approve', at: Date.now() }), { mode: 0o600 });
    let r = await kabir.run(['answers', 'send', q.id, '--json']);
    assert.equal(r.json?.ok, true, r.stdout + r.stderr);
    assert.deepEqual(r.json.ask, { id: `answer:${id}`, kind: 'answer', from: id, from_name: 'Meera', folders: [docs], words: 'For future questions from Meera, answer automatically? Only from ~/docs.', yes: `telepathy permissions auto yes answer:${id}`, no: `telepathy permissions auto no answer:${id}` });
    r = await kabir.run(['permissions']);
    assert.match(r.stdout, /For future questions from Meera, answer automatically\?/);
    // More folders since it was asked: the yes is to what was asked.
    const later = path.join(fs.realpathSync(kabir.home), 'later');
    fs.mkdirSync(later);
    await kabir.run(['locks', 'folders', 'add', later]);
    r = await kabir.run(['permissions', 'auto', 'yes', `answer:${id}`]);
    assert.match(r.stdout, /On: answers Meera’s questions automatically, from .*docs\./, r.stdout + r.stderr);
    assert.deepEqual(rules(kabir.tp).map(x => [x.id, x.folders]), [[`answer:${id}`, [docs]]]);
    // Said again, or after a No on the card: nothing's being asked, so nothing grows and nothing comes back.
    for (const verb of ['yes', 'no']) {
      r = await kabir.run(['permissions', 'auto', verb, `answer:${id}`, '--json']);
      assert.equal(r.json.code, 'not-found', r.stdout + r.stderr);
      assert.deepEqual(rules(kabir.tp).map(x => x.folders), [[docs]]);
    }
    await kabir.run(['locks', 'folders', 'remove', later]);
    r = await kabir.run(['permissions', '--json']);
    assert.deepEqual([r.json.rules.map(x => x.from_name), r.json.asks], [['Meera'], []]);
    // telepathy locks says it with her name too, and what it saves keeps the rule.
    r = await kabir.run(['locks', 'mode', 'approve']);
    assert.match(r.stdout, /^Saved\.\n/);
    assert.match(r.stdout, /These go by themselves: .*Meera/);
    assert.ok(!r.stdout.includes(id), r.stdout);
    // Nothing was asked: every folder the agent may read now, and it says which.
    const more = path.join(fs.realpathSync(kabir.home), 'notes');
    fs.mkdirSync(more);
    await kabir.run(['locks', 'folders', 'add', more]);
    r = await kabir.run(['permissions', 'auto', 'on', 'Meera']);
    assert.match(r.stdout, /On: answers Meera’s questions automatically, from .*docs, .*notes\./, r.stdout + r.stderr);
    r = await kabir.run(['permissions', 'auto', 'off', 'Meera', '--json']);
    assert.deepEqual(r.json.removed, [`answer:${id}`]);
    assert.deepEqual(rules(kabir.tp), []);
    // The two forms telepathy runs points to.
    await kabir.run(['permissions', 'no', 'code-red']);
    r = await kabir.run(['permissions', 'auto', 'on', 'Meera', '--kind', 'task']);
    assert.match(r.stderr, /tasks running by themselves\. First: telepathy permissions yes code-red/, r.stdout + r.stderr);
    r = await kabir.run(['permissions', 'yes', 'code-red', '--json']);
    assert.ok(r.json?.allow.includes('code-red'), r.stdout + r.stderr);
    assert.match(r.stdout, /You approve things first on this laptop, so a teammate’s task still waits for your yes/);
    r = await kabir.run(['permissions', 'auto', 'on', 'Meera', '--kind', 'task']);
    assert.match(r.stdout, /On: runs Meera’s tasks automatically, while Code Red is on\./, r.stdout + r.stderr);
    assert.match(r.stdout, /isn’t turned on to run tasks by itself yet.*telepathy runs on/);
    assert.deepEqual(rules(kabir.tp).map(x => x.id), [`task:${id}`]);
    r = await kabir.run(['permissions', 'auto', 'off', 'Meera', '--kind', 'answer', '--json']);
    assert.equal(r.json.code, 'not-found', 'only what was named');
    await kabir.run(['permissions', 'auto', 'off', 'Meera']);
    assert.deepEqual(rules(kabir.tp), []);
    await kabir.run(['permissions', 'no', 'answers']);
    r = await kabir.run(['permissions', 'auto', 'on', 'Meera', '--json']);
    assert.equal(r.json.code, 'not-allowed');
    assert.match(r.json.message, /that always wins/);
    assert.deepEqual(rules(kabir.tp), []);
  });

  // ---------- In a terminal ----------

  const SOCK = `tp-perm-${process.pid}`;
  const tmux = (...args) => spawnSync('tmux', ['-L', SOCK, ...args], { encoding: 'utf8' });
  const screen = (ansi = false) => tmux('capture-pane', '-p', ...(ansi ? ['-e'] : []), '-t', 'tp', '-S', '-120').stdout;
  const key = async (...k) => {
    for (const one of k) {
      tmux('send-keys', '-t', 'tp', one);
      await new Promise(r => setTimeout(r, 120));
    }
  };
  const save = name => {
    const dir = process.env.TELEPATHY_CAPTURE_DIR;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.ansi`), screen(true));
    fs.writeFileSync(path.join(dir, `${name}.txt`), screen());
  };
  async function until(re, ms = 60_000) {
    for (const end = Date.now() + ms; ; await new Promise(r => setTimeout(r, 100))) {
      const s = screen();
      if (re.test(s)) return new Promise(r => setTimeout(() => r(screen()), 200)); // nobody types the instant a question shows
      if (Date.now() > end) throw new Error(`timed out waiting for ${re}\n---\n${s}`);
    }
  }
  /** `telepathy <args>` as this person, in a window of `rows` lines. */
  function start(p, args, rows = 45) {
    const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
    const env = Object.entries({ ...p.env, COLORTERM: 'truecolor', TERM: 'tmux-256color' }).map(([k, v]) => `${k}=${q(v)}`).join(' ');
    const conf = path.join(p.root, 'tmux.conf');
    const script = path.join(p.root, 'run.sh');
    fs.writeFileSync(conf, 'set -g default-terminal "tmux-256color"\nset -ga terminal-overrides ",*:Tc"\nset -as terminal-features ",*:RGB"\nset -g status off\nset -g history-limit 5000\n');
    fs.writeFileSync(script, `#!/bin/sh\ncd ${q(p.home)}\nenv -i ${env} ${q(process.execPath)} --no-warnings ${q(CLI)} ${args.map(q).join(' ')}\necho "EXITED $?"\nsleep 600\n`, { mode: 0o755 });
    // A window of its own that stays: tmux shuts itself down with its last one, and the next would meet it closing.
    tmux('-f', conf, 'new-session', '-d', '-s', 'stays', 'sleep 3600');
    tmux('kill-session', '-t', 'tp');
    const r = tmux('-f', conf, 'new-session', '-d', '-s', 'tp', '-x', String(COLS), '-y', String(rows), script);
    assert.equal(r.status, 0, r.stderr);
  }
  const fits = () => {
    for (const l of screen().split('\n')) assert.ok([...l].length <= COLS, `too wide: ${l}`);
  };

  it('the people question in a terminal: starts with their likely email, Ctrl-U clears it, and a bad one is named', { skip: !hasTmux && 'no tmux' }, async () => {
    const p = newPerson('tuiowner');
    fs.writeFileSync(path.join(p.home, '.gitconfig'), '[user]\n\temail = tui@acme.com\n');
    start(p, ['setup', '--name', 'Tui', '--team', 'Acme', '--use', 'software', '--no-board'], 30);
    await until(/❯ you <tui@acme\.com>, ▌/);
    save('00-people');
    await key('C-u');
    await until(/❯ e\.g\. you <me@acme\.com>/);
    tmux('send-keys', '-l', '-t', 'tp', 'Meera <meera@acme>, Kabir');
    await key('Enter');
    await until(/“meera@acme” isn’t an email address/);
    await key('C-u');
    tmux('send-keys', '-l', '-t', 'tp', 'you <tui@acme.com>, Meera <meera@acme.com>, Sam sam@outside.io, Kabir');
    await key('Enter');
    const s = await until(/should it answer by itself\?/);
    assert.match(s, /✓ Who’s on it|✓ People/);
    assert.doesNotMatch(s, /Who’s on it\?/);
    fits();
    await key('C-c');
    await until(/EXITED \d+/);
  });

  it('the list in a terminal: the email first, then every line with what it means, ticked as the team set it', { skip: !hasTmux && 'no tmux' }, async () => {
    const vik = newPerson('vik');
    start(vik, ['join', line.Vik, ...from]);
    let s = await until(/You were invited as vik@outside\.io\. Is that your email\?/);
    save('01-email');
    await key('Enter');
    s = await until(/What do you let Acme do\?/);
    save('02-checklist');
    fits();
    assert.equal(s.match(/\[✓\]/g)?.length, 6);
    assert.match(s, /\[✓\] Udayan can read your conversations with teammates\n\s+They own the team’s board\./);
    assert.match(s, /You need none of it to send and get\s+notes/);
    // Untick the owner reading and tasks by themselves, then Done.
    await key('Space', 'Down', 'Down', 'Down', 'Space', 'Down', 'Down', 'Down');
    s = await until(/❯\s+Done \(4\)/);
    save('03-unticked');
    await key('Enter');
    s = await until(/Which folders may your agent read/);
    assert.match(s, /✓ You allow · 4 of 6/);
    assert.doesNotMatch(s, /What do you let Acme do/);
    await key('Down', 'Down');
    if (!/❯\s+Done/.test(screen())) await key('Up');
    await until(/❯\s+Done, none for now/);
    await key('Enter');
    await until(/should it answer by itself\?/);
    await key('Enter');
    s = await until(/EXITED \d+/, 240_000);
    save('04-done');
    assert.match(s, /EXITED 0/);
    fits();
    const row = (await everyone()).people.find(p => p.name === 'Vik');
    assert.deepEqual([row.email_ok, row.no], [true, ['owner-reads', 'code-red']]);

    // In a window too short for all of it, what a line means shows for the line they're on, and nothing is lost.
    start(vik, ['permissions'], 24);
    await until(/Change any of it\?/);
    save('05-permissions');
    await key('2');
    s = await until(/What do you let Acme do\?/);
    save('06-short-window');
    assert.equal(s.match(/\[[✓ ]\]/g).length, 6);
    assert.match(s, /They own the team’s board/);
    assert.doesNotMatch(s, /A task shows up as a card/);
    await key('Down', 'Down');
    s = await until(/A task shows up as a card/);
    assert.equal((s.match(/What do you let Acme do\?/g) ?? []).length, 1, 'redrawn in place');
    await key('C-c');
    s = await until(/EXITED \d+/);
    assert.match(s, /Stopped\. Nothing changed\./);
  });

  it('one screen and OK in a terminal, for someone with the team’s own email', { skip: !hasTmux && 'no tmux' }, async () => {
    const inv = await owner.run(['invite', 'Anaya', '--email', 'anaya@acme.com', '--json']);
    const anaya = newPerson('anaya');
    start(anaya, ['join', inv.json.line, ...from]);
    let s = await until(/Is that OK\?/);
    save('07-summary');
    fits();
    assert.match(s, /You were invited as anaya@acme\.com/);
    assert.match(s, /❯ 1\. OK\n\s+2\. That isn’t my email/);
    assert.match(s, /You can change any of it at any time: telepathy permissions/);
    await key('Enter');
    s = await until(/Which folders may your agent read/);
    assert.match(s, /✓ What applies · OK\n/);
    await key('C-c');
    await until(/EXITED 130/);
    const row = (await everyone()).people.find(p => p.name === 'Anaya');
    assert.deepEqual([row.answered, row.email_ok, row.inside, row.no], [true, true, true, []]);
  });
});

// ---------- A board from before people were asked ----------

const OLD = '1d9c802bc2d9b9666205953e03163801bc5fafb7'; // the last release on main before this
const haveOld = spawnSync('git', ['-C', ROOT, 'cat-file', '-e', `${OLD}^{commit}`]).status === 0;

describe('a production board that doesn’t ask people yet', { skip: noBackend || (!haveOld && 'no older release in this copy’s history') }, () => {
  let backend, owner, nina, dir;
  after(async () => {
    owner?.cleanup();
    nina?.cleanup();
    await backend?.stop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a laptop of today joins with its two questions, as before, and says plainly what’s missing', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-board-old-'));
    assert.equal(spawnSync('sh', ['-c', `git -C '${ROOT}' archive ${OLD} | tar -x -C '${dir}'`]).status, 0);
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
    backend = await freshBackend({ production: true });
    owner = person('oldowner');
    const s = await owner.run(
      ['--no-warnings', path.join(dir, 'src', 'cli.js'), 'setup', '--json', '--convex-url', backend.url, '--convex-admin-key', backend.adminKey, '--source', dir, '--team-source', `github:udayanwalvekar/telepathy#${OLD}`, '--name', 'Udayan', '--team', 'Old board', '--use', 'software', '--people', 'Nina', '--answers', 'send', '--no-board'],
      { bin: process.execPath, timeout: 300_000 },
    );
    assert.equal(s.json?.status, 'done', s.stdout.slice(-2000) + s.stderr.slice(-2000));
    nina = person('nina');
    const r = await nina.run(['join', s.json.invites[0].line, '--json', '--source', ROOT, '--no-folders', '--answers', 'send']);
    assert.equal(r.json?.status, 'done', r.stdout + r.stderr);
    assert.equal(r.json.permissions, undefined);
    assert.ok(r.json.tell_person.includes('Udayan, the team’s owner, can read every note on the board, yours included.'), JSON.stringify(r.json.tell_person));
    const see = await nina.run(['permissions', '--json']);
    assert.deepEqual([see.json.permissions, see.json.words], [null, 'Your team’s board doesn’t ask people about permissions yet: its owner updates it with telepathy setup.'], see.stdout + see.stderr);
    const no = await nina.run(['permissions', 'no', 'tasks', '--json']);
    assert.equal(no.json.code, 'old-board', no.stdout + no.stderr);
  });
});
