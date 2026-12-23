// The guard of a run (src/run-guard.js), started for real, with small stand-in programs in place of Claude. Everything
// a stand-in starts writes its number into a folder outside the run's own, so what's left can be counted from outside.
//   - a run that ends by itself: its events, its code, its end file, and what it left running goes too
//   - a stop: a server of its own session, Apple's sleep double-forked away, a nohup job and a job whose parent has
//     gone all end well under 10 s; programs that only look like the run's stay; the login and the prompt show nowhere
//   - a program that won't end when asked; a lease that isn't renewed; time up; a helper that's gone, or never reads
//   - the guard killed: sweep() clears what it was watching
//   - no way to list processes; a command that isn't there; a Mac that slept
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isRunning, startTime } from '../src/proc.js';
import { stopwatch, sweep } from '../src/run-guard.js';
import { ROOT } from './sandbox.js';

const GUARD = path.join(ROOT, 'src', 'run-guard.js');
const NODE = process.execPath;
const MAC = process.platform === 'darwin';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const started = new Map(); // pid -> start time, of everything these tests started: the only things they ever end
const roots = [];

const note = pid => {
  const at = startTime(pid);
  if (at) started.set(pid, at);
  return pid;
};
const running = pid => isRunning(pid) && startTime(pid) === started.get(pid);
after(() => {
  for (const pid of started.keys()) if (running(pid)) process.kill(pid, 'SIGKILL');
  for (const d of roots) fs.rmSync(d, { recursive: true, force: true });
});

async function until(what, fn, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) assert.fail(`waited ${ms / 1000} s for: ${what}`);
    await sleep(40);
  }
}

/** One run's place: `dir` is the run's own folder, `pids` (outside it) is where what it starts says its number. */
function place() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-guard-')));
  roots.push(root);
  const dir = path.join(root, 'run');
  const pids = path.join(root, 'pids');
  fs.mkdirSync(dir);
  fs.mkdirSync(pids);
  return { root, dir, pids, endFile: path.join(root, 'end.json'), rid: `r_${crypto.randomBytes(12).toString('hex')}` };
}

/** The number a program wrote into the place, once it's there. */
const pidOf = (p, name) =>
  until(`${name} to start`, () => {
    try {
      const pid = parseInt(fs.readFileSync(path.join(p.pids, name), 'utf8'), 10);
      return pid > 1 && note(pid);
    } catch {
      return null;
    }
  });

/** Starts the guard as the helper does, and gives it its first line. `code`: what the stand-in for Claude runs. */
function guard(p, code, { spec = {}, env = {}, read = true } = {}) {
  const proc = spawn(NODE, ['--no-warnings', GUARD], {
    detached: true,
    cwd: p.dir,
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: os.homedir(), ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  note(proc.pid);
  const g = { proc, events: [], out: '', err: '', end: null };
  proc.stdin.on('error', () => {});
  proc.stderr.setEncoding('utf8').on('data', d => (g.err += d));
  let rest = '';
  proc.stdout.setEncoding('utf8');
  if (read) {
    proc.stdout.on('data', d => {
      g.out += d;
      rest += d;
      const lines = rest.split('\n');
      rest = lines.pop();
      for (const l of lines) g.events.push(JSON.parse(l));
      g.end ??= g.events.find(e => e.ev === 'end') ?? null;
    });
  }
  g.gone = new Promise(r => proc.on('exit', r));
  g.send = o => proc.stdin.write(JSON.stringify(o) + '\n');
  g.ended = () => until('the guard to say it ended', () => g.end, 20_000);
  g.claude = async () => note(await until('Claude’s stand-in to start', () => g.events.find(e => e.ev === 'started')?.pid));
  const file = path.join(p.root, 'claude.js');
  fs.writeFileSync(file, `const { spawn } = require('node:child_process'); const fs = require('node:fs'); const pids = ${JSON.stringify(p.pids)};\n${code}`);
  g.send({
    rid: p.rid,
    command: [NODE, file],
    args: ['--as-claude'],
    env: { PATH: process.env.PATH, HOME: os.homedir() },
    cwd: p.dir,
    prompt: 'hello',
    lease_ms: 60_000,
    run_ms: 120_000,
    dir: p.dir,
    end_file: p.endFile,
    look_ms: 400,
    ...spec,
  });
  return g;
}

const endFile = p => JSON.parse(fs.readFileSync(p.endFile, 'utf8'));
const STAY = 'setInterval(() => {}, 1000);';
/** A line of a stand-in's code: a program in a session of its own that says its number and stays, away from the run's folder. */
const server = (name, more = '') =>
  `spawn(process.execPath, ['-e', ${JSON.stringify(`${more}require('fs').writeFileSync(process.argv[1], String(process.pid)); require('http').createServer().listen(0, '127.0.0.1');`)}, pids + '/${name}'], { cwd: '/', detached: true, stdio: 'ignore' }).unref();\n`;

/** Waits until none of these is left, and says how long that took from `t0`. */
async function allGone(pids, t0) {
  await until('everything the run started to be gone', () => !pids.some(running), 20_000);
  return performance.now() - t0;
}
const seconds = ms => `${(ms / 1000).toFixed(1)} s`;

describe('the guard of a run', () => {
  it('a run that ends by itself: its events, its code and its end file, and what it left running goes too', async t => {
    const p = place();
    const token = `sk-ant-oat01-${crypto.randomBytes(16).toString('hex')}`;
    const g = guard(
      p,
      `${server('left')}
      const login = fs.readFileSync(+process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR, 'utf8');
      const say = o => process.stdout.write(JSON.stringify(o) + '\\n');
      let prompt = '';
      process.stdin.on('data', d => (prompt += d)).on('end', async () => {
        say({ type: 'system', args: process.argv.slice(2), mark: process.env.TELEPATHY_RUN, login: login.length, prompt: prompt.length, folder: process.cwd() });
        process.stdout.write('not JSON\\n');
        const e = Buffer.from(JSON.stringify({ type: 'pieces', text: 'é—' }) + '\\n');
        for (const b of e) { process.stdout.write(Buffer.from([b])); await new Promise(r => setTimeout(r, 2)); }
        say({ type: 'large', text: 'x'.repeat(3_000_000) });
        process.stderr.write('y'.repeat(5000) + ' the end ' + login);
        while (!fs.existsSync(pids + '/left')) await new Promise(r => setTimeout(r, 20));
        process.stdout.write(JSON.stringify({ type: 'result' }), () => (process.exitCode = 3)); // no line end
      });`,
      { spec: { token, prompt: 'p'.repeat(200_000) } },
    );
    const left = await pidOf(p, 'left');
    const end = await g.ended();
    await g.gone;
    const [first, ...events] = g.events;
    assert.equal(first.ev, 'started');
    assert.deepEqual(
      events.map(e => e.event?.type ?? e.ev),
      ['system', 'pieces', 'large', 'result', 'end'],
    );
    assert.deepEqual(events[0].event, { type: 'system', args: ['--as-claude'], mark: p.rid, login: token.length, prompt: 200_000, folder: p.dir });
    assert.equal(events[1].event.text, 'é—');
    assert.equal(events[2].event.text.length, 3_000_000);
    const { ms, stderr, ...rest } = end;
    assert.deepEqual(rest, { ev: 'end', code: 3, signal: null, why: null, gone: true, killed: 1, left: [] });
    assert.ok(stderr.length <= 2000 && stderr.endsWith(' the end [login]'), 'the last of what Claude said went wrong, without the login');
    assert.ok(!running(left), 'what it left running is gone');
    const { at, ...file } = endFile(p);
    assert.deepEqual(file, { gone: true, why: null, killed: 1, left: [] });
    assert.ok(Date.now() - at < 60_000);
    assert.equal(fs.statSync(p.endFile).mode & 0o777, 0o600);
    assert.equal(g.err, '');
    t.diagnostic(`cleared in ${seconds(ms)}`);
  });

  it('a stop ends everything it started within 10 s, and nothing that only looks like it', async t => {
    const p = place();
    const token = `sk-ant-oat01-${crypto.randomBytes(16).toString('hex')}`;
    const prompt = `the words of a task ${crypto.randomBytes(8).toString('hex')}`;
    // Not the run's: the same program under the same name; one that names the run in its arguments; one of another run
    // whose number begins the same; one in a folder whose name begins the same.
    const beside = `${p.dir}-beside`;
    fs.mkdirSync(beside);
    const bystander = (args, env = {}, cwd = os.tmpdir()) => {
      const c = spawn(NODE, ['-e', STAY, '--', ...args], { cwd, env: { PATH: process.env.PATH, ...env }, stdio: 'ignore' });
      return note(c.pid);
    };
    const others = [bystander(['--as-claude']), bystander([`TELEPATHY_RUN=${p.rid}`, p.dir]), bystander([], { TELEPATHY_RUN: `${p.rid}0` }), bystander([], {}, beside)];

    const g = guard(
      p,
      `${server('server')}
      // Forks twice into a session of its own, then becomes Apple's sleep: no parent, no group, no mark to be read.
      spawn('/usr/bin/perl', ['-e', 'use POSIX; exit if fork; setsid(); exit if fork; open F, ">", $ARGV[0]; print F $$; close F; exec "/bin/sleep", "600"', pids + '/forked'], { stdio: 'ignore' });
      spawn('/bin/sh', ['-c', 'nohup /bin/sleep 600 >/dev/null 2>&1 & echo $! > "$0"', pids + '/nohup'], { cwd: '/', stdio: 'ignore' });
      // Its parent, which led the group, leaves after a while: only having seen the group before tells whose it is.
      spawn('/bin/sh', ['-c', '/bin/sleep 600 & echo $! > "$0"; echo $$ > "$0-parent"; /bin/sleep 3', pids + '/orphan'], { cwd: '/', detached: true, stdio: 'ignore' });
      process.stdin.resume(); ${STAY}`,
      { spec: { token, prompt } },
    );
    const mine = [await g.claude(), ...(await Promise.all(['server', 'forked', 'nohup', 'orphan'].map(n => pidOf(p, n))))];
    const parent = await pidOf(p, 'orphan-parent');
    note(mine[0]);
    await until('the orphan’s parent to leave', () => !isRunning(parent));

    const everything = spawnSync('ps', MAC ? ['-A', '-E', '-ww', '-o', 'command='] : ['axeww'], { encoding: 'utf8', maxBuffer: 1 << 28 }).stdout;
    assert.ok(everything.includes(p.rid), 'the list does show environments');
    assert.ok(!everything.includes(token) && !everything.includes(prompt), 'neither the login nor the prompt is in the list of processes');

    assert.ok([...mine, ...others].every(running), 'all of it runs before the stop');
    const t0 = performance.now();
    g.send({ op: 'stop', why: 'code-red-off' });
    const took = await allGone(mine, t0);
    const end = await g.ended();
    const told = performance.now() - t0;
    await g.gone;
    t.diagnostic(`stop to nothing left: ${seconds(took)}; to the guard saying so, after two empty looks: ${seconds(told)}`);
    assert.ok(told < 10_000, `took ${seconds(told)}`);
    assert.equal(end.gone, true);
    assert.equal(end.why, 'code-red-off');
    assert.equal(end.signal, 'SIGTERM');
    assert.ok(end.killed >= mine.length, `${end.killed} ended`);
    assert.deepEqual(end.left, []);
    assert.deepEqual(g.events.filter(e => e.ev === 'stopping'), [{ ev: 'stopping', why: 'code-red-off' }]);
    assert.ok(others.every(running), 'nothing else was touched');

    for (const f of fs.readdirSync(p.root, { recursive: true, withFileTypes: true }).filter(f => f.isFile())) {
      const text = fs.readFileSync(path.join(f.parentPath, f.name), 'utf8');
      assert.ok(!text.includes(token) && !text.includes(prompt), `${f.name} holds neither the login nor the prompt`);
    }
    assert.ok(![g.out, g.err].some(s => s.includes(token) || s.includes(prompt)), 'nor does anything the guard said');
  });

  it('a program that won’t end when asked is ended anyway, within 10 s', async t => {
    const p = place();
    const g = guard(p, `process.on('SIGTERM', () => {}); ${server('deaf', "process.on('SIGTERM', () => {}); process.on('SIGHUP', () => {});")} ${STAY}`);
    const mine = [await g.claude(), await pidOf(p, 'deaf')];
    const t0 = performance.now();
    g.send({ op: 'stop', why: 'person' });
    const took = await allGone(mine, t0);
    const end = await g.ended();
    t.diagnostic(`stop to nothing left: ${seconds(took)}; the guard took ${seconds(end.ms)}`);
    assert.ok(took > 1200, 'it was asked first, and had its moment');
    assert.ok(performance.now() - t0 < 10_000);
    assert.equal(end.gone, true);
    assert.equal(end.signal, 'SIGKILL');
  });

  it('a Claude that is renewing the person’s login gets its TERM once that’s done, however long, and so does what writes it in the keychain; everything else goes at once; and it isn’t waited for forever', async t => {
    const went = [];
    await Promise.all(
      [
        ['a renewal that takes 29 s, longer than any other limit here', 29_000, {}, 'after'],
        ['a short one', 2500, {}, 'after'],
        ['one that never ends', 0, { renew_ms: 4000 }, 'while renewing'],
      ].map(async ([what, ms, spec, says]) => {
        const p = place();
        const at = name => path.join(p.root, name);
        // What writes in the keychain is known by its name, so this is a program with that name. It ends at once when
        // asked to. A Mac doesn't run a copy of its own `sleep`, so there it's a copy of node.
        const [program, args] = process.platform === 'darwin' ? [process.execPath, ['-e', 'setTimeout(() => {}, 6e5)']] : ['/bin/sleep', ['600']];
        fs.mkdirSync(at('bin'));
        fs.copyFileSync(program, at('bin/security'), fs.constants.COPYFILE_FICLONE);
        // Claude holds the lock and notes when TERM reached it.
        const g = guard(
          p,
          `const lock = ${JSON.stringify(at('lock'))};
          fs.mkdirSync(lock); fs.writeFileSync(lock + '.owner', JSON.stringify({ pid: process.pid }));
          process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(at('term'))}, fs.existsSync(lock) ? 'while renewing' : 'after'); process.exit(0); });
          fs.writeFileSync(pids + '/keeper', String(spawn(${JSON.stringify(at('bin/security'))}, ${JSON.stringify(args)}, { stdio: 'ignore' }).pid));
          ${server('server')}${STAY}`,
          { spec: { lock: at('lock'), ...spec } },
        );
        await g.claude();
        const [keeper, other] = [await pidOf(p, 'keeper'), await pidOf(p, 'server')];
        await sleep(1200); // the guard has seen them all, so nothing is spared for being new
        const t0 = performance.now();
        g.send({ op: 'stop', why: 'person' });
        await until('the server to go', () => !running(other));
        const early = seconds(performance.now() - t0);
        if (ms) {
          while (performance.now() - t0 < ms) {
            assert.ok(running(keeper) && !fs.existsSync(at('term')), `${what}: both are left alone, ${seconds(performance.now() - t0)} in`);
            await sleep(100);
          }
          fs.rmSync(at('lock'), { recursive: true });
        }
        const end = await g.ended();
        assert.deepEqual([fs.readFileSync(at('term'), 'utf8'), end.gone, end.why, end.signal, running(keeper)], [says, true, 'person', null, false], what);
        went.push(`${what}: the rest gone after ${early}, all of it after ${seconds(performance.now() - t0)}`);
        assert.ok(performance.now() - t0 < ms + 12_000);
      }),
    );
    t.diagnostic(went.join('; '));
  });

  it('a lock left over, or one that a chat of the person’s own has, isn’t waited for; and sweep() waits for a renewal as the guard does', async () => {
    const chat = note(spawn('/bin/sleep', ['600'], { stdio: 'ignore' }).pid);
    const ended = spawnSync('/usr/bin/true').pid;
    const claude = lock => `const lock = ${JSON.stringify(lock)}; process.on('SIGTERM', () => { fs.writeFileSync(lock + '.term', fs.existsSync(lock) ? 'locked' : 'free'); process.exit(0); }); fs.writeFileSync(pids + '/ready', String(process.pid)); ${STAY}`;
    // With no way to list processes, all it can do is end Claude's whole group, which a renewal in it would hold up.
    const blind = { TELEPATHY_GUARD_PS: '/usr/bin/false' };
    const others = [['its process is gone', ended], ['the same, and it can’t look', ended, blind], ['a chat of theirs', chat], ['it says nobody, and it’s old', null]].map(async ([what, owner, env]) => {
      const p = place();
      const lock = path.join(p.root, 'lock');
      const g = guard(p, claude(lock), { spec: { lock, look_ms: env ? 1500 : 400 }, env });
      await g.claude();
      await pidOf(p, 'ready');
      await sleep(1200); // the guard has had its look
      fs.mkdirSync(lock);
      if (owner) fs.writeFileSync(`${lock}.owner`, JSON.stringify({ pid: owner }));
      else fs.utimesSync(lock, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
      const t0 = performance.now();
      g.send({ op: 'stop', why: 'person' });
      assert.equal((await g.ended()).gone, !env, what); // blind, it can't say so
      assert.ok(performance.now() - t0 < 10_000, `${what}: gone after ${seconds(performance.now() - t0)}`);
      assert.equal(fs.readFileSync(`${lock}.term`, 'utf8'), 'locked', what);
    });
    const swept = async () => {
      const p = place();
      const lock = path.join(p.root, 'lock');
      const g = guard(p, claude(lock));
      const pid = await g.claude();
      await pidOf(p, 'ready');
      g.proc.kill('SIGKILL');
      await g.gone;
      fs.mkdirSync(lock); // it doesn't say whose it is
      setTimeout(() => fs.rmdirSync(lock), 3000);
      const its = { pid, started: started.get(pid) };
      const out = await sweep({ rid: p.rid, pids: [its], claude: its, dir: p.dir, lock });
      assert.deepEqual([out.gone, fs.readFileSync(`${lock}.term`, 'utf8')], [true, 'free']);
    };
    await Promise.all([...others, swept()]);
    assert.ok(running(chat));
  });

  it('a renewed lease keeps a run going; without renewals it ends', async t => {
    const p = place();
    const g = guard(p, `${server('server')} ${STAY}`, { spec: { lease_ms: 4000 } });
    const mine = [await g.claude(), await pidOf(p, 'server')];
    const from = performance.now();
    let renewed = 0;
    while (performance.now() - from < 6000) {
      g.send({ op: 'lease', ms: 4000 });
      renewed = performance.now();
      await sleep(500);
    }
    assert.ok(mine.every(running) && !g.events.some(e => e.ev === 'stopping'), 'still going, well after the first lease');
    const took = await allGone(mine, renewed);
    const end = await g.ended();
    t.diagnostic(`last renewal to nothing left: ${seconds(took)}, of which the lease was 4.0 s`);
    assert.equal(end.why, 'lease');
    assert.equal(end.gone, true);
    assert.ok(took >= 3900 && took < 14_000, seconds(took));
  });

  it('a helper that stops reading can’t keep a run going, and its time runs out', async () => {
    const p = place();
    const line = `JSON.stringify({ type: 'noise', text: 'z'.repeat(100_000) }) + '\\n'`;
    const g = guard(p, `fs.writeFileSync(pids + '/claude', String(process.pid)); const more = () => process.stdout.write(${line}, more); more();`, { spec: { run_ms: 2500 }, read: false });
    const claude = await pidOf(p, 'claude');
    await until('the end file', () => fs.existsSync(p.endFile), 20_000);
    assert.ok(!running(claude));
    assert.equal(endFile(p).why, 'time');
    assert.equal(endFile(p).gone, true);
    g.proc.stdout.resume();
    await g.gone;
  });

  it('a helper that’s gone: the run ends, and the end file says why', async t => {
    const p = place();
    const g = guard(p, `${server('server')} setInterval(() => console.log('{"type":"tick"}'), 20);`);
    const mine = [await g.claude(), await pidOf(p, 'server')];
    const t0 = performance.now();
    g.proc.stdin.destroy();
    g.proc.stdout.destroy();
    const took = await allGone(mine, t0);
    await g.gone;
    t.diagnostic(`the helper gone to nothing left: ${seconds(took)}`);
    assert.ok(performance.now() - t0 < 10_000);
    const { at, killed, ...file } = endFile(p);
    assert.deepEqual(file, { gone: true, why: 'helper-stopped', left: [] });
    assert.equal(g.err, '');
  });

  it('the guard killed: sweep() clears what it was watching, and the Mac may sleep again', async t => {
    const p = place();
    const g = guard(p, `${server('server')} spawn('/bin/sleep', ['600'], { stdio: 'ignore' }); ${STAY}`);
    const mine = [await g.claude(), await pidOf(p, 'server')];
    const claude = { pid: mine[0], started: started.get(mine[0]) };
    const under = pid => spawnSync('ps', ['-A', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8' }).stdout.split('\n').map(l => l.trim().split(/\s+/)).filter(f => +f[1] === pid);
    if (MAC) {
      const awake = under(g.proc.pid).find(f => f[2].endsWith('caffeinate'));
      assert.ok(awake, 'the Mac is kept awake while it runs');
      mine.push(note(+awake[0]));
    }
    mine.push(note(+(await until('its sleep', () => under(claude.pid).find(f => f[2].endsWith('sleep'))))[0]));
    g.proc.kill('SIGKILL');
    await g.gone;
    assert.ok(running(claude.pid) && !fs.existsSync(p.endFile), 'the run is still there, with nobody watching');
    const t0 = performance.now();
    // A number whose start time isn't the one given is some other program by now (here: these tests' own bystander).
    const other = note(spawn(NODE, ['-e', STAY], { cwd: os.tmpdir(), stdio: 'ignore' }).pid);
    const out = await sweep({ rid: p.rid, pids: [claude, { pid: other, started: 'ps:Mon Jan 1 00:00:00 2024' }], dir: p.dir });
    t.diagnostic(`sweep: ${seconds(performance.now() - t0)}`);
    assert.ok(performance.now() - t0 < 10_000);
    assert.deepEqual([out.gone, out.left], [true, []]);
    assert.ok(out.killed >= 3);
    await allGone(mine, t0);
    assert.ok(running(other), 'the stranger stays');
  });

  it('a Mac so busy that each look takes seconds: the run is gone in two all the same, and the guard still makes sure', async t => {
    const p = place();
    const slow = path.join(p.root, 'slow');
    const ps = path.join(p.root, 'ps.sh');
    const looks = path.join(p.root, 'looks');
    fs.writeFileSync(looks, '');
    fs.writeFileSync(ps, `#!/bin/sh\n[ -e '${slow}' ] && /bin/sleep 2.3\n/bin/ps "$@" || exit\n[ "$1" = -U ] && echo >> '${looks}'\nexit 0\n`, { mode: 0o755 });
    spawnSync(ps, ['-p', '1']); // a Mac checks a new program before it first runs, and that can take seconds: not the guard's to wait for
    const looked = () => fs.statSync(looks).size;
    const child = `process.on('SIGTERM', () => {}); fs.writeFileSync(pids + '/child', String(process.pid)); setInterval(() => {}, 1000);`;
    const g = guard(p, `spawn(process.execPath, ['-e', ${JSON.stringify(`const fs = require('fs'); const pids = ${JSON.stringify(p.pids)}; ${child}`)}], { detached: true, stdio: 'ignore' }); fs.writeFileSync(pids + '/ready', String(process.pid)); ${STAY}`, {
      env: { TELEPATHY_GUARD_PS: ps },
    });
    const mine = [await pidOf(p, 'ready'), await pidOf(p, 'child')];
    const before = looked();
    // The first of the two may have begun before the child was there. Linux has no `ps` to be slow.
    await (MAC ? until('two whole looks', () => looked() >= before + 2) : sleep(2500));
    await sleep(100); // and the guard has read it
    fs.writeFileSync(slow, '');
    await sleep(100);
    const slowFrom = looked();
    const t0 = performance.now();
    g.send({ op: 'stop', why: 'code-red-off' });
    await until('the run to be gone', () => !mine.some(running));
    const ms = performance.now() - t0;
    const slowLooks = looked() - slowFrom;
    const end = await g.ended();
    t.diagnostic(`gone after ${seconds(ms)}, and the guard said so after ${seconds(performance.now() - t0)}`);
    assert.ok(ms < 4000, `gone after ${seconds(ms)}`);
    assert.equal(slowLooks, 0, 'it was gone before any look came back');
    assert.deepEqual([end.gone, end.left], [true, []]);
  });

  it('no way to list processes: the run is ended, and it doesn’t claim that nothing is left', async () => {
    const p = place();
    const g = guard(p, `spawn('/bin/sleep', ['600'], { stdio: 'ignore' }); fs.writeFileSync(pids + '/ready', String(process.pid)); ${STAY}`, { env: { TELEPATHY_GUARD_PS: '/usr/bin/false' }, spec: { look_ms: 700 } });
    const claude = await pidOf(p, 'ready');
    const end = await g.ended();
    assert.ok(!running(claude));
    assert.equal(end.why, 'cannot-look');
    assert.equal(end.gone, false);
    assert.equal(endFile(p).gone, false);
  });

  it('a command that isn’t there, or a first line that makes no sense, says so without saying what it held', async () => {
    const p = place();
    const g = guard(p, '', { spec: { command: [path.join(p.root, 'no-claude')], token: 'sk-secret', prompt: 'secret words' } });
    const end = await g.ended();
    assert.deepEqual([end.why, end.gone, end.code, end.left], ['cannot-start', true, null, []]);
    assert.match(end.stderr, /no-claude: ENOENT$/);
    assert.equal(endFile(p).why, 'cannot-start');
    // A folder that holds more than one run would have everything in it ended.
    const q = guard(place(), '', { spec: { dir: os.homedir(), token: 'sk-secret', prompt: 'secret words' } });
    assert.equal((await q.ended()).why, 'cannot-start');
    for (const x of [g, q]) assert.ok(!/secret/.test(x.out + x.err));
  });

  it('a lease counts the time a Mac slept, and a clock set back doesn’t lengthen it', () => {
    let steady = 0;
    let wall = 1_000_000;
    const since = stopwatch({ steady: () => steady, wall: () => wall });
    steady += 100;
    wall += 60_000; // asleep: only the wall clock went on
    assert.equal(since(), 60_000);
    steady += 90_000;
    wall -= 3600_000; // set back an hour
    assert.equal(since(), 90_100);
  });
});
