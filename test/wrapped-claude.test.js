// `claude` can be a wrapper: a shell script or a launcher that starts the real one as a child and waits. Stopping it has
// to stop that child too, and a time limit has to hold whatever is left running. Stand-ins only.
import './no-keychain.js';
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accountEmails } from '../src/account-email.js';
import { Answerer, runClaude } from '../src/answerer.js';
import { claudeCodeLogin, loginWord, taskLogin } from '../src/claude-login.js';
import { readLocks } from '../src/locks.js';
import { isRunning, letGo } from '../src/proc.js';

const SRC = path.join(import.meta.dirname, '..', 'src');
const dirs = [];
const pids = [];
/** The process number a stand-in wrote down: it's there whole or not at all. Never 0 or 1, which name others. */
const pidIn = f => {
  const pid = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : null;
  return pid > 1 ? pid : null;
};
const runs = w => !!pidIn(w.pid) && isRunning(pidIn(w.pid));
after(() => {
  for (const f of pids) if (pidIn(f) && isRunning(pidIn(f))) process.kill(pidIn(f), 'SIGKILL');
  dirs.forEach(d => fs.rmSync(d, { recursive: true, force: true }));
});
const until = async (f, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 25))) if (f()) return true;
  return false;
};

/** A wrapper around `real` (JavaScript), which writes its process number in the file `pid`. */
function wrapped(real, sh = $real => `${$real} "$@" &\nwait $!`) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-wrap-')));
  dirs.push(dir);
  const pid = path.join(dir, 'pid');
  pids.push(pid);
  fs.writeFileSync(path.join(dir, 'real.cjs'), `${WRITES_PID}\n${real}`);
  const claude = path.join(dir, 'claude');
  fs.writeFileSync(claude, `#!/bin/sh\n${sh(`'${process.execPath}' '${path.join(dir, 'real.cjs')}'`)}\n`, { mode: 0o755 });
  return { dir, pid, command: [claude], env: { PATH: '/usr/bin:/bin', HOME: dir } };
}
const WRITES_PID = "const fs = require('node:fs'); const mine = () => { fs.writeFileSync(__dirname + '/pid.new', String(process.pid)); fs.renameSync(__dirname + '/pid.new', __dirname + '/pid'); }; mine();";
const HANGS = 'setInterval(() => {}, 1000); setTimeout(() => process.exit(), 60_000);';
const LIMIT = 4000; // time enough for the real one to start on a very busy computer
const quick = async (what, ms = 25_000) => {
  const t = Date.now();
  const r = await what;
  assert.ok(Date.now() - t < ms, `took ${Date.now() - t} ms`);
  return r;
};
const RESULT = "console.log(JSON.stringify({ type: 'result', result: 'Done.' }));";
const ask = (w, more) => runClaude({ command: w.command, args: [], env: w.env, cwd: w.dir, prompt: 'Hi', timeoutMs: 60_000, ...more });
/** Runs a small program of its own, in a group of its own, so what goes wrong in it can't end these tests. */
const apart = (code, sh = '"$0" --no-warnings "$1"') => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-wrap-')));
  dirs.push(dir);
  const file = path.join(dir, 'apart.mjs');
  fs.writeFileSync(file, `import { accountEmails } from ${JSON.stringify(path.join(SRC, 'account-email.js'))}; import { runClaude } from ${JSON.stringify(path.join(SRC, 'answerer.js'))}; import { claudeCodeLogin } from ${JSON.stringify(path.join(SRC, 'claude-login.js'))}; import { stopStartedToo } from ${JSON.stringify(path.join(SRC, 'proc.js'))};\n${code}`);
  return ['/bin/sh', ['-c', sh, process.execPath, file], { detached: true, encoding: 'utf8', timeout: 60_000 }];
};

describe('a claude that starts the real one as a child', () => {
  it('the account’s address: the limit holds, and the child is stopped with it', async () => {
    const w = wrapped(HANGS);
    assert.equal(await quick(accountEmails({ command: w.command, env: w.env, timeoutMs: LIMIT })), null);
    assert.ok(pidIn(w.pid), 'it had started');
    assert.ok(await until(() => !runs(w)), 'the child is still running');
  });

  it('one that says the address and leaves something running: read right away, and what it left is left alone', async () => {
    const w = wrapped(HANGS, real => `${real} &\nwhile [ ! -f "$HOME/pid" ]; do sleep 0.1; done\necho '{"loggedIn":true,"email":"meera@northwind.example"}'`);
    assert.deepEqual(await quick(accountEmails({ command: w.command, env: w.env, timeoutMs: 60_000 })), ['meera@northwind.example']);
    assert.ok(runs(w));
  });

  it('one that ends before its child says the address: still heard', async () => {
    const w = wrapped('', () => `(sleep 2.5; echo '{'; echo '"loggedIn":true,"email":"meera@northwind.example"}') &`);
    assert.deepEqual(await quick(accountEmails({ command: w.command, env: w.env, timeoutMs: 60_000 })), ['meera@northwind.example']);
  });

  it('an answer stopped at its limit, by a wrong start report, or by its person: the real one is stopped, not only the wrapper', async () => {
    const start = `console.log(JSON.stringify({ type: 'system', subtype: 'init', tools: ['Bash'], mcp_servers: [] })); ${HANGS}`;
    const stop = new AbortController();
    const [late, wrong, off] = [wrapped(HANGS), wrapped(start), wrapped(HANGS)];
    const all = Promise.all([ask(late, { timeoutMs: LIMIT }), ask(wrong), ask(off, { signal: stop.signal })]);
    assert.ok(await until(() => pidIn(off.pid)));
    stop.abort('answers were switched off');
    const said = await quick(all);
    assert.deepEqual(said.map(o => o.killed), ['out of time', 'its start report was wrong', 'answers were switched off']);
    for (const w of [late, wrong, off]) assert.ok(pidIn(w.pid) && (await until(() => !runs(w))), 'the real one is still running');
  });

  it('an answer that’s finished isn’t lost to what the wrapper left running', async () => {
    const w = wrapped(HANGS, real => `${real} &\n'${process.execPath}' -e "${RESULT}"`);
    const said = await quick(ask(w));
    assert.deepEqual([said.result?.result, said.killed, said.code], ['Done.', null, 0]);
  });

  it('a child that left the group: the limit still holds', async () => {
    const w = wrapped(`if (!process.argv.includes('left')) require('node:child_process').spawn(process.execPath, [__filename, 'left'], { detached: true, stdio: 'inherit' }); ${HANGS}`, real => `${real}\nexit 0`);
    assert.equal(await quick(accountEmails({ command: w.command, env: w.env, timeoutMs: LIMIT })), null);
    assert.ok(runs(w), 'it did leave the group, and held the output all along');
  });

  it('what had arrived is read, also when this program was busy past the moment it lets go', async () => {
    const child = spawn('/bin/sh', ['-c', 'echo said'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', d => (out += d));
    letGo(child, 100);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
    await new Promise(r => child.on('close', r));
    assert.equal(out, 'said\n');
  });
});

describe('a claude that is renewing the person’s own login', () => {
  /** Takes Claude Code's lock, has a program of its own save the new login after `ms`, then lets go and stays. It
   * can't when the folder it was started in is gone. */
  const renews = (ms, more = '') => `const lock = process.env.HOME + '/.claude/.oauth_refresh.lock'; fs.mkdirSync(lock, { recursive: true }); fs.writeFileSync(lock + '.owner', JSON.stringify({ pid: process.pid })); ${more}
    const here = process.cwd(); setTimeout(() => fs.existsSync(here) && require('node:child_process').spawn('/bin/sh', ['-c', 'sleep 0.5; echo new > "$HOME/saved"'], { stdio: 'ignore' }).on('exit', () => fs.rmSync(lock, { recursive: true })), ${ms}); ${HANGS}`;
  // A Mac looks at every new program before it runs it for the first time, one after the other. So it's one wrapper for all of
  // them, or the last would start seconds late.
  const same = wrapped('process.exit();', () => `'${process.execPath}' "$HOME/real.cjs" "$@" &\nwait $!`);
  const renewal = (ms, more) => {
    const w = wrapped(renews(ms, more));
    fs.rmSync(w.command[0]);
    fs.symlinkSync(same.command[0], w.command[0]);
    return w;
  };
  const saved = w => fs.existsSync(path.join(w.dir, 'saved'));
  const began = w => until(() => fs.existsSync(path.join(w.dir, '.claude/.oauth_refresh.lock.owner')));
  const env = w => ({ ...w.env, PATH: `${w.dir}:${w.env.PATH}` }); // there it's plain `claude`

  it('whatever stops it, the login is saved first, nobody waits for that, and then it’s ended', async () => {
    const limit = 2 * LIMIT; // all of them start at once
    const AFTER = limit + 5000;
    const wrongStart = `console.log(JSON.stringify({ type: 'system', subtype: 'init', tools: ['Bash'], mcp_servers: [] }));`;
    const [cancel, off, close] = [0, 0, 0].map(() => new AbortController());
    const runBase = path.join(wrapped('').dir, 'runs');
    fs.mkdirSync(runBase);
    const locked = async (w, signal) => {
      // Beside the answer it asks for the account's address: that one says so and ends.
      const real = path.join(w.dir, 'real.cjs');
      fs.writeFileSync(real, `if (process.argv[2] === 'auth') { console.log('{"loggedIn":true}'); process.exit(); }\n${fs.readFileSync(real, 'utf8')}`);
      const a = new Answerer({ home: w.dir, backend: {}, env: env(w), claude: w.command, runBase });
      const { out } = await a.locked({ what: {}, locks: readLocks(w.dir).locks, system: 'Settle it.', prompt: 'Hi', signal });
      return out.killed;
    };
    const ctrlC = w => {
      const [sh, args, opts] = apart(`stopStartedToo(); await runClaude(${JSON.stringify({ command: w.command, args: [], env: w.env, cwd: w.dir, prompt: 'Hi', timeoutMs: 60_000 })});`, 'exec "$0" --no-warnings "$1"');
      const p = spawn(sh, args, { ...opts, stdio: 'ignore' });
      void began(w).then(() => p.kill('SIGINT'));
      return new Promise(r => p.on('exit', (code, sig) => r(sig)));
    };
    const once = (w, c) => (void began(w).then(() => c.abort('stopped')), c.signal);
    const ways = {
      'an answer at its limit': [w => ask(w, { timeoutMs: limit }).then(o => o.killed), 'out of time'],
      'an answer with a wrong start': [w => ask(w).then(o => o.killed), 'its start report was wrong', wrongStart],
      'an answer that was called off': [w => ask(w, { signal: once(w, cancel) }).then(o => o.killed), 'stopped'],
      'an answer ended with its program (Ctrl-C)': [ctrlC, 'SIGINT'],
      'an answer from start to end, folder and all': [w => locked(w, once(w, off)), 'stopped'],
      'the check before a task': [w => taskLogin(['claude'], env(w), { timeoutMs: limit, soon: true }), null],
      'the account’s address': [w => accountEmails({ command: w.command, env: w.env, timeoutMs: limit }), null],
      'the login check, in a terminal': [w => claudeCodeLogin(['claude'], env(w), { timeoutMs: limit }), null],
      'the login check, as the helper stops': [w => loginWord(w.dir, env(w), { signal: once(w, close) }), null],
    };
    // The one for a terminal holds everything here while it waits, so it goes last, and the others have ended by then.
    const [last, ...first] = Object.entries(ways).sort(([a]) => (a.endsWith('terminal') ? -1 : 1));
    const one = async ([what, [stopped, says, more]]) => {
      const w = renewal(AFTER, more);
      assert.deepEqual(await stopped(w), says, what);
      assert.ok(pidIn(w.pid) && runs(w) && !saved(w), `${what}: it said so at once, and the renewal goes on`);
      assert.ok(await until(() => saved(w)), `${what}: the login was saved`);
      assert.ok(await until(() => !runs(w)), `${what}: and then it was ended`);
    };
    spawnSync(same.command[0], [], { env: same.env });
    await Promise.all(first.map(one));
    assert.ok(await until(() => !fs.readdirSync(runBase).length), 'the folder of the answer went with its Claude');
    await one(last);
  });

  it('the lock of one of the person’s own chats isn’t waited for, nor one that was left over', async () => {
    const other = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' });
    const gone = spawnSync('/usr/bin/true').pid;
    const one = async pid => {
      const w = wrapped(HANGS);
      fs.mkdirSync(path.join(w.dir, '.claude/.oauth_refresh.lock'), { recursive: true });
      fs.writeFileSync(path.join(w.dir, '.claude/.oauth_refresh.lock.owner'), JSON.stringify({ pid }));
      const stop = new AbortController();
      const said = ask(w, { signal: stop.signal });
      assert.ok(await until(() => runs(w)));
      stop.abort('stopped');
      assert.equal((await said).killed, 'stopped');
      assert.ok(await until(() => !runs(w), 3000), 'it was ended at once');
    };
    await Promise.all([other.pid, gone].map(one));
    other.kill('SIGKILL');
  });

  it('one that never ends is ended all the same', async () => {
    const w = renewal(60_000);
    const p = spawn(w.command[0], [], { env: w.env, detached: true, stdio: 'ignore' });
    assert.ok((await began(w)) && runs(w));
    const t0 = performance.now();
    spawnSync(process.execPath, ['--no-warnings', path.join(SRC, 'renewal.js'), String(p.pid), path.join(w.dir, '.claude/.oauth_refresh.lock'), '1500']);
    const ms = performance.now() - t0;
    assert.ok(ms >= 1500 && ms < 20_000 && (await until(() => !runs(w), 2000)), `after ${ms} ms`);
  });
});

describe('the program that started it', () => {
  it('stopped from a terminal (Ctrl-C), as `telepathy listen` is: the real one goes with it', async () => {
    const w = wrapped(HANGS);
    const [sh, args, opts] = apart(`stopStartedToo(); await runClaude(${JSON.stringify({ command: w.command, args: [], env: w.env, cwd: w.dir, prompt: 'Hi', timeoutMs: 60_000 })});`, 'exec "$0" --no-warnings "$1"');
    const p = spawn(sh, args, { ...opts, stdio: 'ignore' });
    const ended = new Promise(r => p.on('exit', (code, sig) => r(sig)));
    assert.ok(await until(() => runs(w)));
    p.kill('SIGINT');
    assert.equal(await quick(ended), 'SIGINT');
    assert.ok(await until(() => !runs(w)), 'the real one is still running');
    const listen = fs.readFileSync(path.join(SRC, 'cli.js'), 'utf8').split("case 'listen':")[1].split('new Answerer(')[0];
    assert.match(listen, /stopStartedToo\(\)/);
  });

  it('a login check stopped from a terminal: a claude that never answers goes with it', async () => {
    const w = wrapped(HANGS);
    const [sh, args, opts] = apart(`claudeCodeLogin(${JSON.stringify(w.command)}, ${JSON.stringify(w.env)}, { timeoutMs: 60_000 });`, 'exec "$0" --no-warnings "$1"');
    const p = spawn(sh, args, { ...opts, stdio: 'ignore' });
    const ended = new Promise(r => p.on('exit', (code, sig) => r(sig)));
    assert.ok(await until(() => runs(w)));
    process.kill(-p.pid, 'SIGINT'); // a terminal's Ctrl-C reaches all that runs in front
    assert.equal(await quick(ended), 'SIGINT');
    assert.ok(await until(() => !runs(w)), 'it’s still running');
  });

  it('out of open files, or no claude there: said, and it goes on', () => {
    const [sh, args, opts] = apart(
      `import fs from 'node:fs';
const none = new AbortController(); none.abort('stopped');
const gone = await runClaude({ command: ['/nope/claude'], args: [], env: {}, cwd: '/', prompt: 'Hi', signal: none.signal });
const held = []; try { for (;;) held.push(fs.openSync('/dev/null')); } catch {}
const run = { command: ['/bin/echo'], env: {}, cwd: '/', timeoutMs: 300 };
const said = [await accountEmails(run), (await runClaude({ ...run, args: [], prompt: 'Hi' })).wrong];
for (const f of held) fs.closeSync(f);
await new Promise(r => setTimeout(r, 2000));
console.log(JSON.stringify([gone.wrong, ...said]));`,
      'ulimit -n 100; "$0" --no-warnings "$1"',
    );
    const r = spawnSync(sh, args, opts);
    assert.equal(r.status, 0, r.stderr);
    const [gone, address, answer] = JSON.parse(r.stdout);
    assert.match(gone[0], /^couldn’t start \/nope\/claude/);
    assert.deepEqual([address, answer], [null, ['couldn’t start /bin/echo: too many files are open on this laptop']]);
  });
});
