// Telepathy updates itself, the way Claude Code does.
//
//   check     about once a day the laptop's helper starts `telepathy update --background`: it reads the newest release
//             and checks the maker's signature (src/releases.js). Not newer, not signed, or not the package that was
//             signed: nothing changes.
//   stage     the new copy is built whole in ~/.telepathy/app.next, beside the one that runs, and has to start there
//             (tryStart) before it's marked ready.
//   swap      the helper puts a ready copy in place, in one step, only while nothing runs: no answer in any Telepathy
//             program on this laptop, no command of a chat's. The copy it replaces stays in ~/.telepathy/app.previous.
//   confirm   a helper has to start from the new copy and stay up. If it can't, the old copy goes back and that version
//             isn't tried again by itself.
//   finish    the new copy then brings along what goes with it: the Claude Code add-on, the Codex skills, and on the
//             owner's laptop the team's board (its functions are part of Telepathy).
//
// One update.lock for all of it, shared with setup and join. An update never touches this laptop's key, its locks, its
// messages, the `telepathy` launcher or the Node it runs on: a release that needs a newer Node is refused. Only a copy
// that came from the official package or repo updates itself; a copy installed from a folder is somebody's own code.
//
// Old code runs updates: the version a laptop is on checks, builds and starts the next one. So what this file asks of a
// newer copy (the release's shape, `update --self-test`, `daemon` answering a ping, `update --finish`) can never
// change shape. test/update.test.js holds it still.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { homeDir } from './client.js';
import { localTime } from '../plugin/hooks/core.js';
import { holderAlive, isRunning, ownsLockFile, takeLockFile } from './proc.js';
import { ask, ensureDaemon, helperEnv, logPath, ping } from './relay.js';
import { NotTaken, downloadRelease, newer, newestRelease, releaseKeys } from './releases.js';
import { loadState, showOlder } from './setup/common.js';
import { APP_ROOT } from './setup/convex.js';
import { PKG, installCommand, installedRoot, isOfficial, npmCommand, npmInstallArgs, npxLine, readMarker, refreshClaudeAddon, refreshCodexSkills, sourceSpec, writeMarker } from './setup/install.js';

const VERSION = PKG.version;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const cliOf = root => path.join(root, 'src', 'cli.js');
const nextDir = home => path.join(home, 'app.next');
const previousDir = home => path.join(home, 'app.previous');
const appDir = home => path.join(home, 'app');
const offFile = home => path.join(home, 'updates-off');
const lockFile = home => path.join(home, 'update.lock');
const readJson = f => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};

// ---------- What this laptop knows about updates (~/.telepathy/update.json) ----------
//   nextCheckAt   when the next daily check is due
//   checkedAt     the last time the newest release was read
//   problem       why the last check changed nothing, in plain words
//   bad           versions that didn't start here: { version: why }
//   applied       the last update: { from, to, at, up, starts, confirmed, finished, told }. Written before the new copy is
//                 put in place, so whatever stops an update halfway, the next program to look knows to settle it. up: its
//                 helper came up. starts: how often it started and didn't end as it should. confirmed: it has run a while
//   asked         a version the person asked for with `telepathy update` while something was running
//   boardRetryAt, boardProblem   the owner's board, when moving it failed

const stateFile = home => path.join(home, 'update.json');
export const readState = home => readJson(stateFile(home)) ?? {};
export function patchState(home, change) {
  const next = { ...readState(home), ...change };
  for (const k of Object.keys(next)) if (next[k] === null || next[k] === undefined) delete next[k];
  const tmp = `${stateFile(home)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, stateFile(home));
  return next;
}
const patchApplied = (home, change) => {
  const { applied } = readState(home);
  if (applied) patchState(home, { applied: { ...applied, ...change } });
};

export const updatesOff = home => fs.existsSync(offFile(home));
export const installedVersion = home => readJson(path.join(installedRoot(home), 'package.json'))?.version ?? null;

/** Whether this copy may update itself: null when it may, else why not, in plain words. */
export function cantUpdate(home, root = APP_ROOT) {
  const real = p => {
    try {
      return fs.realpathSync(p);
    } catch {
      return null;
    }
  };
  if (!real(installedRoot(home)) || real(root) !== real(installedRoot(home)))
    return { code: 'not-installed', message: 'This is a copy of Telepathy’s code, not the one installed on this laptop.' };
  if (!isOfficial(readMarker(home)?.spec))
    return { code: 'own-copy', message: 'This Telepathy was installed from a folder, not from an official release, so it doesn’t update itself.' };
  if (!releaseKeys(root).length)
    return { code: 'no-key', message: 'This copy of Telepathy doesn’t carry the maker’s release key, so it can’t check a new version.' };
  return null;
}

// ---------- One at a time ----------

/** Runs `fn` holding the update lock; waits up to waitMs for another holder. Resolves { busy: true } if it never came. */
export async function withUpdateLock(home, fn, { waitMs = 0 } = {}) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const end = Date.now() + waitMs;
  let lock;
  while (!(lock = await takeLockFile(lockFile(home)))) {
    if (Date.now() >= end) return { busy: true };
    await sleep(250);
  }
  try {
    return await fn();
  } finally {
    letGo(home, lock);
  }
}
/** Setup and join install and deploy under the same lock, waiting for an update that's under way. */
export async function alone(home, fn) {
  const r = await withUpdateLock(home, fn, { waitMs: 10 * 60_000 });
  if (r?.busy === true) throw new Error('A Telepathy update is still running on this laptop. Run the same line again in a minute.');
  return r;
}
const letGo = (home, lock) => {
  if (ownsLockFile(lockFile(home), lock)) fs.rmSync(lockFile(home), { force: true });
};

/** Whether any Telepathy program on this laptop is writing an answer right now (its record says so, and it's alive). */
export function answering(home) {
  const dir = path.join(home, 'answers');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter(n => n.endsWith('.json'));
  } catch {}
  return names.some(n => {
    const r = readJson(path.join(dir, n));
    // An answer is given up after a few minutes: an older "running" was left by a program that died.
    return r?.status === 'running' && Date.now() - (r.at ?? 0) < 15 * 60_000 && isRunning(r.pid);
  });
}

// ---------- The Node it runs on ----------

/** The Node the `telepathy` command runs on (its launcher names it), which an update never changes. */
export function nodeOf(home) {
  try {
    const n = /^N='((?:[^']|'\\'')*)'$/m.exec(fs.readFileSync(path.join(home, 'bin', 'telepathy'), 'utf8'))?.[1].replace(/'\\''/g, "'");
    if (n) {
      fs.accessSync(n, fs.constants.X_OK);
      return n;
    }
  } catch {}
  return process.execPath;
}

/** What moves a laptop to a newer Node: only setup or join, run with it, says which Node Telepathy uses. */
function newNode(home, want) {
  const { spec } = readMarker(home) ?? {};
  const owner = !!loadState(home, 'setup.json').done?.at;
  return `Install Node ${want} or newer, then run your ${owner ? 'setup' : 'join'} line again${isOfficial(spec) ? `, for the version you have: ${npxLine(spec, owner ? 'setup' : 'join')}` : ''}`;
}

/** Join run again with a newer Node than the `telepathy` command uses: the command uses that one from now on, as after
 * setup. (An update never does this.) */
export function keepNode(home) {
  const now = nodeOf(home);
  if (now === process.execPath) return;
  const has = spawnSync(now, ['--version'], { encoding: 'utf8', timeout: 10_000 }).stdout?.trim();
  if (!nodeEnough(has || 'v0', `>=${process.versions.node}`)) installCommand(home, installedRoot(home));
}

/** Whether a Node version is enough for a package's "engines" (">=22.13": the only shape Telepathy uses). */
export function nodeEnough(have, engines) {
  const want = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(String(engines ?? '').trim());
  if (!want) return !engines;
  const h = String(have).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const w = Number(want[i + 1] ?? 0);
    if (h[i] !== w) return h[i] > w;
  }
  return true;
}

function run(cmd, args, { env = process.env, cwd, timeout = 60_000 } = {}) {
  return new Promise(resolve => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', b => (stdout += b));
    child.stderr.on('data', b => (stderr += b));
    const t = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('error', e => (clearTimeout(t), resolve({ code: 1, stdout, stderr: String(e) })));
    child.on('close', code => (clearTimeout(t), resolve({ code, stdout, stderr })));
  });
}
const lastJson = text => {
  try {
    return JSON.parse(text.trim().split('\n').filter(l => l.startsWith('{')).at(-1));
  } catch {
    return null;
  }
};

// ---------- Building the new copy beside the old one ----------

/**
 * Starts a copy for real, in an empty throwaway folder of its own (never this laptop's): every part of it has to load,
 * and its helper has to come up and answer. Throws NotTaken when it doesn't.
 */
export async function tryStart(root, version, { node = process.execPath, timeoutMs = 30_000 } = {}) {
  const no = why => new NotTaken('wont-start', `Telepathy ${version} doesn’t start on this laptop (${why}), so it wasn’t installed.`);
  // The system's temp folder, and a short name: a socket's path has to fit in about 100 characters.
  const box = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tpu-'));
  const env = { ...helperEnv(process.env), TELEPATHY_HOME: box };
  let helper;
  try {
    const t = await run(node, ['--no-warnings', cliOf(root), 'update', '--self-test', '--json'], { env, cwd: box, timeout: timeoutMs });
    const said = lastJson(t.stdout);
    if (t.code !== 0 || said?.ok !== true) throw no((said?.message ?? t.stderr.trim().split('\n').at(-1) ?? '').slice(0, 200) || 'it stopped at once');
    if (said.version !== version) throw no(`it says it’s ${String(said.version).slice(0, 20)}`);
    helper = spawn(node, ['--no-warnings', cliOf(root), 'daemon'], { env, cwd: box, stdio: 'ignore' });
    helper.on('error', () => {});
    const end = Date.now() + timeoutMs;
    let up = null;
    while (!up && helper.exitCode === null && helper.signalCode === null && Date.now() < end) {
      up = await ping(box, 1000);
      if (!up) await sleep(60);
    }
    if (up?.version !== version) throw no('its helper didn’t come up');
    await ask(box, { op: 'stop' });
    for (let i = 0; i < 100 && helper.exitCode === null; i++) await sleep(50);
  } finally {
    if (helper && helper.exitCode === null && helper.signalCode === null) helper.kill('SIGKILL');
    fs.rmSync(box, { recursive: true, force: true });
  }
}

/** An empty app.next with the package's place in it. */
function freshNext(home) {
  const dir = nextDir(home);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'telepathy-app', private: true }, null, 2));
  return dir;
}

/** The last steps for a copy built in app.next: it starts, then it's marked ready (and only then can it be used). */
async function makeReady(home, { spec, version, node }) {
  const root = installedRoot(home, nextDir(home));
  const pkg = readJson(path.join(root, 'package.json'));
  if (pkg?.name !== PKG.name || pkg.version !== version)
    throw new NotTaken('wrong-package', `The package of ${version} says it’s something else, so it wasn’t installed.`);
  const have = (await run(node, ['--version'])).stdout.trim();
  if (!nodeEnough(have, pkg.engines?.node))
    throw new NotTaken('node', `Telepathy ${version} needs Node ${pkg.engines.node.replace(/^>=\s*/, '')} or newer, and this laptop’s Telepathy runs on ${have.replace(/^v/, '')}. ${newNode(home, pkg.engines.node.replace(/^>=\s*/, ''))}`);
  await tryStart(root, version, { node });
  fs.rmSync(previousDir(home), { recursive: true, force: true }); // the copy before the one that runs now
  writeMarker(home, { spec, version, at: Date.now(), ready: true }, nextDir(home));
  return { version };
}

const quiet = { npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' };

/** Builds a signed release in app.next: the package that was signed, and exactly the dependencies it names (npm checks
 * each one's checksum; none of their install scripts run). */
async function stageRelease(home, release, { node }) {
  const dir = freshNext(home);
  try {
    const tgz = path.join(dir, 'package.tgz');
    await downloadRelease(release, tgz);
    const root = installedRoot(home, dir);
    fs.mkdirSync(root, { recursive: true });
    const x = await run('tar', ['-xzf', tgz, '-C', root, '--strip-components=1', '--no-same-owner'], { cwd: dir });
    if (x.code !== 0 || !fs.existsSync(path.join(root, 'npm-shrinkwrap.json')))
      throw new NotTaken('wrong-package', `The package of ${release.version} couldn’t be opened, so it wasn’t installed.`);
    fs.rmSync(tgz);
    const npm = npmCommand(node);
    const i = await run(npm.cmd, [...npm.args, 'ci', '--prefix', root, '--omit=dev', '--ignore-scripts', '--loglevel=error'], { cwd: root, env: { ...process.env, ...quiet }, timeout: 10 * 60_000 });
    if (i.code !== 0) throw new NotTaken('dependencies', `What Telepathy ${release.version} depends on couldn’t be installed, so nothing changed. (${i.stderr.trim().split('\n')[0].slice(0, 200)})`);
    return await makeReady(home, { spec: `github:udayanwalvekar/telepathy#${release.commit}`, version: release.version, node });
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

/** Builds the copy that's running (an `npx` one) in app.next: how a laptop from before self-updates gets its first. */
async function stageThisCopy(home, spec, { node }) {
  const dir = freshNext(home);
  try {
    const npm = npmCommand(node);
    const i = await run(npm.cmd, [...npm.args, ...npmInstallArgs(home, spec, dir)], { cwd: dir, env: { ...process.env, ...quiet }, timeout: 10 * 60_000 });
    if (i.code !== 0) throw new NotTaken('install', `Installing Telepathy ${VERSION} failed, so nothing changed. (${i.stderr.trim().split('\n')[0].slice(0, 200)})`);
    return await makeReady(home, { spec, version: VERSION, node });
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

// ---------- Putting it in place, and back ----------

const readyVersion = home => {
  const m = readMarker(home, nextDir(home));
  return m?.ready ? m.version : null;
};

/**
 * Puts the ready copy in place: two renames with nothing between them, so nothing on this laptop can start an answer
 * halfway. Refused while anything runs. The caller holds the update lock, and says what it's doing itself (`busy`).
 */
export function swap(home, { busy = () => false } = {}) {
  const to = readyVersion(home);
  if (!to) return { ok: false, why: 'nothing-ready' };
  const from = installedVersion(home);
  if (!newer(to, from)) {
    fs.rmSync(nextDir(home), { recursive: true, force: true }); // setup put a newer one in since
    return { ok: false, why: 'not-newer' };
  }
  fs.rmSync(previousDir(home), { recursive: true, force: true }); // (gone already: makeReady clears it)
  if (busy() || answering(home)) return { ok: false, why: 'busy' };
  let before = null;
  try {
    if (fs.existsSync(stateFile(home))) before = fs.readFileSync(stateFile(home));
    patchState(home, { applied: { from, to, at: Date.now() }, problem: null, asked: null });
    fs.renameSync(appDir(home), previousDir(home));
    fs.renameSync(nextDir(home), appDir(home));
  } catch (e) {
    // Back to how it was: a full disk or a folder that can't be moved changes nothing.
    if (!fs.existsSync(appDir(home)) && fs.existsSync(previousDir(home))) fs.renameSync(previousDir(home), appDir(home));
    try {
      if (before) fs.writeFileSync(stateFile(home), before);
      else fs.rmSync(stateFile(home), { force: true });
    } catch {} // (an `applied` that never happened is cleared by whoever looks next)
    return { ok: false, why: 'failed', message: `Telepathy ${to} couldn’t be put in place (${e.code ?? e.message}), so nothing changed.` };
  }
  return { ok: true, from, to };
}

/** Puts the copy from before the update back, and remembers not to take that version by itself again. `stopped`: it
 * started, and kept ending badly. */
function rollBack(home, { from, to }, { stopped = false } = {}) {
  const what = stopped ? 'keeps stopping' : 'doesn’t start';
  if (installedVersion(home) !== to) return `Telepathy ${from} is back already.`;
  if (!fs.existsSync(cliOf(installedRoot(home, previousDir(home))))) {
    const gone = `Telepathy ${to} ${what} on this laptop, and the copy before it is gone. Run your setup or join line again.`;
    patchState(home, { applied: null, problem: gone });
    return gone;
  }
  const why = `Telepathy ${to} ${stopped ? 'kept stopping' : 'didn’t start'} on this laptop, so ${from} was put back.`;
  const bad = path.join(home, 'app.bad');
  fs.rmSync(bad, { recursive: true, force: true });
  fs.renameSync(appDir(home), bad);
  fs.renameSync(previousDir(home), appDir(home));
  fs.rmSync(bad, { recursive: true, force: true });
  showOlder(home);
  patchState(home, { applied: null, problem: why, bad: { ...readState(home).bad, [to]: why } });
  return why;
}
/** The same, with a helper: one from the new copy that never answered still holds the helper's lock, so it goes first. */
async function putBack(home, applied, { log = () => {}, stopped } = {}) {
  log(rollBack(home, applied, { stopped }));
  const held = readJson(path.join(home, 'daemon.lock'));
  if (held && holderAlive(held) && !(await ping(home)))
    try {
      process.kill(held.pid, 'SIGKILL');
    } catch {}
  await ensureDaemon({ home, cli: cliOf(installedRoot(home)), node: nodeOf(home) });
}

/**
 * After a swap: a helper has to start from the new copy, in this laptop's own folder, and stay up for a moment.
 * If it can't, the old copy goes back and its helper is started again. Resolves whether the new copy is up. It's
 * confirmed only later, by a helper or listener that has run from it for a while (Updates.step); until then its starts
 * are counted (thirdStart).
 */
async function confirm(home, { from, to }, { settleMs = Number(process.env.TELEPATHY_UPDATE_SETTLE_MS) || 3000, log = () => {} } = {}) {
  const node = nodeOf(home);
  const cli = cliOf(installedRoot(home));
  const end = Date.now() + 90_000;
  let falls = 0;
  let stands = false;
  while (falls < 3 && Date.now() < end) {
    const p = await ping(home);
    if (p && p.version !== to) {
      await sleep(300); // the old helper, still on its way out
      continue;
    }
    if (!p) {
      const r = await ensureDaemon({ home, cli, node });
      if (!r.ok) {
        falls += 2; // it had 15 seconds: once more (a busy laptop), then it's the copy
        continue;
      }
    }
    await sleep(settleMs);
    if ((await ping(home))?.version === to) {
      stands = true;
      break;
    }
    falls++;
  }
  if (stands) {
    patchApplied(home, { up: true });
    log(`updated ${from} -> ${to}`);
    return true;
  }
  await putBack(home, { from, to }, { log });
  return false;
}

/**
 * The same from a program that isn't the helper: with a helper running, that one has to come back on the new copy. With
 * none, the new copy has to start where it now is; it's confirmed by the first helper or listener that runs from it.
 */
async function confirmHere(home, r, { log = () => {} } = {}) {
  if (await ping(home)) return confirm(home, r, { log });
  try {
    await tryStart(installedRoot(home), r.to, { node: nodeOf(home) });
  } catch {
    log(rollBack(home, r));
    return false;
  }
  log(`updated ${r.from} -> ${r.to}`);
  return true;
}

// ---------- An update that was stopped halfway ----------

/** The last update, when it's in place and not confirmed yet; one that never got into place is forgotten. */
function unsettled(home) {
  const { applied } = readState(home);
  if (!applied || applied.confirmed) return null;
  if (installedVersion(home) === applied.to) return applied;
  patchState(home, { applied: null });
  return null;
}

/** Before another update starts: the last one has to stand or be put back. The caller holds the update lock. */
async function settle(home, { log } = {}) {
  const applied = unsettled(home);
  if (applied) await confirm(home, applied, { log });
}

/**
 * `telepathy daemon --ensure` found that no helper starts. If that's a new version nothing has run from yet (the program
 * that was checking it was killed, or the power went), the copy before it comes back. Resolves whether to try again.
 */
export async function recover(home) {
  if (!unsettled(home)) return false;
  const r = await withUpdateLock(
    home,
    async () => {
      const applied = unsettled(home);
      if (applied && !(await ensureDaemon({ home, timeoutMs: 30_000 })).ok) await putBack(home, applied);
      return { again: true };
    },
    { waitMs: 5000 },
  );
  return r.again === true;
}

// ---------- A new version that starts, and then keeps ending ----------

const STARTS = 3;

/**
 * Asked by a program that stays (the helper, a listener) before it does anything: is this the third start of a version
 * that isn't confirmed yet, after two that ended badly? Then the copy before it comes back, and this resolves true: this
 * program is the old version's to replace. (While an update is being put in place, that update is the judge.)
 */
export async function thirdStart(home, { helper = true, log } = {}) {
  const worn = () => {
    const applied = unsettled(home);
    return applied?.to === VERSION && (applied.starts ?? 0) >= STARTS - 1 ? applied : null;
  };
  if (!worn()) return false;
  const r = await withUpdateLock(home, async () => {
    const applied = worn();
    if (applied && helper) await putBack(home, applied, { log, stopped: true });
    else if (applied) log?.(rollBack(home, applied, { stopped: true }));
    return { back: installedVersion(home) !== VERSION };
  });
  return r.back === true;
}

/** Counts this start, if this version isn't confirmed yet. Returns what to call when the program ends as it should:
 * that start doesn't count against the version. */
export function countStart(home) {
  const mine = () => {
    const applied = unsettled(home);
    return applied?.to === VERSION ? applied : null;
  };
  const applied = mine();
  if (applied) patchApplied(home, { starts: (applied.starts ?? 0) + 1 });
  let over = !applied;
  return () => {
    if (over) return;
    over = true;
    const { starts } = mine() ?? {};
    if (starts) patchApplied(home, { starts: starts - 1 });
  };
}

// ---------- What goes with a new version ----------

/** The owner's laptop, with a board set up by an older version than this one. */
export function boardBehind(home) {
  const st = loadState(home, 'setup.json');
  const url = st.convex?.url;
  if (!url || !st.done?.deployedVersion || st.done.deployedTo !== url || !newer(VERSION, st.done.deployedVersion)) return false;
  if (st.convex.expiresAt && st.convex.expiresAt < Date.now()) return false; // a temporary board that has stopped
  return ['deploy-key', 'admin-key'].some(k => fs.existsSync(path.join(home, 'owner', k)));
}

/** Run by the new copy after an update: the add-on and the skills that came with it, then the owner's board. */
export async function finishUpdate(home, { log = () => {} } = {}) {
  const out = { version: VERSION };
  const { applied } = readState(home);
  if (applied?.to === VERSION && !applied.finished) {
    // Only what's there is refreshed: an add-on or a skill the person removed stays removed.
    const bring = what => {
      try {
        return what(APP_ROOT, { home });
      } catch (e) {
        return { why: e.message };
      }
    };
    out.addon = bring(refreshClaudeAddon);
    out.codex = bring(refreshCodexSkills);
    const why = [out.addon.why, out.codex.why].filter(Boolean);
    for (const w of why) log(w);
    // One that didn't work is tried again an hour later, three times in all.
    const tries = (applied.tries ?? 0) + 1;
    patchApplied(home, why.length && tries < 3 ? { tries, retryAt: Date.now() + HOUR } : { finished: true, tries: undefined, retryAt: undefined });
  }
  if (boardBehind(home)) {
    try {
      const { deploySaved } = await import('./setup/board.js');
      await deploySaved(home, { version: VERSION, spec: sourceSpec() });
      patchState(home, { boardRetryAt: null, boardProblem: null, boardTries: null });
      out.board = 'updated';
      log(`the team's board is on ${VERSION}`);
    } catch (e) {
      const tries = (readState(home).boardTries ?? 0) + 1;
      patchState(home, { boardTries: tries, boardRetryAt: Date.now() + Math.min(DAY, HOUR * 2 ** (tries - 1)), boardProblem: e.message });
      out.board = 'failed';
      out.board_why = e.message;
      log(`the team's board wasn't updated: ${e.message} ${e.detail ?? ''}`);
    }
  }
  return out;
}

// ---------- The check itself ----------

/** Reads the newest release and builds it in app.next. Resolves what's true now; throws NotTaken when it's refused. */
async function checkAndStage(home, { again = false } = {}) {
  const have = installedVersion(home);
  const release = await newestRelease(releaseKeys(installedRoot(home)));
  patchState(home, { checkedAt: Date.now(), nextCheckAt: nextDay(), problem: null });
  if (!newer(release.version, have)) return { status: 'up-to-date', version: have, newest: release.version };
  const bad = readState(home).bad?.[release.version];
  if (bad && !again) return { status: 'refused', version: have, newest: release.version, message: bad };
  if (readyVersion(home) !== release.version) await stageRelease(home, release, { node: nodeOf(home) });
  return { status: 'ready', version: have, newest: release.version };
}
const nextDay = () => Date.now() + 22 * HOUR + Math.random() * 4 * HOUR; // not every laptop at the same minute

/** `telepathy update --background`, started by the helper. Says nothing; what it finds goes in update.json and the log. */
async function background(home, log) {
  if (updatesOff(home) || cantUpdate(home)) return;
  await withUpdateLock(home, async () => {
    if (!checkDue(home) || unsettled(home)) return;
    // Whatever happens from here on, the next try isn't in the next minute.
    patchState(home, { nextCheckAt: Date.now() + HOUR });
    try {
      const r = await checkAndStage(home);
      if (r.status === 'ready') log(`${r.newest} is ready; it takes effect when nothing is running`);
    } catch (e) {
      const offline = e.code === 'unreachable';
      patchState(home, { nextCheckAt: offline ? Date.now() + HOUR : nextDay(), problem: e.message });
      log(`not updated: ${e.message}`);
    }
  });
}
function checkDue(home) {
  const at = readState(home).nextCheckAt;
  return !at || Date.now() >= at || at > Date.now() + 2 * DAY; // a clock that was wrong can't put it off for long
}

// ---------- In the helper ----------

/**
 * The helper's side: every tick, one small look at what's next. A ready copy is put in place the moment nothing runs
 * (then `onApplied`: the helper makes way and confirms it); what follows an update, and the daily check, run in a
 * program of their own, so nothing waits on them.
 */
export class Updates {
  constructor({ home = homeDir(), afterMs = Number(process.env.TELEPATHY_UPDATE_AFTER_MS) || 60_000, log = () => {} } = {}) {
    Object.assign(this, { home, log, afterMs, may: !cantUpdate(home), from: Date.now() + afterMs, onApplied: () => {} });
  }

  tick(busy) {
    if (!this.may || this.stepping || this.lock || busy() || Date.now() < this.from) return;
    this.stepping = this.step(busy)
      .catch(e => this.log(`update: ${e.message}`))
      .finally(() => (this.stepping = null));
  }

  async step(busy) {
    const { home } = this;
    if (unsettled(home)?.to === VERSION) {
      // This program runs from it, and has for a while: it stands.
      const lock = await takeLockFile(lockFile(home));
      if (!lock) return;
      try {
        patchApplied(home, { confirmed: true, starts: undefined, up: undefined });
      } finally {
        letGo(home, lock);
      }
      return;
    }
    const ready = readyVersion(home);
    // Turned off after it was built: it stays where it is, unless the person asked for it themselves.
    if (ready && (!updatesOff(home) || readState(home).asked === ready)) {
      const lock = await takeLockFile(lockFile(home));
      if (!lock) return;
      const r = swap(home, { busy });
      if (!r.ok) {
        letGo(home, lock);
        if (r.why === 'failed') {
          this.log(`update: ${r.message}`);
          this.from = Date.now() + Math.min(this.afterMs * 10, HOUR);
        }
        return;
      }
      this.lock = lock; // held until the new copy is confirmed
      return this.onApplied(r);
    }
    const st = readState(home);
    const boardDue = boardBehind(home) && Date.now() >= (st.boardRetryAt ?? 0);
    const finishDue = st.applied?.to === VERSION && !st.applied.finished && Date.now() >= (st.applied.retryAt ?? 0);
    if (finishDue || boardDue) await this.start('--finish');
    else if (!updatesOff(home) && checkDue(home)) await this.start('--background');
    else return;
    this.from = Date.now() + this.afterMs; // whatever came of it, never one right after another
  }

  /** Runs the updater and waits for it to end; a helper that stops first leaves it running. */
  start(what) {
    return new Promise(resolve => {
      const fd = fs.openSync(logPath(this.home), 'a', 0o600);
      const child = spawn(process.execPath, ['--no-warnings', cliOf(APP_ROOT), 'update', what], {
        detached: true,
        stdio: ['ignore', fd, fd],
        cwd: this.home,
        env: { ...helperEnv(process.env), TELEPATHY_HOME: this.home },
      });
      fs.closeSync(fd);
      child.unref();
      child.on('error', resolve);
      child.on('exit', resolve);
    });
  }

  /** `telepathy update` asks the helper to put the ready copy in place now (it holds the lock itself). */
  applyNow(busy) {
    if (!this.may) return { ok: false, why: 'cant' };
    return swap(this.home, { busy });
  }

  /** Once the helper has made way: the new copy has to start, or the old one comes back. */
  async confirm(r, { ownHelper = true } = {}) {
    try {
      await (ownHelper ? confirm : confirmHere)(this.home, r, { log: this.log });
    } catch (e) {
      this.log(`update: ${e.message}`);
    } finally {
      if (this.lock) letGo(this.home, this.lock);
      this.lock = null;
    }
  }

  /** The helper runs now: its start is counted. ended(): it's stopping because it was asked to, or has nothing to do. */
  started() {
    this.ended = this.may ? countStart(this.home) : () => {};
  }
  ended() {}

  /** The version to tell a chat about, once: the first chat after an update that knows how to show it. */
  toTell() {
    return this.may ? tellOnce(this.home) : null;
  }
}

/** The version this laptop was updated to, once it's confirmed and if nobody has been told yet; asking marks it told. */
export function tellOnce(home) {
  const { applied } = readState(home);
  if (!applied?.confirmed || applied.told || applied.to !== VERSION) return null;
  patchApplied(home, { told: true });
  return applied.to;
}

// ---------- `telepathy listen`, on a laptop with no chat open ----------

const NEW_VERSION = 75; // how a listener started by runNewest says "start me again, I'm an old version now"

/**
 * Keeps a listener up to date: it does what the helper does (a listener has no helper: the two would share the laptop's
 * line, and a note one of them takes the other never prints). When another version is in place, whoever put it there,
 * and nothing of the listener's runs, `onNewVersion` is called, once: it lets go of the board, and runNewest() carries on.
 */
export function watchVersion(home, { busy, onNewVersion, log, everyMs = 2000 }) {
  if (cantUpdate(home)) return;
  const updates = new Updates({ home, log });
  updates.started();
  // Stopped by the person: that ending isn't the version's.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'])
    process.once(sig, () => {
      updates.ended();
      process.kill(process.pid, sig);
    });
  updates.onApplied = async r => {
    await updates.confirm(r, { ownHelper: false });
  };
  const look = setInterval(() => {
    if (updates.lock || busy()) return; // (the lock: an update of its own, not confirmed yet)
    const there = installedVersion(home);
    if (there && there !== VERSION) {
      clearInterval(look);
      return void onNewVersion();
    }
    updates.tick(busy);
  }, everyMs);
}

/** Carries on as the installed version of the same command, in this terminal: this process only waits for it. */
export async function runNewest(home, argv) {
  if (process.env.TELEPATHY_LISTENER === 'again') process.exit(NEW_VERSION);
  for (;;) {
    const child = spawn(nodeOf(home), ['--no-warnings', cliOf(installedRoot(home)), ...argv], { stdio: 'inherit', env: { ...process.env, TELEPATHY_LISTENER: 'again' } });
    const pass = sig => child.kill(sig);
    for (const sig of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(sig, pass);
    const code = await new Promise(r => (child.on('exit', c => r(c ?? 1)), child.on('error', () => r(1))));
    for (const sig of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.off(sig, pass);
    if (code !== NEW_VERSION) process.exit(code);
  }
}

// ---------- telepathy update | updates ----------

/** Puts the ready copy in place from a command: by the running helper when there is one that can, else right here. */
async function applyFromCommand(home) {
  const rolledBack = () => ({ ok: false, why: 'rolled-back', message: readState(home).problem });
  if (!(await ping(home))) {
    const r = swap(home);
    return !r.ok || (await confirmHere(home, r)) ? r : rolledBack();
  }
  const a = await ask(home, { op: 'apply-update' }, 20_000);
  if (a?.ok) {
    // The helper makes way and confirms it. (Its answer came before that: what happened is in update.json.)
    for (const end = Date.now() + 120_000; Date.now() < end; await sleep(200)) {
      const st = readState(home);
      if (st.applied?.up || st.applied?.confirmed) return a;
      if (st.bad?.[a.to] && !st.applied) return { ok: false, why: 'rolled-back', message: st.bad[a.to] };
    }
    return { ok: false, why: 'unsure', message: `Telepathy ${a.to} is in place, but its helper hasn’t come up yet (see ${logPath(home)}).` };
  }
  if (a?.why && a.why !== 'cant') return a;
  // A helper from before self-updates: it stops by itself when the files change, once nothing of its own runs.
  if ((await ping(home))?.busy) return { ok: false, why: 'busy' };
  const r = swap(home);
  if (!r.ok) return r;
  return (await confirm(home, r)) ? r : rolledBack();
}

/**
 * `telepathy update`: the same update, now. Resolves { status, version, message, ... }:
 *   up-to-date | updated | waiting (built, and an answer is running) | refused (nothing changed, with why)
 */
export async function updateNow(home, { source } = {}) {
  const have = installedVersion(home);
  if (!have) return { status: 'refused', code: 'not-set-up', message: 'Telepathy isn’t set up on this laptop yet. Set up a team, or join one with an invite line.' };
  const r = await withUpdateLock(
    home,
    async () => {
      await settle(home);
      const cant = cantUpdate(home);
      if (cant?.code === 'not-installed') {
        // Run with npx, on a laptop whose installed copy may be too old to update itself.
        const spec = source ?? sourceSpec();
        if (!source && !isOfficial(spec)) return { status: 'refused', code: cant.code, version: have, message: `${cant.message} The telepathy command updates the installed one.` };
        if (!newer(VERSION, have)) return { status: 'up-to-date', version: have };
        await stageThisCopy(home, spec, { node: nodeOf(home) });
      } else if (cant) return { status: 'refused', code: cant.code, version: have, message: cant.message };
      else {
        const c = await checkAndStage(home, { again: true });
        if (c.status !== 'ready') return c;
      }
      const to = readyVersion(home);
      patchState(home, { asked: to });
      const a = await applyFromCommand(home);
      if (a.ok) return { status: 'updated', from: a.from, version: a.to };
      if (a.why === 'busy') return { status: 'waiting', version: have, newest: to };
      return { status: 'refused', code: a.why, version: installedVersion(home), message: a.message ?? 'Nothing changed.' };
    },
    { waitMs: 5000 },
  ).catch(e => {
    if (!(e instanceof NotTaken)) throw e;
    patchState(home, { problem: e.message });
    return { status: 'refused', code: e.code, version: installedVersion(home), message: e.message };
  });
  if (r.busy) return { status: 'refused', code: 'running', version: have, message: 'Another update or setup is running; try again in a minute.' };
  // What goes with it is the new copy's to bring along; and a board still behind gets another try now.
  if (r.status === 'updated' || (r.status === 'up-to-date' && boardBehind(home))) {
    const f = await run(nodeOf(home), ['--no-warnings', cliOf(installedRoot(home)), 'update', '--finish', '--json'], { env: { ...process.env, TELEPATHY_HOME: home }, timeout: 10 * 60_000 });
    const done = lastJson(f.stdout);
    if (done?.board) Object.assign(r, { board: done.board, ...(done.board_why ? { board_why: done.board_why } : {}) });
    patchApplied(home, { told: true });
  }
  return r;
}

/** What `telepathy update` says. */
export function updateWords(r) {
  const board =
    r.board === 'updated'
      ? '\nYour team’s board is updated too.'
      : r.board === 'failed'
        ? `\nYour team’s board isn’t updated yet: ${r.board_why} It’s tried again by itself.`
        : '';
  if (r.status === 'updated') return `Telepathy updated to ${r.version}.${board}`;
  if (r.status === 'up-to-date') return `Telepathy ${r.version} is the newest.${board}`;
  if (r.status === 'waiting') return `Telepathy ${r.newest} is ready. Something is running right now, so it takes effect when that’s done.`;
  const said = /[.!?)]$/.test(r.message) ? r.message : `${r.message}.`;
  return `${said}${r.version && !said.includes(r.version) ? ` You’re still on ${r.version}.` : ''}`;
}

/** `telepathy updates [on|off]`: the switch, and where things stand. */
export function updatesSwitch(home, word) {
  if (word === 'off') {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.writeFileSync(offFile(home), '', { mode: 0o600 });
    if (readState(home).asked) patchState(home, { asked: null });
  } else if (word === 'on') {
    fs.rmSync(offFile(home), { force: true });
  } else if (word) return null;
  const st = readState(home);
  const cant = cantUpdate(home);
  const ready = readyVersion(home);
  const out = {
    updates: cant ? 'cant' : updatesOff(home) ? 'off' : 'on',
    version: installedVersion(home) ?? VERSION,
    ...(cant ? { why: cant.message } : {}),
    ...(st.checkedAt ? { checked_at: st.checkedAt } : {}),
    ...(ready ? { ready } : {}),
    ...(st.problem ? { problem: st.problem } : {}),
    ...(st.boardProblem ? { board_problem: st.boardProblem } : {}),
  };
  const words = [
    cant
      ? cant.message
      : updatesOff(home)
        ? 'Telepathy doesn’t update itself on this laptop. Turn it back on: telepathy updates on. Update once: telepathy update'
        : 'Telepathy updates itself, about once a day, when nothing is running.',
    `You’re on ${out.version}.${st.checkedAt ? ` Last checked ${localTime(st.checkedAt)}.` : ''}`,
    ...(ready && (!updatesOff(home) || st.asked === ready) ? [`${ready} is ready and takes effect when nothing is running.`] : []),
    ...(st.problem ? [`Last time: ${st.problem}`] : []),
    ...(st.boardProblem ? [`Your team’s board isn’t updated yet: ${st.boardProblem}`] : []),
  ].join('\n');
  return { out, words };
}

/** Loads every part of this copy, as an older version asks before it trusts it. Throws if one doesn't load. */
export async function selfTest() {
  for (const dir of [path.join(APP_ROOT, 'src'), path.join(APP_ROOT, 'src', 'setup')])
    for (const n of fs.readdirSync(dir)) if (n.endsWith('.js') && n !== 'cli.js') await import(path.join(dir, n));
  // A copy without a release key could never update again: it isn't one to move to.
  if (!releaseKeys(APP_ROOT).length) throw new Error('it carries no release key');
  return { ok: true, version: VERSION };
}

/** `telepathy update [--background | --finish | --self-test]`. Resolves the exit code. */
export async function runUpdate(flags, { out }) {
  const home = homeDir();
  const log = line => process.stderr.write(`${new Date().toISOString()} [${process.pid}] ${line}\n`);
  // npm (and an npm-installed `claude`) finds its node on the PATH, and a chat's PATH may not have one.
  process.env.PATH = [path.dirname(nodeOf(home)), process.env.PATH].filter(Boolean).join(path.delimiter);
  if (flags['self-test']) {
    const r = await selfTest().catch(e => ({ ok: false, message: e.message }));
    out(r, r.ok ? `Telepathy ${r.version} loads.` : r.message);
    return r.ok ? 0 : 1;
  }
  if (flags.background) {
    await background(home, log);
    return 0;
  }
  if (flags.finish) {
    // The one that applied it may still hold the lock for a moment.
    const r = await withUpdateLock(home, () => finishUpdate(home, { log }), { waitMs: 3 * 60_000 });
    out(r);
    return 0;
  }
  const r = await updateNow(home, { source: flags.source });
  if (r.status === 'updated') patchApplied(home, { told: true });
  out(r, updateWords(r));
  return r.status === 'refused' ? 1 : 0;
}
