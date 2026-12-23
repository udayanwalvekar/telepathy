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
import { runClaude } from '../src/answerer.js';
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
  fs.writeFileSync(file, `import { accountEmails } from ${JSON.stringify(path.join(SRC, 'account-email.js'))}; import { runClaude } from ${JSON.stringify(path.join(SRC, 'answerer.js'))}; import { stopStartedToo } from ${JSON.stringify(path.join(SRC, 'proc.js'))};\n${code}`);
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
