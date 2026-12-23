// Telepathy updating itself (src/update.js, src/releases.js), on throwaway laptops: the real `telepathy` program
// installed in a home of its own, its real helper, and releases built from this repo, signed with a throwaway key and
// served from this computer (test/release-source.js). Nothing here has joined a team, and nothing reaches GitHub.
//   - the daily check: a laptop on 0.1.3 finds 0.1.4, builds it, swaps it in, its helper is the new one, and one chat
//     is told, once
//   - refused, with nothing changed: not signed, signed by another key, changed after signing, older, the same, a
//     package that isn't the one signed; a source that can't be reached is tried again in an hour
//   - a release that doesn't start isn't installed; one whose helper dies or hangs on this laptop is rolled back, at
//     once or, when it starts and dies later, on its third start; helpers that were asked to stop don't count
//   - an update stopped halfway (its program killed, the power gone, the disk full) never leaves a laptop without a
//     Telepathy that runs
//   - never while an answer runs, or anything of a chat's; turned off in the meantime, not after it either, unless the
//     person asked for it
//   - the off switch; copies that never update themselves; one update at a time; what an update never touches
//   - a laptop on the real 0.1.2, from before self-updates, moved over by the one command it needs
//   - the words and shapes laptops on older versions rely on, held letter for letter
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, sign } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { runDaemon } from '../src/daemon.js';
import { ask, ping, sockPath, stopDaemon } from '../src/relay.js';
import { RELEASE_FILE, newer, readRelease, releasesUrl } from '../src/releases.js';
import { loadState, saveState, showOlder } from '../src/setup/common.js';
import { PKG, installApp, sourceFor } from '../src/setup/install.js';
import { stopIfOlder, versionOf } from '../src/setup/older.js';
import { Updates, cantUpdate, nodeEnough, swap, tellOnce } from '../src/update.js';
import { COMMIT, OFFICIAL, newKey, releaseSource, signWith } from './release-source.js';
import { CLI, ROOT, person } from './sandbox.js';

const OLD = 'ca3599dbc742cd464bc516efa8c8c14572340932'; // 0.1.2, the last release without self-updates
const haveOld = spawnSync('git', ['-C', ROOT, 'cat-file', '-e', `${OLD}^{commit}`]).status === 0;
// The daily check as soon as a helper starts, and a short wait for a new helper to prove it stays up.
const SOON = { TELEPATHY_UPDATE_AFTER_MS: '1', TELEPATHY_UPDATE_SETTLE_MS: '400' };
const TICK = 2000; // the helper's own
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (ok, ms, what) => { // what: words, or a function that gives them when the time is up
  const end = Date.now() + ms;
  let last;
  for (;;) {
    if ((last = await ok())) return last;
    if (Date.now() > end) throw new Error(`timed out: ${typeof what === 'function' ? what() : what}`);
    await sleep(50);
  }
};
const readJson = f => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};

let source;
let good; // 0.1.4, as it should be
const laptops = [];
const others = new Set(); // programs these tests started themselves
const boxes = [];
const box = () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-up-')));
  boxes.push(d);
  return d;
};

const version = (p, dir = 'app') => readJson(path.join(p.tp, dir, 'node_modules', '@udayanwalvekar', 'telepathy', 'package.json'))?.version ?? null;
const state = p => readJson(path.join(p.tp, 'update.json')) ?? {};
const setState = (p, change) => fs.writeFileSync(path.join(p.tp, 'update.json'), JSON.stringify({ ...state(p), ...change }));
const log = p => {
  try {
    return fs.readFileSync(path.join(p.tp, 'helper.log'), 'utf8');
  } catch {
    return '';
  }
};
const ready = p => readJson(path.join(p.tp, 'app.next', 'telepathy-source.json'))?.ready === true;
const lockPid = p => readJson(path.join(p.tp, 'daemon.lock'))?.pid;

function laptop(name, at = '0.1.3', opts) {
  const p = source.laptop(name, at, opts);
  laptops.push(p);
  return p;
}
/** Starts the laptop's helper the way a chat's relay does. */
async function helper(p, env = SOON) {
  const r = await p.installed(['daemon', '--ensure', '--json'], { extraEnv: env });
  assert.equal(r.json?.ok, true, r.stdout + r.stderr);
  return r.json.pid;
}
async function stopHelper(p) {
  await stopDaemon({ home: p.tp, timeoutMs: 8000 }).catch(() => {});
  const pid = lockPid(p); // only ever this throwaway laptop's own
  if (pid)
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
}
/** Everything an update that's refused must leave exactly as it was: every file's place, mode and bytes. */
function fingerprint(p, parts = ['app', 'bin', 'identity.json', 'locks.json']) {
  const h = createHash('sha256');
  const walk = f => {
    const st = fs.lstatSync(f);
    h.update(`${path.relative(p.tp, f)} ${st.mode} `);
    if (st.isSymbolicLink()) h.update(fs.readlinkSync(f));
    else if (st.isDirectory()) for (const n of fs.readdirSync(f).sort()) walk(path.join(f, n));
    else h.update(fs.readFileSync(f));
  };
  for (const n of parts) walk(path.join(p.tp, n));
  return h.digest('hex');
}
function ownFiles(p) {
  fs.writeFileSync(path.join(p.tp, 'identity.json'), '{"did":"d_made_up","note":"stands for this laptop’s key"}', { mode: 0o600 });
  fs.writeFileSync(path.join(p.tp, 'locks.json'), '{"mode":"approve","folders":[]}', { mode: 0o600 });
}
/** A chat on the helper's socket: what it's told. */
async function hello(p, can, stayMs = 200) {
  const conn = net.connect(sockPath(p.tp));
  const got = [];
  let buf = '';
  conn.setEncoding('utf8');
  conn.on('error', () => {});
  conn.on('data', d => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      got.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  conn.write(JSON.stringify({ op: 'hello', chat: process.pid, req: 1, ...(can ? { can } : {}) }) + '\n');
  await until(() => got.some(e => e.type === 'result' && e.req === 1), 5000, 'the helper to say hello back');
  await sleep(stayMs);
  conn.destroy();
  return got.filter(e => e.type === 'updated');
}
/** A program that's alive and does nothing: whoever is "writing an answer". */
function sleeper() {
  const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  others.add(c);
  return c;
}
const answerRunning = (p, pid) => {
  fs.mkdirSync(path.join(p.tp, 'answers'), { recursive: true });
  const f = path.join(p.tp, 'answers', 'q_made_up.json');
  fs.writeFileSync(f, JSON.stringify({ qid: 'q_made_up', status: 'running', pid, at: Date.now() }));
  return f;
};

before(async () => {
  source = await releaseSource();
  good = source.build('0.1.4');
});
after(async () => {
  for (const p of laptops) await stopHelper(p);
  for (const c of others) c.kill('SIGKILL');
  for (const p of laptops) p.cleanup();
  for (const d of boxes) fs.rmSync(d, { recursive: true, force: true });
  await source.close();
});

describe('the daily check', () => {
  it('a laptop moves to the new release by itself, keeps the old copy, checks once, and one chat is told once', async () => {
    source.serve(good);
    const p = laptop('nina');
    const checks = source.checks();
    const first = await helper(p);
    await until(async () => (await ping(p.tp))?.version === '0.1.4', 90_000, `the new helper\n${log(p)}`);
    const now = await ping(p.tp);
    assert.notEqual(now.pid, first, 'a new helper, not the old one with new files under it');
    assert.equal(version(p), '0.1.4');
    assert.equal(version(p, 'app.previous'), '0.1.3', 'the copy it replaced is kept');
    assert.ok(!fs.existsSync(path.join(p.tp, 'app.next')));
    await until(() => state(p).applied?.finished, 60_000, 'what goes with the new version');
    assert.equal(state(p).applied.confirmed, true);
    assert.match(log(p), /updated 0\.1\.3 -> 0\.1\.4/);
    // The next check is about a day away, and more ticks don't bring it forward.
    await sleep(2 * TICK + 500);
    assert.equal(source.checks() - checks, 1);
    assert.equal(source.downloads('0.1.4'), 1);
    const hours = (state(p).nextCheckAt - Date.now()) / 3_600_000;
    assert.ok(hours > 21 && hours < 27, `next check in ${hours} h`);
    assert.equal((await ping(p.tp)).pid, now.pid, 'and the helper stays');
    // One line, once, in a chat that can show it.
    assert.deepEqual(await hello(p), [], 'an add-on from before self-updates isn’t handed a line it can’t show');
    assert.deepEqual(await hello(p, ['updated']), [{ type: 'updated', version: '0.1.4' }]);
    assert.deepEqual(await hello(p, ['updated']), []);
  });
});

describe('refused, with nothing changed', () => {
  let p;
  let was;
  before(() => {
    p = laptop('omar');
    ownFiles(p);
    was = fingerprint(p);
  });
  const nothingChanged = () => {
    assert.equal(fingerprint(p), was, 'some file of the installed copy, the launcher, the key or the locks changed');
    assert.ok(!fs.existsSync(path.join(p.tp, 'app.next')), 'nothing half-built is left');
    assert.equal(state(p).applied, undefined);
  };
  const flip = b => {
    const c = Buffer.from(b);
    c[c.length >> 1] ^= 1;
    return c;
  };
  const cases = [
    ['a release that isn’t signed', () => source.serve(good, { signer: null }), 'not-signed', /isn’t signed by Telepathy’s maker/],
    ['a release signed by another key', () => source.serve(good, { signer: newKey() }), 'not-signed', /isn’t signed by Telepathy’s maker/],
    ['a manifest changed after signing', () => source.serve(good, { edit: m => m.replace('0.1.4', '0.1.9') }), 'not-signed', /isn’t signed by Telepathy’s maker/],
    ['a package that isn’t the one signed', () => source.serve(good, { tamper: flip }), 'wrong-package', /isn’t the package that was signed/],
  ];
  for (const [name, put, code, words] of cases)
    it(`${name}, asked for and in the background`, async () => {
      put();
      const r = await p.installed(['update', '--json']);
      assert.equal(r.code, 1);
      assert.equal(r.json.status, 'refused', r.stdout);
      assert.equal(r.json.code, code);
      assert.match(r.json.message, words);
      assert.equal(r.json.version, '0.1.3');
      nothingChanged();
      setState(p, { nextCheckAt: 1 });
      await p.installed(['update', '--background']);
      nothingChanged();
      assert.match(state(p).problem, words);
      assert.ok(state(p).nextCheckAt > Date.now() + 20 * 3_600_000, 'tried again tomorrow, not every minute');
    });

  for (const v of ['0.1.2', '0.1.3'])
    it(v === '0.1.3' ? 'the version it’s already on' : 'an older release, signed by the maker', async () => {
      source.publish(v);
      const downloads = source.downloads(v);
      const r = await p.installed(['update', '--json']);
      assert.equal(r.code, 0);
      assert.equal(r.json.status, 'up-to-date', r.stdout);
      assert.equal(r.json.version, '0.1.3');
      setState(p, { nextCheckAt: 1 });
      await p.installed(['update', '--background']);
      nothingChanged();
      assert.equal(source.downloads(v), downloads, 'its package isn’t even fetched');
    });

  it('a source that can’t be reached is tried again in about an hour', async () => {
    const extraEnv = { TELEPATHY_RELEASES: 'http://127.0.0.1:9' };
    const r = await p.installed(['update', '--json'], { extraEnv });
    assert.equal(r.json.code, 'unreachable', r.stdout);
    setState(p, { nextCheckAt: 1 });
    await p.installed(['update', '--background'], { extraEnv });
    nothingChanged();
    const minutes = (state(p).nextCheckAt - Date.now()) / 60_000;
    assert.ok(minutes > 50 && minutes < 70, `next try in ${minutes} min`);
    // Neither is anything fetched over plain http from another computer.
    const plain = await p.installed(['update', '--json'], { extraEnv: { TELEPATHY_RELEASES: 'http://example.com' } });
    assert.match(plain.json.message, /isn’t https/);
  });
});

describe('a release that doesn’t work here', () => {
  it('one that doesn’t load, or carries no release key, isn’t installed', async () => {
    const p = laptop('pia');
    ownFiles(p);
    const was = fingerprint(p);
    for (const change of [
      dir => fs.appendFileSync(path.join(dir, 'src', 'line.js'), '\nthrow new Error("broken on purpose");\n'),
      dir => fs.rmSync(path.join(dir, 'release-key.pem')),
    ]) {
      source.publish('0.1.5', { change });
      const r = await p.installed(['update', '--json']);
      assert.equal(r.json.status, 'refused', r.stdout);
      assert.equal(r.json.code, 'wont-start');
      assert.match(r.json.message, /doesn’t start on this laptop/);
      assert.equal(fingerprint(p), was);
      assert.ok(!fs.existsSync(path.join(p.tp, 'app.next')));
    }
  });

  it('one that starts in the test but dies, or hangs, as this laptop’s helper is put back, and not tried again by itself', async () => {
    // Fine in an empty folder; on a laptop with a file called `die` its helper ends at once, with `hang` it never answers.
    source.publish('0.1.6', {
      change: dir => {
        const f = path.join(dir, 'src', 'daemon.js');
        const text = fs.readFileSync(f, 'utf8');
        const at = '  const sock = sockPath(home);\n';
        assert.ok(text.includes(at));
        fs.writeFileSync(
          f,
          text.replace(
            at,
            `  if (fs.existsSync(path.join(home, 'die'))) throw new Error('dies on purpose');\n  if (fs.existsSync(path.join(home, 'hang'))) await new Promise(() => setInterval(() => {}, 1000));\n${at}`,
          ),
        );
      },
    });
    await Promise.all(
      ['die', 'hang'].map(async how => {
        const p = laptop(how);
        fs.writeFileSync(path.join(p.tp, how), '');
        const before = fingerprintApp(p);
        const first = await helper(p);
        await until(() => state(p).bad?.['0.1.6'], 120_000, `${how}: the way back\n${log(p)}`);
        const back = await until(async () => {
          const x = await ping(p.tp);
          return x?.version === '0.1.3' && x.pid !== first && x;
        }, 40_000, `${how}: the old version’s helper\n${log(p)}`);
        assert.equal(version(p), '0.1.3');
        assert.equal(fingerprintApp(p), before, `${how}: the old copy is back as it was`);
        assert.equal(state(p).applied, undefined);
        assert.match(state(p).problem, /0\.1\.6 didn’t start on this laptop, so 0\.1\.3 was put back/);
        assert.ok(!fs.existsSync(path.join(p.tp, 'app.bad')));
        // The next daily check leaves that version alone.
        const downloads = source.downloads('0.1.6');
        const now = what => () => `${how}: ${what}\nupdate.json: ${JSON.stringify(state(p))}\nupdate.lock: ${JSON.stringify(readJson(path.join(p.tp, 'update.lock')))}\n${log(p)}`;
        await until(() => !fs.existsSync(path.join(p.tp, 'update.lock')), 10_000, now('the lock to go'));
        setState(p, { nextCheckAt: 1 });
        await until(() => state(p).nextCheckAt > Date.now(), 20_000, now('the next check'));
        await sleep(TICK + 500);
        assert.equal(source.downloads('0.1.6'), downloads);
        assert.equal((await ping(p.tp)).pid, back.pid);
        assert.equal(version(p), '0.1.3');
      }),
    );
  });
  it('one that starts, stays a while and then dies, again and again, is put back on its third start', async () => {
    // Its helper answers, outlives the update's own look at it, and ends badly before it has run long enough to stand.
    source.publish('0.1.8', {
      change: dir => {
        const f = path.join(dir, 'src', 'daemon.js');
        const text = fs.readFileSync(f, 'utf8');
        const at = '  if (signals) for (const sig of';
        assert.ok(text.includes(at));
        fs.writeFileSync(f, text.replace(at, `  if (fs.existsSync(path.join(home, 'later'))) setTimeout(() => process.exit(1), 2500);\n${at}`));
      },
    });
    const p = laptop('later');
    fs.writeFileSync(path.join(p.tp, 'later'), '');
    const before = fingerprintApp(p);
    const env = { TELEPATHY_UPDATE_AFTER_MS: '60000', TELEPATHY_UPDATE_SETTLE_MS: '400' };
    await helper(p, env);
    const r = await p.installed(['update', '--json'], { extraEnv: env });
    assert.deepEqual([r.json?.status, r.json?.version], ['updated', '0.1.8'], r.stdout + r.stderr);
    assert.deepEqual([state(p).applied.up, state(p).applied.confirmed], [true, undefined], 'up, and not yet more than that');
    const gone = () => until(async () => !(await ping(p.tp)), 20_000, 'the helper to die');
    await gone();
    assert.equal(state(p).applied.starts, 1);
    await helper(p, env); // the next chat starts it again
    assert.equal((await ping(p.tp)).version, '0.1.8');
    await gone();
    assert.equal(state(p).applied.starts, 2);
    await helper(p, env);
    await until(async () => (await ping(p.tp))?.version === '0.1.3', 20_000, `the old version’s helper\n${log(p)}`);
    assert.equal(version(p), '0.1.3');
    assert.equal(fingerprintApp(p), before, 'the old copy is back as it was');
    assert.equal(state(p).applied, undefined);
    assert.match(state(p).bad['0.1.8'], /0\.1\.8 kept stopping on this laptop, so 0\.1\.3 was put back/);
  });

  it('helpers that were asked to stop don’t count against a version; the update stands, and is said, once one has run a while', async () => {
    source.serve(good);
    const p = laptop('calm');
    const slow = { TELEPATHY_UPDATE_AFTER_MS: '60000', TELEPATHY_UPDATE_SETTLE_MS: '400' };
    // By itself, as the daily check does it: nobody has been told anything yet.
    const c = sleeper();
    const rec = answerRunning(p, c.pid);
    assert.equal((await p.installed(['update', '--json'])).json?.status, 'waiting');
    fs.rmSync(rec);
    assert.equal(swap(p.tp).ok, true);
    for (let i = 0; i < 4; i++) {
      await helper(p, slow);
      assert.equal((await ping(p.tp)).version, '0.1.4', `start ${i + 1}`);
      assert.equal(state(p).applied.starts, 1, `start ${i + 1}`);
      assert.deepEqual(await hello(p, ['updated']), [], 'not said while it could still go back');
      assert.equal(await stopDaemon({ home: p.tp, timeoutMs: 8000 }), true);
      assert.equal(state(p).applied.starts, 0, `stop ${i + 1}`);
    }
    // A chat that's open the whole time hears it the moment the update stands.
    await helper(p, { ...slow, TELEPATHY_UPDATE_AFTER_MS: '3000' });
    const heard = hello(p, ['updated'], 9000);
    await until(() => state(p).applied?.confirmed, 15_000, `it to stand\n${log(p)}`);
    assert.deepEqual(await heard, [{ type: 'updated', version: '0.1.4' }]);
    assert.equal(state(p).applied.starts, undefined);
    assert.deepEqual(await hello(p, ['updated']), []);
  });

  // These laptops haven't joined a team, and a helper may be running: no key goes in their folder, even for a moment, or
  // the helper sees it at its next look and stops ("this laptop joined a team").
  const fingerprintApp = p => fingerprint(p, ['app', 'bin']);
});

describe('an update that’s stopped halfway', () => {
  /** A laptop where a version was built and put in place, and everything stopped right then: nothing has checked it. */
  async function cutOff(name, v) {
    const p = laptop(name);
    const c = sleeper();
    const rec = answerRunning(p, c.pid);
    const r = await p.installed(['update', '--json']);
    assert.equal(r.json?.status, 'waiting', r.stdout + r.stderr);
    fs.rmSync(rec);
    assert.equal(swap(p.tp).ok, true);
    assert.deepEqual([version(p), version(p, 'app.previous'), state(p).applied.confirmed], [v, '0.1.3', undefined]);
    return p;
  }

  it('one that runs stands; one that can’t start here is put back by the next chat that opens; with no copy to go back to, it stays', async () => {
    source.serve(good);
    const fine = await cutOff('fine', '0.1.4');
    source.publish('0.1.7', {
      change: dir => {
        const f = path.join(dir, 'src', 'daemon.js');
        const at = '  const sock = sockPath(home);\n';
        fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(at, `  if (fs.existsSync(path.join(home, 'die'))) throw new Error('dies on purpose');\n${at}`));
      },
    });
    const dead = await cutOff('dead', '0.1.7');
    const gone = await cutOff('gone', '0.1.7');
    for (const p of [dead, gone]) fs.writeFileSync(path.join(p.tp, 'die'), '');
    fs.rmSync(path.join(gone.tp, 'app.previous'), { recursive: true });
    await Promise.all([
      (async () => {
        await helper(fine);
        await until(() => state(fine).applied?.confirmed && state(fine).applied.finished, 30_000, `it to stand\n${log(fine)}`);
        assert.equal(version(fine), '0.1.4');
      })(),
      (async () => {
        const r = await dead.installed(['daemon', '--ensure', '--json'], { extraEnv: SOON });
        assert.equal(r.json?.ok, true, r.stdout + r.stderr);
        assert.equal((await ping(dead.tp)).version, '0.1.3');
        assert.equal(version(dead), '0.1.3');
        assert.match(state(dead).bad['0.1.7'], /0\.1\.3 was put back/);
      })(),
      (async () => {
        const r = await gone.installed(['daemon', '--ensure', '--json'], { extraEnv: SOON });
        assert.notEqual(r.code, 0);
        assert.equal(version(gone), '0.1.7', 'the only copy there is stays');
        assert.match(state(gone).problem, /the copy before it is gone/);
      })(),
    ]);
  });

  it('a disk that’s full, or a folder that won’t move, changes nothing', async t => {
    source.serve(good);
    const p = laptop('full');
    const rec = answerRunning(p, sleeper().pid);
    assert.equal((await p.installed(['update', '--json'])).json?.status, 'waiting');
    fs.rmSync(rec);
    const was = fs.readFileSync(path.join(p.tp, 'update.json'), 'utf8');
    const full = () => {
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    };
    const { writeFileSync, renameSync } = fs;
    const cases = [
      ['writeFileSync', (f, ...a) => (String(f).endsWith('.tmp') ? full() : writeFileSync(f, ...a))],
      ['renameSync', (a, b) => (a.endsWith('app.next') ? full() : renameSync(a, b))],
    ];
    for (const [fn, broken] of cases) {
      const m = t.mock.method(fs, fn, broken);
      const r = swap(p.tp);
      m.mock.restore();
      assert.deepEqual([r.ok, r.why], [false, 'failed'], fn);
      assert.match(r.message, /couldn’t be put in place \(ENOSPC\), so nothing changed/);
      assert.deepEqual([version(p), version(p, 'app.previous'), ready(p)], ['0.1.3', null, true], fn);
      assert.equal(fs.readFileSync(path.join(p.tp, 'update.json'), 'utf8'), was, fn);
    }
    assert.equal(swap(p.tp).ok, true, 'and it goes in once there’s room');
  });

  it('stopped between the two moves, the telepathy command brings the copy before it back', () => {
    const p = laptop('moved');
    const root = path.join(p.tp, 'app', 'node_modules', '@udayanwalvekar', 'telepathy');
    const js = `const m = await import(process.argv[1]); m.installCommand(process.argv[2], process.argv[3], {});`;
    const made = spawnSync(process.execPath, ['--input-type=module', '-e', js, path.join(ROOT, 'src', 'setup', 'install.js'), p.tp, root], { env: p.env, cwd: p.home, encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    fs.renameSync(path.join(p.tp, 'app'), path.join(p.tp, 'app.previous'));
    const r = spawnSync(path.join(p.tp, 'bin', 'telepathy'), ['version'], { env: p.env, cwd: p.home, encoding: 'utf8' });
    assert.match(r.stdout, /0\.1\.3/, r.stderr);
    assert.ok(!fs.existsSync(path.join(p.tp, 'app.previous')));
  });

  it('what goes with an update and doesn’t work is tried three times, an hour apart, never in a loop', async () => {
    const p = laptop('skill', '0.1.4');
    const dest = path.join(p.home, '.codex', 'skills', 'telepathy', 'SKILL.md');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, 'as Telepathy wrote it', { mode: 0o444 });
    fs.writeFileSync(path.join(p.tp, 'codex-skills.json'), JSON.stringify({ [dest]: createHash('sha256').update('as Telepathy wrote it').digest('hex') }));
    setState(p, { nextCheckAt: Date.now() + 20 * 3_600_000, applied: { from: '0.1.3', to: '0.1.4', at: Date.now(), confirmed: true, told: true } });
    await helper(p);
    await until(() => state(p).applied.tries === 1, 20_000, `the first try\n${log(p)}`);
    await sleep(2 * TICK + 500);
    assert.equal(state(p).applied.tries, 1, 'left alone until it’s due');
    assert.ok(state(p).applied.retryAt > Date.now() + 50 * 60_000);
    assert.match(log(p), /SKILL\.md couldn’t be updated \(EACCES\)/);
    await stopHelper(p);
    for (let i = 0; i < 2; i++) assert.equal((await p.installed(['update', '--finish', '--json'])).code, 0);
    assert.deepEqual([state(p).applied.finished, state(p).applied.retryAt], [true, undefined]);
  });
});

describe('never while something runs', () => {
  it('an answer being written holds a ready update, by itself and when asked for; it lands right after', async () => {
    source.serve(good);
    const p = laptop('kai');
    const writer = sleeper(); // another program of this laptop's (`telepathy listen`, say)
    const rec = answerRunning(p, writer.pid);
    const first = await helper(p);
    await until(() => ready(p), 60_000, `the new copy to be built\n${log(p)}`);
    await sleep(2 * TICK + 500);
    assert.equal(version(p), '0.1.3');
    assert.equal((await ping(p.tp)).pid, first);
    const r = await p.installed(['update', '--json']);
    assert.deepEqual(r.json, { status: 'waiting', version: '0.1.3', newest: '0.1.4' });
    assert.equal(version(p), '0.1.3');
    const words = await p.installed(['update']);
    assert.match(words.stdout, /0\.1\.4 is ready\. Something is running right now, so it takes effect when that’s done/);
    fs.writeFileSync(rec, JSON.stringify({ ...readJson(rec), status: 'sent' }));
    await until(async () => (await ping(p.tp))?.version === '0.1.4', 30_000, `the update to land\n${log(p)}`);
    writer.kill('SIGKILL');
  });

  it('turned off after it was built: it doesn’t go in when the answer ends; turned back on, it does', async () => {
    source.serve(good);
    const p = laptop('uma');
    const writer = sleeper();
    const rec = answerRunning(p, writer.pid);
    const first = await helper(p);
    await until(() => ready(p), 60_000, `the new copy to be built\n${log(p)}`);
    assert.equal((await p.installed(['updates', 'off', '--json'])).json.updates, 'off');
    fs.writeFileSync(rec, JSON.stringify({ ...readJson(rec), status: 'sent' }));
    await sleep(3 * TICK);
    assert.equal(version(p), '0.1.3');
    assert.equal((await ping(p.tp)).pid, first);
    await p.installed(['updates', 'on']);
    await until(async () => (await ping(p.tp))?.version === '0.1.4', 30_000, `the update to land\n${log(p)}`);
    writer.kill('SIGKILL');
  });

  it('asked for with updates off, while an answer runs: it goes in once the answer ends; off again takes the ask back', async () => {
    source.serve(good);
    const p = laptop('vik');
    await p.installed(['updates', 'off']);
    const writer = sleeper();
    const rec = answerRunning(p, writer.pid);
    const running = readJson(rec);
    const first = await helper(p);
    assert.equal((await p.installed(['update', '--json'])).json.status, 'waiting');
    assert.equal(state(p).asked, '0.1.4');
    // Off again: the ask goes, and so nothing lands when the answer ends.
    await p.installed(['updates', 'off']);
    assert.equal(state(p).asked, undefined);
    fs.writeFileSync(rec, JSON.stringify({ ...running, status: 'sent' }));
    await sleep(2 * TICK + 500);
    assert.equal(version(p), '0.1.3');
    assert.equal((await ping(p.tp)).pid, first);
    // Asked again during another answer, and left alone this time.
    fs.writeFileSync(rec, JSON.stringify({ ...running, at: Date.now() }));
    assert.equal((await p.installed(['update', '--json'])).json.status, 'waiting');
    fs.writeFileSync(rec, JSON.stringify({ ...running, status: 'sent' }));
    await until(async () => (await ping(p.tp))?.version === '0.1.4', 30_000, `the update to land\n${log(p)}`);
    assert.equal(state(p).asked, undefined);
    assert.equal((await p.installed(['updates', '--json'])).json.updates, 'off', 'and updates stay off');
    writer.kill('SIGKILL');
  });

  it('with no helper, `telepathy update` waits for an answer too; a record left by a program that died holds nothing', async () => {
    source.serve(good);
    const p = laptop('lea');
    const writer = sleeper();
    answerRunning(p, writer.pid);
    assert.equal((await p.installed(['update', '--json'])).json.status, 'waiting');
    assert.equal(version(p), '0.1.3');
    writer.kill('SIGKILL');
    await until(() => writer.signalCode, 5000, 'the program to end');
    assert.equal((await p.installed(['update', '--json'])).json.status, 'updated');
    assert.equal(version(p), '0.1.4');
  });

  it('a helper in the middle of something (a chat’s reply going out) waits until it’s done', async () => {
    const home = box();
    const put = (dir, v, extra) => {
      const at = path.join(home, dir, 'node_modules', '@udayanwalvekar', 'telepathy');
      fs.mkdirSync(at, { recursive: true });
      fs.writeFileSync(path.join(at, 'package.json'), JSON.stringify({ version: v }));
      fs.writeFileSync(path.join(home, dir, 'telepathy-source.json'), JSON.stringify({ spec: OFFICIAL, version: v, ...extra }));
    };
    put('app', '0.1.3');
    put('app.next', '0.1.4', { ready: true });
    const now = () => version({ tp: home });
    const hub = { busy: true, joined: false, chats: new Set(), start: () => hub, quiesce() {}, close: async () => {} };
    const updates = new Updates({ home, afterMs: 1 });
    updates.may = true; // this process is the repo, not an installed copy
    let confirmed;
    updates.confirm = async r => void (confirmed = r);
    const d = await runDaemon({ home, makeHub: () => hub, updates, tickMs: 30, signals: false, exit: () => {}, log: () => {} });
    await sleep(400);
    assert.equal(now(), '0.1.3');
    assert.equal((await ask(home, { op: 'apply-update', req: 1 })).why, 'busy');
    assert.equal(now(), '0.1.3');
    hub.busy = false;
    await d.finished;
    assert.equal(now(), '0.1.4');
    assert.deepEqual([confirmed.from, confirmed.to], ['0.1.3', '0.1.4'], 'and the next one is checked after this one stopped');
  });
});

describe('the switch, and what an update leaves alone', () => {
  it('off: the helper never even looks; `telepathy update` still works; on: it looks again', async () => {
    source.serve(good);
    const p = laptop('mia');
    const off = await p.installed(['updates', 'off', '--json']);
    assert.equal(off.json.updates, 'off');
    const checks = source.checks();
    await helper(p);
    await sleep(2 * TICK + 500);
    assert.equal(source.checks(), checks);
    assert.equal((await p.installed(['updates', '--json'])).json.updates, 'off');
    assert.equal((await p.installed(['updates', 'on', '--json'])).json.updates, 'on');
    await until(async () => (await ping(p.tp))?.version === '0.1.4', 60_000, `the update\n${log(p)}`);
    assert.ok(source.checks() > checks);
  });

  it('asked for with updates off and a helper running: moved over at once, and the launcher, key and locks are untouched', async () => {
    source.serve(good);
    const p = laptop('noa');
    await p.installed(['updates', 'off']);
    const launcher = fs.readFileSync(path.join(p.tp, 'bin', 'telepathy'));
    const mode = fs.statSync(path.join(p.tp, 'bin', 'telepathy')).mode;
    await helper(p);
    // Written after the helper read its folder, so it stays offline; an update must carry them over byte for byte.
    const locks = '{"mode":"approve","folders":[],"note":"mine"}';
    fs.writeFileSync(path.join(p.tp, 'locks.json'), locks, { mode: 0o600 });
    fs.mkdirSync(path.join(p.tp, 'inbox'), { recursive: true });
    fs.writeFileSync(path.join(p.tp, 'inbox', 'kept.txt'), 'a note');
    const r = await p.installed(['update', '--json']);
    assert.deepEqual([r.json.status, r.json.from, r.json.version], ['updated', '0.1.3', '0.1.4'], r.stdout + r.stderr);
    assert.equal((await ping(p.tp)).version, '0.1.4', 'its helper is the new one already');
    assert.deepEqual(fs.readFileSync(path.join(p.tp, 'bin', 'telepathy')), launcher);
    assert.equal(fs.statSync(path.join(p.tp, 'bin', 'telepathy')).mode, mode);
    assert.equal(fs.readFileSync(path.join(p.tp, 'locks.json'), 'utf8'), locks);
    assert.equal(fs.readFileSync(path.join(p.tp, 'inbox', 'kept.txt'), 'utf8'), 'a note');
    assert.deepEqual(await hello(p, ['updated']), [], 'the person just read it from the command');
  });

  it('the laptop’s key survives an update byte for byte', async () => {
    source.serve(good);
    const p = laptop('ola');
    ownFiles(p);
    const key = fs.readFileSync(path.join(p.tp, 'identity.json'));
    const r = await p.installed(['update', '--json']);
    assert.equal(r.json.status, 'updated', r.stdout + r.stderr);
    assert.deepEqual(fs.readFileSync(path.join(p.tp, 'identity.json')), key);
    assert.equal(fs.statSync(path.join(p.tp, 'identity.json')).mode & 0o777, 0o600);
  });

  it('a saved Claude login survives an update byte for byte, and the answerer signs in with it before and after', async () => {
    source.serve(good);
    const p = laptop('pia');
    ownFiles(p);
    const saved = path.join(p.tp, 'answerer-login');
    const token = 'sk-ant-oat01-made-up-for-this-test-0123456789\n';
    fs.writeFileSync(saved, token, { mode: 0o600 });
    const login = async () => (await p.installed(['locks'])).stdout.split('\n').find(l => /signs in|signed in/.test(l));
    const before = await login();
    assert.ok(before?.startsWith('It signs in with the Claude login you saved for it.'), before);
    const r = await p.installed(['update', '--json']);
    assert.deepEqual([r.json.status, r.json.version], ['updated', '0.1.4'], r.stdout + r.stderr);
    assert.equal(fs.readFileSync(saved, 'utf8'), token);
    assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
    assert.equal(await login(), before, 'the update didn’t change which login it uses');
  });

  it('a copy installed from a folder, and a checkout of the repo, never update themselves', async () => {
    source.serve(good);
    const p = laptop('pau');
    fs.writeFileSync(path.join(p.tp, 'app', 'telepathy-source.json'), JSON.stringify({ spec: '/Users/someone/telepathy', version: '0.1.3' }));
    const checks = source.checks();
    await helper(p);
    await sleep(TICK + 1000);
    const r = await p.installed(['update', '--json']);
    assert.equal(r.json.code, 'own-copy');
    assert.match(r.json.message, /installed from a folder/);
    await p.installed(['update', '--background']);
    // The repo itself, run in this person's home.
    const repo = await p.run(['update', '--json']);
    assert.equal(repo.json.code, 'not-installed');
    assert.match(repo.json.message, /The telepathy command updates the installed one\./);
    assert.equal(cantUpdate(p.tp).code, 'not-installed');
    assert.equal(new Updates({ home: p.tp }).may, false);
    assert.equal(source.checks(), checks);
    assert.equal(version(p), '0.1.3');
  });

  it('a chat whose PATH has no node on it still updates', async () => {
    source.serve(good);
    const p = laptop('bare');
    const r = await p.installed(['update', '--json'], { extraEnv: { PATH: '/usr/bin:/bin' } });
    assert.deepEqual([r.json?.status, r.json?.version], ['updated', '0.1.4'], r.stdout + r.stderr);
  });

  it('two updates at once: one happens', async () => {
    source.serve(good);
    const p = laptop('quin');
    const downloads = source.downloads('0.1.4');
    const both = await Promise.all([p.installed(['update', '--json']), p.installed(['update', '--json'])]);
    const said = both.map(r => r.json.status).sort();
    assert.equal(said.filter(s => s === 'updated').length, 1, JSON.stringify(both.map(r => r.json)));
    const other = both.find(r => r.json.status !== 'updated').json;
    assert.ok(other.status === 'up-to-date' || other.code === 'running', JSON.stringify(other));
    assert.equal(source.downloads('0.1.4') - downloads, 1);
    assert.equal(version(p), '0.1.4');
    assert.equal(version(p, 'app.previous'), '0.1.3');
    assert.ok(!fs.existsSync(path.join(p.tp, 'update.lock')));
  });

  it('a release that needs a newer Node is refused in plain words, never moved to another Node', async () => {
    const p = laptop('rae');
    ownFiles(p);
    const was = fingerprint(p);
    source.publish('0.1.7', {
      change: dir => {
        const f = path.join(dir, 'package.json');
        fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/"node": "[^"]+"/, '"node": ">=99.1"'));
      },
    });
    const r = await p.installed(['update', '--json']);
    assert.equal(r.json.code, 'node', r.stdout);
    // The telepathy command names its Node, so a new one counts only once setup or join has been run with it.
    assert.match(r.json.message, /needs Node 99\.1 or newer, and this laptop’s Telepathy runs on \d+\.\d+\.\d+\. Install Node 99\.1 or newer, then run your join line again, for the version you have: npx -y npm@11 exec --yes -- "github:udayanwalvekar\/telepathy#[0-9a-f]{40}" join$/);
    fs.writeFileSync(path.join(p.tp, 'setup.json'), JSON.stringify({ done: { at: 1 } }));
    assert.match((await p.installed(['update', '--json'])).json.message, /run your setup line again, for the version you have: npx -y npm@11 exec --yes -- "[^"]+" setup$/);
    assert.equal(fingerprint(p), was);
    for (const [have, want, ok] of [
      ['v22.13.0', '>=22.13', true],
      ['v22.12.9', '>=22.13', false],
      ['v24.0.0', '>=22.13', true],
      ['v22.13.0', '>=22.13.1', false],
      ['v22.13.0', undefined, true],
      ['v22.13.0', '^22', false],
    ])
      assert.equal(nodeEnough(have, want), ok, `${have} for ${want}`);
  });

  it('an old setup line pasted again keeps the newer copy the laptop has', () => {
    const home = box();
    const at = path.join(home, 'app', 'node_modules', '@udayanwalvekar', 'telepathy');
    fs.mkdirSync(at, { recursive: true });
    fs.writeFileSync(path.join(at, 'package.json'), '{"version":"99.0.0"}');
    fs.writeFileSync(path.join(home, 'app', 'telepathy-source.json'), JSON.stringify({ spec: OFFICIAL, version: '99.0.0' }));
    const line = `github:udayanwalvekar/telepathy#${'a'.repeat(40)}`;
    assert.deepEqual(installApp(home, line), { root: at, changed: false });
    assert.equal(readJson(path.join(at, 'package.json')).version, '99.0.0');
    // Setup and join say so before they do anything; --allow-older is the way to mean it.
    const older = path.join(box(), 'older');
    fs.mkdirSync(older);
    fs.writeFileSync(path.join(older, 'package.json'), '{"name":"@udayanwalvekar/telepathy","version":"98.0.0"}');
    const ask = (spec, more) => stopIfOlder(home, { spec, again: 'telepathy setup', board: true, ...more });
    for (const [spec, v] of [[older, '98.0.0'], ['@udayanwalvekar/telepathy@97.1.0', '97.1.0'], [ROOT, PKG.version]]) {
      assert.throws(() => ask(spec), e => {
        assert.equal(e.code, 'older');
        assert.ok(e.message.startsWith(`This laptop has Telepathy 99.0.0, and this line is for ${v}, which is older. Nothing was changed. To do the same with 99.0.0, run: telepathy setup\n`), e.message);
        assert.match(e.message, /--allow-older\. It puts \S+ on this laptop/);
        assert.equal(/on the team’s board/.test(e.message), v === PKG.version, 'the board gets only this copy’s own functions');
        return true;
      });
      assert.equal(ask(spec, { allow: true }), true);
    }
    assert.equal(ask(OFFICIAL), false, 'the one that’s here');
    assert.equal(ask('@udayanwalvekar/telepathy@99.0.1'), false, 'a newer one');
    assert.throws(() => ask(path.join(older, 'nothing-here')), /Couldn’t tell which version of Telepathy .* so nothing was changed/);
    assert.equal(stopIfOlder(box(), { spec: older, again: '' }), false, 'a laptop with no Telepathy yet');
    assert.equal(versionOf(older), '98.0.0');
    // npm 10 can't read a package straight from GitHub, so npm 11 is asked through it; for others there's no second try.
    const npm10 = path.join(box(), 'npm');
    fs.writeFileSync(npm10, '#!/bin/sh\n[ "$1 $2 $3 $4 $5" = "exec --yes -- npm@11 pack" ] || { echo "GitFetcher requires an Arborist constructor" >&2; exit 1; }\necho \'[{"version":"97.2.0"}]\'\n', { mode: 0o755 });
    assert.equal(versionOf(`github:udayanwalvekar/telepathy#${'b'.repeat(40)}`, { npm: { cmd: npm10, args: [] } }), '97.2.0');
    assert.equal(versionOf('file:nowhere', { npm: { cmd: npm10, args: [] } }), null);
  });

  it('a finished setup keeps its board’s address where setups from before self-updates don’t look; an older copy put back finds it again', () => {
    const home = box();
    const raw = () => readJson(path.join(home, 'setup.json'));
    const st = { convex: { kind: 'account', url: 'https://made-up-1.convex.cloud' }, done: {} };
    saveState(home, 'setup.json', st);
    assert.deepEqual(raw(), st, 'one that isn’t finished can be picked up by any version');
    st.done.at = 1;
    saveState(home, 'setup.json', st);
    assert.deepEqual(raw().convex, { kind: 'account', at: 'https://made-up-1.convex.cloud' });
    assert.deepEqual(loadState(home, 'setup.json'), st);
    showOlder(home);
    assert.deepEqual(raw(), st);
    saveState(home, 'join.json', st);
    assert.deepEqual(readJson(path.join(home, 'join.json')), st, 'only setup’s');
  });

  it('setup or join run again: --source wins, then the official copy that’s running, then what the first run used', () => {
    const was = process.env.TELEPATHY_SOURCE;
    try {
      process.env.TELEPATHY_SOURCE = OFFICIAL; // what's running is an official copy
      assert.deepEqual([sourceFor('given', 'saved'), sourceFor(undefined, 'saved')], ['given', OFFICIAL]);
      process.env.TELEPATHY_SOURCE = '/a/folder';
      assert.deepEqual([sourceFor(undefined, 'saved'), sourceFor(undefined, undefined, () => 'first')], ['saved', 'first']);
    } finally {
      if (was === undefined) delete process.env.TELEPATHY_SOURCE;
      else process.env.TELEPATHY_SOURCE = was;
    }
  });

  it('the one line is given once, whoever asks', () => {
    const home = box();
    assert.equal(tellOnce(home), null, 'nothing to say on a laptop that never updated');
    fs.writeFileSync(path.join(home, 'update.json'), JSON.stringify({ applied: { from: '0.0.1', to: PKG.version, up: true } }));
    assert.equal(tellOnce(home), null, 'not while it could still go back');
    fs.writeFileSync(path.join(home, 'update.json'), JSON.stringify({ applied: { from: '0.0.1', to: PKG.version, confirmed: true } }));
    assert.equal(tellOnce(home), PKG.version);
    assert.equal(tellOnce(home), null);
  });
});

describe('a laptop on 0.1.2, from before self-updates', { skip: haveOld ? false : 'no 0.1.2 in this copy’s history' }, () => {
  it('the one command moves it over, with its old helper running, and from then on it updates itself', async () => {
    const old = path.join(box(), 'old');
    fs.mkdirSync(old);
    assert.equal(spawnSync('sh', ['-c', `git -C '${ROOT}' archive ${OLD} | tar -x -C '${old}'`]).status, 0);
    const p = laptop('sam', '0.1.2', { from: old });
    const first = await helper(p);
    assert.equal((await ping(p.tp)).version, '0.1.2');
    // What `npx github:udayanwalvekar/telepathy#<commit> update` runs: the new copy, unpacked somewhere else.
    const npx = source.copy('0.1.3');
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(npx, 'node_modules'));
    const r = await p.run(['--no-warnings', path.join(npx, 'src', 'cli.js'), 'update', '--json', '--source', npx], { bin: process.execPath, extraEnv: SOON });
    assert.deepEqual([r.json?.status, r.json?.from, r.json?.version], ['updated', '0.1.2', '0.1.3'], r.stdout + r.stderr);
    assert.equal(version(p), '0.1.3');
    assert.equal(version(p, 'app.previous'), '0.1.2');
    const now = await ping(p.tp);
    assert.equal(now.version, '0.1.3');
    assert.notEqual(now.pid, first);
    // The same command again has nothing to do.
    const again = await p.run(['--no-warnings', path.join(npx, 'src', 'cli.js'), 'update', '--json', '--source', npx], { bin: process.execPath });
    assert.equal(again.json.status, 'up-to-date', again.stdout);
    // (`--source` was a folder, for this test: say it came from the official repo, as the real command's does.)
    source.serve(good);
    fs.writeFileSync(path.join(p.tp, 'app', 'telepathy-source.json'), JSON.stringify({ spec: OFFICIAL, version: '0.1.3' }));
    await stopHelper(p);
    await helper(p);
    await until(async () => (await ping(p.tp))?.version === '0.1.4', 60_000, `its first update by itself\n${log(p)}`);
  });
});

// A laptop on an old version reads new releases with old code. If one of these fails, the change it's catching would
// strand every laptop that hasn't updated yet: change the code back, not the test.
describe('what laptops on older versions rely on', () => {
  it('where releases are, and what they’re called', () => {
    const env = process.env.TELEPATHY_RELEASES;
    delete process.env.TELEPATHY_RELEASES;
    try {
      assert.equal(`${releasesUrl()}/latest/download/${RELEASE_FILE}`, 'https://github.com/udayanwalvekar/telepathy/releases/latest/download/telepathy-release.json');
    } finally {
      if (env !== undefined) process.env.TELEPATHY_RELEASES = env;
    }
    source.serve(good);
    assert.deepEqual([...source.files.keys()].filter(k => k.includes('0.1.4') || k.includes('latest')).sort(), ['/download/v0.1.4/telepathy-0.1.4.tgz', '/latest/download/telepathy-release.json']);
  });

  it('the release file, its manifest, and exactly what is signed', () => {
    const file = JSON.parse(source.files.get('/latest/download/telepathy-release.json'));
    assert.deepEqual(Object.keys(file), ['manifest', 'signature']);
    assert.equal(file.manifest, `{"name":"telepathy","version":"0.1.4","commit":"${COMMIT}","tarball":"telepathy-0.1.4.tgz","sha256":"${good.sha256}"}`);
    assert.equal(Buffer.from(file.signature, 'base64').length, 64);
    // One made by hand, letter for letter, is read by today's code.
    const key = newKey();
    const manifest = `{"name":"telepathy","version":"7.8.9","commit":"${'b'.repeat(40)}","tarball":"telepathy-7.8.9.tgz","sha256":"${'c'.repeat(64)}"}`;
    const signature = sign('sha256', Buffer.from('telepathy release v1\n' + manifest), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
    assert.deepEqual(readRelease(JSON.stringify({ manifest, signature }), [key.publicKey]), { version: '7.8.9', commit: 'b'.repeat(40), sha256: 'c'.repeat(64) });
    // Signed without those first words (something else the key ever signed): not a release.
    const other = sign('sha256', Buffer.from(manifest), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
    assert.throws(() => readRelease(JSON.stringify({ manifest, signature: other }), [key.publicKey]), { code: 'not-signed' });
    assert.throws(() => readRelease(JSON.stringify({ manifest, signature }), []), { code: 'not-signed' }, 'no key, no release');
    for (const [a, b, is] of [['0.1.10', '0.1.9', true], ['0.1.9', '0.1.10', false], ['1.0.0', '1.0.0', false], ['1.0.0-beta', '0.1.0', false]]) assert.equal(newer(a, b), is, `${a} over ${b}`);
  });

  it('a manifest that says a thing twice is refused, signed or not: it could show the maker one package and install another', () => {
    const [a, b] = ['a', 'b'].map(x => x.repeat(64));
    const twice = `{"name":"telepathy","version":"0.1.4","commit":"${COMMIT}","tarball":"telepathy-0.1.4.tgz","sha256":"${a}","sha256":"${b}"}`;
    const once = twice.replace(`,"sha256":"${b}"`, '');
    const text = m => JSON.stringify({ manifest: m, signature: signWith(source.key, m) });
    assert.equal(readRelease(text(once), [source.key.publicKey]).sha256, a);
    assert.throws(() => readRelease(text(twice), [source.key.publicKey]), { code: 'bad-release' });
  });

  it('what’s in the package', () => {
    const list = spawnSync('tar', ['-tzf', good.file], { encoding: 'utf8' }).stdout.split('\n');
    for (const f of ['package/package.json', 'package/npm-shrinkwrap.json', 'package/release-key.pem', 'package/src/cli.js', 'package/convex/schema.ts', 'package/plugin/.claude-plugin/plugin.json'])
      assert.ok(list.includes(f), `${f} isn’t in the package`);
    const of = f => JSON.parse(spawnSync('tar', ['-xzOf', good.file, f], { encoding: 'utf8' }).stdout);
    assert.deepEqual([of('package/package.json').name, of('package/package.json').version], ['@udayanwalvekar/telepathy', '0.1.4']);
    assert.match(of('package/package.json').engines.node, /^>=\d+(\.\d+)?(\.\d+)?$/, 'the only shape an old version understands');
    const locked = Object.entries(of('package/npm-shrinkwrap.json').packages).filter(([k]) => k);
    for (const [k, v] of locked) assert.ok(v.integrity, `${k} has no checksum`);
  });

  it('what a newer copy has to say when an old one tries it: the self-test, the helper’s ping and stop, the finish', async () => {
    const p = laptop('tess');
    const t = await p.installed(['update', '--self-test', '--json']);
    assert.equal(t.code, 0);
    assert.equal(t.stdout.trim(), '{"ok":true,"version":"0.1.3"}');
    const pid = await helper(p, {});
    const line = await ask(p.tp, { op: 'ping' });
    assert.deepEqual([line.type, line.pid, line.version, line.busy], ['pong', pid, '0.1.3', false]);
    assert.equal((await ask(p.tp, { op: 'apply-update' })).why, 'nothing-ready');
    await ask(p.tp, { op: 'stop' });
    await until(async () => !(await ping(p.tp)), 10_000, 'it to stop');
    const f = await p.installed(['update', '--finish', '--json']);
    assert.equal(f.code, 0);
    assert.equal(f.json.version, '0.1.3');
  });

  it('nothing here belongs to the person running these tests', () => {
    const real = path.join(os.homedir(), '.telepathy');
    for (const p of laptops) assert.ok(!p.tp.startsWith(real) && p.tp.startsWith(fs.realpathSync(os.tmpdir())));
    assert.ok(CLI.startsWith(ROOT) && typeof person === 'function');
  });
});
