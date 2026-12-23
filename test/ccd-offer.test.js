// Telling someone about ccd when it would have helped: a whole answer on a laptop whose one Claude account ran out, through
// the laptop's helper, and what each button does. Throwaway HOMEs, a stand-in Claude Code and a stand-in clipboard.
import './no-keychain.js';
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Answerer } from '../src/answerer.js';
import { CCD_CARD, CCD_TIP, GOING_MS, INSTALL, REMIND_MS, ccdStep, ccdTip, ccdWords, readOffer, saveOffer } from '../src/ccd-offer.js';
import { LineHub } from '../src/line.js';
import { DEFAULT_LOCKS, writeLocks } from '../src/locks.js';
import { READER_TOOLS } from '../src/reader.js';

const made = [];
const hubs = [];
const tmp = () => (made.push(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-offer-')))), made.at(-1));
after(async () => {
  await Promise.all(hubs.map(h => h.close()));
  made.forEach(d => fs.rmSync(d, { recursive: true, force: true }));
});
const CLI = path.join(import.meta.dirname, '..', 'src', 'cli.js');
const KABIR = 'p_' + 'b'.repeat(24);
const LIMIT = 'You’ve hit your weekly limit · resets Dec 27 at 9:30am';
let n = 0;

/** `says`: what Claude Code ends with, as an error. `ccd`: null, or { version, accounts }. */
function laptop({ says = LIMIT, ccd = null, locks = {}, saved = false } = {}) {
  const HOME = tmp();
  const bin = path.join(HOME, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'claude'),
    `#!${process.execPath}
if (process.argv[2] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'someone@acme.example' }, null, 2)); process.exit(0); }
const say = o => process.stdout.write(JSON.stringify(o) + '\\n');
say({ type: 'system', subtype: 'init', cwd: process.cwd(), tools: ${JSON.stringify(READER_TOOLS)}, mcp_servers: [{ name: 'telepathy-reader', status: 'connected' }], agents: [], skills: [], slash_commands: [], plugins: [], permissionMode: 'dontAsk', apiKeySource: 'none' });
say({ type: 'result', is_error: true, result: ${JSON.stringify(says)} });
`,
    { mode: 0o755 },
  );
  const set = ({ version = '1.15.0', accounts = ['work'], slow = '' } = {}) => {
    const at = path.join(HOME, '.local', 'bin', 'ccd');
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.mkdirSync(path.join(HOME, '.config', 'ccd'), { recursive: true });
    fs.writeFileSync(at, `#!/bin/sh\n${slow}\necho "ccd ${version}"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(HOME, '.config', 'ccd', 'config.json'), JSON.stringify({ accounts: accounts.map(key => ({ key })) }));
  };
  if (ccd) set(ccd);
  const home = tmp();
  const notes = tmp();
  fs.writeFileSync(path.join(notes, 'a.md'), 'Launch: 14 January.');
  writeLocks(home, { ...DEFAULT_LOCKS, folders: [notes], ...locks });
  if (saved) fs.writeFileSync(path.join(home, 'answerer-login'), 'not-a-real-login', { mode: 0o600 });
  return { home, set, env: { PATH: `${bin}:/usr/bin:/bin`, HOME } };
}

/** The helper on that laptop, a chat on it, and a question arriving. */
function helper(l) {
  let arrive;
  const copied = [];
  const clock = { ms: 0 };
  const sent = [];
  const backend = {
    joined: true, me: 'Meera', meId: 'p_' + 'a'.repeat(24),
    connect: onMessage => ((arrive = onMessage), () => {}),
    people: async () => ({ people: [{ id: KABIR, name: 'Kabir', group: 'Product' }], devices: [{ id: 'd_kabir', person_id: KABIR }] }),
    claimAnswer: async () => true,
    settings: async () => ({ guidelines: '', goals: [] }),
    send: async (...a) => (sent.push(a), { id: 'm_sent' }),
  };
  const answerer = new Answerer({ home: l.home, backend, env: l.env, runBase: tmp() });
  const h = new LineHub({ home: l.home, backend, answerer, tickMs: 30, isChatAlive: () => true, now: () => Date.now() + clock.ms, copy: async t => (copied.push(t), true) }).start();
  hubs.push(h);
  const events = [];
  const chat = h.attach({ session: 'chat-1', pid: process.pid, emit: e => events.push(e) });
  const cards = () => events.filter(e => e.type === 'view').at(-1)?.notes ?? [];
  let req = 0;
  return {
    h, copied, clock, sent, cards,
    card: () => cards().find(x => x.id === CCD_CARD),
    ask: () => arrive({ id: `m_${String(++n).padStart(24, '0')}`, from: KABIR, from_device: 'd_kabir', reply_to: null, kind: 'question', text: 'When is launch?', sent_at: Date.now(), verified: true }),
    press: async what => (await chat.onLine(JSON.stringify({ req: ++req, op: 'ccd', do: what })), events.find(e => e.type === 'result' && e.req === req)),
    say: async cmd => (await chat.onLine(JSON.stringify({ req: ++req, ...cmd })), events.find(e => e.type === 'result' && e.req === req)),
  };
}
const until = async (f, what = 'it') => {
  for (const end = Date.now() + 15_000; Date.now() < end; await new Promise(r => setTimeout(r, 20))) if (await f()) return;
  throw new Error(`timed out waiting for ${what}`);
};
const quiet = () => new Promise(r => setTimeout(r, 400));
const waits = x => () => x.cards().some(c => c.kind === 'question' && c.answer_error);

describe('someone whose one Claude account ran out', () => {
  it('hears of ccd too when it was a task that found no usage left', async () => {
    const x = helper(laptop());
    x.h.runner.onRanOut();
    await until(() => x.card(), 'the card');
  });

  it('is told once what ccd would do, beside the question that waits; Set it up copies its own line, installs nothing, and the card says when ccd is there', async () => {
    const l = laptop();
    const x = helper(l);
    await x.ask();
    await until(() => x.card(), 'the card');
    assert.equal(x.card().text, 'Your Claude account ran out. Have another one? ccd, a free tool, holds all your Claude accounts. Your agent uses one with usage left.');
    assert.deepEqual([x.card().ccd.at, x.card().board_line, waits(x)()], ['offer', 'ccd', true]);
    await x.ask();
    await until(() => x.cards().filter(c => c.kind === 'question').length === 2);
    await quiet();
    assert.equal(x.cards().filter(c => c.id === CCD_CARD).length, 1);
    assert.equal((await x.press('start')).ok, true);
    assert.deepEqual(x.copied, ['curl -fsSL https://raw.githubusercontent.com/udayanwalvekar/ccd/main/ccd.sh | bash']);
    assert.equal(x.card().ccd.at, 'going');
    assert.equal(x.card().ccd.line, INSTALL);
    assert.match(x.card().ccd.then.join(), /doesn’t ask before it runs commands or changes files/, 'said before they run it');
    assert.equal(fs.existsSync(path.join(l.env.HOME, '.local')), false, 'nothing was installed');
    l.set({ accounts: [] });
    await quiet();
    assert.equal(x.card().ccd.at, 'going', 'no account in it yet');
    l.set();
    await until(() => x.card()?.ccd.at === 'ready', 'ready');
    assert.equal((await x.press('done')).ok, true);
    await until(() => !x.card());
    assert.equal(readOffer(l.home).state, 'told');
  });

  it('Remind me in a week: gone from every chat, back by itself after a week and not before', async () => {
    const l = laptop();
    const x = helper(l);
    await x.ask();
    await until(() => x.card(), 'the card');
    await x.press('later');
    assert.equal(x.card(), undefined);
    x.clock.ms = REMIND_MS - 60_000;
    await x.ask();
    await until(() => x.cards().filter(c => c.kind === 'question').length === 2);
    await quiet();
    assert.equal(x.card(), undefined, 'ran out again within the week: still quiet');
    x.clock.ms = REMIND_MS + 60_000;
    await until(() => x.card(), 'the reminder');
    assert.match(x.card().text, /^You asked to be reminded\. .*ccd, a free tool/);
  });

  it('a reminder that’s due when ccd is there by then: nothing to say', async () => {
    const l = laptop({ ccd: {} });
    saveOffer(l.home, { state: 'later', until: Date.now() - 1 });
    const x = helper(l);
    await until(() => readOffer(l.home).state === 'told');
    await quiet();
    assert.equal(x.card(), undefined);
  });

  it('Don’t ask again, on the card or in a terminal, is for good', async () => {
    const l = laptop();
    const x = helper(l);
    await x.ask();
    await until(() => x.card(), 'the card');
    await x.press('never');
    assert.equal(x.card(), undefined);
    x.clock.ms = 100 * REMIND_MS;
    await x.ask();
    await until(() => x.cards().filter(c => c.kind === 'question').length === 2);
    await quiet();
    assert.equal(x.card(), undefined);
    const l2 = laptop();
    const y = helper(l2);
    await y.ask();
    await until(() => y.card(), 'the card');
    const cli = (...a) => spawnSync(process.execPath, ['--no-warnings', CLI, 'ccd', ...a], { encoding: 'utf8', env: { ...l2.env, TELEPATHY_HOME: l2.home } });
    assert.match(cli().stdout, new RegExp(`ccd, a free tool[^]*${INSTALL.slice(0, 20)}`));
    assert.equal(cli('never').stdout.trim(), 'You won’t be asked about ccd again.');
    await until(() => !y.card(), 'the card to go');
    assert.equal(cli('sometimes').status, 1);
  });

  it('what they say while the helper is asking ccd stands: no card comes back, and Never stays never', async () => {
    const l = laptop();
    const x = helper(l);
    await x.ask();
    await until(() => x.card(), 'the card');
    const asked = path.join(l.env.HOME, 'asked');
    l.set({ slow: `touch '${asked}'; sleep 1;` });
    await until(() => fs.existsSync(asked), 'the helper to ask ccd');
    assert.equal((await x.press('never')).ok, true);
    await new Promise(r => setTimeout(r, 1500));
    assert.deepEqual([x.card(), readOffer(l.home).state], [undefined, 'never']);
  });

  it('Never said in a terminal while the first card is being worked out: no card', async () => {
    const l = laptop({ ccd: { version: '1.14.1', slow: 'sleep 1;' } });
    const x = helper(l);
    const offered = x.h.offerCcd('ran-out');
    saveOffer(l.home, { state: 'never' });
    await offered;
    await quiet();
    assert.deepEqual([x.card(), readOffer(l.home).state], [undefined, 'never']);
  });

  it('pressed with more questions waiting behind it: the card stays where it was, and Done there means later', async () => {
    const l = laptop();
    const x = helper(l);
    await x.ask();
    await until(() => x.card(), 'the card');
    const at = x.card().sent_at;
    x.clock.ms = 60_000;
    await x.press('start');
    assert.deepEqual([x.card().ccd.at, x.card().sent_at], ['going', at]);
    await x.press('done');
    assert.deepEqual([x.card(), readOffer(l.home).state], [undefined, 'later']);
    assert.equal((await x.press('start')).ok, true, 'a late press in another chat');
    assert.deepEqual([x.copied.length, x.card()], [1, undefined], 'copies nothing and brings nothing back');
    saveOffer(l.home, { state: 'never' });
    await x.press('later');
    assert.equal(readOffer(l.home).state, 'never');
  });

  it('it follows what changes on the laptop: another step, a login of its own, or nothing at all for a day', async () => {
    const l = laptop({ ccd: { version: '1.14.1', accounts: [] } });
    const x = helper(l);
    await x.ask();
    await until(() => x.card(), 'the card');
    await x.press('start');
    assert.deepEqual([x.card().ccd.line, x.copied], ['ccd update', ['ccd update']]);
    l.set({ accounts: [] });
    await until(() => x.card().ccd.line === 'ccd add', 'the next step');
    assert.deepEqual([x.card().ccd.head, x.copied.length], ['Paste this in a new terminal tab:', 1], 'not on their clipboard, and not said to be');
    x.clock.ms = GOING_MS + 60_000;
    await until(() => !x.card(), 'it to go');
    assert.equal(readOffer(l.home).state, 'later');
    x.clock.ms += REMIND_MS;
    await until(() => x.card(), 'the reminder');
    fs.writeFileSync(path.join(l.home, 'answerer-login'), 'not-a-real-login', { mode: 0o600 });
    await until(() => !x.card(), 'the card to go: another login now');
  });

  it('a laptop whose Telepathy folder can’t be written: said in plain words', async () => {
    const l = laptop();
    fs.mkdirSync(path.join(l.home, 'ccd-offer.json.tmp'));
    assert.throws(() => saveOffer(l.home, { state: 'never' }), /^Error: Not kept: Telepathy can’t write in its own folder on this laptop\.$/);
  });

  it('an add-on from before its buttons has only Done: quiet for a week', async () => {
    const l = laptop();
    const x = helper(l);
    await x.ask();
    await until(() => x.card(), 'the card');
    await x.say({ op: 'take', id: CCD_CARD, how: 'read' });
    await x.say({ op: 'done', id: CCD_CARD, how: 'read' });
    assert.equal(readOffer(l.home).state, 'later');
  });
});

describe('nobody else hears of it', () => {
  it('an account that didn’t run out, a login or a Claude of their own choice: the question waits, and that’s all', async () => {
    for (const how of [{ says: 'Not logged in · Please run /login' }, { says: 'Your organization has disabled Claude Code' }, { says: 'API Error: 500' }, { saved: true }, { locks: { claude: ['claude'] } }]) {
      const x = helper(laptop(how));
      await x.ask();
      await until(waits(x), JSON.stringify(how));
      await quiet();
      assert.equal(x.card(), undefined, JSON.stringify(how));
    }
  });

  it('what it would take is worked out from what’s here; not on Linux, and not when ccd can’t say its version', async () => {
    const step = (how, platform = 'darwin') => {
      const l = laptop(how);
      return ccdStep(l.home, l.env, platform);
    };
    assert.deepEqual(
      [await step(), await step({ ccd: { version: '1.14.1' } }), await step({ ccd: { accounts: [] } }), await step({ ccd: {} }), await step({ ccd: { version: '' } }), await step({}, 'linux'), await step({ saved: true })],
      ['install', 'update', 'add', 'none', 'unknown', null, null],
    );
  });

  it('a program called ccd without ccd’s own folder (another program, or ccd with its accounts elsewhere) is never started, and nothing is offered', async () => {
    const l = laptop();
    const ran = path.join(l.env.HOME, 'ran');
    fs.writeFileSync(path.join(l.env.HOME, 'bin', 'ccd'), `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
    assert.equal(await ccdStep(l.home, l.env, 'darwin'), null);
    assert.equal(ccdTip(l.home, l.env, 'darwin'), null);
    assert.match((await ccdWords(l.home, l.env, 'darwin')).words, /A program called ccd is here, but no ccd accounts/);
    assert.equal(fs.existsSync(ran), false);
  });

  it('setup and join say it once, to someone on a Mac without ccd, and never to someone who said later or never', () => {
    const tip = (how, platform = 'darwin', before) => {
      const l = laptop(how);
      if (before) saveOffer(l.home, before);
      return [ccdTip(l.home, l.env, platform), ccdTip(l.home, l.env, platform)];
    };
    assert.deepEqual(tip(), [CCD_TIP, null]);
    for (const none of [tip({ ccd: {} }), tip({ saved: true }), tip({ locks: { claude: ['claude'] } }), tip({}, 'linux'), tip({}, 'darwin', { state: 'never' }), tip({}, 'darwin', { state: 'later', until: Date.now() + 9e8 })]) assert.deepEqual(none, [null, null]);
  });

  it('`telepathy ccd` says what’s true however the agent signs in', async () => {
    const say = async (how, platform = 'darwin') => {
      const l = laptop(how);
      const r = await ccdWords(l.home, l.env, platform);
      return [r.uses_ccd, r.words];
    };
    const [uses, words] = await say({ ccd: {}, locks: { claude: ['ccd', '200'] } });
    assert.deepEqual([uses, words], [true, 'Your agent signs in with your ccd accounts, whichever has room.']);
    assert.equal((await say({ ccd: {} }))[0], true);
    for (const [how, platform, re] of [
      [{ locks: { claude: ['claude'] } }, 'darwin', /Claude Code login.*\nYou chose that\. To let it use ccd: telepathy locks claude default$/],
      [{ saved: true }, 'darwin', /^Your agent signs in with the Claude login you saved for it\.$/],
      [{ ccd: { version: '' } }, 'darwin', /Claude Code login.*\nccd is here, but didn’t say its version/],
      [{}, 'linux', /Claude Code login.*\nccd runs on Macs only\.$/],
      [{}, 'darwin', /^Have another Claude account\?\nccd, a free tool.*\nIn a new terminal tab: curl /],
    ]) {
      const [on, said] = await say(how, platform);
      assert.equal(on, false);
      assert.match(said, re);
    }
  });
});
