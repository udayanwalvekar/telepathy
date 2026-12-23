// The answerer on a laptop with ccd: a whole answer each time, through a stand-in ccd that becomes a stand-in Claude Code
// the way the real one does (an account's login on a private pipe, its name on stderr). Throwaway HOMEs only.
import './no-keychain.js';
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Answerer } from '../src/answerer.js';
import { CCD_FULL, CCD_HELLO, CCD_WORDS, LOGIN_FIRST, LOGIN_FIRST_CCD, LOGIN_FIRST_OLD_CCD, SIGNED_OUT, loginFirst, loginSaid, loginWords } from '../src/claude-login.js';
import { DEFAULT_LOCKS, readLocks, writeLocks } from '../src/locks.js';
import { READER_TOOLS } from '../src/reader.js';

const made = [];
const tmp = (p = 'tp-ccda-') => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
  made.push(d);
  return d;
};
after(() => made.forEach(d => fs.rmSync(d, { recursive: true, force: true })));

const LIMIT = 'You’ve hit your weekly limit · resets Dec 27 at 9:30am';
/**
 * A laptop: Claude Code (signed in or not), and ccd with `accounts` ({ name: 'ok' | 'limit' | 'signed-out' | 'gone' }).
 * `ccd`: 'here', 'none', or shell words it runs in place of starting anything. `claudeArgs`: the person's own ccd words.
 */
function laptop({ signedIn = true, accounts = { work: 'ok' }, ccd = 'here', version = '1.15.0', claudeArgs = ['--append-system-prompt', 'PLANTED'], locks = {} } = {}) {
  const person = tmp();
  const bin = path.join(person, 'bin');
  const at = path.join(person, '.local', 'bin', 'ccd');
  const log = path.join(person, 'starts.jsonl');
  const state = path.join(person, 'state.json');
  const set = more => fs.writeFileSync(state, JSON.stringify({ ...(fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : {}), ...more }));
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.mkdirSync(path.join(person, '.config', 'ccd'), { recursive: true });
  fs.writeFileSync(path.join(person, '.config', 'ccd', 'config.json'), JSON.stringify({ accounts: Object.keys(accounts).map(key => ({ key })), claude_args: claudeArgs }));
  set({ signedIn, accounts });
  fs.writeFileSync(
    path.join(bin, 'claude'),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const st = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
const own = !!process.env.CLAUDE_CONFIG_DIR;
const account = process.env.STAND_IN_ACCOUNT ?? null;
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: st.signedIn, authMethod: 'claude.ai' }, null, 2)); process.exit(st.signedIn ? 0 : 1); } // over several lines, as the real one does
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, env: process.env, account }) + '\\n');
const say = o => process.stdout.write(JSON.stringify(o) + '\\n');
say({ type: 'system', subtype: 'init', cwd: process.cwd(), tools: ${JSON.stringify(READER_TOOLS)}, mcp_servers: [{ name: 'telepathy-reader', status: 'connected' }], agents: [], skills: [], slash_commands: [], plugins: [], permissionMode: 'dontAsk', apiKeySource: 'none' });
const how = own ? st.accounts[account] ?? 'signed-out' : st.signedIn ? 'ok' : 'signed-out';
say({ type: 'result', is_error: how !== 'ok', result: { ok: fs.existsSync(${JSON.stringify(path.join(person, 'says'))}) ? fs.readFileSync(${JSON.stringify(path.join(person, 'says'))}, 'utf8') : 'Launch is on 14 January.', limit: ${JSON.stringify(LIMIT)}, 'signed-out': 'Not logged in · Please run /login' }[how] });
`,
    { mode: 0o755 },
  );
  if (ccd !== 'none')
    fs.writeFileSync(
      at,
      ccd !== 'here'
        ? `#!/bin/sh\n[ "$1" = version ] && echo "ccd ${version}" && exit 0\n${ccd}\n`
        : `#!${process.execPath}
const fs = require('node:fs'); const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'version') { console.log('ccd ${version}'); process.exit(0); }
const st = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
const skip = (process.env.CCD_SKIP ?? '').split(',');
const left = Object.keys(st.accounts).filter(a => !skip.includes(a) && st.accounts[a] !== 'gone');
if (!left.length) { process.stderr.write('ccd: no account has room. Nothing started.\\n'); process.exit(75); }
process.stderr.write('ccd: using ' + left[0] + '\\nccd-account=' + left[0] + '\\n');
const own = process.env.CCD_PLAIN === '1' ? [] : JSON.parse(fs.readFileSync(process.env.CCD_HOME + '/config.json', 'utf8')).claude_args;
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CCD_')));
const r = spawnSync('claude', [...own, ...args], { stdio: 'inherit', env: { ...env, STAND_IN_ACCOUNT: left[0] } });
process.exit(r.status ?? 1);
`,
      { mode: 0o755 },
    );
  const home = tmp();
  const folder = tmp();
  fs.writeFileSync(path.join(folder, 'plan.md'), 'Launch is on 14 January.\n');
  writeLocks(home, { ...DEFAULT_LOCKS, folders: [folder], model: 'haiku', ...locks });
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: person, USER: 'someone', LANG: 'en_US.UTF-8', TMPDIR: os.tmpdir() };
  const starts = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []);
  const sent = [];
  const cards = [];
  const backend = {
    me: 'Udayan',
    people: async () => ({ people: [{ id: 'p_kabir', name: 'Kabir', group: 'Product' }], devices: [{ id: 'd_kabir', person_id: 'p_kabir' }] }),
    settings: async () => ({ guidelines: '', goals: [] }),
    send: async (to, text) => (sent.push(text), { id: `m_${String(sent.length).padStart(24, '0')}` }),
  };
  const runBase = tmp();
  const answerer = new Answerer({ home, backend, env, runBase });
  let n = 0;
  const ask = async (a = answerer) => (await a.handle({ id: `m_${(Date.now().toString(16) + n++).padStart(24, '0')}`, from: 'p_kabir', from_device: 'd_kabir', kind: 'question', text: 'When is launch?', reply_to: null, sent_at: Date.now(), verified: true })).record;
  return { home, person, env, at, set, starts, sent, cards, ask, answerer, backend, runBase, told: () => fs.readFileSync(path.join(home, 'answerer', 'log.jsonl'), 'utf8') };
}
/** Which login answered each start: an account's name, or 'claude-code'. */
const by = l => l.starts().map(s => s.account ?? 'claude-code');

describe('an answer on a laptop with ccd', () => {
  it('goes out on one of the person’s accounts with nothing set up, also when their Claude Code isn’t signed in', async () => {
    const l = laptop({ signedIn: false });
    const r = await l.ask();
    assert.equal(r.status, 'sent', r.error);
    assert.deepEqual([by(l), l.sent.length], [['work'], 1]);
    const [s] = l.starts();
    assert.match(s.env.CLAUDE_CONFIG_DIR, /\/telepathy-answer-[^/]+\/claude$/);
    assert.doesNotMatch(JSON.stringify(s.args), /PLANTED/, 'none of the person’s own ccd words are in a locked run');
    assert.deepEqual(Object.keys(s.env).filter(k => /^(CCD_|ANTHROPIC_|CLAUDE_CODE_OAUTH)/.test(k)), []);
    assert.deepEqual(fs.readdirSync(l.runBase), [], 'nothing is left behind');
  });

  it('without ccd, or with one that can’t be used, it’s the laptop’s Claude Code login as ever, and nobody hears about ccd', async () => {
    for (const how of [{ ccd: 'none' }, { version: '1.14.1' }, { accounts: {} }]) {
      const l = laptop(how);
      const r = await l.ask();
      assert.deepEqual([r.status, by(l)], ['sent', ['claude-code']], JSON.stringify(how));
      assert.equal(l.starts()[0].env.CLAUDE_CONFIG_DIR, undefined);
      assert.doesNotMatch(l.told() + l.sent.join(), /ccd/);
      assert.doesNotMatch(loginWords(l.home, undefined, l.env), /ccd/);
    }
  });

  it('ccd that fails at the start, in any way, is followed by the laptop’s Claude Code login in the same answer', async () => {
    const broken = { crashes: 'echo "Traceback" >&2; exit 1', 'has no room': 'exit 75', 'says nothing': 'exit 0', 'writes rubbish': 'echo "not json"; exit 0', 'was killed': 'kill -9 $$' };
    await Promise.all(
      Object.entries(broken).map(async ([what, ccd]) => {
        const l = laptop({ ccd });
        const r = await l.ask();
        assert.deepEqual([r.status, by(l), l.sent.length], ['sent', ['claude-code'], 1], what);
      }),
    );
  });

  it('an account used up halfway: the next one answers, one answer is sent, and the used-up one isn’t tried again for a while', async () => {
    const l = laptop({ accounts: { work: 'limit', mine: 'ok' } });
    assert.equal((await l.ask()).status, 'sent');
    assert.deepEqual([by(l), l.sent.length], [['work', 'mine'], 1]);
    assert.equal((await l.ask()).status, 'sent');
    assert.deepEqual(by(l), ['work', 'mine', 'mine']);
    assert.doesNotMatch(l.sent.join(), /limit/);
  });

  it('an answer with an email address or a package’s version in it goes: this way Claude Code has no address of the account’s to give', async () => {
    const l = laptop();
    fs.writeFileSync(path.join(l.person, 'says'), 'Write to help@acme.example, and use react@18.2.0.');
    assert.equal((await l.ask()).status, 'sent');
    assert.match(l.sent[0], /help@acme\.example/);
  });

  it('every account used up or signed out: the laptop’s Claude Code login answers', async () => {
    const l = laptop({ accounts: { work: 'limit', mine: 'signed-out' } });
    assert.equal((await l.ask()).status, 'sent');
    assert.deepEqual(by(l), ['work', 'mine', 'claude-code']);
  });

  it('nothing left at all: one plain line on the card says so, and nothing is sent', async () => {
    const l = laptop({ accounts: { work: 'limit' }, signedIn: false });
    const r = await l.ask();
    assert.deepEqual([r.status, r.error, l.sent.length], ['failed', `${CCD_FULL}, and Claude Code isn’t signed in on this laptop`, 0]);
    const none = laptop({ ccd: 'none', signedIn: false });
    assert.equal((await none.ask()).error, SIGNED_OUT);
  });

  it('ccd added, updated or removed while Telepathy runs: the next answer goes the right way', async () => {
    const l = laptop();
    const ccd = fs.readFileSync(l.at, 'utf8');
    fs.rmSync(l.at);
    await l.ask();
    fs.writeFileSync(l.at, ccd, { mode: 0o755 });
    await l.ask();
    fs.rmSync(l.at);
    assert.equal((await l.ask()).status, 'sent');
    assert.deepEqual(by(l), ['claude-code', 'work', 'claude-code']);
  });

  it('a login saved for the agent, and a Claude the person chose, are never replaced by ccd', async () => {
    const plain = laptop({ locks: { claude: ['claude'] } });
    assert.equal((await plain.ask()).status, 'sent');
    assert.deepEqual(by(plain), ['claude-code'], '`telepathy locks claude claude` leaves ccd out');
    const saved = laptop();
    fs.writeFileSync(path.join(saved.home, 'answerer-login'), 'sk-ant-oat01-made-up-0123456789', { mode: 0o600 });
    await saved.ask();
    assert.equal(saved.starts().every(s => s.account === null), true);
  });

  it('ccd named by the person: the same accounts and the same lock, never another login; too old, it says the one thing to do', async () => {
    const l = laptop({ locks: { claude: ['ccd', '200'] } });
    l.env.PATH = `${path.dirname(l.at)}:${l.env.PATH}`;
    assert.equal((await l.ask()).status, 'sent');
    assert.deepEqual(by(l), ['work']);
    assert.doesNotMatch(JSON.stringify(l.starts()[0].args), /PLANTED/);
    l.set({ accounts: { work: 'limit' } });
    assert.deepEqual([(await l.ask()).error, by(l).includes('claude-code')], [CCD_FULL, false]);
    const old = laptop({ version: '1.14.1', locks: { claude: ['ccd'] } });
    old.env.PATH = `${path.dirname(old.at)}:${old.env.PATH}`;
    assert.deepEqual([(await old.ask()).error, old.starts()], ['ccd 1.14.1 is too old for this. Run `ccd update` once, then your agent can answer', []]);
    // One that can't say its version could be an old one, which would let the person's own words in: never started.
    const mute = laptop({ locks: { claude: ['ccd'] } });
    fs.writeFileSync(mute.at, fs.readFileSync(mute.at, 'utf8').replace("if (args[0] === 'version') {", "if (args[0] === 'version') { process.exit(1);"), { mode: 0o755 });
    assert.match((await mute.ask()).error, /didn’t say which version it is, so it wasn’t started/);
    const gone = laptop({ ccd: 'none', locks: { claude: ['ccd'] } });
    assert.match((await gone.ask()).error, /^ccd isn’t on this laptop\./);
    assert.deepEqual([mute.starts(), gone.starts()], [[], []]);
    assert.match(loginSaid(gone.home, undefined, gone.env) ?? loginWords(gone.home, undefined, gone.env), /ccd isn’t on this laptop/);
    // Claude Code itself failing is said as that, not as accounts with no room.
    const refuses = laptop({ locks: { claude: ['ccd'] } });
    fs.writeFileSync(path.join(refuses.person, 'bin', 'claude'), '#!/bin/sh\necho "error: unknown option" >&2\nexit 1\n', { mode: 0o755 });
    const said = (await refuses.ask()).error;
    assert.notEqual(said, CCD_FULL);
    assert.match(said, /never reported its start/);
  });

  it('ccd that never gets to Claude Code: past its time, the laptop’s Claude Code login answers, with time left for it', async () => {
    const l = laptop({ ccd: 'exec sleep 20' });
    const t = Date.now();
    const r = await l.ask(new Answerer({ home: l.home, backend: l.backend, env: l.env, runBase: l.runBase, ccdStartMs: 1000 }));
    assert.deepEqual([r.status, by(l)], ['sent', ['claude-code']], r.error);
    assert.ok(Date.now() - t < 10_000);
    // It used up nearly all the time there is: the next login still gets a fair try.
    const late = laptop({ ccd: 'exec sleep 20' });
    const r2 = await late.ask(new Answerer({ home: late.home, backend: late.backend, env: late.env, runBase: late.runBase, timeoutMs: 5000 }));
    assert.equal(r2.status, 'sent', r2.error);
  });

  it('nothing else in the helper waits while ccd says its version', async () => {
    const l = laptop();
    fs.writeFileSync(l.at, fs.readFileSync(l.at, 'utf8').replace("if (args[0] === 'version') {", "if (args[0] === 'version') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);"), { mode: 0o755 });
    let longest = 0;
    let last = performance.now();
    const tick = setInterval(() => ((longest = Math.max(longest, performance.now() - last)), (last = performance.now())), 20);
    const r = await l.ask();
    clearInterval(tick);
    assert.deepEqual([r.status, by(l)], ['sent', ['work']], r.error);
    assert.ok(longest < 1000, `everything stood still for ${Math.round(longest)} ms`);
  });

  it('“Files used” is what the account that answered read, never what a used-up one did', async () => {
    const l = laptop({ accounts: { work: 'limit', mine: 'ok' } });
    const claude = path.join(l.person, 'bin', 'claude');
    // Each start writes what its reader would: a file named after its account.
    fs.writeFileSync(claude, fs.readFileSync(claude, 'utf8').replace("const how = own", "const rc = JSON.parse(fs.readFileSync(JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers['telepathy-reader'].args.at(-1), 'utf8')); fs.appendFileSync(rc.log, JSON.stringify({ at: Date.now(), run: rc.run, tool: 'read', ok: true, path: rc.folders[0] + '/' + account + '.md', shown: 'notes/' + account + '.md' }) + '\\n');\nconst how = own"), { mode: 0o755 });
    assert.equal((await l.ask()).status, 'sent');
    assert.deepEqual(by(l), ['work', 'mine']);
    const reads = l.answerer.reads(l.answerer.list()[0].run);
    assert.deepEqual(reads.map(r => r.shown), ['notes/mine.md']);
  });

  it('locks changed while ccd is still looking for an account: the answer stops, and no other login is tried', async () => {
    const l = laptop({ ccd: 'exec sleep 20' });
    const going = l.ask();
    await new Promise(r => setTimeout(r, 1500));
    writeLocks(l.home, { ...readLocks(l.home).locks, folders: [] });
    const t = Date.now();
    const r = await going;
    assert.ok(Date.now() - t < 5000);
    assert.deepEqual([r.status === 'sent', l.starts(), l.sent], [false, [], []]);
  });

  it('what setup, join and `telepathy locks` say: signed in, how, and how to keep to the plain login', () => {
    const l = laptop({ signedIn: false });
    assert.equal(loginFirst(l.home, undefined, l.env), null, 'nobody with ccd is told to sign in');
    assert.equal(loginWords(l.home, undefined, l.env), CCD_WORDS);
    assert.equal(loginSaid(l.home, undefined, l.env), CCD_HELLO, 'setup and join say it once');
    writeLocks(l.home, { ...readLocks(l.home).locks, claude: ['claude'] });
    assert.equal(loginSaid(l.home, undefined, l.env), LOGIN_FIRST, 'kept to the plain login, that one has to be signed in');
    const none = laptop({ ccd: 'none', signedIn: false });
    assert.equal(loginSaid(none.home, undefined, none.env), LOGIN_FIRST);
    // ccd here but too old, and no other login: the one step that fixes it. Kept to the plain login, that one's step.
    const old = laptop({ version: '1.14.1', signedIn: false });
    const chat = { ...old.env, PATH: `${path.dirname(old.at)}:${old.env.PATH}`, CCD_ACCOUNT: 'work' };
    assert.equal(loginSaid(old.home, undefined, chat), LOGIN_FIRST_OLD_CCD);
    assert.equal(loginSaid(old.home, { ...DEFAULT_LOCKS, claude: ['claude'] }, chat), LOGIN_FIRST_CCD);
    const plain = laptop({ ccd: 'none' });
    assert.equal(loginSaid(plain.home, undefined, plain.env, 'linux'), null, 'ccd is never mentioned where it can’t run');
  });
});
