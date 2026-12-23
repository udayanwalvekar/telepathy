// The login job (src/login-job.js): what macOS is told to start, that it's added once and taken away whole, and that a
// test or a trial home can never put one on the real Mac. Nothing real is loaded here: TELEPATHY_LAUNCHCTL names a
// stand-in that only writes down what it was asked, and every home is a throwaway one.
import './no-keychain.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { installJob, jobFile, jobLabel, jobState, removeJob, steadyNode } from '../src/login-job.js';
import { CLI } from '../src/relay.js';

const PATHS = '/opt/some tools/bin:/usr/bin:/bin';

/** A throwaway home with a Telepathy folder and a stand-in loader that keeps what's "loaded" as files. */
function laptop(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-job-')));
  const userHome = path.join(root, 'home');
  const home = path.join(userHome, '.telepathy');
  const loaded = path.join(root, 'loaded');
  for (const d of [home, loaded]) fs.mkdirSync(d, { recursive: true });
  const loader = path.join(root, 'launchctl');
  fs.writeFileSync(
    loader,
    `#!/bin/sh
cd "${root}" || exit 9
echo "$@" >> asked.txt
case "$1" in
  print) [ -f "loaded/\${2##*/}" ] ;;
  bootstrap)
    if [ -s refuse ]; then echo "Bootstrap failed: 5: Input/output error" >&2; sed -i.bak 1d refuse; exit 5; fi
    touch "loaded/$(basename "$3" .plist)" ;;
  bootout) [ -f keep ] || rm -f "loaded/\${2##*/}" ;;
esac
`,
    { mode: 0o755 },
  );
  const before = process.env.TELEPATHY_LAUNCHCTL;
  process.env.TELEPATHY_LAUNCHCTL = loader;
  t.after(() => {
    if (before === undefined) delete process.env.TELEPATHY_LAUNCHCTL;
    else process.env.TELEPATHY_LAUNCHCTL = before;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const asked = () => {
    const f = path.join(root, 'asked.txt');
    const lines = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean) : [];
    fs.rmSync(f, { force: true });
    return lines.map(l => l.split(' ')[0]).filter(v => v !== 'print');
  };
  const on = { home, userHome, cli: CLI, node: process.execPath, path: PATHS, platform: 'darwin', waitMs: 5 };
  return { root, userHome, home, on, asked, isLoaded: h => fs.existsSync(path.join(loaded, jobLabel(h ?? home))) };
}

test('the job starts Telepathy’s helper at sign-in and every ten seconds, for this one folder, and it really runs', { skip: process.platform !== 'darwin' }, async t => {
  const l = laptop(t);
  const r = await installJob(l.on);
  assert.deepEqual([r.ok, r.changed, l.isLoaded()], [true, true, true]);
  assert.equal(r.file, path.join(l.userHome, 'Library', 'LaunchAgents', `${jobLabel(l.home)}.plist`));
  assert.equal(fs.statSync(r.file).mode & 0o777, 0o600);
  // As macOS itself reads the file.
  const job = JSON.parse(spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', r.file], { encoding: 'utf8' }).stdout);
  assert.deepEqual(job, {
    Label: jobLabel(l.home),
    ProgramArguments: [process.execPath, '--no-warnings', CLI, 'daemon', '--ensure'],
    EnvironmentVariables: { HOME: l.userHome, PATH: PATHS, TELEPATHY_HOME: l.home },
    RunAtLoad: true,
    StartInterval: 10,
    ThrottleInterval: 5,
    AbandonProcessGroup: true,
    ProcessType: 'Interactive',
    StandardOutPath: '/dev/null',
    StandardErrorPath: path.join(l.home, 'helper.log'),
  });
  // Started the way macOS would, with nothing but what the file says: it finds the helper that runs, and ends.
  const helper = net.createServer(c => c.on('data', () => c.end(JSON.stringify({ type: 'pong', pid: process.pid, chats: 0 }) + '\n')));
  await new Promise(done => helper.listen(path.join(l.home, 'line.sock'), done));
  t.after(() => helper.close());
  const { spawn } = await import('node:child_process');
  const [node, ...args] = job.ProgramArguments;
  const child = spawn(node, args, { env: job.EnvironmentVariables, stdio: ['ignore', 'pipe', 'pipe'] });
  let said = '';
  child.stdout.on('data', d => (said += d));
  child.stderr.on('data', d => (said += d));
  assert.equal(await new Promise(done => child.on('close', done)), 0, said);
  assert.equal(said.trim(), path.join(l.home, 'line.sock'));
});

test('a job that’s already right is left alone, so macOS says nothing twice; a changed one is put in again', async t => {
  const l = laptop(t);
  await installJob(l.on);
  assert.deepEqual(l.asked(), ['bootstrap']);
  const again = await installJob(l.on);
  assert.deepEqual([again.ok, again.changed, l.asked()], [true, false, []]);
  const moved = await installJob({ ...l.on, path: '/usr/bin:/bin' });
  assert.deepEqual([moved.ok, moved.changed, l.asked()], [true, true, ['bootout', 'bootstrap']]);
  assert.match(fs.readFileSync(moved.file, 'utf8'), /<string>\/usr\/bin:\/bin<\/string>/);
});

test('two Telepathy folders never share a job, and turning one off leaves the other', async t => {
  const l = laptop(t);
  const other = path.join(l.userHome, 'second & third');
  fs.mkdirSync(other);
  await installJob(l.on);
  await installJob({ ...l.on, home: other });
  assert.notEqual(jobLabel(l.home), jobLabel(other));
  assert.deepEqual([l.isLoaded(), l.isLoaded(other)], [true, true]);
  assert.equal((await removeJob({ ...l.on, home: other })).ok, true);
  assert.deepEqual([l.isLoaded(), l.isLoaded(other)], [true, false]);
  assert.deepEqual(fs.readdirSync(path.dirname(jobFile(l.on))), [`${jobLabel(l.home)}.plist`]);
  // The same folder by another name is the same job.
  fs.symlinkSync(l.home, path.join(l.root, 'by-another-name'));
  assert.equal(jobLabel(path.join(l.root, 'by-another-name')), jobLabel(l.home));
});

test('macOS says no: a moment later it’s tried again, and if it stays no, that’s said and the next sign-in still starts it', async t => {
  const l = laptop(t);
  fs.writeFileSync(path.join(l.root, 'refuse'), 'once\n');
  assert.deepEqual([(await installJob(l.on)).ok, l.asked()], [true, ['bootstrap', 'bootstrap']]);
  await removeJob(l.on);
  fs.writeFileSync(path.join(l.root, 'refuse'), 'no\n'.repeat(9));
  const r = await installJob(l.on);
  assert.equal(r.ok, false);
  assert.equal(r.why, 'macOS didn’t start it (Bootstrap failed: 5: Input/output error)');
  assert.equal(fs.existsSync(r.file), true);
});

test('turning it off takes the job and its file away, and twice is fine', async t => {
  const l = laptop(t);
  const { file } = await installJob(l.on);
  assert.deepEqual([jobState(l.on).installed, jobState(l.on).loaded, jobState(l.on).missing], [true, true, null]);
  const r = await removeJob(l.on);
  assert.deepEqual([r.ok, r.changed, l.isLoaded(), fs.existsSync(file)], [true, true, false, false]);
  assert.deepEqual([(await removeJob(l.on)).ok, (await removeJob(l.on)).changed], [true, false]);
  assert.deepEqual([jobState(l.on).installed, jobState(l.on).loaded], [false, false]);
  // One macOS holds on to: said, never "gone".
  await installJob(l.on);
  fs.writeFileSync(path.join(l.root, 'keep'), '');
  const held = await removeJob(l.on);
  assert.deepEqual([held.ok, held.why], [false, 'macOS didn’t let it go yet; it’s gone after your next restart']);
});

test('a job whose Node or Telepathy has gone away says which is missing', async t => {
  const l = laptop(t);
  const node = path.join(l.root, 'old & gone', 'node');
  await installJob({ ...l.on, node });
  assert.equal(jobState(l.on).missing, node);
});

test('without the stand-in, a test or a home that isn’t the account’s own never writes or loads a job', async t => {
  const l = laptop(t);
  delete process.env.TELEPATHY_LAUNCHCTL;
  const inTest = process.env.NODE_TEST_CONTEXT;
  t.after(() => (inTest === undefined ? delete process.env.NODE_TEST_CONTEXT : (process.env.NODE_TEST_CONTEXT = inTest)));
  process.env.NODE_TEST_CONTEXT = 'child';
  // In a test, whatever the home. (Never asked with the account's real one: if this broke, it would go in for real.)
  assert.match((await installJob(l.on)).why, /this is a test/);
  delete process.env.NODE_TEST_CONTEXT;
  const r = await installJob(l.on);
  assert.deepEqual([r.ok, r.changed], [false, false]);
  assert.match(r.why, /isn’t your Mac account’s own home folder/);
  assert.equal(fs.existsSync(path.join(l.userHome, 'Library')), false);
  assert.equal(jobState(l.on).loaded, null);
  assert.equal((await removeJob(l.on)).ok, true); // nothing there to remove
  assert.deepEqual(l.asked(), []);
});

test('Linux has no such job: nothing is written, and that’s said', async t => {
  const l = laptop(t);
  const linux = { ...l.on, platform: 'linux' };
  assert.deepEqual(await installJob(linux), { ok: true, supported: false, changed: false });
  assert.deepEqual(await removeJob(linux), { ok: true, supported: false, changed: false });
  assert.equal(jobState(linux).supported, false);
  assert.deepEqual([fs.existsSync(path.join(l.userHome, 'Library')), l.asked()], [false, []]);
});

test('Homebrew’s Node goes in by the name an upgrade keeps, not by its version’s folder', t => {
  const l = laptop(t);
  const real = path.join(l.root, 'Cellar', 'node', '24.1.0', 'bin', 'node');
  const bin = path.join(l.root, 'bin');
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(real, '');
  fs.symlinkSync(real, path.join(bin, 'node'));
  assert.equal(steadyNode(real, `/usr/bin:${path.dirname(real)}:${bin}`), path.join(bin, 'node'));
  assert.equal(steadyNode(real, '/usr/bin'), real); // no such name: where it is
  assert.equal(steadyNode('/usr/local/bin/node', bin), '/usr/local/bin/node');
});
