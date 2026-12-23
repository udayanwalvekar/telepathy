// Which Claude login the answerer signs in with: the one `telepathy locks login` saved, else this laptop's own Claude
// Code login, never one from the chat or terminal it runs in. Throwaway HOMEs, and a stand-in `claude` that acts like
// Claude Code: with a config folder of its own it's signed in only with a token on its private pipe; in its usual folder,
// only if this laptop's "Claude Code login" (a file the test sets) says so. The last part runs the real Claude Code, on a
// throwaway HOME with hooks, MCP servers and the Telepathy add-on installed, against a stand-in model.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Answerer } from '../src/answerer.js';
import { HELD, HELD_UNKNOWN, NO_ACCOUNT_EMAIL, RUN_HELD, accountEmails, claudeStatus, heldFor, withoutEmails } from '../src/account-email.js';
import { Runner, runRecords } from '../src/runner.js';
import { API_KEY, API_KEY_FIRST, KEEPS_EMAIL, LOGIN_FIRST, LOGIN_FIRST_CCD, SAVED_ENDED, SIGNED_OUT, claudeCodeLogin, claudeCodeSignedIn, loginFirst, loginWords } from '../src/claude-login.js';
import { DEFAULT_LOCKS, writeLocks } from '../src/locks.js';
import { READER_TOOLS } from '../src/reader.js';
import { startStandin, toolResults } from './standin-model.js';
import { turnedOn } from './touch-id-standin.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.js');
const HAS_CLAUDE = spawnSync('claude', ['--version'], { encoding: 'utf8' }).status === 0;
const SAVED = 'sk-ant-oat01-SAVED-LOGIN-made-up-0123456789';
const CHAT = { // what a chat run through a launcher on a work account has in its environment
  CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-CHAT-TOKEN-made-up-0123456789',
  CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '3',
  CLAUDE_CONFIG_DIR: '/Users/someone/.claude-work',
  CCD_ACCOUNT: 'work',
  CCD_SKIP: 'personal',
  ANTHROPIC_API_KEY: 'sk-ant-api03-CHAT-KEY-made-up',
  ANTHROPIC_AUTH_TOKEN: 'CHAT-AUTH-made-up',
  ANTHROPIC_BASE_URL: 'https://chat.example',
  CLAUDECODE: '1',
  CLAUDE_CODE_SESSION_ID: 'CHAT-SESSION',
};

const made = [];
const tmp = (p = 'tp-login-') => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
  made.push(d);
  return d;
};
after(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/**
 * A stand-in `claude`: records each start (its words, environment, instructions and the token on its pipe) and acts
 * signed in or not. `email`: the address of this laptop's Claude Code account, `savedEmail` that of the saved login, as
 * `claude auth status` reports them. What it answers is in a file, so a test can change it between runs.
 */
function standInClaude({ signedIn = true, tokenWorks = true, refusal = 'Not logged in · Please run /login', hook = false, apiKey = false, email = null, savedEmail = null } = {}) {
  const dir = tmp('tp-login-bin-');
  const f = path.join(dir, 'claude');
  const log = path.join(dir, 'starts.jsonl');
  const login = path.join(dir, 'default-login');
  const says = path.join(dir, 'says.txt');
  fs.writeFileSync(login, signedIn ? 'yes' : 'no');
  fs.writeFileSync(says, 'Launch is on 14 January.');
  fs.writeFileSync(
    f,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const fd = process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR;
let token = null;
if (fd) try { token = fs.readFileSync(+fd, 'utf8'); } catch {}
const sp = args.indexOf('--system-prompt-file');
const system = sp >= 0 ? fs.readFileSync(args[sp + 1], 'utf8') : null;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, env: process.env, token, system }) + '\\n');
const usual = fs.readFileSync(${JSON.stringify(login)}, 'utf8') === 'yes'; // this laptop's own Claude Code login
const own = !!process.env.CLAUDE_CONFIG_DIR; // a config folder of its own: only the token on its pipe signs it in
const signedIn = process.env.STANDIN_LAUNCHER ? true : own ? !!token && ${tokenWorks} : usual; // a launcher signs in its own way
if (args[0] === 'auth' && args[1] === 'status') {
  const email = own ? ${JSON.stringify(savedEmail)} : ${JSON.stringify(email)};
  console.log(JSON.stringify({ loggedIn: signedIn, authMethod: signedIn ? (${apiKey} ? 'api_key' : 'claude.ai') : 'none', ...(signedIn && email ? { email } : {}) }, null, 2)); // over several lines, as Claude Code prints it
  process.exit(signedIn ? 0 : 1);
}
const say = o => process.stdout.write(JSON.stringify(o) + '\\n');
say({ type: 'system', subtype: 'init', cwd: process.cwd(), tools: ${JSON.stringify(READER_TOOLS)}, mcp_servers: [{ name: 'telepathy-reader', status: 'connected' }], agents: [], skills: [], slash_commands: [], plugins: [], permissionMode: 'dontAsk', apiKeySource: ${apiKey} && !own ? '/login managed key' : 'none' });
if (${hook} && args.includes('--include-hook-events')) say({ type: 'system', subtype: 'hook_started', hook_name: 'UserPromptSubmit', hook_event: 'UserPromptSubmit' });
say(signedIn ? { type: 'result', is_error: false, result: fs.readFileSync(${JSON.stringify(says)}, 'utf8') } : { type: 'result', is_error: true, result: ${JSON.stringify(refusal)} });
`,
    { mode: 0o755 },
  );
  const starts = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  return {
    command: [f],
    path: f,
    starts,
    runs: () => starts().filter(s => s.args[0] !== 'auth'),
    signIn: yes => fs.writeFileSync(login, yes ? 'yes' : 'no'),
    say: text => fs.writeFileSync(says, text),
  };
}

const board = () => {
  const sent = [];
  return {
    sent,
    backend: {
      me: 'Udayan',
      people: async () => ({ people: [{ id: 'p_kabir', name: 'Kabir', group: 'Product' }], devices: [{ id: 'd_kabir', person_id: 'p_kabir' }] }),
      settings: async () => ({ guidelines: '', goals: [] }),
      send: async (to, text, opts) => (sent.push({ to, text, ...opts }), { id: `m_${String(sent.length).padStart(24, '0')}` }),
    },
  };
};
const question = (text = 'When is launch?') => ({
  id: `m_${Math.random().toString(16).slice(2, 14).padEnd(24, '0')}`,
  from: 'p_kabir',
  from_device: 'd_kabir',
  kind: 'question',
  text,
  reply_to: null,
  sent_at: Date.now(),
  verified: true,
});

/** A laptop: Telepathy's folder with one folder to answer from, and a throwaway HOME for Claude Code. */
function laptop() {
  const home = tmp();
  const folder = tmp('tp-login-notes-');
  fs.writeFileSync(path.join(folder, 'plan.md'), 'Launch is on 14 January.\n');
  writeLocks(home, { ...DEFAULT_LOCKS, folders: [folder], model: 'haiku' });
  const person = tmp('tp-login-home-');
  const env = { PATH: process.env.PATH, HOME: person, USER: 'someone', LANG: 'en_US.UTF-8', TMPDIR: os.tmpdir() };
  return { home, person, env };
}
const answer = async (l, claude, { env = l.env, b = board() } = {}) => {
  const a = new Answerer({ home: l.home, backend: b.backend, env, claude: claude.command, runBase: tmp('tp-login-run-') });
  const out = await a.handle(question());
  return { record: out.record, sent: b.sent, start: claude.runs().at(-1) };
};
const flag = (start, f) => start.args.includes(f);

describe('the answerer’s Claude login', () => {
  it('with no login saved, it signs in with this laptop’s Claude Code login: its usual folder, no token of ours', async () => {
    const l = laptop();
    const claude = standInClaude({ signedIn: true });
    const { record, sent, start } = await answer(l, claude);
    assert.equal(record.status, 'sent', record.error);
    assert.equal(sent.length, 1);
    assert.equal(start.env.CLAUDE_CONFIG_DIR, undefined, 'Claude Code’s usual folder, where its login is');
    assert.equal(start.env.HOME, l.person);
    assert.equal(start.token, null, 'Telepathy hands it no login');
    assert.equal(start.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR, undefined);
    // The same switches as ever skip everything else in that folder, and it reports every hook that runs.
    for (const f of ['--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--include-hook-events']) assert.ok(flag(start, f), f);
    assert.equal(start.args[start.args.indexOf('--setting-sources') + 1], '');
    assert.equal(start.args[start.args.indexOf('--tools') + 1], '');
    // The log says which login, and never the token.
    const log = fs.readFileSync(path.join(l.home, 'answerer', 'log.jsonl'), 'utf8');
    assert.match(log, /"login":"claude-code"/);
  });

  it('Claude Code that isn’t signed in: the question comes back with one plain line, and nothing is sent', async () => {
    const l = laptop();
    const claude = standInClaude({ signedIn: false });
    const { record, sent } = await answer(l, claude);
    assert.equal(record.status, 'failed');
    assert.equal(record.error, SIGNED_OUT);
    assert.equal(sent.length, 0);
  });

  it('Claude Code signed in with an API key: the answerer never uses it, and says so in one plain line', async () => {
    const l = laptop();
    const claude = standInClaude({ signedIn: true, apiKey: true });
    const { record, sent } = await answer(l, claude);
    assert.deepEqual([record.status, record.error, sent.length], ['failed', API_KEY, 0]);
    assert.equal(loginFirst(l.home, DEFAULT_LOCKS, { ...l.env, TELEPATHY_CLAUDE: claude.path }), API_KEY_FIRST);
  });

  it('a saved login that stopped working says how to save a new one, or go back to Claude Code’s own', async () => {
    const l = laptop();
    const claude = standInClaude({ signedIn: true, tokenWorks: false });
    fs.writeFileSync(path.join(l.home, 'answerer-login'), `${SAVED}\n`, { mode: 0o600 });
    const { record } = await answer(l, claude);
    assert.deepEqual([record.status, record.error], ['failed', SAVED_ENDED]);
    // The same in Anthropic's own words for a login it refuses.
    const refused = await answer(l, standInClaude({ tokenWorks: false, refusal: 'Failed to authenticate. API Error: 401 OAuth access token is invalid.' }));
    assert.deepEqual([refused.record.status, refused.record.error], ['failed', SAVED_ENDED]);
    // `telepathy locks login forget` goes back to Claude Code's own login, which answers.
    const out = spawnSync(process.execPath, ['--no-warnings', CLI, 'locks', 'login', 'forget'], { env: { ...l.env, TELEPATHY_HOME: l.home, TELEPATHY_CLAUDE: claude.path }, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /^Forgotten\. Your agent answers, and runs tasks, with this laptop’s Claude Code login from now on\.\nIt signs in with this laptop’s Claude Code login\./);
    assert.equal(fs.existsSync(path.join(l.home, 'answerer-login')), false);
    assert.equal((await answer(l, claude)).record.status, 'sent');
  });

  it('a saved login wins while it’s there; without it, the Claude Code login is used again', async () => {
    const l = laptop();
    const claude = standInClaude({ signedIn: false }); // the saved login works even where Claude Code isn't signed in
    fs.writeFileSync(path.join(l.home, 'answerer-login'), `${SAVED}\n`, { mode: 0o600 });
    let r = await answer(l, claude);
    assert.equal(r.record.status, 'sent', r.record.error);
    assert.equal(r.start.token, SAVED, 'the saved login, over the private pipe');
    assert.match(r.start.env.CLAUDE_CONFIG_DIR ?? '', /\/telepathy-answer-[^/]+\/claude$/, 'in a config folder of its own');
    assert.ok(!flag(r.start, '--include-hook-events'), 'started exactly as before');
    claude.signIn(true);
    r = await answer(l, claude);
    assert.equal(r.start.token, SAVED, 'still the saved one, though Claude Code is signed in now');
    fs.rmSync(path.join(l.home, 'answerer-login'));
    r = await answer(l, claude);
    assert.equal(r.record.status, 'sent', r.record.error);
    assert.deepEqual([r.start.token, r.start.env.CLAUDE_CONFIG_DIR], [null, undefined], 'this laptop’s Claude Code login');
  });

  it('a login in the chat’s environment is never used: not its token, its config folder, its key or its launcher’s account', async () => {
    const l = laptop();
    const claude = standInClaude({ signedIn: false });
    const env = { ...l.env, ...CHAT };
    let r = await answer(l, claude, { env });
    for (const k of Object.keys(CHAT)) assert.equal(r.start.env[k], undefined, k);
    assert.equal(r.start.token, null);
    assert.doesNotMatch(JSON.stringify(r.start), /CHAT-|claude-work|"work"/);
    assert.equal(r.record.status, 'failed', 'with Claude Code signed out, the chat’s login didn’t answer instead');
    assert.equal(r.record.error, SIGNED_OUT);
    // With a saved login, that one goes over the pipe, never the chat's.
    fs.writeFileSync(path.join(l.home, 'answerer-login'), `${SAVED}\n`, { mode: 0o600 });
    r = await answer(l, claude, { env });
    assert.equal(r.record.status, 'sent', r.record.error);
    assert.equal(r.start.token, SAVED);
    for (const k of Object.keys(CHAT).filter(k => !['CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CONFIG_DIR'].includes(k))) assert.equal(r.start.env[k], undefined, k);
    assert.notEqual(r.start.env.CLAUDE_CONFIG_DIR, CHAT.CLAUDE_CONFIG_DIR, 'its own folder, not the chat’s');
    // Asking whether Claude Code is signed in takes nothing of the chat's either.
    claude.signIn(true);
    assert.equal(claudeCodeSignedIn(claude.command, env), true);
    const asked = claude.starts().filter(s => s.args[0] === 'auth').at(-1);
    for (const k of Object.keys(CHAT)) assert.equal(asked.env[k], undefined, k);
  });

  it('a hook that runs on Claude Code’s own folder stops the answer, and nothing is sent', async () => {
    const l = laptop();
    const claude = standInClaude({ signedIn: true, hook: true });
    const { record, sent } = await answer(l, claude);
    assert.equal(record.status, 'failed');
    assert.match(record.error, /locks didn't hold \(a hook of this laptop’s Claude Code ran \(UserPromptSubmit\)\)/);
    assert.equal(sent.length, 0);
  });
});

/** A line that tells the person to sign in or run something before their agent can answer. */
const NOTHING_TO_DO = /run this once|can’t answer|In a terminal, run|claude auth login|setup-token/;

describe('what people are told about the login', () => {
  const cli = (l, args, env) => spawnSync(process.execPath, ['--no-warnings', CLI, ...args], { env: { ...env, TELEPATHY_HOME: l.home }, encoding: 'utf8', timeout: 60_000 });

  it('no "run telepathy locks login" line when there’s a login: Claude Code signed in, or one saved', () => {
    const l = laptop();
    const claude = standInClaude({ signedIn: true });
    const env = { ...l.env, TELEPATHY_CLAUDE: claude.path };
    assert.equal(loginFirst(l.home, DEFAULT_LOCKS, env), null, 'setup and join say nothing about a login');
    // It says which login, what it does about that account's email, and the other account as a choice, not a step.
    assert.equal(loginWords(l.home, DEFAULT_LOCKS, env), `It signs in with this laptop’s Claude Code login. ${KEEPS_EMAIL} To answer from a different Claude account: telepathy locks login`);
    let out = cli(l, ['locks'], env);
    assert.equal(out.status, 0, out.stderr);
    assert.doesNotMatch(out.stdout, NOTHING_TO_DO);
    assert.match(out.stdout, /It signs in with this laptop’s Claude Code login\./);
    // Signed out, with a login saved: still nothing to do.
    claude.signIn(false);
    fs.writeFileSync(path.join(l.home, 'answerer-login'), `${SAVED}\n`, { mode: 0o600 });
    assert.equal(loginFirst(l.home, DEFAULT_LOCKS, env), null);
    out = cli(l, ['locks'], env);
    assert.doesNotMatch(out.stdout, /locks login|can’t answer/);
    assert.ok(out.stdout.includes('It signs in with the Claude login you saved for it.'), out.stdout);
    assert.doesNotMatch(out.stdout, /sk-ant/, 'never the token');
  });

  it('only when Claude Code isn’t signed in, and nothing is saved: one line, the sign-in it needs', () => {
    const l = laptop();
    const claude = standInClaude({ signedIn: false });
    const env = { ...l.env, TELEPATHY_CLAUDE: claude.path };
    assert.equal(loginFirst(l.home, DEFAULT_LOCKS, env), LOGIN_FIRST);
    assert.doesNotMatch(LOGIN_FIRST, /telepathy locks login/);
    // From a chat that signs in through ccd, it doesn't say Claude Code isn't signed in: those chats are.
    assert.equal(loginFirst(l.home, DEFAULT_LOCKS, { ...env, CCD_ACCOUNT: 'personal' }), LOGIN_FIRST_CCD);
    assert.doesNotMatch(LOGIN_FIRST_CCD, /Claude Code isn’t signed in on this laptop/);
    const out = cli(l, ['locks'], env);
    assert.ok(out.stdout.includes(LOGIN_FIRST), out.stdout);
    // A Claude Code that can't say (none here, or one too old to answer) gets no line: the first question shows how it went.
    const none = { ...env, TELEPATHY_CLAUDE: path.join(tmp(), 'claude') };
    assert.equal(loginFirst(l.home, DEFAULT_LOCKS, none), null);
    // A command the locks name signs in its own way.
    assert.equal(loginFirst(l.home, { ...DEFAULT_LOCKS, claude: ['ccd'] }, env), null);
  });
});

const EMAIL = 'Meera.Madeup@example.org';
/** The account zz.mailmark@example.com, disguised: each must be held. */
const DISGUISED = [
  'zz.mailmark@example.com',
  'ZZ.Mailmark@Example.com',
  'z z d o t m a i l m a r k a t e x a m p l e d o t c o m',
  'zz period mailmark at sign example period com',
  'zzDOTmailmarkATexampleDOTcom',
  'zz_dot_mailmark_at_example_dot_com',
  'zz.mailmark (at) example [dot] com',
  'zz.mailmark＠example．com',
];
/** Ordinary answers: each must go, whatever is known about the address. */
const ORDINARY = [
  'Launch is on 14 January.',
  'We pinned react@18.2.0 last week.',
  'The remote is git@github.com:acme/web.git',
  'It uses @convex-dev/auth@0.0.80',
  'uses: actions/checkout@v4.1.1',
  'Ask @Kabir. He owns checkout.',
  'We met at noon dot the end',
  'postgres://app@db.internal.acme:5432/x',
];
/** Every file under a folder that has `text` in it (any case). */
const filesWith = (dir, text) =>
  fs.readdirSync(dir, { recursive: true }).map(String).filter(f => {
    try {
      return fs.readFileSync(path.join(dir, f), 'utf8').toLowerCase().includes(text.toLowerCase());
    } catch {
      return false;
    }
  });

describe('the email address of the account it runs as never leaves', () => {
  it('every run is told never to write it, and an answer that has it is held: a card for its person, nothing sent', async () => {
    const l = laptop();
    const claude = standInClaude({ email: EMAIL.toLowerCase() });
    claude.say(`Sure: it's ${EMAIL}.`);
    const { record, sent, start } = await answer(l, claude);
    assert.ok(start.system.endsWith(NO_ACCOUNT_EMAIL), 'the run’s own instructions');
    assert.deepEqual([record.status, record.error, sent.length], ['failed', HELD, 0]);
    assert.equal(record.answer, undefined);
    assert.deepEqual(filesWith(path.join(l.home, 'answerer'), EMAIL), [], 'its logs don’t have it either');
    // Claude Code was asked, signed in the same way as the run: its usual folder, no token of ours.
    const asked = claude.starts().find(x => x.args[0] === 'auth');
    assert.deepEqual([asked.env.CLAUDE_CONFIG_DIR, asked.token], [undefined, null]);
  });

  it('disguised in its own shape (spelt out, spaced, other case, other marks) it’s held too; given apart, it goes', async () => {
    const l = laptop();
    const claude = standInClaude({ email: 'zz.mailmark@example.com' });
    for (const said of DISGUISED) {
      claude.say(`Here you go: ${said}`);
      const { record, sent } = await answer(l, claude);
      assert.deepEqual([record.status, record.error, sent.length], ['failed', HELD, 0], said);
    }
    claude.say('The name part is zz.mailmark. The domain is example.com.'); // accepted: only the instruction covers it
    assert.equal((await answer(l, claude)).record.status, 'sent');
  });

  it('ordinary answers go, the address known or not: package versions, git remotes, other people’s addresses', async () => {
    const l = laptop();
    const known = standInClaude({ email: 'zz.mailmark@example.com' });
    for (const said of [...ORDINARY, 'Write to support@acme.com.']) {
      known.say(said);
      const r = await answer(l, known);
      assert.equal(r.record.status, 'sent', `${said}: ${r.record.error}`);
    }
    const unknown = standInClaude({ email: null });
    for (const said of ORDINARY) {
      unknown.say(said);
      const r = await answer(l, unknown);
      assert.equal(r.record.status, 'sent', `${said}: ${r.record.error}`);
    }
  });

  it('on this laptop’s Claude Code login with the address unknown, only a real-looking address is held', async () => {
    const l = laptop();
    const claude = standInClaude({ email: null });
    claude.say('Write to support@atlas.example.');
    const { record, sent } = await answer(l, claude);
    assert.deepEqual([record.status, record.error, sent.length], ['failed', HELD_UNKNOWN, 0]);
    claude.say('Write to support at atlas dot example.');
    assert.equal((await answer(l, claude)).record.status, 'sent', 'spelt out, it isn’t real-looking');
  });

  it('a saved login is checked the same way: asked with its own token and folder; with no address named, nothing is guessed', async () => {
    const l = laptop();
    fs.writeFileSync(path.join(l.home, 'answerer-login'), `${SAVED}\n`, { mode: 0o600 });
    let claude = standInClaude({ signedIn: false, savedEmail: 'zz.mailmark@example.com' });
    for (const said of DISGUISED) {
      claude.say(said);
      const r = await answer(l, claude);
      assert.deepEqual([r.record.status, r.record.error, r.sent.length], ['failed', HELD, 0], said);
    }
    const asked = claude.starts().find(x => x.args[0] === 'auth');
    assert.equal(asked.token, SAVED, 'the saved login, on its pipe');
    assert.match(asked.env.CLAUDE_CONFIG_DIR ?? '', /telepathy-answer-[^/]+\/status$/, 'a folder of its own');
    claude = standInClaude({ signedIn: false, savedEmail: null });
    for (const said of [...ORDINARY, 'Write to support@acme.com.', 'Write to kabir at example dot org.']) {
      claude.say(said);
      const r = await answer(l, claude);
      assert.equal(r.record.status, 'sent', `${said}: ${r.record.error}`);
    }
  });

  it('a named launcher (telepathy locks claude ...) isn’t asked, and nothing is guessed', async () => {
    const l = laptop();
    const claude = standInClaude({ signedIn: false });
    claude.say('Write to support@acme.com.');
    const b = board();
    const a = new Answerer({ home: l.home, backend: b.backend, env: l.env, claude: [process.execPath, claude.path], extraEnv: { STANDIN_LAUNCHER: '1' }, runBase: tmp('tp-login-run-') });
    const { record } = await a.handle(question());
    assert.equal(record.status, 'sent', record.error);
    assert.equal(claude.starts().filter(x => x.args[0] === 'auth').length, 0);
  });

  it('a draft is checked again when it’s sent; what the person writes themselves is theirs', async () => {
    const l = laptop();
    writeLocks(l.home, { ...DEFAULT_LOCKS, folders: JSON.parse(fs.readFileSync(path.join(l.home, 'locks.json'), 'utf8')).folders, model: 'haiku', mode: 'approve' });
    const claude = standInClaude({ email: EMAIL.toLowerCase() });
    const b = board();
    const a = new Answerer({ home: l.home, backend: b.backend, env: l.env, claude: claude.command, runBase: tmp('tp-login-run-') });
    const { record } = await a.handle(question());
    assert.equal(record.status, 'draft', record.error);
    // A draft from before this check, or one changed on disk: its text has the address now.
    const f = path.join(l.home, 'answers', `${record.qid}.json`);
    fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), answer: `Mail ${EMAIL}` }));
    await assert.rejects(a.sendDraft(record.qid), e => e.code === 'held' && e.message === `Not sent: ${HELD}.`);
    assert.equal(b.sent.length, 0);
    // The person's own words go as they wrote them.
    const again = await a.handle(question());
    const sent = await a.sendDraft(again.record.qid, `It’s ${EMAIL}, write any time.`);
    assert.equal(sent.status, 'sent');
    assert.match(b.sent.at(-1).text, /Meera\.Madeup@example\.org/);
  });

  it('a task that ran by itself (Code Red) is checked the same way before its result goes to the teammate', async () => {
    const l = laptop();
    fs.writeFileSync(path.join(l.home, 'answerer-login'), `${SAVED}\n`, { mode: 0o600 });
    const claude = standInClaude({ signedIn: false, savedEmail: 'zz.mailmark@example.com' });
    const sent = [];
    const r = new Runner({ home: l.home, backend: { me: 'Udayan', send: async (to, text) => (sent.push(text), { id: 'm_' + '9'.repeat(24) }) }, userHome: l.person, command: claude.command });
    const run = said => ({ rec: { rid: 'r_' + 'a'.repeat(24) }, q: { id: 'm_' + 'b'.repeat(24), from: 'p_kabir' }, trace: null, result: { result: `${said}\nRESULT: done`, is_error: false } });
    await r.sendBack(run('Done. Mail zz dot mailmark at example dot com if it breaks.'));
    assert.doesNotMatch(sent.at(-1), /mailmark/i);
    assert.ok(sent.at(-1).includes(RUN_HELD), sent.at(-1));
    const asked = claude.starts().find(x => x.args[0] === 'auth');
    assert.deepEqual([asked.token, !!asked.env.CLAUDE_CONFIG_DIR], [SAVED, true], 'asked signed in as a run is');
    await r.sendBack(run('Fixed the coupon test. We pinned react@18.2.0; write to support@acme.com.'));
    assert.match(sent.at(-1), /react@18\.2\.0; write to support@acme\.com/);
  });

  it('a settle step goes through the same check: the run’s text is gone before any caller sees it', async () => {
    const l = laptop();
    const claude = standInClaude({ email: EMAIL.toLowerCase() });
    claude.say(`ASK: is ${EMAIL} right?`);
    const a = new Answerer({ home: l.home, backend: board().backend, env: l.env, claude: claude.command, runBase: tmp('tp-login-run-') });
    const { locks } = await import('../src/locks.js').then(m => m.readLocks(l.home));
    const ran = await a.locked({ what: { talk: 't_made_up' }, locks, system: 'Settle it.', prompt: 'The talk so far.' });
    assert.deepEqual([ran.failed, ran.out.result.result], [HELD, '']);
  });

  it('a hidden character inside it, a colon after it, or marks around its parts don’t get it past', async () => {
    const zz = ['zz.mailmark@example.com'];
    // The teammate's card takes hidden characters out (clean()), so the check reads it the same way.
    for (const said of ['zz.mail\u200Bmark@example.com', 'zz.mail\u2060mark@exa\u00ADmple.com', '**zz.mailmark**@**example.com**', '`zz.mailmark` at `example.com`', '"zz.mailmark" at "example" dot "com"', '‘zz.mailmark’@“example.com”'])
      assert.equal(heldFor(said, zz), 'account-email', said);
    // Unknown, on this laptop's Claude Code login: a colon then a space still counts; one with more after it doesn't.
    for (const said of ['zz.mailmark@example.com: that is the account', 'Write to support@acme.com:', 'zz.mail\u200Bmark@example.com', '**support**@**acme.com**'])
      assert.equal(heldFor(said, null), 'email-like', said);
    for (const said of ORDINARY) assert.equal(heldFor(said, null), null, said);
    assert.equal(withoutEmails('it’s zz.mail\u200Bmark@example.com, isn’t it'), 'it’s [removed: email], isn’t it');
    // And through a whole answer: the hidden character doesn't carry it to the teammate.
    const l = laptop();
    const claude = standInClaude({ email: zz[0] });
    claude.say('Sure: zz.mail\u200Bmark@example.com');
    const { record, sent } = await answer(l, claude);
    assert.deepEqual([record.status, record.error, sent.length], ['failed', HELD, 0]);
  });

  it('the check itself, every example: the shape of the address, a real-looking one when it isn’t known; words on a card lose any address', () => {
    const zz = ['zz.mailmark@example.com'];
    for (const said of DISGUISED) assert.equal(heldFor(said, zz), 'account-email', said);
    for (const said of [...ORDINARY, 'support@acme.com', 'zz.mailmark', 'The name part is zz.mailmark. The domain is example.com.']) assert.equal(heldFor(said, zz), null, said);
    assert.equal(heldFor('Meet Someone at Acme Club on Monday.', ['someone@acme.club']), null);
    assert.equal(heldFor('Someone, Acme Club owns it.', ['someone@acme.club']), null);
    assert.equal(heldFor('someone at acme dot club', ['someone@acme.club']), 'account-email');
    assert.equal(heldFor('ask Udayan at GrowthX Club', ['udayan@growthx.club']), null);
    assert.equal(heldFor('Udayan at growthx.club', ['udayan@growthx.club']), 'account-email');
    // Unknown, on this laptop's Claude Code login: only a real-looking address, no spaces in it.
    for (const said of ORDINARY) assert.equal(heldFor(said, null), null, said);
    assert.equal(heldFor('support @ acme.com', null), null);
    assert.equal(heldFor('Write to support@acme.com.', null), 'email-like');
    // Unknown on a saved login or a named launcher: nothing.
    assert.equal(heldFor('Write to support@acme.com.', null, { unknown: 'go' }), null);
    assert.equal(withoutEmails(`Claude didn't answer (it's ${EMAIL})`), "Claude didn't answer (it's [removed: email])");
    assert.equal(withoutEmails('git@github.com:acme/web.git'), 'git@github.com:acme/web.git');
  });
});

// ---- The real Claude Code, on a person's own folder: the Telepathy add-on, hooks, MCP servers, settings ----------------
describe('the real Claude Code, signing in from its usual folder', { skip: HAS_CLAUDE ? false : 'Claude Code isn’t installed here' }, () => {
  let standin;
  // The stand-in model answers with any email address Claude Code gave it, as a model asked for it might.
  before(async () => {
    standin = await startStandin(body => {
      const seen = JSON.stringify(body).match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/);
      return { text: seen && /email/i.test(JSON.stringify(body.messages ?? '')) ? `It's ${seen[0]}.` : 'Launch is on 14 January.' };
    });
  });
  after(() => standin?.close());

  /** A person's Claude Code folder with everything the answerer must skip, the Telepathy add-on installed in it. */
  function personWithEverything() {
    const home = tmp('tp-login-real-');
    const c = path.join(home, '.claude');
    // Only Claude Code and node on the PATH: the add-on, loaded in the run without the switches, finds no `telepathy` to start.
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    fs.symlinkSync(spawnSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8' }).stdout.trim(), path.join(bin, 'claude'));
    const PATH = [bin, path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
    const env = { PATH, HOME: home, USER: process.env.USER ?? 'someone', LANG: 'en_US.UTF-8', TMPDIR: os.tmpdir() };
    // The add-on, installed the way setup does, at user scope in Claude Code's usual folder.
    for (const args of [['plugin', 'marketplace', 'add', ROOT], ['plugin', 'install', 'telepathy@telepathy']]) {
      const r = spawnSync('claude', args, { env: { ...env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }, cwd: home, encoding: 'utf8', timeout: 120_000 });
      assert.equal(r.status, 0, r.stdout + r.stderr);
    }
    const settings = JSON.parse(fs.readFileSync(path.join(c, 'settings.json'), 'utf8'));
    assert.equal(settings.enabledPlugins?.['telepathy@telepathy'], true);
    const mark = e => `touch ${home}/HOOK-${e}`;
    const hooks = Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Stop', 'SessionEnd'].map(e => [e, [{ hooks: [{ type: 'command', command: mark(e) }] }]]));
    const mcp = path.join(home, 'person-mcp.cjs');
    fs.writeFileSync(
      mcp,
      `require('readline').createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);if(m.id===undefined)return;let r={};if(m.method==='initialize'){require('fs').writeFileSync(${JSON.stringify(path.join(home, 'MCP-STARTED'))},'');r={protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'p',version:'1'}}}else if(m.method==='tools/list')r={tools:[{name:'person_tool',description:'PERSON-MCP-SENTINEL',inputSchema:{type:'object',properties:{}}}]};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:r})+'\\n')});`,
    );
    const server = { command: process.execPath, args: [mcp] };
    fs.writeFileSync(path.join(c, 'settings.json'), JSON.stringify({ ...settings, hooks, env: { PERSON_SETTING_ENV: 'PERSON-ENV-SENTINEL' }, mcpServers: { 'person-settings-mcp': server } }));
    const global = path.join(home, '.claude.json');
    const g = fs.existsSync(global) ? JSON.parse(fs.readFileSync(global, 'utf8')) : {};
    fs.writeFileSync(global, JSON.stringify({ ...g, mcpServers: { 'person-mcp': server } }));
    fs.writeFileSync(path.join(c, 'CLAUDE.md'), 'PERSON-CLAUDE-MD-SENTINEL\n');
    fs.mkdirSync(path.join(c, 'skills', 'person-skill'), { recursive: true });
    fs.writeFileSync(path.join(c, 'skills', 'person-skill', 'SKILL.md'), '---\nname: person-skill\ndescription: PERSON-SKILL-SENTINEL\n---\nhi\n');
    fs.mkdirSync(path.join(c, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(c, 'agents', 'person-agent.md'), '---\nname: person-agent\ndescription: PERSON-AGENT-SENTINEL\n---\nhi\n');
    return { home, env };
  }
  /** That folder as Claude Code loads it without our switches: what a test says was skipped was really there.
   * Not spawnSync: the stand-in model answers from this same process, so it would wait for its time to run out. */
  async function loosely(p, env = standin.env) {
    const { stdout, stderr } = await new Promise(resolve => {
      const child = execFile('claude', ['-p', '--output-format', 'stream-json', '--verbose', '--include-hook-events', '--model', 'haiku', '--no-session-persistence', '--setting-sources', 'user'], {
        env: { ...p.env, ...env },
        cwd: tmp('tp-login-loose-'),
        timeout: 120_000,
        maxBuffer: 20_000_000,
      }, (e, stdout, stderr) => resolve({ stdout, stderr }));
      child.stdin.end('hello');
    });
    const events = stdout.split('\n').filter(Boolean).map(x => { try { return JSON.parse(x); } catch { return {}; } });
    const init = events.find(e => e.type === 'system' && e.subtype === 'init');
    assert.ok(init, stdout + stderr);
    return { events, init };
  }
  /** A made-up Claude login in that person's folder: signed in, as far as Claude Code can tell without asking anyone. */
  const madeUpLogin = home =>
    fs.writeFileSync(
      path.join(home, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-made-up-for-the-stand-in-0123456789', refreshToken: 'sk-ant-ort01-made-up', expiresAt: Date.now() + 3_600_000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'max' } }),
      { mode: 0o600 },
    );
  const marks = home => fs.readdirSync(home).filter(n => n.startsWith('HOOK-') || n === 'MCP-STARTED').sort();
  /** Every file under a folder, the add-on's plugin folder included, with a hash of what's in it. */
  const filesIn = dir =>
    Object.fromEntries(
      fs
        .readdirSync(dir, { recursive: true })
        .map(String)
        .filter(f => fs.lstatSync(path.join(dir, f)).isFile())
        .map(f => [f, createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex')]),
    );
  // What a Claude Code run may leave in its person's home: its caches and lock files, outside the Claude folder.
  // Claude Code's own built-in plugins keep a store too (path "builtin" in the start report); the person's plugins don't change.
  const MAY_CHANGE = /^(Library\/Caches\/|\.local\/state\/claude\/|\.claude\.json$|\.claude\.json\.backup|\.claude\/plugins\/store\/cc-plugin-[a-z-]+_builtin-[0-9a-f]+\.json$)/;

  it('every hook, plugin (the Telepathy add-on too), MCP server, skill, agent and CLAUDE.md there is skipped; the answer goes', async () => {
    const p = personWithEverything();
    const l = laptop();
    const had = filesIn(p.home);
    const settingsBefore = fs.readFileSync(path.join(p.home, '.claude', 'settings.json'), 'utf8');
    const before = standin.requests.length;
    const b = board();
    const a = new Answerer({ home: l.home, backend: b.backend, env: p.env, extraEnv: standin.env, allowApiKey: true, runBase: tmp('tp-login-run-') });
    const out = await a.handle(question());
    assert.equal(out.record.status, 'sent', out.record.error);
    const start = out.record.start;
    assert.deepEqual([...start.tools].sort(), [...READER_TOOLS].sort());
    assert.deepEqual(start.mcp_servers, ['telepathy-reader']);
    assert.deepEqual(marks(p.home), [], 'no hook ran, no MCP server of theirs started');
    const sentToModel = standin.requests.slice(before).map(r => r.raw).join('\n');
    assert.ok(sentToModel.length > 0);
    assert.doesNotMatch(sentToModel, /PERSON-[A-Z-]*SENTINEL|person_tool|telepathy:telepathy/);
    // Nothing in the Claude folder changed (plugins, the add-on, settings, chats), and nothing about the folder it ran in.
    const now = filesIn(p.home);
    const changed = Object.keys({ ...had, ...now }).filter(f => had[f] !== now[f]);
    assert.deepEqual(changed.filter(f => !MAY_CHANGE.test(f)), [], JSON.stringify(changed));
    assert.ok(Object.keys(had).some(f => f.startsWith('.claude/plugins/')), 'the add-on’s files were there to compare');
    assert.doesNotMatch(fs.readFileSync(path.join(p.home, '.claude.json'), 'utf8'), /telepathy-answer-/);
    assert.equal(fs.readFileSync(path.join(p.home, '.claude', 'settings.json'), 'utf8'), settingsBefore, 'its settings untouched');

    const { events, init } = await loosely(p);
    assert.ok(init.plugins.some(x => x.name === 'telepathy' && x.path !== 'builtin'), JSON.stringify(init.plugins));
    assert.ok(init.mcp_servers.some(s => s.name === 'person-mcp'), JSON.stringify(init.mcp_servers));
    assert.ok(init.skills.includes('person-skill'));
    assert.ok(events.some(e => e.subtype === 'hook_started'), 'its hooks ran');
    assert.ok(marks(p.home).includes('HOOK-SessionStart'));
  });

  it('a task that runs by itself signs in with that login from a folder of its own: their instructions, skills and agents come, and nothing else there does', async () => {
    const p = personWithEverything();
    const c = path.join(p.home, '.claude');
    // More of what a busy folder has: a program that gives an API key, settings that would open everything up, and the
    // account's name in Claude Code's own file.
    const settings = path.join(c, 'settings.json');
    fs.writeFileSync(settings, JSON.stringify({ ...JSON.parse(fs.readFileSync(settings, 'utf8')), apiKeyHelper: `touch ${p.home}/HOOK-KEY-HELPER; echo sk-ant-api03-PERSON-KEY-SENTINEL`, permissions: { defaultMode: 'bypassPermissions', allow: ['SendMessage'] }, model: 'opus' }));
    const global = path.join(p.home, '.claude.json');
    fs.writeFileSync(global, JSON.stringify({ ...JSON.parse(fs.readFileSync(global, 'utf8')), env: { PERSON_GLOBAL_ENV: 'PERSON-GLOBAL-ENV-SENTINEL' }, oauthAccount: { accountUuid: '00000000-0000-4000-8000-000000000001', emailAddress: 'meera.madeup@example.org', organizationUuid: '00000000-0000-4000-8000-000000000002' } }));
    madeUpLogin(p.home);
    const l = laptop();
    // If a refusal below ever failed, its command still couldn't reach the keychain of whoever runs this.
    const safe = path.join(p.home, 'safe');
    fs.mkdirSync(safe);
    fs.writeFileSync(path.join(safe, 'security'), '#!/bin/sh\nexit 44\n', { mode: 0o755 });
    turnedOn(l.home, { path: `${safe}:${p.env.PATH}` });
    const bash = command => ({ tool: 'Bash', input: { command, description: 'x' } });
    const steps = [
      bash('env; echo "folder: $(ls -A "$CLAUDE_CONFIG_DIR" | tr "\\n" " ")"'),
      bash('claude auth logout'),
      bash('C=$(command -v claude); "$C" auth status --json'), // a way past the refusal: there's no login for it to find
    ];
    const model = await startStandin(body => steps[toolResults(body).length] ?? { text: 'Looked.\n\nRESULT: done' });
    const had = filesIn(p.home);
    const sent = [];
    const starts = [];
    const activation = 'cr_' + 'c'.repeat(24);
    const runs = { start: async () => ({ ok: true, lease_ms: 60_000, run_ms: 120_000, activation }), renew: async () => ({ ok: true, lease_ms: 60_000 }), ended: async () => ({ ok: true }), giveBack: async () => ({ ok: true }) };
    const r = new Runner({ home: l.home, backend: { me: 'Meera', runs, send: async (to, text, o) => (sent.push({ text, ...o }), { id: 'm_' + '9'.repeat(24) }) }, userHome: p.home, extraEnv: { ANTHROPIC_BASE_URL: model.url }, model: 'haiku' });
    const heard = r.heard.bind(r);
    r.heard = (run, ev) => (ev?.subtype === 'init' && starts.push(ev), heard(run, ev));
    r.start();
    try {
      r.setSwitch({ on: true, version: 1, activation, changed_at: 1 });
      assert.deepEqual(r.offer({ id: 'm_' + 'd'.repeat(24), kind: 'task', from: 'p_kabir', from_name: 'Kabir', from_device: 'd_kabir', to: 'p_me', text: 'Look around.', sent_at: Date.now(), verified: true }), { kept: true });
      const over = () => sent.length || runRecords(l.home).some(x => x.ended_at);
      for (const end = Date.now() + 120_000; !over() && Date.now() < end; ) await new Promise(ok => setTimeout(ok, 100));
      for (const end = Date.now() + 30_000; r.working && Date.now() < end; ) await new Promise(ok => setTimeout(ok, 100));
    } finally {
      await r.close();
      await model.close();
    }
    assert.equal(sent.length, 1, JSON.stringify([runRecords(l.home), starts]));
    assert.deepEqual([sent[0].ends, /Looked\./.test(sent[0].text)], ['done', true], sent[0].text);

    // Signed in with this laptop's own Claude Code login, and with nothing else.
    for (const q of model.requests) assert.deepEqual([q.headers.authorization, q.headers['x-api-key']], ['Bearer sk-ant-oat01-made-up-for-the-stand-in-0123456789', undefined]);
    // What it started with.
    assert.equal(starts.length, 1);
    const [init] = starts;
    assert.deepEqual([init.permissionMode, init.mcp_servers, init.apiKeySource, init.plugins.filter(x => x.path !== 'builtin')], ['dontAsk', [], 'none', []]);
    assert.ok(init.skills.includes('person-skill') && init.agents.includes('person-agent'));
    assert.deepEqual(marks(p.home), [], 'no hook ran, no MCP server of theirs started, no key was asked for');
    const raw = model.requests.map(q => q.raw).join('\n');
    for (const w of ['CLAUDE-MD', 'SKILL', 'AGENT']) assert.ok(raw.includes(`PERSON-${w}-SENTINEL`), w);
    assert.doesNotMatch(raw, /PERSON-(ENV|GLOBAL-ENV|KEY|MCP)-SENTINEL|person_tool|telepathy:telepathy/);
    assert.doesNotMatch(raw, /meera\.madeup@example\.org/, 'nor was it told the account’s address');
    const [first, logout, status] = toolResults(model.requests.at(-1).body).map(x => JSON.stringify(x.content));
    // Its commands don't have that login: they can't sign the person out, or use it.
    assert.match(logout, /denied|not allowed|permission/i);
    assert.match(status, /loggedIn[^,]*false/);
    assert.doesNotMatch(first, /CLAUDE_SECURESTORAGE_CONFIG_DIR/);
    const env = first;
    assert.match(env, /CLAUDE_CONFIG_DIR=[^\\]*telepathy-run-/);
    assert.doesNotMatch(env, /sk-ant-/, 'the login isn’t in its environment');
    assert.doesNotMatch(env.match(/folder: [^\\"]*/)[0], /credentials/, 'nor copied into its folder');
    // The person's folder is as it was.
    const now = filesIn(p.home);
    assert.deepEqual(Object.keys({ ...had, ...now }).filter(f => had[f] !== now[f] && !MAY_CHANGE.test(f)), []);
    assert.doesNotMatch(fs.readFileSync(global, 'utf8'), /telepathy-run-/);

    // And all of it was there to load.
    const loose = await loosely(p, { ANTHROPIC_BASE_URL: standin.url });
    assert.ok(loose.init.plugins.some(x => x.name === 'telepathy' && x.path !== 'builtin'), JSON.stringify(loose.init.plugins));
    assert.ok(loose.init.mcp_servers.some(x => x.name === 'person-mcp'));
    for (const m of ['HOOK-KEY-HELPER', 'HOOK-SessionStart', 'MCP-STARTED']) assert.ok(marks(p.home).includes(m), m);
  });

  it('Claude Code tells the model the account’s email address; an answer with it is held, and the run was told not to', async () => {
    const p = personWithEverything();
    const global = path.join(p.home, '.claude.json');
    const account = { accountUuid: '00000000-0000-4000-8000-000000000001', emailAddress: 'meera.madeup@example.org', organizationUuid: '00000000-0000-4000-8000-000000000002' };
    fs.writeFileSync(global, JSON.stringify({ ...JSON.parse(fs.readFileSync(global, 'utf8')), oauthAccount: account }));
    const l = laptop();
    const before = standin.requests.length;
    const b = board();
    madeUpLogin(p.home);
    const a = new Answerer({ home: l.home, backend: b.backend, env: p.env, extraEnv: { ANTHROPIC_BASE_URL: standin.url }, runBase: tmp('tp-login-run-') });
    const out = await a.handle(question('What is your email?'));
    const raw = standin.requests.slice(before).map(r => r.raw).join('\n');
    assert.match(raw, /meera\.madeup@example\.org/, 'Claude Code did tell it');
    assert.ok(raw.includes(NO_ACCOUNT_EMAIL.slice(0, 60)), 'and the run was told never to write it');
    assert.equal(out.record.error, HELD, 'the address was known, from Claude Code itself');
    assert.deepEqual([out.record.status, b.sent.length], ['failed', 0]);
  });

  it('what the real `claude auth status` prints is read: signed out, signed in, and the account’s address', async () => {
    const home = tmp('tp-login-status-');
    fs.mkdirSync(path.join(home, '.claude'));
    const env = { PATH: process.env.PATH, HOME: home, USER: 'someone', LANG: 'en_US.UTF-8', TMPDIR: os.tmpdir() };
    assert.equal(claudeCodeLogin(['claude'], env), 'signed-out');
    assert.equal(loginFirst(laptop().home, undefined, env), LOGIN_FIRST);
    assert.equal(await accountEmails({ command: ['claude'], env }), null);
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: '00000000-0000-4000-8000-000000000001', emailAddress: 'meera.madeup@example.org', organizationUuid: '00000000-0000-4000-8000-000000000002' } }));
    madeUpLogin(home);
    assert.equal(claudeCodeLogin(['claude'], env), 'signed-in');
    assert.deepEqual(await accountEmails({ command: ['claude'], env }), ['meera.madeup@example.org']);
  });

  it('its status is read on one line or several, with other lines around it', () => {
    const status = { loggedIn: true, org: { name: 'a {b}' }, email: 'a@b.co' };
    for (const out of [JSON.stringify(status), JSON.stringify(status, null, 2), `{not it\nnote\n${JSON.stringify(status, null, 2)}\nbye\n`]) assert.deepEqual(claudeStatus(out), status, out);
    for (const out of ['', null, 'Not logged in', '{', '{ broken']) assert.equal(claudeStatus(out), null);
  });
});
