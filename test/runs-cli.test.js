// `telepathy runs` (src/runs-cli.js): what a person reads and what changes when they turn this laptop on or off for tasks
// that run by themselves, pause it, or stop what runs. No board anywhere here: all of it has to work with the board away.
// The helper is a stand-in on the same socket, the login job's loader is a stand-in too, and every home is a throwaway one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { person } from './sandbox.js';
import { takeRefusal, taskNews, taskWords } from '../plugin/hooks/tasks.js';
import { jobFile } from '../src/login-job.js';
import { keptPath, runWords, turnOff, turnOn, endRuns } from '../src/runs-cli.js';
import { DEFAULT_LOCKS, writeLocks } from '../src/locks.js';
import { readConfig, writeConfig } from '../src/runner.js';
import { turnedOn } from './touch-id-standin.mjs';

const NOW = Date.now();
const MIN = 60_000;
const rid = n => `r_${String(n).padStart(24, '0')}`;
const mid = n => `m_${String(n).padStart(24, '0')}`;
const until = async (check, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 20))) if (check()) return true;
  return false;
};

/** One person's laptop: on a team, with a saved Claude login, and a stand-in for macOS's loader. */
function laptop(t, { joined = true, login = true, claude = 'echo \'{"loggedIn": false}\'' } = {}) {
  const p = person('riya');
  const home = p.tp;
  // Their Claude Code, as it says how it signs in: a line of sh.
  const bin = path.join(p.root, 'their-claude');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\n${claude}\n`, { mode: 0o755 });
  p.env.PATH = `${bin}${path.delimiter}${p.env.PATH ?? process.env.PATH}`;
  fs.mkdirSync(path.join(home, 'runs'), { recursive: true });
  if (joined) fs.writeFileSync(path.join(home, 'identity.json'), JSON.stringify({ did: 'd_1', pid: 'p_riya' }));
  if (login) fs.writeFileSync(path.join(home, 'answerer-login'), 'made-up-login', { mode: 0o600 });
  const loader = path.join(p.root, 'launchctl');
  const loaded = path.join(p.root, 'loaded');
  fs.writeFileSync(loader, `#!/bin/sh\ncase "$1" in\n  print) [ -f "${loaded}" ] ;;\n  bootstrap) touch "${loaded}" ;;\n  bootout) rm -f "${loaded}" ;;\nesac\n`, { mode: 0o755 });
  const before = process.env.TELEPATHY_LAUNCHCTL;
  process.env.TELEPATHY_LAUNCHCTL = loader;
  p.env.TELEPATHY_LAUNCHCTL = loader;
  t.after(() => {
    if (before === undefined) delete process.env.TELEPATHY_LAUNCHCTL;
    else process.env.TELEPATHY_LAUNCHCTL = before;
    fs.rmSync(p.root, { recursive: true, force: true });
  });
  return {
    ...p,
    home,
    userHome: p.home,
    /** What each Touch ID window said here, and the person pressing Cancel on the next ones. */
    windows: () => {
      const f = path.join(home, 'touch-id', 'shown.txt');
      return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n') : [];
    },
    cancels: yes => (yes ? fs.writeFileSync(path.join(home, 'touch-id', 'no'), '') : fs.rmSync(path.join(home, 'touch-id', 'no'), { force: true })),
    /** Their connected tools (MCP servers), as Claude Code keeps them. */
    has: (...names) => fs.writeFileSync(path.join(p.home, '.claude.json'), JSON.stringify({ mcpServers: Object.fromEntries(names.map(n => [n, { command: 'x' }])) })),
    hasJob: () => fs.existsSync(loaded) && fs.existsSync(jobFile({ home, userHome: p.home })),
    /** What a run leaves on this laptop. */
    record: r => {
      const rec = { mid: mid(1), from: 'p_kabir', from_name: 'Kabir', activation: 'cr_1', started_at: NOW - 5 * MIN, ended_at: null, ...r };
      fs.writeFileSync(path.join(home, 'runs', `${rec.rid}.json`), JSON.stringify(rec));
      return rec;
    },
    /** `telepathy runs …` as the person types it, then as an agent does. */
    runs: (args, opts) => p.run(['runs', ...args], opts),
  };
}

/** A stand-in for the laptop's helper: answers on its socket, and writes down what it was asked. */
async function helper(t, l, status = {}, { onStop } = {}) {
  const asked = [];
  const base = () => {
    const c = readConfig(l.home);
    return { on: c.on, paused: c.paused, code_red: 'on', running: [], waiting: 0, starts_left: 9, next_at: null, why_not: null, ...h.status };
  };
  const h = { asked, status };
  const server = net.createServer(c =>
    c.on('data', d => {
      const m = JSON.parse(String(d).split('\n')[0]);
      const say = o => c.end(JSON.stringify(o) + '\n');
      if (m.op === 'ping') return say({ type: 'pong', pid: process.pid, chats: 0, version: '0' });
      asked.push(m.rid ? `${m.do} ${m.rid}` : m.do);
      const extra = m.do === 'stop' ? (onStop?.(m) ?? { stopped: [], not_sure: [] }) : {};
      say({ type: 'runs', ok: true, ...base(), ...extra });
    }),
  );
  await new Promise(done => server.listen(path.join(l.home, 'line.sock'), done));
  h.close = () => new Promise(done => server.close(done));
  t.after(() => server.close());
  return h;
}
const running = (n, r = {}) => ({ rid: rid(n), mid: mid(n), from_name: 'Kabir', state: 'running', started_at: NOW - 5 * MIN, ...r });

test('turning on is refused, with the next step, until the laptop has joined and has a Claude login', async t => {
  const alone = laptop(t, { joined: false });
  const a = await alone.runs(['on', '--json']);
  assert.deepEqual([a.code, a.json.code], [1, 'not-joined']);
  assert.match(a.json.message, /Paste your invite line into your Claude first.*Nothing changed\./);

  const l = laptop(t, { login: false });
  const b = await l.runs(['on', '--json']);
  assert.deepEqual([b.code, b.json.code], [1, 'no-login']);
  assert.match(b.json.message, /In a terminal, sign Claude Code in \(claude auth login\), or save a login just for this \(telepathy locks login\)\.\nThen: telepathy runs on\nNothing changed\./);
  assert.deepEqual([readConfig(l.home).on, l.hasJob(), fs.existsSync(path.join(l.userHome, 'Library'))], [false, false, false]);
});

test('Claude Code signed in on the laptop is all it takes; what’s in the way otherwise is said, and nothing changes', async t => {
  const { version, ...none } = DEFAULT_LOCKS;
  const yes = `echo '{"loggedIn": true, "authMethod": "claude.ai"}'`;
  const l = laptop(t, { login: false, claude: yes });
  await helper(t, l);
  const on = await turnOn(l.home, { userHome: l.userHome, platform: 'linux', path: l.env.PATH });
  assert.deepEqual([on.ok, readConfig(l.home, { platform: 'linux' }).on], [true, true], on.words);

  for (const [claude, locks, words] of [
    [`[ -n "\${CLAUDE_CONFIG_DIR+x}" ] && echo '{"loggedIn": false}' || ${yes}`, {}, /too old .* claude update/],
    [`echo '{"loggedIn": true, "authMethod": "claude.ai", "apiKeySource": "/login managed key"}'`, {}, /no Claude login a task can use/],
    ['exit 1', {}, /didn’t say how it signs in/],
    [yes, { claude: ['my-claude'] }, /You chose your own command for Claude .*telepathy locks claude default/],
  ]) {
    const x = laptop(t, { login: false, claude });
    writeLocks(x.home, { version, ...none, ...locks });
    const no = await turnOn(x.home, { userHome: x.userHome, platform: 'linux', path: x.env.PATH });
    assert.deepEqual([no.ok, no.code, readConfig(x.home, { platform: 'linux' }).on], [false, 'no-login', false]);
    assert.match(no.words, words);
    assert.match(no.words, /\nThen: telepathy runs on\nNothing changed\.$/);
  }
});

test('turning on says what it means before anything changes, then turns on, adds the login job and tells the helper', async t => {
  const l = laptop(t);
  const h = await helper(t, l);
  let then;
  const chatOnly = path.join(l.userHome, '.claude', 'rm-guard', 'abc');
  const r = await turnOn(l.home, {
    userHome: l.userHome,
    platform: 'darwin',
    path: `${chatOnly}:/opt/tools/bin:/usr/bin`,
    before: () => (then = { on: readConfig(l.home).on, job: l.hasJob(), asked: [...h.asked] }),
  });
  assert.deepEqual(then, { on: false, job: false, asked: [] });
  assert.deepEqual([r.ok, r.changed, r.job.ok, l.hasJob(), h.asked], [true, true, true, true, ['reload']]);
  const c = readConfig(l.home);
  assert.deepEqual([c.on, c.paused, c.path], [true, false, '/opt/tools/bin:/usr/bin:/bin:/usr/sbin:/sbin']);
});

test('what the person reads when they turn it on, and what an agent gets', { skip: process.platform !== 'darwin' }, async t => {
  const l = laptop(t);
  await helper(t, l);
  const typed = await l.runs(['on']);
  assert.equal(typed.code, 0, typed.stderr);
  const [means, touch, done] = typed.stdout.split('\n\n');
  assert.match(means, /^You’re turning on this laptop, and only this one\. While Code Red is on, tasks your teammates give you run here by themselves/);
  assert.match(means, /They run as you, with your access: your files, your commands, your logins\. They aren’t walled off from your files\./);
  assert.match(means, /They get none of your connected tools \(MCP servers\), like a signed-in browser or your email\.\n/);
  assert.match(touch, /^Touch ID: a window on this Mac asks for your finger now\./);
  assert.match(means, /To stop: “telepathy runs off”/);
  assert.match(means, /“Background Items Added” note now.*may ask once about a folder/);
  assert.equal(done.trim(), 'Done. This laptop is turned on. Code Red is on. The next task a teammate gives you starts here by itself.');
  const again = await l.runs(['on', '--json']);
  assert.deepEqual([again.code, again.json.ok, again.json.on, again.json.changed, again.json.login_job, again.json.why_not], [0, true, true, false, 'on', null]);
  assert.match(again.json.means[0], /only this one/);
  assert.match(again.json.words, /^It was on already\. /);
});

test('on a Mac, on takes the person’s finger: cancelled, nothing changes; only the same again needs no new one', { skip: process.platform !== 'darwin' }, async t => {
  const l = laptop(t);
  const h = await helper(t, l);
  l.cancels(true);
  const no = await l.runs(['on', '--json']);
  assert.deepEqual([no.code, no.json.code, no.json.message], [1, 'touch-id', 'Nothing changed. Touch ID wasn’t given.']);
  assert.deepEqual([readConfig(l.home).on, l.hasJob(), h.asked.includes('reload'), l.windows()], [false, false, false, ['let teammates’ tasks run by themselves on this Mac']]);
  l.cancels(false);
  assert.equal((await l.runs(['on', '--json'])).json.changed, true);
  assert.equal((await l.runs(['on', '--json'])).json.changed, false);
  assert.equal(l.windows().length, 2, 'the third time it was on already');
  await l.runs(['off']);
  assert.equal(readConfig(l.home).yes, null, 'the yes goes with it');
  await l.runs(['on']);
  assert.equal(l.windows().length, 3);
});

test('a run’s connected tools: none unless named, the window names them, and a yes covers exactly those', { skip: process.platform !== 'darwin' }, async t => {
  const l = laptop(t);
  await helper(t, l);
  l.has('browse', 'company admin', 'files');
  const none = await l.runs(['on', '--json']);
  assert.deepEqual([none.json.on, none.json.tools, readConfig(l.home).tools], [true, [], []]);
  assert.match(none.json.means[2], /They get none of your connected tools.* You have browse, company admin and files\. To let tasks use one, name it: telepathy runs on --tools browse$/);
  const wrong = await l.runs(['on', '--tools', 'browse,gmail', '--json']);
  assert.deepEqual([wrong.code, wrong.json.code, wrong.json.message], [1, 'no-tool', 'You have no connected tool called “gmail” in your Claude. You have browse, company admin and files. Nothing changed.']);
  l.cancels(true);
  assert.equal((await l.runs(['on', '--tools', 'browse', '--json'])).json.code, 'touch-id');
  assert.deepEqual([readConfig(l.home).on, readConfig(l.home).tools], [true, []], 'cancelled: on as before, with none');
  l.cancels(false);
  const two = await l.runs(['on', '--tools', 'company admin, browse', '--json']);
  assert.deepEqual([two.json.changed, two.json.tools], [true, ['browse', 'company admin']]);
  assert.match(two.json.means[2], /^They can also use these connected tools of yours \(MCP servers\), signed in as you: browse and company admin\. No others\.$/);
  assert.equal(l.windows().at(-1), 'let teammates’ tasks run by themselves on this Mac, with your browse, company admin');
  assert.match((await l.runs([])).stdout, /Tasks here can use these connected tools of yours: browse and company admin\./);
  await l.runs(['pause']);
  await l.runs(['resume']);
  assert.deepEqual([readConfig(l.home).on, readConfig(l.home).tools], [true, ['browse', 'company admin']], 'a pause keeps them');
  for (const args of [['on', '--tools='], ['on', '--tools', ' , '], ['pause', '--tools', 'browse']]) assert.equal((await l.runs([...args, '--json'])).json?.code, 'usage', args.join(' '));
  assert.match((await l.runs(['on', '--tools'])).stderr, /^Usage: /);
});

test('a settings file that only says "on" doesn’t count on a Mac, nor one more tool, nor another laptop’s yes', t => {
  const l = laptop(t);
  const f = path.join(l.home, 'runs', 'config.json');
  const on = platform => readConfig(l.home, { platform }).on;
  fs.writeFileSync(f, JSON.stringify({ on: true, path: '/usr/bin' }));
  assert.deepEqual([on('darwin'), on('linux')], [false, true], 'Linux has no Touch ID to ask for');
  turnedOn(l.home, { tools: ['files'] });
  assert.equal(on('darwin'), true);
  const good = JSON.parse(fs.readFileSync(f, 'utf8'));
  for (const [what, more] of [
    ['one more tool', { tools: ['files', 'browse'] }],
    ['no signature', { yes: { ...good.yes, sig: undefined } }],
    ['another time', { yes: { ...good.yes, at: good.yes.at + 1 } }],
    ['nonsense', { yes: 'yes' }],
  ]) {
    fs.writeFileSync(f, JSON.stringify({ ...good, ...more }));
    assert.equal(on('darwin'), false, what);
  }
  fs.writeFileSync(f, JSON.stringify(good));
  fs.writeFileSync(path.join(l.home, 'identity.json'), JSON.stringify({ did: 'd_2', pid: 'p_riya' }));
  assert.equal(on('darwin'), false, 'this laptop joined again as another one');
});

test('turning on with no helper starts one, and waits for its first word on Code Red', async t => {
  const l = laptop(t);
  // A helper of a few lines: it hasn't heard the switch at first, and it ends by itself.
  const cli = path.join(l.root, 'stand-in.mjs');
  fs.writeFileSync(
    cli,
    `import net from 'node:net';
const born = Date.now();
net.createServer(c => c.on('data', d => {
  const m = JSON.parse(d);
  const heard = Date.now() - born > 500;
  c.end(JSON.stringify(m.op === 'ping' ? { type: 'pong', pid: process.pid, chats: 0 } : { type: 'runs', ok: true, on: true, paused: false, code_red: heard ? 'off' : 'unknown', running: [], waiting: 0, starts_left: 10, next_at: null, why_not: { code: heard ? 'code-red-off' : 'no-switch', words: null } }) + '\\n');
})).listen(process.env.TELEPATHY_HOME + '/line.sock');
setTimeout(() => process.exit(), 20_000);
`,
  );
  const r = await turnOn(l.home, { userHome: l.userHome, platform: 'darwin', path: '/usr/bin', cli, settleMs: 15_000 });
  const pid = JSON.parse(await new Promise(done => net.connect(path.join(l.home, 'line.sock'), function () { this.write('{"op":"ping"}\n'); }).on('data', d => done(String(d))))).pid;
  process.kill(pid);
  assert.deepEqual([r.ok, r.helper.ok, r.state.helper, r.state.code_red, r.state.why_not.code], [true, true, true, 'off', 'code-red-off']);
});

test('when the laptop takes no task, the one reason is said in plain words', async t => {
  const l = laptop(t);
  turnedOn(l.home);
  const h = await helper(t, l);
  const next = new Date(NOW + 12 * MIN).getTime();
  for (const [status, words] of [
    [{ on: false, why_not: { code: 'not-on', words: null } }, /^This laptop isn’t turned on, so nothing runs here by itself\..*Turn it on: telepathy runs on$/],
    [{ paused: true, why_not: { code: 'paused', words: 'x' } }, /You paused it, so no new task starts here\. To go on: telepathy runs resume/],
    [{ why_not: { code: 'no-login', words: 'x' } }, /Nothing starts by itself\. This laptop has no Claude login a task can use\. In a terminal, sign Claude Code in \(claude auth login\)/],
    [{ code_red: 'unknown', why_not: { code: 'no-switch', words: 'x' } }, /board hasn’t said whether Code Red is on/],
    [{ code_red: 'off', why_not: { code: 'code-red-off', words: null } }, /^This laptop is turned on\. Code Red is off, so nothing starts by itself\./],
    [{ running: [running(1), running(2)], why_not: { code: 'busy', words: 'x' } }, /Two tasks are running, the most at once/],
    [{ starts_left: 0, next_at: next, why_not: { code: 'limit', words: 'x' } }, /10 tasks started here in the last hour, the most it takes\. The next can start at \d\d:\d\d\./],
    [{ why_not: { code: 'old-board', words: 'Your team’s board can’t run tasks yet. That comes when its owner updates Telepathy.' } }, /board can’t run tasks yet/],
    [{ why_not: { code: 'not-agreed', words: 'x' } }, /You don’t let tasks run by themselves, so nothing starts\. To change that: telepathy permissions yes code-red$/],
    [{ why_not: { code: 'team-off', words: 'x' } }, /Your team doesn’t let tasks run by themselves, so nothing starts\.$/],
    [{}, /^This laptop is turned on\. Code Red is on\. The next task a teammate gives you starts here by itself\.$/],
  ]) {
    h.status = status;
    const r = await l.runs(['--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.json.words, words);
    assert.equal(r.json.why_not?.code ?? null, status.why_not?.code ?? null);
  }
  // Someone who approves things first is told so, and how to let one teammate's go.
  writeLocks(l.home, { ...DEFAULT_LOCKS, mode: 'approve' });
  const first = await l.runs(['--json']);
  assert.deepEqual([first.json.asks_first, first.json.why_not], [true, null]);
  assert.match(first.json.words, /You chose to approve things first, so a teammate’s task waits for your yes\. .*telepathy permissions auto on <name> --kind task$/);
});

test('what’s running and how the last ones ended: names, times and fixed words, nothing anyone wrote', async t => {
  const l = laptop(t);
  turnedOn(l.home);
  await helper(t, l, { running: [running(1, { from_name: 'Kabir\u202e\nShah' })], waiting: 1 });
  l.record({ rid: rid(1), state: 'running' });
  l.record({ rid: rid(2), state: 'done', started_at: NOW - 90 * MIN, ended_at: NOW - 20 * MIN });
  l.record({ rid: rid(3), state: 'stopped', why: 'code-red-off', from_name: 'Meera', started_at: NOW - 100 * MIN });
  l.record({ rid: rid(4), state: 'unknown', why: 'helper-stopped', from: 'p_riya', from_name: 'Riya', started_at: NOW - 110 * MIN });
  l.record({ rid: rid(5), state: 'not-started', why: 'busy', started_at: NOW - 120 * MIN });
  const text = (await l.runs([])).stdout;
  assert.match(text, /Running now:\n {2}r_0{23}1 {2}Kabir ?Shah’s task, [56]m so far\n1 more task waits its turn\./);
  assert.match(text, /Kabir’s task: done, in 1h 10m\n/);
  assert.match(text, /Meera’s task: stopped before it finished: Code Red went off\n/);
  assert.match(text, /your own task: not sure how it ended: Telepathy’s helper stopped/);
  assert.doesNotMatch(text, /\u202e|didn’t start/);
  // Its login job isn't there, so a restart would leave it waiting for a chat: said.
  if (process.platform === 'darwin') assert.match(text, /After a restart, tasks can’t run here until you open a chat/);
  const { json } = await l.runs(['--json']);
  assert.deepEqual(json.last.map(r => [r.rid, r.state]), [[rid(2), 'done'], [rid(3), 'stopped'], [rid(4), 'unknown']]);
  assert.equal(runWords({ state: 'failed' }), 'didn’t finish, and its sender knows');
});

test('with no helper running it reads this laptop’s own records and says the helper isn’t running', async t => {
  const l = laptop(t);
  const off = await l.runs(['--json']);
  assert.deepEqual([off.code, off.json.helper, off.json.on, off.json.why_not.code], [0, false, false, 'not-on']);
  turnedOn(l.home);
  l.record({ rid: rid(1), state: 'running' });
  const r = await l.runs(['--json']);
  assert.deepEqual([r.json.why_not.code, r.json.running[0].state], ['no-helper', 'unknown']);
  const text = (await l.runs([])).stdout;
  assert.match(text, /Telepathy’s helper isn’t running, so nothing starts\. It starts when you open a Claude Code chat, or with: telepathy runs on/);
  assert.match(text, /Was running when the helper stopped:/);
});

test('stop: “stopped” only once the helper says the run is gone', async t => {
  const l = laptop(t);
  turnedOn(l.home);
  const h = await helper(t, l, { running: [running(1), running(2, { from_name: 'Meera' })] }, {
    onStop: m => {
      h.status = { running: h.status.running.filter(r => m.rid && r.rid !== m.rid) };
      return { stopped: m.rid ? [m.rid] : [rid(2)], not_sure: [] };
    },
  });
  const one = await l.runs(['stop', rid(1)]);
  assert.equal(one.code, 0, one.stderr);
  assert.match(one.stdout, /^Stopping Kabir’s task…\nStopped Kabir’s task, and what it started here\.\nThis laptop still takes new tasks\./);
  const rest = await l.runs(['stop', '--json']);
  assert.deepEqual([rest.code, rest.json.ok, rest.json.runs.map(r => [r.rid, r.state])], [0, true, [[rid(2), 'stopped']]]);
  assert.deepEqual(h.asked.filter(a => a.startsWith('stop')), [`stop ${rid(1)}`, 'stop']);
  const none = await l.runs(['stop', '--json']);
  assert.deepEqual([none.code, none.json.words], [0, 'Nothing is running here.']);
  assert.equal((await l.runs(['stop', rid(9), '--json'])).json.code, 'not-found');
  assert.equal((await l.runs(['stop', 'the-first-one', '--json'])).json.code, 'bad-request');
});

test('stop: one that’s still ending is “stopping”, and one that can’t be told is “not sure”', async t => {
  const l = laptop(t);
  turnedOn(l.home);
  const h = await helper(t, l, { running: [running(1)] });
  l.record({ rid: rid(1), state: 'stopping' });
  assert.deepEqual((await endRuns(l.home, { waitMs: 600 })).map(r => r.state), ['stopping']);
  // It's gone from the helper's list, but something it started may not be: the record says so.
  h.status = { running: [running(1)] };
  setTimeout(() => {
    l.record({ rid: rid(1), state: 'unknown', why: 'person' });
    h.status = {};
  }, 300);
  assert.deepEqual((await endRuns(l.home, { waitMs: 5000 })).map(r => r.state), ['unknown']);
  // Said that way, and the command doesn't end as if all were well.
  l.record({ rid: rid(2), state: 'running' });
  h.status = { running: [running(2)] };
  setTimeout(() => l.record({ rid: rid(2), state: 'unknown', why: 'person' }), 400);
  const r = await l.runs(['stop']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /Not sure about Kabir’s task\. Something it started may still be running\./);
  assert.doesNotMatch(r.stdout, /Stopped/);
});

test('off: takes no more, ends what runs and removes the login job; nothing needs the board', async t => {
  const l = laptop(t);
  let sawOff = null;
  const h = await helper(t, l, { running: [running(1)] }, {
    onStop: () => {
      sawOff = readConfig(l.home).on === false; // already off before anything is stopped: no new one slips in
      h.status = {};
      return { stopped: [rid(1)], not_sure: [] };
    },
  });
  await turnOn(l.home, { userHome: l.userHome, platform: 'darwin', path: '/usr/bin' });
  assert.equal(l.hasJob(), true);
  const r = await turnOff(l.home, { userHome: l.userHome, platform: 'darwin' });
  assert.deepEqual([r.ok, r.changed, r.runs.map(x => x.state), sawOff, readConfig(l.home).on, l.hasJob()], [true, true, ['stopped'], true, false, false]);
  const again = await l.runs(['off', '--json']);
  assert.deepEqual([again.code, again.json.changed, again.json.words], [0, false, 'This laptop wasn’t turned on.']);
  // With no helper at all it still goes off, without starting one.
  await h.close();
  fs.rmSync(path.join(l.home, 'line.sock'), { force: true });
  turnedOn(l.home);
  const alone = await l.runs(['off']);
  assert.deepEqual([alone.code, readConfig(l.home).on, alone.stdout.trim()], [0, false, 'This laptop is off. It takes no more tasks: they wait as cards.']);
  assert.equal(fs.existsSync(path.join(l.home, 'line.sock')), false);
});

test('pause takes no new ones and leaves what runs; resume goes on; neither turns a laptop on', async t => {
  const l = laptop(t);
  assert.equal((await l.runs(['pause', '--json'])).json.code, 'not-on');
  assert.equal(readConfig(l.home).on, false);
  turnedOn(l.home, { path: '/usr/bin' });
  const h = await helper(t, l, { running: [running(1)] });
  const p = await l.runs(['pause']);
  assert.equal(p.stdout.trim(), 'Paused: no new task starts here until you say “telepathy runs resume”. Kabir’s task goes on. To stop it too: telepathy runs stop');
  assert.deepEqual([readConfig(l.home).paused, readConfig(l.home).path], [true, '/usr/bin']);
  const r = await l.runs(['resume', '--json']);
  assert.deepEqual([r.code, r.json.paused, r.json.changed, readConfig(l.home).paused], [0, false, true, false]);
  assert.deepEqual(h.asked, ['reload', 'reload']);
  assert.equal((await l.runs(['sideways', '--json'])).json.code, 'usage');
});

test('a task that runs by itself can’t change the switches that control it, or read teammates’ words in', async t => {
  const l = laptop(t, { joined: false });
  const inRun = args => l.run([...args, '--json'], { extraEnv: { TELEPATHY_RUN: rid(1) } });
  for (const args of [['line'], ['runs'], ['runs', 'off'], ['runs', 'pause'], ['locks'], ['locks', 'mode', 'send'], ['ccd', 'never'], ['ccd', 'later'], ['ccd', 'on'], ['trust', '123-456'], ['join', 'x'], ['invite', 'Vikram'], ['update'], ['code-red', 'on'], ['code-red', 'off-list', 'add', 'Kabir'], ['code-red', 'keys', 'add', 'Alfred'], ['tasks', 'from', 'everyone'], ['rules', '{}'], ['guidelines', 'x'], ['approve', 'Vikram'], ['remove', 'x'], ['setup'], ['send', 'Kabir', 'do it', '--kind', 'task'], ['read', 'Kabir', '--text'], ['inbox', '--text']]) {
    const r = await inRun(args);
    assert.deepEqual([r.code, r.json?.code], [1, 'in-a-run'], args.join(' '));
  }
  // Looking, stopping Code Red and sending a note stay possible. (This laptop is on no team, so that's all they say.)
  for (const args of [['version'], ['people'], ['code-red'], ['code-red', 'off'], ['tasks'], ['rules'], ['send', 'Kabir', 'the test is fixed'], ['read', 'Kabir']]) {
    const r = await inRun(args);
    assert.ok(r.json?.code !== 'in-a-run', `${args.join(' ')}: ${r.stdout}`);
  }
});

test('the PATH a run gets is the person’s own, without folders only one chat has', () => {
  const o = { userHome: '/Users/riya', claudeDir: '/Users/riya/.claude-work' };
  assert.equal(
    keptPath('/Users/riya/.claude/rm-guard/1:/Users/riya/.claude/local:/Users/riya/.claude-work/x:/opt/homebrew/bin::bin:/private/tmp/claude-501/x:/Users/riya/.codex/tmp/y:/Users/riya/app/node_modules/.bin:/opt/homebrew/bin:/Users/riya/bin', o),
    '/Users/riya/.claude/local:/opt/homebrew/bin:/Users/riya/bin:/usr/bin:/bin:/usr/sbin:/sbin',
  );
  assert.equal(keptPath('', o), '/usr/bin:/bin:/usr/sbin:/sbin');
});

test('a task a laptop does by itself, in the words its sender and its person read', async () => {
  const clock = () => '10:42';
  assert.equal(taskWords({ state: 'running', how: 'laptop', at: 1 }, { who: 'Kabir', clock }), 'Kabir’s laptop is doing it 10:42');
  assert.equal(taskWords({ state: 'running', how: 'laptop', at: 1 }, { who: 'You', clock }), 'Your laptop is doing it 10:42');
  assert.equal(taskWords({ state: 'failed', why: 'stopped', at: 1 }, { who: 'Kabir', clock }), 'Stopped before it finished');
  assert.equal(taskWords({ state: 'failed', at: 1 }, { who: 'Kabir', clock }), 'Didn’t finish 10:42');
  assert.equal(taskWords({ state: 'unknown', why: 'run-lost' }, { who: 'Kabir' }), 'Not sure how it ended: Kabir’s laptop went quiet while doing it');
  assert.equal(taskWords({ state: 'unknown' }, { who: 'Kabir' }), 'Not sure how it ended: nobody said, a day after it was taken');
  assert.equal(taskNews({ state: 'running', how: 'laptop' }, 'Kabir'), 'Kabir’s laptop is doing your task');
  assert.equal(taskNews({ state: 'failed', why: 'stopped' }, 'Kabir'), 'Your task to Kabir was stopped before it finished');
  assert.match(takeRefusal('another-chat', undefined, 'laptop'), /^Your laptop is doing this task by itself right now\./);
  assert.match(takeRefusal('other-laptop', undefined, 'laptop'), /^Your other laptop is doing this task by itself right now\./);
  assert.doesNotMatch(takeRefusal('another-chat'), /by itself/);
});
