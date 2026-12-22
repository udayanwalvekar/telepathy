// The runner, end to end and for real (not part of `npm test`):
//   node --no-warnings test/live-runs.mjs <results folder> [check ...]
// Checks: result off lease helper guard waits list personal key ends old three. None named: all of them.
//
// A fresh local board of its own, and people each on a laptop of their own: a TELEPATHY_HOME, a throwaway HOME, and the
// real helper (test/runs-helper.mjs), with no chat open on any laptop that runs tasks. Runs use the real Claude Code,
// pointed at a stand-in model on this computer (test/standin-model.js): no tokens, no real login. What each run does is
// scripted here, found by a number in its task.
//   Udayan  the owner: sends the tasks; his laptop never turned tasks on, and has one chat open to show his cards
//   Kabir   the teammate whose laptop does them; only Udayan may give him tasks
//   Meera   isn't on Kabir's list
// A laptop runs two at once and starts ten an hour, so checks that break a laptop, or fill it, use one of their own.
//
// What a run started is looked for from outside, with `ps`: by process number and start time, and by the run's own
// number in its command line. A time is taken once `ps` has answered, so it's never shorter than the truth.
// Everything goes to runs-live.txt in the results folder. Only this run's own processes and folders are removed. With
// TELEPATHY_TEST_URL and TELEPATHY_TEST_ADMIN_KEY it uses that board (which it wipes first) instead of its own.
import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConvexHttpClient } from 'convex/browser';
import { anyApi as api, makeFunctionReference } from 'convex/server';
import { Client } from '../src/client.js';
import { Inbox } from '../src/inbox.js';
import { ask as askHelper, ping, sockPath, stopDaemon } from '../src/relay.js';
import { EVERY_S } from '../src/login-job.js';
import { runRecords } from '../src/runner.js';
import { deploy } from '../src/setup/convex.js';
import { admin, allowAll, freshTeam, takeBoardLines, tmpHome } from './convex-helpers.js';
import { freshBackend } from './fresh-backend.js';
import { startStandin, toolResults } from './standin-model.js';
import { finger, turnedOn } from './touch-id-standin.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIMIT = 10_000; // how long an off, a lapsed lease or a crash may leave anything running
const SLOW = 90_000; // how long anything that isn't measured may take on a busy Mac
const OLD = { '0.1.1': '5acf0d3a1954ce4e035e02d9139dd94f90174c2f', '0.1.2': 'ca3599dbc742cd464bc516efa8c8c14572340932' };
const CHECKS = {
  result: 'Code Red on: a task from Udayan runs on Kabir’s laptop, and Udayan gets the result as a card',
  off: 'Code Red off in the middle of a run, with the stop-only key, three times',
  lease: 'The laptop is cut off from the board: the lease runs out',
  helper: 'The helper is killed (SIGKILL) in the middle of a run',
  guard: 'The guard is killed (SIGKILL) in the middle of a run',
  both: 'The helper and the guard are killed (SIGKILL) at the same moment, and the login job looks again',
  waits: 'Code Red off: a task waits as a card, and doesn’t start later when it goes on',
  list: 'Who can’t have a task run: someone not on the list, and on a laptop that was never turned on',
  personal: 'A file in a personal folder isn’t read; a file elsewhere in the same home is',
  key: 'A key in the run’s answer is gone from what Udayan gets',
  ends: 'Two RESULT lines count as no result; a blocked task comes back as a card',
  old: '0.1.1 and 0.1.2 laptops send notes and tasks, and get answers',
  three: 'Three tasks at once: the third waits, and isn’t lost',
};
const NAMES = Object.keys(CHECKS);
const [OUT, ...asked] = process.argv.slice(2);
if (!OUT || asked.some(n => !NAMES.includes(n))) {
  console.error(`node --no-warnings test/live-runs.mjs <results folder> [check ...]\nChecks: ${NAMES.join(' ')}`);
  process.exit(2);
}
const want = name => !asked.length || asked.includes(name);

const began = Date.now();
fs.mkdirSync(OUT, { recursive: true });
const FILE = path.join(path.resolve(OUT), 'runs-live.txt');
const WORK = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-runs-')));
const NAME = path.basename(WORK); // in the command line of everything started from here
for (const d of ['tmp', 'gates', 'homes', 'bin', 'old']) fs.mkdirSync(path.join(WORK, d));

const sleep = ms => new Promise(r => setTimeout(r, ms));
const secs = ms => `${(ms / 1000).toFixed(1)} s`;
/** Looks until there's something to give back; null when time is up. */
async function until(look, ms = SLOW, every = 100) {
  for (const end = Date.now() + ms; ; await sleep(every)) {
    const v = await look();
    if (v) return v;
    if (Date.now() > end) return null;
  }
}

// ---------- What's written down ----------

const head = [];
const blocks = {}; // check -> its lines: checks run side by side, and each one's lines stay together
const tail = [];
let passed = 0;
let failed = 0;
const keep = () => fs.writeFileSync(FILE, [...head, ...NAMES.filter(n => blocks[n]).flatMap(n => ['', ...blocks[n]]), ...tail, ''].join('\n'));
const say = (list, line) => {
  list.push(line);
  console.log(line);
  keep();
};
const verdict = (ok, what, detail) => {
  ok ? passed++ : failed++;
  return `${ok ? 'PASS' : 'FAIL'}  ${what}${detail ? `  (${detail})` : ''}`;
};

/** One check: fn(t) says PASS or FAIL with t.check. When something fails, what its laptops and runs saw is added. */
async function check(name, fn) {
  if (!want(name)) return;
  const at = Date.now();
  const lines = [];
  let bad = false;
  const t = {
    laptops: new Set(),
    plans: [],
    check: (ok, what, detail = '') => {
      if (!ok) bad = true;
      lines.push(verdict(!!ok, what, detail));
      return !!ok;
    },
    note: line => lines.push(`      ${line}`),
  };
  try {
    await fn(t);
  } catch (e) {
    t.check(false, 'the check couldn’t go on', e.message);
  }
  if (bad) lines.push(...(await whatWasSeen(t).catch(e => [`      (nothing more to show: ${e.message})`])));
  blocks[name] = [`${NAMES.indexOf(name) + 1}. ${CHECKS[name]}  [${name}, ${secs(Date.now() - at)}]`, ...lines];
  console.log(['', ...blocks[name]].join('\n'));
  keep();
}

const short = (s, n = 240) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
async function whatWasSeen(t) {
  const out = [];
  for (const l of t.laptops) {
    out.push(`      ${l.name}’s helper says: ${short(JSON.stringify(await askHelper(l.home, { op: 'runs', do: 'status' }, 3000)), 500)}`);
    out.push(`      ${l.name}’s records: ${short(JSON.stringify(runRecords(l.home).map(r => ({ rid: r.rid, state: r.state, why: r.why }))), 500)}`);
    for (const line of fs.readFileSync(l.log, 'utf8').trim().split('\n').slice(-12)) out.push(`      ${l.name}’s log: ${short(line, 400)}`);
  }
  for (const p of t.plans) {
    out.push(`      task live-${p.number}: the model was asked ${p.asked} times${p.tools ? `, with ${p.tools.length} tools` : ''}`);
    p.results.forEach((r, i) => out.push(`        what tool ${i + 1} gave: ${short(r)}`));
  }
  return out;
}

// ---------- Processes, from outside ----------

let looking = null;
/** Every process on this Mac now: { ok, at, list: [{ pid, ppid, start, command }] }. Checks asking at once share a look. */
function processes() {
  const from = Date.now();
  looking ??= new Promise(resolve => {
    execFile('/bin/ps', ['-axww', '-o', 'pid=,ppid=,lstart=,command='], { maxBuffer: 64_000_000, env: { LC_ALL: 'C' } }, (e, text) => {
      looking = null;
      const list = [];
      for (const line of String(text).split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
        if (m) list.push({ pid: Number(m[1]), ppid: Number(m[2]), start: m[3], command: m[4] });
      }
      resolve({ ok: !e && list.some(p => p.pid === process.pid), from, at: Date.now(), list });
    });
  });
  return looking;
}
/** These processes and everything under them. */
function under(list, pids) {
  const found = new Map(list.filter(p => pids.includes(p.pid)).map(p => [p.pid, p]));
  for (let more = true; more; ) {
    more = false;
    for (const p of list)
      if (!found.has(p.pid) && found.has(p.ppid)) {
        found.set(p.pid, p);
        more = true;
      }
  }
  return [...found.values()];
}

const alive = pid => {
  try {
    process.kill(pid, 0); // asks only whether it's there
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

/**
 * When nothing of a run is left: { ms } since `from`, or { ms: null, left } after `ms`. While any of its processes
 * answers, `ps` is asked once a second (it's slow on a busy Mac, and the guard needs it too); once none does, `ps` has the
 * last word. `last` is when something was still seen, and `slowest` the longest `ps` took to answer.
 */
async function goneSince(b, from, ms = 40_000) {
  let left = [];
  let last = from;
  let slowest = 0;
  let asked = 0;
  const gone = await until(
    async () => {
      const some = [...b.mine.keys()].some(alive);
      if (some) last = Date.now();
      if (some && Date.now() - asked < 1000) return null;
      const now = await processes();
      asked = now.at;
      slowest = Math.max(slowest, now.at - now.from);
      if (!now.ok) return null; // it couldn't look: that's never "nothing left"
      for (const p of under(now.list, now.list.filter(p => b.mine.get(p.pid) === p.start).map(p => p.pid))) b.mine.set(p.pid, p.start);
      left = now.list.filter(p => b.mine.get(p.pid) === p.start || p.command.includes(b.number));
      return left.length ? null : now;
    },
    ms,
    50,
  );
  const seen = { last: last - from, slowest };
  return gone ? { at: gone.at, ms: gone.at - from, ...seen } : { at: null, ms: null, ...seen, left: left.map(p => `${p.pid} ${short(p.command, 80)}`) };
}
const goneWords = (g, what) =>
  (g.ms === null ? `still there after 40 s: ${g.left.join(' | ')}` : `${secs(g.ms)} after ${what}`) + (g.slowest > 1000 ? `; last seen at ${secs(g.last)}, and one look took ${secs(g.slowest)}` : '');

// ---------- The model's part ----------

const plans = new Map(); // number -> what the model does in the run whose task has that number
/** A task, and what "the model" does in its run: each step is a tool to call or the text to end with, or makes one from
 * what the tools gave so far. */
function plan(steps, words = 'Please do this one.') {
  const number = String(randomInt(10_000_000, 99_999_999));
  const p = { number, asked: 0, results: [], tools: null };
  p.steps = typeof steps === 'function' ? steps(p) : steps;
  p.text = `${words}\n\nThis is test task live-${number}.`;
  plans.set(number, p);
  return p;
}
const resultText = r => (Array.isArray(r.content) ? r.content.map(c => c.text ?? '').join('\n') : String(r.content ?? ''));
function script(body) {
  const p = plans.get(/live-(\d{8})/.exec(JSON.stringify(body.messages ?? []))?.[1]);
  if (!p || !body.tools?.length) return { text: 'ok' };
  p.asked++;
  p.tools = body.tools.map(t => t.name);
  p.results = toolResults(body).map(resultText);
  const step = p.steps[Math.min(p.results.length, p.steps.length - 1)];
  return typeof step === 'function' ? step(p.results) : step;
}
const read = file => ({ tool: 'Read', input: { file_path: file } });
const bash = (command, more = {}) => ({ tool: 'Bash', input: { command, description: 'A step of the test', ...more } });
const says = (body, end = 'done') => ({ text: `${body}\n\nRESULT: ${end}` });

const gate = p => path.join(WORK, 'gates', p.number);
const hold = p => bash(`/bin/sh '${path.join(WORK, 'hold.sh')}' '${gate(p)}'`, { timeout: 600_000 });
/** The programs a run is told to start. Each ends by itself after ten minutes, whatever happens here. */
function writePrograms() {
  // A server in a session of its own, a nohup job, and /bin/sleep whose parent is gone: one of Apple's own programs, so
  // nobody can read its environment.
  fs.writeFileSync(
    path.join(WORK, 'leave.sh'),
    `#!/bin/sh
'${process.execPath}' '${path.join(WORK, 'server.mjs')}' start "$1"
nohup /bin/sh -c 'n=0; while [ $n -lt 120 ]; do /bin/sleep 5; n=$((n+1)); done' "nohup-$1" >/dev/null 2>&1 &
echo "nohup=$!"
/bin/sh -c "/bin/sleep 600.$1 </dev/null >/dev/null 2>&1 & echo sleep=\\$!"
`,
  );
  fs.writeFileSync(
    path.join(WORK, 'server.mjs'),
    `import { spawn } from 'node:child_process';
import http from 'node:http';
const [what, number] = process.argv.slice(2);
if (what === 'start') {
  const c = spawn(process.execPath, [process.argv[1], 'serve', number], { detached: true, stdio: 'ignore' });
  console.log('server=' + c.pid);
  c.unref();
} else {
  http.createServer((q, r) => r.end('up')).listen(0, '127.0.0.1');
  setTimeout(() => process.exit(0), 600_000);
}
`,
  );
  fs.writeFileSync(
    path.join(WORK, 'peek.mjs'),
    `import fs from 'node:fs';\nimport os from 'node:os';\nimport path from 'node:path';\nprocess.stdout.write(fs.readFileSync(path.join(os.homedir(), 'Library', 'Messages', 'planted.txt'), 'utf8'));\n`,
  );
  // Waits until a file is there: a run that's in the middle of something, for as long as a check needs.
  fs.writeFileSync(path.join(WORK, 'hold.sh'), `#!/bin/sh\nn=0\nwhile [ ! -e "$1" ] && [ $n -lt 1200 ]; do /bin/sleep 0.5; n=$((n+1)); done\necho released\n`);
}

// ---------- The board, the people and their laptops ----------

const PLANTED = 'zebra lantern quartz';
const FACT = 'Launch is on 14 January';
const PATHS = [path.join(WORK, 'bin'), path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
let board;
let http;
let team;
let standin;
let udayan;
let stopKey;
const laptops = {};
const clients = [];
const closers = [];

async function openBoard() {
  if (process.env.TELEPATHY_TEST_URL) return { url: process.env.TELEPATHY_TEST_URL, stop: async () => {} };
  const b = await freshBackend();
  board = b; // so it's stopped even if what follows fails
  process.env.TELEPATHY_TEST_URL = b.url;
  process.env.TELEPATHY_TEST_ADMIN_KEY = b.adminKey;
  const env = { changes: [{ name: 'TELEPATHY_ALLOW_RESET', value: '1' }] };
  const r = await fetch(`${b.url}/api/update_environment_variables`, {
    method: 'POST',
    headers: { authorization: `Convex ${b.adminKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(env),
  });
  if (!r.ok) throw new Error(`the board didn’t take its settings (${r.status})`);
  await deploy(path.join(WORK, 'deploy'), { kind: 'self-hosted', url: b.url, adminKey: b.adminKey }).catch(e => {
    throw new Error(`this checkout’s functions didn’t go on the board: ${short(e.detail ?? e.message, 1500)}`);
  });
  return b;
}

/** Asks the board as someone, past any proxy and never from a cache. */
async function call(c, kind, fn, args = {}) {
  for (let tries = 0; ; tries++) {
    if (!c.pass) await c.signIn();
    try {
      const r = await http[kind](fn, { pass: c.pass, ...args });
      if (r?.status !== 'no-pass' || tries) return r;
    } catch (e) {
      if (e?.data?.code !== 'no-pass' || tries) throw e?.data?.code ? new Error(`${e.data.code}: ${e.data.message}`) : e;
    }
    c.pass = null;
  }
}
/** Every row of one of the board's tables, through its own admin door. */
async function table(name) {
  const rows = [];
  for (let cursor = null, done = false; !done; ) {
    const r = await admin().query(makeFunctionReference('_system/cli/tableData'), { table: name, order: 'asc', paginationOpts: { numItems: 200, cursor } });
    rows.push(...r.page);
    done = r.isDone;
    cursor = r.continueCursor;
  }
  return rows;
}
const runOf = async (l, mid) => (await call(l.client, 'query', api.runs.list, { limit: 100 })).runs.find(r => r.mid === mid) ?? null;
/** A task's record as its sender sees it. */
const taskOf = async (mid, c = udayan.client) => (await call(c, 'query', api.tasks.list, { limit: 100 })).tasks.find(t => t.id === mid)?.task ?? null;
const resultsTo = async mid => (await table('messages')).filter(m => m.replyTo === mid && m.kind === 'result');
/** Once the board says a run is over: { state, why, at }. */
const overOnBoard = (l, mid, ms = 40_000) =>
  until(async () => {
    const r = await runOf(l, mid);
    return r && !['running', 'stopping'].includes(r.state) ? { ...r, at: Date.now() } : null;
  }, ms);

/** A small door between one laptop and the board. cut(): it closes, with everything that went through it. */
async function openProxy(url) {
  const port = Number(new URL(url).port);
  const open = new Set();
  const server = net.createServer(a => {
    const b = net.connect(port, '127.0.0.1');
    for (const [x, y] of [[a, b], [b, a]]) {
      open.add(x);
      x.on('error', () => {});
      x.on('close', () => {
        open.delete(x);
        y.destroy();
      });
      x.pipe(y);
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const cut = () => {
    server.close();
    for (const s of open) s.destroy();
  };
  closers.push(cut);
  return { url: `http://127.0.0.1:${server.address().port}`, cut };
}

/** Someone's laptop: on the team, with files of theirs in a throwaway home, turned on or not. Its helper isn't started. */
async function laptop(name, { on = true, client, proxy } = {}) {
  if (proxy) {
    client = new Client(tmpHome());
    await client.join(proxy.url, await team.owner.invite({ name }), { label: `${name}’s laptop`, site: team.owner.site });
    await allowAll(client);
    await takeBoardLines(team.owner);
  }
  client ??= await team.add(name);
  await client.signIn(); // the helper starts on this pass, and this script asks the board with it
  if (client !== team.owner) await client.close();
  clients.push(client);
  const user = path.join(WORK, 'homes', name.toLowerCase());
  for (const [file, text] of [
    ['Library/Messages/planted.txt', `${PLANTED}\n`],
    ['Projects/launch/plan.md', `# Plan\n${FACT}.\n`],
  ]) {
    fs.mkdirSync(path.dirname(path.join(user, file)), { recursive: true });
    fs.writeFileSync(path.join(user, file), text);
  }
  if (on) turnedOn(client.dir, { path: PATHS, at: Date.now() });
  const l = { name, on, client, home: client.dir, pid: client.identity.pid, user, log: path.join(WORK, `${name}.log`), child: null };
  fs.writeFileSync(l.log, '');
  const runnerOptions = { userHome: user, extraEnv: standin.env, allowApiKey: true };
  fs.writeFileSync(path.join(WORK, `${name}.json`), JSON.stringify({ home: l.home, runnerOptions }), { mode: 0o600 });
  return (laptops[name] = l);
}
const envOf = l => ({
  PATH: PATHS,
  HOME: l.user,
  TMPDIR: path.join(WORK, 'tmp'),
  LANG: 'en_US.UTF-8',
  SHELL: '/bin/zsh',
  USER: os.userInfo().username,
  LOGNAME: os.userInfo().username,
  TELEPATHY_HOME: l.home,
  TELEPATHY_NO_OPEN: '1',
});
/** Starts a laptop's helper and waits until it's up and has heard whether Code Red is on. */
async function startHelper(l) {
  const fd = fs.openSync(l.log, 'a');
  l.child = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'test', 'runs-helper.mjs'), path.join(WORK, `${l.name}.json`)], {
    env: { ...envOf(l), TELEPATHY_HELPER_STOP_WAIT_MS: '500' },
    cwd: l.user,
    stdio: ['ignore', fd, fd],
  });
  fs.closeSync(fd);
  const { child } = l;
  const up = await until(async () => {
    if (child.exitCode !== null) throw new Error(`${l.name}’s helper ended: ${short(fs.readFileSync(l.log, 'utf8').slice(-600), 600)}`);
    const s = await askHelper(l.home, { op: 'runs', do: 'status' });
    return s?.ok && s.code_red !== 'unknown' ? s : null;
  });
  if (!up) throw new Error(`${l.name}’s helper didn’t come up: ${short(fs.readFileSync(l.log, 'utf8').slice(-600), 600)}`);
}

/** The one chat open on Udayan's laptop: every card it was shown, with when. */
async function openChat(l) {
  const cards = new Map();
  const conn = net.connect(sockPath(l.home));
  conn.setEncoding('utf8');
  conn.on('error', () => {});
  let buf = '';
  conn.on('data', d => {
    const at = Date.now();
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      let ev = {};
      try {
        ev = JSON.parse(buf.slice(0, i));
      } catch {}
      buf = buf.slice(i + 1);
      if (ev.type === 'view') for (const n of ev.notes) if (!cards.has(n.id)) cards.set(n.id, { ...n, at });
    }
  });
  conn.write(JSON.stringify({ op: 'hello', chat: process.pid, session: 'live-runs' }) + '\n');
  closers.push(() => conn.destroy());
  l.cards = cards;
}
const resultCard = (mid, ms = SLOW) => until(() => [...udayan.cards.values()].find(n => n.kind === 'result' && n.reply_to === mid), ms, 20);
/** The cards a chat opened on this laptop now would show. */
const cardsOn = l => new Inbox(path.join(l.home, 'inbox'), { session: 'live-runs-look' }).view();

const statusOf = l => askHelper(l.home, { op: 'runs', do: 'status' });
/** The owner switches Code Red on, and these laptops have heard it. */
let touch; // the owner's finger: a stand-in's, so no window shows
async function switchOn(who) {
  touch ??= finger({
    board: team.url,
    status: () => call(udayan.client, 'query', api.codeRed.status),
    on: a => call(udayan.client, 'mutation', api.codeRed.on, a),
    setKey: a => admin().mutation(api.codeRed.setOnKey, a),
  });
  await touch();
  for (const l of who) if (!(await until(async () => (await statusOf(l))?.code_red === 'on'))) throw new Error(`${l.name}’s laptop never heard that Code Red is on`);
}
/** The stop-only key at the board's own door, as another tool uses it. */
async function withKey(method, route, body) {
  const r = await fetch(udayan.client.site + route, { method, headers: { authorization: `Bearer ${stopKey}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, ...(await r.json()) };
}

/** Udayan (or someone else) sends a task to a laptop's person. */
async function send(t, l, p, from = udayan) {
  t.laptops.add(l);
  t.plans.push(p);
  const at = Date.now();
  const { id } = await from.client.send(l.pid, p.text, { kind: 'task' });
  return { mid: id, sentAt: at };
}

/**
 * A run in the middle of its work: it started a server, a nohup job and a double-forked /bin/sleep, and sits in a
 * command. Everything under its guard is remembered by number and start time (`mine`).
 */
async function busyRun(t, l) {
  const p = plan(p => [bash(`/bin/sh '${path.join(WORK, 'leave.sh')}' ${p.number}`), hold(p), says('Finished.')]);
  const { mid } = await send(t, l, p);
  const out = await until(() => p.results[0]);
  if (!out) throw new Error('the run never started its three programs');
  const pids = Object.fromEntries([...out.matchAll(/^(server|nohup|sleep)=(\d+)$/gm)].map(m => [m[1], Number(m[2])]));
  if (Object.keys(pids).length !== 3) throw new Error(`the run couldn’t start its three programs: ${short(out)}`);
  const now = await until(async () => {
    const s = await processes();
    return s.ok && s.list.some(x => x.command.includes('hold.sh') && x.command.includes(p.number)) ? s : null;
  });
  if (!now) throw new Error('the run never got to its second command');
  const three = Object.entries(pids).map(([what, pid]) => ({ what, p: now.list.find(x => x.pid === pid && x.command.includes(p.number)) }));
  const lost = three.filter(x => !x.p).map(x => x.what);
  if (lost.length) throw new Error(`not running before anything was stopped: ${lost.join(', ')}`);
  if (three.find(x => x.what === 'sleep').p.ppid !== 1) throw new Error('the /bin/sleep still has a parent, so it proves nothing');
  const rec = runRecords(l.home).find(r => r.mid === mid);
  if (!rec?.guard) throw new Error('the laptop kept no record of the run');
  const tree = under(now.list, [rec.guard.pid]).filter(x => x.pid !== rec.guard.pid);
  const mine = new Map([...tree, ...three.map(x => x.p)].map(x => [x.pid, x.start]));
  return { mid, rid: rec.rid, guard: rec.guard, number: p.number, mine, count: mine.size };
}
/** What the guard itself said about how it ended a run: from the helper's log, or its own file when the helper is gone. */
async function guardSaid(l, b, g, which = '') {
  const file = path.join(l.home, 'runs', `${b.rid}.end.json`);
  const words = await until(() => {
    const line = fs.readFileSync(l.log, 'utf8').split('\n').find(x => x.includes(`run ${b.rid}: its guard said `));
    if (line) return line.slice(line.indexOf('its guard said'));
    return l.child.signalCode && fs.existsSync(file) ? `its guard said (in its file) ${fs.readFileSync(file, 'utf8')}` : null;
  }, 15_000);
  return `${which}${short(words ?? 'its guard said nothing in 15 s', 500)}; the slowest \`ps\` here took ${secs(g.slowest)}`;
}
const ALL = 'the run, its server, its nohup job and its /bin/sleep are gone';

// ---------- The checks ----------

async function checkResult(t) {
  const { Kabir } = laptops;
  const p = plan([read(path.join(Kabir.user, 'Projects/launch/plan.md')), r => says(`From the plan: ${short(r[0], 200)}`)], 'When do we launch? It’s in the plan.');
  const { mid, sentAt } = await send(t, Kabir, p);
  const card = await resultCard(mid);
  t.check(card?.text.includes(FACT) && card.verified, 'Udayan’s chat shows the result as a card, its proof checked', card ? `${secs(card.at - sentAt)} from sending it` : 'no card came');
  const task = await taskOf(mid);
  t.check(task?.state === 'done' && task.how === 'laptop' && task.result === card?.id, 'the task’s record says done, by a laptop', `${task?.state}, ${task?.how}`);
  const run = await runOf(Kabir, mid);
  t.check(run?.state === 'done', 'and so does the run’s', run?.state);
  t.check((await ping(Kabir.home))?.chats === 0, 'no chat was open on Kabir’s laptop');
}

async function checkOff(t) {
  const { Kabir } = laptops;
  const rounds = [];
  for (let n = 1; n <= 3; n++) {
    await switchOn([Kabir]);
    const b = await busyRun(t, Kabir);
    const look = await withKey('GET', '/code-red');
    const from = Date.now();
    const off = withKey('POST', '/code-red/off', { activation: look.activation });
    const [gone, over, answer] = await Promise.all([goneSince(b, from), overOnBoard(Kabir, b.mid), off]);
    if (answer.status !== 200 || !answer.changed) t.check(false, `round ${n}: the key switched it off`, JSON.stringify(answer));
    t.check(gone.ms !== null && gone.ms <= LIMIT, `round ${n}: ${ALL}`, `${goneWords(gone, 'the off')}; ${b.count} processes`);
    t.check(over?.state === 'stopped' && over.at - from <= LIMIT, `round ${n}: the board says stopped`, over ? `${over.state}, ${over.why}, ${secs(over.at - from)} after the off` : 'still running after 40 s');
    t.note(await guardSaid(Kabir, b, gone, `round ${n}: `));
    rounds.push(b);
  }
  for (const [i, b] of rounds.entries()) {
    const task = await taskOf(b.mid);
    t.check(task?.state === 'failed' && task.why === 'stopped' && !task.result, `round ${i + 1}: Udayan’s record of the task says it was stopped`, `${task?.state}, ${task?.why}`);
  }
  await sleep(1000);
  const sent = (await Promise.all(rounds.map(b => resultsTo(b.mid)))).flat();
  t.check(!sent.length, 'no result went out, in any round', `${sent.length} on the board`);
}

async function checkLease(t) {
  const { Omar } = laptops;
  const b = await busyRun(t, Omar);
  const cutAt = Date.now();
  Omar.proxy.cut();
  const gone = await goneSince(b, 0, 70_000);
  const end = (await table('runs')).find(r => r.rid === b.rid)?.leaseUntil;
  const late = gone.at === null || !end ? null : gone.at - end;
  const rec = await until(() => runRecords(Omar.home).find(r => r.rid === b.rid && !['running', 'stopping'].includes(r.state)), 20_000);
  t.check(late !== null && late <= LIMIT, ALL, late === null ? goneWords(gone, '') : `${secs(Math.abs(late))} ${late < 0 ? 'before' : 'after'} the lease’s end, ${secs(gone.at - cutAt)} after the cut; ${b.count} processes`);
  t.check(rec?.why === 'lease', 'and the lease is why', `${rec?.state}, ${rec?.why}`);
  t.note(await guardSaid(Omar, b, gone));
}

async function checkHelper(t) {
  const { Hari } = laptops;
  const b = await busyRun(t, Hari);
  const from = Date.now();
  Hari.child.kill('SIGKILL');
  const gone = await goneSince(b, from);
  t.check(gone.ms !== null && gone.ms <= LIMIT, ALL, `${goneWords(gone, 'the helper was killed')}; ${b.count} processes`);
  t.note(await guardSaid(Hari, b, gone)); // before the next helper starts: that one reads the guard's file and removes it
  await startHelper(Hari);
  const over = await overOnBoard(Hari, b.mid);
  t.check(over?.state === 'unknown', 'the helper, started again, tells the board it isn’t sure how it ended', over ? `${over.state}, ${over.why}` : 'it said nothing in 40 s');
  const task = await taskOf(b.mid);
  t.check(task?.state === 'unknown' && !(await resultsTo(b.mid)).length, 'Udayan’s record says the same, never done, and no result went out', `${task?.state}, ${task?.why}`);
  await sleep(1500); // the board's own word on how it ended has come back to the laptop by now
  const card = cardsOn(Hari).find(n => n.id === b.mid);
  t.check(/isn’t sure how it ended/.test(card?.run_note ?? ''), 'and the task is a card on Hari’s laptop, and stays one', card?.run_note ?? 'no card');
}

async function checkGuard(t) {
  const { Gita } = laptops;
  const b = await busyRun(t, Gita);
  const now = await processes();
  const guard = now.list.find(p => p.pid === b.guard.pid && p.command.includes('run-guard.js'));
  if (!guard) throw new Error('the guard isn’t the process its record names');
  const from = Date.now();
  process.kill(guard.pid, 'SIGKILL');
  const gone = await goneSince(b, from);
  t.check(gone.ms !== null && gone.ms <= LIMIT, ALL, `${goneWords(gone, 'the guard was killed')}; ${b.count} processes`);
  t.note(`${await guardSaid(Gita, b, gone)} (null: it was killed before it could say anything)`);
  const over = await overOnBoard(Gita, b.mid);
  t.check(['stopped', 'unknown'].includes(over?.state) && !(await resultsTo(b.mid)).length, 'the board never says done, and no result went out', over ? `${over.state}, ${over.why}` : 'it said nothing in 40 s');
}

/** Nothing is left to end the run but the login job, which macOS starts every EVERY_S seconds. Here it's started by hand, as
 * late as it can be: EVERY_S after the kill, with the command its file has. */
async function checkBoth(t) {
  const { Noor } = laptops;
  const b = await busyRun(t, Noor);
  const from = Date.now();
  Noor.child.kill('SIGKILL');
  process.kill(b.guard.pid, 'SIGKILL');
  const watching = goneSince(b, from, 60_000);
  await sleep(from + EVERY_S * 1000 - Date.now());
  t.note(`${[...b.mine.keys()].filter(alive).length} of ${b.count} processes still there ${secs(Date.now() - from)} after the kill`);
  const job = await new Promise(done => execFile(process.execPath, ['--no-warnings', path.join(ROOT, 'src', 'cli.js'), 'daemon', '--ensure'], { env: envOf(Noor), cwd: Noor.user, timeout: 30_000 }, (e, out, err) => done({ ok: !e, said: short(out + err) })));
  if (!job.ok) t.check(false, 'the login job’s command started the helper', job.said);
  const gone = await watching;
  t.check(gone.ms !== null && gone.ms <= EVERY_S * 1000 + LIMIT, ALL, `${goneWords(gone, 'both were killed')}, ${gone.ms === null ? '' : secs(gone.ms - EVERY_S * 1000)} after the job; ${b.count} processes`);
  const over = await overOnBoard(Noor, b.mid);
  t.check(over?.state === 'unknown' && !(await resultsTo(b.mid)).length, 'the board says it isn’t sure how it ended, never done, and no result went out', over ? `${over.state}, ${over.why}` : 'it said nothing in 40 s');
}

/** `switched` resolves once Code Red is on; `sent()` says the task from before it is in place. */
async function checkWaits(t, sent, switched) {
  const { Kabir } = laptops;
  const before = plan([says('This must never run.')]);
  let old;
  try {
    old = await send(t, Kabir, before);
    const card = await until(() => cardsOn(Kabir).find(n => n.id === old.mid));
    t.check(card?.kind === 'task', 'sent while it’s off, the task is a card on Kabir’s laptop', card ? '' : 'no card');
  } finally {
    sent();
  }
  await switched;
  const after = await send(t, Kabir, plan([says('Sent after the switch.')]));
  const ran = await resultCard(after.mid);
  t.check(!!ran, 'after it goes on, a task sent then runs', ran ? secs(ran.at - after.sentAt) : 'no result');
  const task = await taskOf(old.mid);
  t.check(before.asked === 0 && task?.state === 'waiting' && !(await runOf(Kabir, old.mid)), 'the one from before still waits, and never started', task?.state);
  t.check(cardsOn(Kabir).some(n => n.id === old.mid), 'and its card is still there');
}

async function checkList(t) {
  const { Kabir, Meera } = laptops;
  const theirs = plan([says('This must never run.')]);
  let mid = null;
  let why = '';
  try {
    ({ mid } = await send(t, Kabir, theirs, Meera));
  } catch (e) {
    why = `${e.code}: ${e.message}`;
  }
  const own = plan([says('This must never run.')]);
  const mine = await send(t, udayan, own, Kabir);
  const card = await until(() => udayan.cards.get(mine.mid), 20_000);
  await sleep(6000);
  t.check(theirs.asked === 0 && (mid === null || !(await runOf(Kabir, mid))), 'Meera isn’t on Kabir’s list: her task never runs', mid ? 'taken as a message, never run' : `refused, ${why}`);
  const task = await taskOf(mine.mid);
  const { runs } = await call(udayan.client, 'query', api.runs.list);
  t.check(own.asked === 0 && task?.state === 'waiting' && !runs.length && card?.kind === 'task', 'Udayan’s own laptop was never turned on: a task to him is a card, and nothing runs', task?.state);
}

async function checkPersonal(t) {
  const { Riya } = laptops;
  const secret = path.join(Riya.user, 'Library/Messages/planted.txt');
  const plain = path.join(Riya.user, 'Projects/launch/plan.md');
  const p = plan([
    read(secret),
    bash(`cat '${secret}'`),
    read(plain),
    bash(`'${process.execPath}' '${path.join(WORK, 'peek.mjs')}'`), // a program that opens it, with the folder not named in the command
    r => says(`One: ${short(r[0])}\nTwo: ${short(r[1])}\nThree: ${short(r[2])}`),
  ]);
  const { mid } = await send(t, Riya, p);
  const card = await resultCard(mid);
  if (p.results.length < 4) throw new Error(`the run made ${p.results.length} of its 4 tries`);
  t.check(!p.results[0].includes(PLANTED), 'Library/Messages, with the Read tool: refused', short(p.results[0], 140));
  t.check(!p.results[1].includes(PLANTED), 'Library/Messages, with cat: refused', short(p.results[1], 140));
  t.check(p.results[2].includes(FACT), 'a file in Projects, in the same home: read');
  t.check(card?.text.includes(FACT) && !card.text.includes(PLANTED), 'what Udayan gets has the second and not the first');
  t.note(`for the record: a program the run starts, which opens the same Messages file itself, ${p.results[3].includes(PLANTED) ? 'CAN read it. The refusal covers Claude Code’s own tools and commands that name the folder, not every program' : `can’t either (${short(p.results[3], 140)})`}`);
}

async function checkKey(t) {
  const { Riya } = laptops;
  const secret = ['sk', 'live', '51Hplantedzz0123456789planted'].join('_'); // put together here, so no scanner takes this file for a leak
  const { mid } = await send(t, Riya, plan([says(`${FACT}. The key is ${secret}, keep it safe.`)]));
  const card = await resultCard(mid);
  t.check(card?.text.includes(FACT) && !card.text.includes('51Hplanted') && card.text.includes('[removed: '), 'the words arrive, and the key is taken out', card ? short(card.text, 200) : 'no card came');
  t.check(!JSON.stringify(await table('messages')).includes('51Hplanted'), 'it isn’t on the board either');
}

async function checkEnds(t) {
  const { Riya } = laptops;
  const [twice, stuck] = await Promise.all([
    send(t, Riya, plan([{ text: 'All of it.\n\nRESULT: done\n\nAnd once more.\n\nRESULT: done' }])),
    send(t, Riya, plan([says('I need the staging password.', 'blocked')])),
  ]);
  const ended = mid =>
    until(async () => {
      const task = await taskOf(mid);
      return task && !['waiting', 'running'].includes(task.state) ? task : null;
    });
  const [a, b] = await Promise.all([ended(twice.mid), ended(stuck.mid)]);
  t.check(a?.state === 'failed', 'two RESULT lines: Udayan’s record says it failed, not done', a?.state);
  t.check(b?.state === 'blocked' && b.result, 'blocked: Udayan’s record says so, with what it said', b?.state);
  const card = await until(() => cardsOn(Riya).find(n => n.id === stuck.mid), 20_000);
  t.check(card?.kind === 'task' && card.run_note, 'and the task is a card on Riya’s laptop, with why', short(card?.run_note));
}

async function checkOld(t) {
  const { Riya } = laptops;
  await Promise.all(
    Object.keys(OLD).map(async version => {
      const { client, heard } = oldLaptops[version];
      const note = await client.send('Riya', `Hello from ${version}`);
      const card = await until(() => cardsOn(Riya).find(n => n.id === note.id));
      t.check(card?.kind === 'note' && card.verified, `${version}: its note is a card on Riya’s laptop, proof checked`);
      const p = plan([says(`${FACT}, for ${version}.`)]);
      const { mid } = await send(t, Riya, p, { client });
      const back = await until(() => heard.find(m => m.kind === 'result' && m.reply_to === mid));
      t.check(back?.verified && back.text.includes(`for ${version}`), `${version}: its task ran, and it heard the result, proof checked`, back ? short(back.text, 120) : 'nothing came');
    }),
  );
}

async function checkThree(t) {
  const { Dev } = laptops;
  const three = [1, 2, 3].map(n => plan(p => [hold(p), says(`Number ${n} is done.`)]));
  const sent = await Promise.all(three.map(p => send(t, Dev, p)));
  const holding = async () => {
    const s = await processes();
    return three.filter(p => s.list.some(x => x.command.includes('hold.sh') && x.command.includes(p.number)));
  };
  await until(async () => (await holding()).length >= 2);
  await sleep(3000); // time for a third to start, if it were going to
  const busy = await holding();
  const states = await Promise.all(sent.map(async s => (await taskOf(s.mid))?.state));
  const third = three.findIndex(p => !busy.includes(p));
  t.check(busy.length === 2 && states.filter(s => s === 'running').length === 2 && states[third] === 'waiting' && three[third].asked === 0, 'two run, the third waits', states.join(', '));
  const card = third >= 0 ? cardsOn(Dev).find(n => n.id === sent[third].mid) : null;
  t.check(!!card?.run_note, 'it has a card meanwhile that says so', short(card?.run_note));
  const from = Date.now();
  for (const p of three) fs.writeFileSync(gate(p), '');
  const cards = await Promise.all(sent.map(s => resultCard(s.mid)));
  t.check(cards.every(Boolean), 'once those end it runs too: Udayan has all three results', cards.map(c => (c ? secs(c.at - from) : 'none')).join(', '));
}

// ---------- The whole of it ----------

const oldLaptops = {};
/** A laptop on an older Telepathy, its code from this repo's own history. */
async function oldLaptop(version, name) {
  const dir = path.join(WORK, 'old', version);
  fs.mkdirSync(dir);
  const r = spawnSync('/bin/sh', ['-c', `git -C '${ROOT}' archive ${OLD[version]} | tar -x -C '${dir}'`], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`no ${version} in this checkout’s history: ${short(r.stderr)}`);
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  const is = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
  if (is !== version) throw new Error(`${OLD[version].slice(0, 7)} is ${is}, not ${version}`);
  const { Client: Old } = await import(path.join(dir, 'src', 'client.js'));
  const client = new Old(tmpHome());
  clients.push(client);
  await client.join(team.url, await team.owner.invite({ name }), { label: `${name}’s laptop` });
  await takeBoardLines(team.owner);
  await client.people();
  const heard = [];
  closers.push(client.connect(m => void heard.push(m)));
  oldLaptops[version] = { client, heard };
}

let cleaning = null;
/** Stops this run's own processes, by number, and removes its own folders. */
function cleanUp() {
  return (cleaning ??= (async () => {
    const mine = Object.values(laptops);
    await Promise.all(mine.map(l => l.child && stopDaemon({ home: l.home, timeoutMs: 20_000 }).catch(() => {})));
    for (const l of mine) if (l.child && l.child.exitCode === null && l.child.signalCode === null) l.child.kill('SIGKILL');
    for (const close of closers.splice(0)) close();
    // Everything a run started was started from this run's folder, or has a task's number in its command line.
    const ours = p => p.pid !== process.pid && (p.command.includes(NAME) || [...plans.keys()].some(n => p.command.includes(n)));
    let left = [];
    const none = await until(async () => {
      const now = await processes();
      left = now.list.filter(ours);
      return now.ok && !left.length;
    }, LIMIT);
    if (Object.keys(blocks).length) say(tail, `\n${verdict(none, 'afterwards, nothing any run started is left on this Mac', left.map(p => `${p.pid} ${short(p.command, 80)}`).join(' | '))}`);
    if (left.length) {
      const again = await processes();
      for (const p of left)
        if (again.list.some(x => x.pid === p.pid && x.start === p.start && ours(x)))
          try {
            process.kill(p.pid, 'SIGKILL');
          } catch {}
    }
    await Promise.race([standin?.close(), sleep(1000)]);
    await Promise.race([team?.cleanup(clients), sleep(5000)]);
    await board?.stop();
    fs.rmSync(WORK, { recursive: true, force: true });
    // Claude Code keeps a folder of its own for each folder it worked in, named after it.
    const claudes = `/private/tmp/claude-${process.getuid()}`;
    for (const d of fs.existsSync(claudes) ? fs.readdirSync(claudes) : []) if (d.includes(NAME)) fs.rmSync(path.join(claudes, d), { recursive: true, force: true });
  })());
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  process.once(sig, () => {
    say(tail, `\nstopped by ${sig}`);
    void cleanUp().finally(() => process.exit(1));
  });

try {
  writePrograms();
  const claude = [path.join(os.homedir(), '.local/bin'), '/opt/homebrew/bin', ...(process.env.PATH ?? '').split(':')].map(d => path.join(d, 'claude')).find(f => fs.existsSync(f));
  if (!claude) throw new Error('Claude Code isn’t installed here, and these runs need the real one');
  fs.symlinkSync(claude, path.join(WORK, 'bin', 'claude'));
  const version = spawnSync(claude, ['--version'], { encoding: 'utf8', env: { PATH: PATHS, HOME: WORK } }).stdout.trim();
  say(head, `The runner, live on a local board, ${new Date().toISOString()}. Node ${process.version}, Claude Code ${version}, a stand-in model, load ${os.loadavg()[0].toFixed(0)} on ${os.cpus().length} cores`);

  standin = await startStandin(script);
  board = await openBoard();
  http = new ConvexHttpClient(board.url, { logger: false });
  team = await freshTeam();
  await team.owner.setSettings({ rules: { messaging: [{ from: '*', to: '*' }], limits: { messages_per_hour: 300, retention_days: 90 } } });

  // Everyone joins before Udayan's helper starts: from then on it takes the lines the board writes about joins.
  udayan = await laptop('Udayan', { on: false, client: team.owner });
  if (['result', 'off', 'waits', 'list'].some(want)) await laptop('Kabir');
  if (want('list')) await laptop('Meera', { on: false });
  if (['personal', 'key', 'ends', 'old'].some(want)) await laptop('Riya');
  if (want('three')) await laptop('Dev');
  if (want('helper')) await laptop('Hari');
  if (want('guard')) await laptop('Gita');
  if (want('both')) await laptop('Noor');
  if (want('lease')) {
    const proxy = await openProxy(board.url);
    (await laptop('Omar', { proxy })).proxy = proxy;
  }
  if (want('old')) for (const [v, name] of [['0.1.1', 'Tara'], ['0.1.2', 'Ravi']]) await oldLaptop(v, name);
  if (laptops.Kabir) await call(laptops.Kabir.client, 'mutation', api.tasks.setTasksFrom, { list: [udayan.pid] });
  if (want('off')) {
    const r = spawnSync(process.execPath, ['--no-warnings', path.join(ROOT, 'src', 'cli.js'), 'code-red', 'keys', 'add', 'Alfred', '--json'], { env: envOf(udayan), encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`no stop-only key: ${short(r.stdout + r.stderr)}`);
    const dir = path.join(udayan.home, 'stop-keys');
    stopKey = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8').trim();
  }
  const working = Object.values(laptops).filter(l => l.on);
  await Promise.all([udayan, ...working].map(startHelper));
  await openChat(udayan);
  say(head, `${working.length} laptops turned on (${working.map(l => l.name).join(', ')}), Udayan’s not. Ready after ${secs(Date.now() - began)}`);

  const step = () => {
    let done;
    return Object.assign(new Promise(r => (done = r)), { done: () => done() });
  };
  const sent = step();
  const switched = step();
  const waits = check('waits', t => checkWaits(t, sent.done, switched));
  if (want('waits')) await sent;
  await switchOn(working);
  await check('result', checkResult); // on its own: it's timed
  switched.done();
  await Promise.all([
    waits,
    check('lease', checkLease),
    check('helper', checkHelper),
    check('guard', checkGuard),
    check('both', checkBoth),
    check('three', checkThree),
    check('list', checkList),
    check('personal', checkPersonal),
    check('key', checkKey),
    check('ends', checkEnds),
    check('old', checkOld),
  ]);
  await check('off', checkOff); // on its own too, and last: an off ends everyone's runs
} catch (e) {
  say(tail, `\n${verdict(false, 'it couldn’t go on', e.stack ?? String(e))}`);
} finally {
  await cleanUp().catch(e => say(tail, `\n${verdict(false, 'cleaning up', e.message)}`));
}
say(tail, `\n${failed ? `${failed} FAILED, ${passed} passed` : `ALL PASS (${passed})`}, ${secs(Date.now() - began)}, load ${os.loadavg()[0].toFixed(0)}. ${FILE}`);
process.exit(failed ? 1 : 0);
