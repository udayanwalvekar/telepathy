// The team's board moves with the owner's laptop (src/update.js finishUpdate, src/setup/board.js). Real processes in
// throwaway homes, a brand-new Convex server each time, releases from a made-up GitHub on this computer:
//   - an owner's laptop updates: the board gets the new functions and names the new release to whoever joins next; the
//     team's name, rules, guidelines, the owner's key and the invites made before all stay
//   - a teammate's laptop never tries to deploy
//   - the board can't be reached (or its key can't be read): the laptop is updated anyway, `telepathy updates` says so,
//     and the helper tries again later, under the update lock; the key is in no log and no state file
//   - setup or join from an older copy stops before it changes anything, unless it's told to go back; a board that's newer
//     than the laptop, or can't say what it runs, is left as it is
//   - a laptop on the real 0.1.1, 0.1.2 or 0.1.7, its real helper running with a chat on it, moves with the one command;
//     its old setup line, pasted again after that, changes nothing
// The boards answer as Convex's cloud does: what goes wrong there reaches a laptop as "Server Error", with no reason.
import { after, afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { takeLockFile } from '../src/proc.js';
import { ping, stopDaemon } from '../src/relay.js';
import { deploySaved } from '../src/setup/board.js';
import { newer } from '../src/releases.js';
import { boardVersion, savedTarget } from '../src/setup/convex.js';
import { backendBinary, freshBackend } from './fresh-backend.js';
import { waitFor } from './convex-helpers.js';
import { OFFICIAL, releaseSource } from './release-source.js';
import { NPM_CACHE, ROOT, allFiles, joinAllowing, person } from './sandbox.js';

const N = '0.1.3';
const NEXT = '0.1.4';
const AFTER = '0.1.9'; // newer than every real version here
const REPO = 'github:udayanwalvekar/telepathy#';
const SPEC_N = REPO + 'a11ce'.padEnd(40, '1'); // where version N came from; the release under test is OFFICIAL
const OLD = { '0.1.2': 'ca3599d', '0.1.1': '5acf0d3a1954ce4e035e02d9139dd94f90174c2f', '0.1.7': '1d9c802' }; // 0.1.7: the last one that can't update itself
const have = c => spawnSync('git', ['-C', ROOT, 'cat-file', '-e', `${c}^{commit}`]).status === 0;
const skip = !backendBinary() && 'no Convex backend binary cached';

const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const stateOf = p => readJson(path.join(p.tp, 'update.json'));
const setupOf = p => readJson(path.join(p.tp, 'setup.json'));
const versionOf = p => readJson(path.join(p.tp, 'app', 'node_modules', '@udayanwalvekar', 'telepathy', 'package.json')).version;
const installedCli = p => path.join(p.tp, 'app', 'node_modules', '@udayanwalvekar', 'telepathy', 'src', 'cli.js');
const joinInfo = async b => (await fetch(`${b.site}/join`, { headers: { accept: 'application/json' } })).json();
const logOf = p => {
  try {
    return fs.readFileSync(path.join(p.tp, 'helper.log'), 'utf8');
  } catch {
    return '';
  }
};

// ---------- Everything a test makes is stopped by its pid and deleted when it ends (one Convex server at a time) ----------
const cleanups = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f().catch(e => console.log('cleanup:', e.message));
});
after(() => {
  for (const [k, ms] of Object.entries(timings)) console.log(`${k}: ${ms} ms`);
});
const timings = {};
async function timed(name, p) {
  const t = Date.now();
  const r = await p;
  timings[name] = Date.now() - t;
  return r;
}
async function stopHelper(home) {
  await stopDaemon({ home, timeoutMs: 5000 }).catch(() => {});
  try {
    process.kill(readJson(path.join(home, 'daemon.lock')).pid, 'SIGKILL');
  } catch {}
}
const keep = p => {
  cleanups.push(async () => {
    await stopHelper(p.tp);
    p.cleanup();
  });
  return p;
};
async function backend(opts) {
  const b = await freshBackend({ production: true, ...opts });
  cleanups.push(() => b.stop());
  return b;
}
async function source() {
  const s = await releaseSource();
  cleanups.push(() => s.close());
  return s;
}

/** A laptop on N, installed from an official commit of its own (not the release's). */
function laptop(src, name) {
  const p = keep(src.laptop(name, N));
  const f = path.join(p.tp, 'app', 'telepathy-source.json');
  fs.writeFileSync(f, JSON.stringify({ ...readJson(f), spec: SPEC_N }));
  return p;
}

/** The owner's laptop on N sets up a board with its own installed copy. */
async function ownerOn(src, b, { url = b.url, people = 'none' } = {}) {
  const p = laptop(src, 'owner');
  const r = await p.installed([
    'setup', '--json', '--no-board',
    '--convex-url', url, '--convex-site', b.site, '--convex-admin-key', b.adminKey,
    '--source', SPEC_N, '--team-source', SPEC_N,
    '--name', 'Udayan', '--team', 'Atlas', '--use', 'software', '--people', people, '--answers', 'send',
  ]);
  assert.equal(r.json?.status, 'done', r.stdout.slice(-2000) + r.stderr.slice(-2000));
  assert.equal(versionOf(p), N, 'setup kept the installed copy');
  const info = await joinInfo(b);
  assert.deepEqual([info.version, info.install], [N, SPEC_N]);
  return p;
}

/** Nothing this laptop wrote but the key's own file holds the key. */
function keyNowhere(p, b) {
  const secret = b.adminKey.split('|').at(-1);
  const own = path.join(p.tp, 'owner', 'admin-key');
  for (const f of allFiles(p.root)) if (f !== own) assert.ok(!fs.readFileSync(f, 'utf8').includes(secret), `the key is in ${f}`);
}

/** The board behind an address of its own, which can be cut and put back: a server that's down, then up again. */
async function gate(b) {
  const to = Number(new URL(b.url).port);
  const open = new Set();
  const g = { up: true, tried: 0 };
  const server = net.createServer(c => {
    g.tried++;
    c.on('error', () => {});
    if (!g.up) return void c.destroy();
    const s = net.connect(to, '127.0.0.1');
    open.add(c).add(s);
    s.on('error', () => c.destroy());
    c.on('close', () => (s.destroy(), open.delete(c), open.delete(s)));
    s.on('close', () => c.destroy());
    c.pipe(s).pipe(c);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  cleanups.push(async () => {
    for (const c of open) c.destroy();
    await new Promise(r => server.close(r));
  });
  g.url = `http://127.0.0.1:${server.address().port}`;
  g.cut = () => {
    g.up = false;
    for (const c of open) c.destroy();
  };
  return g;
}

/** A release as npx leaves it on disk: the package, unpacked, with what it depends on. */
function npxCopy(p, file) {
  const npx = path.join(p.root, 'npx', 'node_modules', '@udayanwalvekar', 'telepathy');
  fs.mkdirSync(npx, { recursive: true });
  assert.equal(spawnSync('tar', ['-xzf', file, '-C', npx, '--strip-components=1']).status, 0);
  const i = spawnSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: npx, encoding: 'utf8', env: { ...process.env, npm_config_cache: NPM_CACHE } });
  assert.equal(i.status, 0, i.stderr);
  return npx;
}

const ensureHelper = (p, extraEnv = {}) => p.installed(['daemon', '--ensure', '--json'], { extraEnv });

describe('the team’s board moves with the owner’s laptop', { skip }, () => {
  it('an owner’s update puts the new functions on the board and names the new release; what the owner changed since stays', async () => {
    const src = await source();
    const b = await backend();
    const owner = await ownerOn(src, b, { people: 'Kabir' });
    // Since setup, the owner changed the team's name, the guidelines and the rules.
    assert.equal((await owner.installed(['team-name', 'Atlas Two', '--json'])).json.ok, true);
    assert.equal((await owner.installed(['guidelines', 'Answer in plain words.', '--json'])).json.ok, true);
    const { rules } = (await owner.installed(['settings', '--json'])).json;
    rules.limits.messages_per_hour = 42;
    assert.equal((await owner.installed(['rules', JSON.stringify(rules), '--json'])).json.ok, true);
    const before = (await owner.installed(['settings', '--json'])).json;
    assert.deepEqual([before.team, before.guidelines, before.rules.limits.messages_per_hour], ['Atlas Two', 'Answer in plain words.', 42]);
    const saved = readJson(path.join(owner.tp, 'owner', 'invites.json')).Kabir.line;
    const mine = ['identity.json', 'locks.json', 'owner/admin-key', 'owner/invites.json', 'bin/telepathy'];
    const bytes = () => mine.map(f => fs.readFileSync(path.join(owner.tp, f), 'utf8'));
    const was = bytes();
    assert.equal((await ensureHelper(owner)).json.ok, true);

    src.publish(NEXT);
    const r = await timed('owner update, board included', owner.installed(['update', '--json']));
    assert.deepEqual([r.code, r.json?.status, r.json?.from, r.json?.version, r.json?.board], [0, 'updated', N, NEXT, 'updated'], r.stdout + r.stderr);
    assert.equal(versionOf(owner), NEXT);
    assert.equal((await ping(owner.tp)).version, NEXT, 'the helper is the new one');

    const info = await joinInfo(b);
    assert.deepEqual([info.version, info.install], [NEXT, OFFICIAL]);
    assert.ok((await (await fetch(`${b.site}/join`)).text()).includes(`npx -y -- "${OFFICIAL}" join`), 'the page an agent reads names it too');
    const st = setupOf(owner);
    assert.deepEqual([st.done.deployedVersion, st.done.deployedTo, st.source, st.teamSource], [NEXT, b.url, OFFICIAL, OFFICIAL]);
    assert.deepEqual((await owner.installed(['settings', '--json'])).json, before, 'the team’s name, rules, guidelines and goals are as they were');
    assert.deepEqual(bytes(), was, 'the laptop’s key, locks, the board’s key, invites and the command weren’t touched');
    keyNowhere(owner, b);

    // The owner's laptop is still itself, and an invite from before the update lets its person in.
    assert.equal((await owner.installed(['whoami', '--json'])).json.person.role, 'owner');
    const kabir = laptop(src, 'kabir');
    const j = await joinAllowing(kabir.installed.bind(kabir), ['join', saved, '--json', '--no-folders', '--answers', 'send', '--source', SPEC_N]);
    assert.equal(j.json?.status, 'done', j.stdout + j.stderr);
    assert.equal((await owner.installed(['send', 'Kabir', 'Welcome.', '--json'])).json.ok, true);
    assert.deepEqual((await kabir.installed(['inbox', '--json'])).json.conversations.map(c => c.with_name), ['Udayan']);

    // Asked again, nothing is left to do: no second deploy.
    const again = await owner.installed(['update', '--json']);
    assert.deepEqual([again.json.status, again.json.board], ['up-to-date', undefined]);

    // Another Mac of the owner's, with a copy of the same folder from before and still on N: the board never goes back.
    const mac2 = laptop(src, 'mac');
    for (const f of ['setup.json', 'owner']) fs.cpSync(path.join(owner.tp, f), path.join(mac2.tp, f), { recursive: true });
    const old = setupOf(mac2);
    fs.writeFileSync(path.join(mac2.tp, 'setup.json'), JSON.stringify({ ...old, done: { ...old.done, deployedVersion: '0.1.2' } }));
    assert.equal((await mac2.installed(['update', '--finish', '--json'])).code, 0);
    const still = await joinInfo(b);
    assert.deepEqual([still.version, still.install], [NEXT, OFFICIAL]);
    assert.equal(setupOf(mac2).done.deployedVersion, NEXT, 'and it knows now');
  });

  it('a teammate’s laptop updates and never tries to deploy', async () => {
    const src = await source();
    const b = await backend();
    const owner = await ownerOn(src, b, { people: 'Kabir' });
    const kabir = laptop(src, 'kabir');
    const line = readJson(path.join(owner.tp, 'owner', 'invites.json')).Kabir.line;
    const j = await joinAllowing(kabir.installed.bind(kabir), ['join', line, '--json', '--no-folders', '--answers', 'send', '--source', SPEC_N]);
    assert.equal(j.json?.status, 'done', j.stdout + j.stderr);
    // Any run of the Convex command from this laptop would be written down here instead.
    const ran = path.join(kabir.root, 'convex-ran');
    const fake = path.join(kabir.root, 'convex.mjs');
    fs.writeFileSync(fake, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(ran)}, process.argv.join(' ') + '\\n');`);
    src.publish(NEXT);
    const r = await timed('teammate update', kabir.installed(['update', '--json'], { extraEnv: { TELEPATHY_CONVEX_BIN: fake } }));
    assert.deepEqual([r.json?.status, r.json?.version, r.json?.board], ['updated', NEXT, undefined], r.stdout + r.stderr);
    assert.ok(!fs.existsSync(ran), 'the Convex command never ran');
    assert.ok(!fs.existsSync(path.join(kabir.tp, 'owner')), 'no owner folder came to be');
    assert.deepEqual([stateOf(kabir).boardProblem, stateOf(kabir).boardTries], [undefined, undefined]);
    assert.equal((await joinInfo(b)).version, N, 'the board stays the owner’s to move');
    assert.equal((await kabir.installed(['whoami', '--json'])).json.person.name, 'Kabir');
  });

  it('joining again from a newer line moves the laptop to it, though it remembers the older one', async () => {
    const src = await source();
    const b = await backend();
    const owner = await ownerOn(src, b, { people: 'Kabir' });
    const kabir = laptop(src, 'kabir');
    const line = readJson(path.join(owner.tp, 'owner', 'invites.json')).Kabir.line;
    const j = await joinAllowing(kabir.installed.bind(kabir), ['join', line, '--json', '--no-folders', '--answers', 'send', '--source', SPEC_N]);
    assert.equal(j.json?.status, 'done', j.stdout + j.stderr);
    assert.equal(readJson(path.join(kabir.tp, 'join.json')).source, SPEC_N);
    const key = fs.readFileSync(path.join(kabir.tp, 'identity.json'), 'utf8');
    const npx = npxCopy(kabir, src.publish(NEXT).file);
    const again = () => kabir.run(['--no-warnings', path.join(npx, 'src', 'cli.js'), 'join', '--json', '--source', npx], { bin: process.execPath });
    const r = await again();
    assert.equal(r.json?.status, 'done', r.stdout + r.stderr);
    assert.equal(versionOf(kabir), NEXT);
    assert.equal(readJson(path.join(kabir.tp, 'join.json')).source, npx);
    assert.equal(fs.readFileSync(path.join(kabir.tp, 'identity.json'), 'utf8'), key, 'the same laptop, not a new one');
    assert.equal((await kabir.installed(['whoami', '--json'])).json.person.name, 'Kabir');
    // Once more: nothing to move.
    const at = fs.statSync(path.join(kabir.tp, 'app')).ino;
    assert.equal((await again()).json?.status, 'done');
    assert.equal(fs.statSync(path.join(kabir.tp, 'app')).ino, at);
  });

  it('the board is down: the laptop is updated anyway, says so, and the helper moves the board later, under the update lock', async () => {
    const src = await source();
    const b = await backend();
    const g = await gate(b);
    const owner = await ownerOn(src, b, { url: g.url });
    src.publish(NEXT);
    g.cut();
    const r = await timed('owner update, board down', owner.installed(['update'], { timeout: 600_000 }));
    assert.match(r.stdout, /Telepathy updated to 0\.1\.4\./, r.stdout + r.stderr);
    assert.match(r.stdout, /Your team’s board isn’t updated yet: .+ It’s tried again by itself\./);
    assert.equal(versionOf(owner), NEXT);
    assert.equal(setupOf(owner).done.deployedVersion, N, 'the board isn’t written down as moved');
    assert.equal((await joinInfo(b)).version, N);
    const says = await owner.installed(['updates']);
    assert.match(says.stdout, /You’re on 0\.1\.4\./);
    assert.match(says.stdout, /Your team’s board isn’t updated yet: /);
    assert.doesNotMatch(says.stdout, /undefined|null|ECONN|\bat .*:\d+:\d+/, 'plain words');
    const st = stateOf(owner);
    assert.equal(st.boardTries, 1);
    assert.ok(st.boardRetryAt > Date.now() + 50 * 60_000 && st.boardRetryAt < Date.now() + 70 * 60_000, 'about an hour from now');
    keyNowhere(owner, b);

    // The board is back. The helper (its first look comes at once here, not after a minute) leaves it until it's due.
    g.up = true;
    assert.equal((await ensureHelper(owner, { TELEPATHY_UPDATE_AFTER_MS: '1' })).json.ok, true);
    await new Promise(res => setTimeout(res, 5000));
    assert.equal((await joinInfo(b)).version, N, 'not due yet');
    // Due, while something else holds the update lock: it waits its turn.
    const lockFile = path.join(owner.tp, 'update.lock');
    const lock = await takeLockFile(lockFile);
    assert.ok(lock);
    const due = stateOf(owner);
    fs.writeFileSync(path.join(owner.tp, 'update.json'), JSON.stringify({ ...due, boardRetryAt: Date.now() - 1 }));
    await new Promise(res => setTimeout(res, 7000));
    assert.equal((await joinInfo(b)).version, N, 'nothing deploys while another update holds the lock');
    fs.rmSync(lockFile);
    const t = Date.now();
    await waitFor(() => setupOf(owner).done.deployedVersion === NEXT, 90_000);
    timings['the helper’s own retry of the board'] = Date.now() - t;
    const info = await joinInfo(b);
    assert.deepEqual([info.version, info.install], [NEXT, OFFICIAL]);
    await waitFor(() => !stateOf(owner).boardProblem, 5000);
    assert.deepEqual([stateOf(owner).boardTries, stateOf(owner).boardRetryAt], [undefined, undefined]);
    assert.doesNotMatch((await owner.installed(['updates'])).stdout, /board/);
    assert.match(logOf(owner), /the team's board is on 0\.1\.4/);
    await waitFor(() => !fs.existsSync(lockFile), 5000);
    keyNowhere(owner, b);
  });

  it('the board’s key can’t be read: the laptop is updated, and says the board isn’t', async () => {
    const src = await source();
    const b = await backend();
    const owner = await ownerOn(src, b);
    src.publish(NEXT);
    const key = path.join(owner.tp, 'owner', 'admin-key');
    fs.chmodSync(key, 0o000);
    try {
      const r = await owner.installed(['update', '--json']);
      assert.deepEqual([r.code, r.json?.status, r.json?.board], [0, 'updated', 'failed'], r.stdout + r.stderr);
      assert.match((await owner.installed(['updates'])).stdout, /Your team’s board isn’t updated yet: This laptop doesn’t have the key to the team’s board\./);
      assert.equal((await joinInfo(b)).version, N);
    } finally {
      fs.chmodSync(key, 0o600);
    }
    // Readable again: `telepathy update` tries the board at once, though the laptop is already on the newest.
    const r = await owner.installed(['update']);
    assert.match(r.stdout, /Telepathy 0\.1\.4 is the newest\.\nYour team’s board is updated too\./, r.stdout + r.stderr);
    assert.equal((await joinInfo(b)).version, NEXT);
  });

  it('the board didn’t move, and the owner runs setup again instead: the app stays on the newest, and the board moves', async () => {
    const src = await source();
    const b = await backend();
    const owner = await ownerOn(src, b);
    src.publish(NEXT);
    const key = path.join(owner.tp, 'owner', 'admin-key');
    fs.chmodSync(key, 0o000);
    try {
      assert.equal((await owner.installed(['update', '--json'])).json?.board, 'failed');
    } finally {
      fs.chmodSync(key, 0o600);
    }
    const r = await owner.installed(['setup', '--json', '--no-board']);
    assert.equal(r.json?.status, 'done', r.stdout + r.stderr);
    assert.equal(versionOf(owner), NEXT, 'setup never goes back to the version the owner first pasted');
    const info = await joinInfo(b);
    assert.deepEqual([info.version, info.install], [NEXT, OFFICIAL], 'whoever joins next is told the version the board is on');
    assert.equal((await owner.installed(['updates', '--json'])).json.updates, 'on');
  });

  it('an older copy’s setup or join stops before it changes anything; with --allow-older it goes back, board and all', async () => {
    const src = await source();
    const b = await backend();
    const owner = await ownerOn(src, b);
    // The copy npx keeps of version N, from when the owner first pasted the line.
    const npx = path.join(owner.root, 'npx', 'node_modules', '@udayanwalvekar', 'telepathy');
    fs.cpSync(path.join(owner.tp, 'app', 'node_modules', '@udayanwalvekar', 'telepathy'), npx, { recursive: true, verbatimSymlinks: true });
    src.publish(NEXT);
    assert.equal((await owner.installed(['update', '--json'])).json?.board, 'updated');
    const older = args => owner.run(['--no-warnings', path.join(npx, 'src', 'cli.js'), ...args], { bin: process.execPath });
    const files = () => ['setup.json', 'identity.json', 'locks.json', 'bin/telepathy', 'app/telepathy-source.json'].map(f => fs.readFileSync(path.join(owner.tp, f), 'utf8'));
    const was = files();
    for (const args of [['setup'], ['setup', '--source', npx], ['join'], ['join', '--source', npx]]) {
      const r = await older([...args, '--json']);
      assert.deepEqual([r.code, r.json?.code], [1, 'older'], `${args}: ${r.stdout}${r.stderr}`);
      assert.match(r.json.message, new RegExp(`This laptop has Telepathy ${NEXT}, and this line is for ${N}, which is older\\. Nothing was changed\\. To do the same with ${NEXT}, run: telepathy ${args[0]} --json`));
      assert.match(r.json.message, args[0] === 'setup' ? /It puts 0\.1\.3 on this laptop and on the team’s board/ : /It puts 0\.1\.3 on this laptop, and/);
      assert.deepEqual(files(), was, String(args));
      assert.equal(versionOf(owner), NEXT);
      const info = await joinInfo(b);
      assert.deepEqual([info.version, info.install], [NEXT, OFFICIAL]);
    }
    // What it tells them to run instead works, and changes nothing either; the laptop still updates itself.
    const again = await owner.installed(['setup', '--json', '--no-board']);
    assert.equal(again.json?.status, 'done', again.stdout + again.stderr);
    assert.doesNotMatch(again.stderr, /Putting Telepathy on your Convex project/);
    assert.equal(versionOf(owner), NEXT);
    assert.equal((await owner.installed(['updates', '--json'])).json.updates, 'on');
    // On purpose.
    const r = await older(['setup', '--json', '--no-board', '--allow-older', '--source', npx]);
    assert.equal(r.json?.status, 'done', r.stdout + r.stderr);
    assert.equal(versionOf(owner), N);
    assert.equal((await joinInfo(b)).version, N);
    assert.equal(JSON.parse(fs.readFileSync(path.join(owner.tp, 'setup.json'), 'utf8')).convex.url, b.url, 'where any older version looks for its board');
    assert.equal((await owner.installed(['whoami', '--json'])).json.person.name, 'Udayan');
  });

  it('a board that’s newer than the owner’s laptop is left as it is by setup, which says so; --allow-older moves it', async () => {
    const src = await source();
    const b = await backend();
    const owner = await ownerOn(src, b);
    // Another Mac of the owner's moved the board on.
    const mac2 = laptop(src, 'mac');
    for (const f of ['setup.json', 'identity.json', 'owner']) fs.cpSync(path.join(owner.tp, f), path.join(mac2.tp, f), { recursive: true });
    src.publish(NEXT);
    assert.equal((await mac2.installed(['update', '--json'])).json?.board, 'updated');
    const r = await owner.installed(['setup', '--json', '--no-board']);
    assert.equal(r.json?.status, 'done', r.stdout + r.stderr);
    assert.match(r.json.tell_person[0], /^The team’s board runs Telepathy 0\.1\.4, newer than this 0\.1\.3, so it was left as it is\. .*--allow-older/);
    const info = await joinInfo(b);
    assert.deepEqual([info.version, info.install], [NEXT, OFFICIAL]);
    const back = await owner.installed(['setup', '--json', '--no-board', '--allow-older']);
    assert.equal(back.json?.status, 'done', back.stdout + back.stderr);
    assert.equal((await joinInfo(b)).version, N);
  });

  it('a board that can’t say which version it runs gets nothing put on it', async () => {
    const answers = {}; // what this made-up board and its page answer: a status and a body, or nothing at all
    const server = kind =>
      new Promise(resolve => {
        const s = http.createServer((req, res) => {
          const a = answers[kind];
          if (a) res.writeHead(a[0], { 'content-type': 'application/json' }).end(JSON.stringify(a[1]));
        });
        cleanups.push(async () => {
          s.closeAllConnections();
          await new Promise(r => s.close(r));
        });
        s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${s.address().port}`));
      });
    const target = { kind: 'self-hosted', url: await server('board'), site: await server('page'), adminKey: 'made-up|00' };
    const ask = known => boardVersion(target, { known, ms: 700 });
    const cant = { code: 'board-version' };
    const hidden = [200, { status: 'error', errorMessage: '[Request ID: 00] Server Error' }];
    for (const [board, page] of [[hidden, [500, {}]], [hidden, null], [null, null], [[503, {}], [502, {}]], [hidden, [200, { hello: 1 }]]]) {
      Object.assign(answers, { board, page });
      await assert.rejects(ask(false), cant, JSON.stringify([board, page]));
    }
    Object.assign(answers, { board: hidden, page: [404, {}] });
    assert.equal(await ask(false), null, 'an empty deployment');
    await assert.rejects(ask(true), cant, 'never "empty" where a board was put');
    Object.assign(answers, { board: [503, {}], page: [200, { telepathy: 1, version: '9.9.9' }] });
    assert.equal(await ask(true), '9.9.9', 'its page can say it too');

    // An update's own move of the board: tried again later, and the Convex command never runs.
    Object.assign(answers, { board: hidden, page: [500, {}] });
    const p = keep(person('unsure'));
    fs.mkdirSync(path.join(p.tp, 'owner'), { recursive: true });
    fs.writeFileSync(path.join(p.tp, 'owner', 'admin-key'), target.adminKey);
    fs.writeFileSync(path.join(p.tp, 'setup.json'), JSON.stringify({ convex: target, done: { at: 1, deployedTo: target.url, deployedVersion: '0.0.1' } }));
    const ran = path.join(p.root, 'convex-ran');
    const fake = path.join(p.root, 'convex.mjs');
    fs.writeFileSync(fake, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(ran)}, '');`);
    const was = process.env.TELEPATHY_CONVEX_BIN;
    process.env.TELEPATHY_CONVEX_BIN = fake;
    try {
      await assert.rejects(deploySaved(p.tp, { version: '0.0.2', spec: OFFICIAL }), cant);
    } finally {
      if (was === undefined) delete process.env.TELEPATHY_CONVEX_BIN;
      else process.env.TELEPATHY_CONVEX_BIN = was;
    }
    assert.ok(!fs.existsSync(ran));
    assert.equal(setupOf(p).done.deployedVersion, '0.0.1');
  });
});

describe('a laptop from before self-updates moves with one command', { skip }, () => {
  const BIN = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-bin-')));
  const CLAUDE = path.join(BIN, 'claude'); // the chat, named as Claude Code is
  fs.symlinkSync(process.execPath, CLAUDE);
  after(() => fs.rmSync(BIN, { recursive: true, force: true }));

  /** A chat with the add-on, on this person's laptop. */
  function chat(p) {
    const child = spawn(CLAUDE, ['--no-warnings', path.join(ROOT, 'test', 'fake-chat.mjs'), 'addon', installedCli(p)], { env: { ...p.env, TELEPATHY_HOME: p.tp }, cwd: p.home, stdio: ['pipe', 'pipe', 'ignore'] });
    const events = [];
    let buf = '';
    child.stdout.setEncoding('utf8').on('data', d => {
      const lines = (buf + d).split('\n');
      buf = lines.pop();
      for (const l of lines)
        try {
          events.push(JSON.parse(l));
        } catch {}
    });
    child.stdin.on('error', () => {});
    cleanups.push(async () => void child.kill('SIGKILL'));
    const say = cmd => child.stdin.write(JSON.stringify(cmd) + '\n');
    const notes = () => events.filter(e => e.type === 'view').at(-1)?.notes ?? [];
    return { child, events, say, notes, relays: () => events.filter(e => e.type === 'fake' && e.relay).length, state: () => events.filter(e => e.type === 'line').at(-1)?.state };
  }

  for (const [old, commit] of Object.entries(OLD))
    it(`the real ${old}, its own helper running with a chat on it: the app, the helper and the owner’s board all move`, { skip: !have(commit) && `no ${old} in this copy’s history` }, async () => {
      const src = await source();
      // (Inviting on a board older than 0.1.2 that hides its errors needs src/board-version.js: it asks the version.)
      const b = await backend({ production: old !== '0.1.1' || fs.existsSync(path.join(ROOT, 'src', 'board-version.js')) });
      const owner = keep(person('owner'));
      owner.env.TELEPATHY_RELEASES = src.url;
      // The real old code, from this repo's history, and its own setup: it installs itself and puts its functions up.
      const dir = path.join(owner.root, `old`);
      fs.mkdirSync(dir);
      assert.equal(spawnSync('sh', ['-c', `git -C '${ROOT}' archive ${commit} | tar -x -C '${dir}'`]).status, 0);
      fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
      const full = spawnSync('git', ['-C', ROOT, 'rev-parse', commit], { encoding: 'utf8' }).stdout.trim();
      const s = await owner.run(
        [
          '--no-warnings', path.join(dir, 'src', 'cli.js'), 'setup', '--json', '--no-board',
          '--convex-url', b.url, '--convex-admin-key', b.adminKey, '--source', dir, '--team-source', REPO + full,
          '--name', 'Udayan', '--team', 'Atlas', '--use', 'solo', '--answers', 'send',
        ],
        { bin: process.execPath },
      );
      assert.equal(s.json?.status, 'done', s.stdout.slice(-2000) + s.stderr.slice(-2000));
      const f = path.join(owner.tp, 'app', 'telepathy-source.json');
      fs.writeFileSync(f, JSON.stringify({ ...readJson(f), spec: REPO + full })); // as npx from GitHub leaves it
      assert.equal(versionOf(owner), old);
      assert.equal((await joinInfo(b)).version, old);

      const c = chat(owner);
      await waitFor(() => c.state() === 'live', 20_000);
      const oldHelper = await ping(owner.tp);
      assert.deepEqual([oldHelper.version, oldHelper.chats], [old, 1]);
      const launcher = fs.readFileSync(path.join(owner.tp, 'bin', 'telepathy'), 'utf8');
      const identity = fs.readFileSync(path.join(owner.tp, 'identity.json'), 'utf8');

      // `npx -y -- github:udayanwalvekar/telepathy#<commit> update`
      const npx = npxCopy(owner, src.publish(AFTER).file);
      // First with the board's key out of reach, so the laptop is ahead of its board for a while.
      const key = path.join(owner.tp, 'owner', 'admin-key');
      fs.chmodSync(key, 0o000);
      const r = await timed(
        `${old} owner: the one command`,
        owner.run(['--no-warnings', path.join(npx, 'src', 'cli.js'), 'update', '--source', npx, '--json'], { bin: process.execPath }),
      );
      assert.deepEqual([r.code, r.json?.status, r.json?.from, r.json?.version, r.json?.board], [0, 'updated', old, AFTER, 'failed'], r.stdout + r.stderr);
      assert.equal(versionOf(owner), AFTER);
      // Laptops ahead of their board keep working on it: one joins, and notes go both ways.
      assert.equal((await joinInfo(b)).version, old);
      const line = (await owner.installed(['invite', 'Kabir', '--json'])).json;
      const kabir = keep(src.laptop('kabir', AFTER));
      let j = await kabir.installed(['join', line.line ?? line.invite, '--json', '--no-folders', '--answers', 'send', '--source', OFFICIAL]);
      if (old === '0.1.1') {
        // There, the owner still approves whoever joins.
        assert.equal(j.json?.status, 'waiting-for-approval', j.stdout + j.stderr);
        const yes = await owner.installed(['approve', j.json.pair_code, '--json']);
        assert.equal(yes.code, 0, yes.stdout + yes.stderr);
        j = await kabir.installed(['join', '--json']);
      }
      assert.equal(j.json?.status, 'done', JSON.stringify(line) + j.stdout + j.stderr);
      const sent = await owner.installed(['send', 'Kabir', 'Hello from ahead.', '--json']);
      assert.equal(sent.json?.ok, true, sent.stdout + sent.stderr);
      assert.deepEqual((await kabir.installed(['inbox', '--json'])).json.conversations.map(x => x.with_name), ['Udayan']);
      const back = await kabir.installed(['send', 'Udayan', 'Hello back.', '--json']);
      assert.equal(back.json?.ok, true, back.stdout + back.stderr);
      // Live as well, in the chat that was open all along: the card comes, a reply from it goes, and so does "read".
      await waitFor(() => c.notes().some(n => n.text === 'Hello back.'), 40_000);
      const card = c.notes().find(n => n.text === 'Hello back.');
      c.say({ req: 'r1', op: 'reply', id: card.id, text: 'Got it, live.' });
      await waitFor(() => c.events.some(e => e.type === 'result' && e.req === 'r1'), 15_000);
      assert.equal(c.events.find(e => e.type === 'result' && e.req === 'r1').ok, true, JSON.stringify(c.events.slice(-4)));
      const two = await kabir.installed(['send', 'Udayan', 'One more.', '--json']);
      assert.equal(two.json?.ok, true, two.stdout + two.stderr);
      await waitFor(() => c.notes().some(n => n.text === 'One more.'), 15_000);
      const { id } = c.notes().find(n => n.text === 'One more.');
      c.say({ req: 't2', op: 'take', id, how: 'read' });
      await waitFor(() => c.events.some(e => e.type === 'result' && e.req === 't2'), 15_000);
      c.say({ req: 'r2', op: 'done', id, how: 'read' });
      await waitFor(() => c.events.some(e => e.type === 'result' && e.req === 'r2'), 15_000);
      assert.equal(c.events.find(e => e.type === 'result' && e.req === 'r2').ok, true, JSON.stringify(c.events.slice(-4)));
      await waitFor(() => !c.notes().some(n => n.text === 'One more.'), 5000);
      assert.equal(c.state(), 'live', 'what the board doesn’t know yet never drops the line');
      // Code Red isn't on this board: never taken for "off".
      const red = await kabir.installed(['code-red', '--json']);
      assert.equal(red.json?.status === 'error', !newer(old, '0.1.3'), red.stdout);
      assert.equal((await kabir.installed(['inbox', '--json'])).json.conversations.length, 1);
      // The key is back: the board moves. (The copy came from a folder here; npx from GitHub leaves it written down so.)
      fs.writeFileSync(f, JSON.stringify({ ...readJson(f), spec: OFFICIAL }));
      fs.chmodSync(key, 0o600);
      assert.equal((await owner.installed(['update', '--json'])).json?.board, 'updated');
      assert.equal((await owner.installed(['version', '--json'])).json.version, AFTER, 'the same command runs it');
      const now = await ping(owner.tp);
      assert.equal(now.version, AFTER);
      assert.notEqual(now.pid, oldHelper.pid);
      assert.throws(() => process.kill(oldHelper.pid, 0), 'the old helper is gone');
      // The chat that was open the whole time is on the new helper.
      await waitFor(async () => (await ping(owner.tp))?.chats === 1 && c.state() === 'live', 40_000);
      assert.equal((await joinInfo(b)).version, AFTER);
      assert.equal(setupOf(owner).done.deployedVersion, AFTER);
      assert.equal(fs.readFileSync(path.join(owner.tp, 'bin', 'telepathy'), 'utf8'), launcher);
      assert.equal(fs.readFileSync(path.join(owner.tp, 'identity.json'), 'utf8'), identity);
      assert.equal((await owner.installed(['whoami', '--json'])).json.person.name, 'Udayan');
      keyNowhere(owner, b);
      // Again: nothing to do.
      const again = await owner.run(['--no-warnings', path.join(npx, 'src', 'cli.js'), 'update', '--source', npx, '--json'], { bin: process.execPath });
      assert.deepEqual([again.code, again.json?.status, again.json?.version], [0, 'up-to-date', AFTER], again.stdout);
      // The old setup line pasted again, on the laptop the update moved: the old code itself stops, on its own words,
      // before it touches the app or the board. The new one still knows its board.
      const pasted = await owner.run(['--no-warnings', path.join(dir, 'src', 'cli.js'), 'setup', '--json', '--no-board', '--source', dir], { bin: process.execPath });
      assert.deepEqual([pasted.code, pasted.json?.code], [1, 'other-team'], pasted.stdout + pasted.stderr);
      assert.equal(versionOf(owner), AFTER);
      assert.equal((await joinInfo(b)).version, AFTER);
      assert.equal(fs.readFileSync(path.join(owner.tp, 'identity.json'), 'utf8'), identity);
      assert.equal(savedTarget(owner.tp)?.url, b.url);
    });
});
