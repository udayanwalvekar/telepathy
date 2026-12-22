// Puts the team's board on Convex: signs in, makes the project and its production deployment, deploys Telepathy's
// functions (shipped inside this package), and makes the owner's first invite with the deployment's own key.
//
// Three places a board can live:
//   account      the owner's own Convex account: Convex's own sign-in link and code (`npx convex login`), then a
//                project with a production deployment in the owner's pick of their Convex teams
//   try          no account: the temporary project Convex makes for agents (convex.dev/auth.md). It stops after a day
//                and is deleted after five, unless the owner claims it
//   self-hosted  a Convex server the team runs itself (and the tests' local one): its address and admin key
//
// Telepathy's own Convex login lives in ~/.telepathy/owner/convex-home, never in ~/.convex, so it can't pick up, change
// or be confused with any other Convex login on the laptop. The deploy key is kept only there too (mode 600): it's
// never sent to teammates and never read by ordinary Telepathy commands.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConvexHttpClient } from 'convex/browser';
import { loadState } from './common.js';

const require = createRequire(import.meta.url);
export const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const api = () => (process.env.TELEPATHY_CONVEX_API || 'https://api.convex.dev').replace(/\/+$/, '');
export const authHost = () => (process.env.TELEPATHY_CONVEX_AUTH || 'https://auth.convex.dev').replace(/\/+$/, '');
/** The folder of the `convex` package this copy of Telepathy depends on. */
function convexDir() {
  let d = path.dirname(require.resolve('convex/server'));
  while (d !== path.dirname(d)) {
    try {
      if (JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')).name === 'convex') return d;
    } catch {}
    d = path.dirname(d);
  }
  throw new Error('The convex package is missing');
}
export const convexBin = () => {
  if (process.env.TELEPATHY_CONVEX_BIN) return process.env.TELEPATHY_CONVEX_BIN;
  const dir = convexDir();
  const bin = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).bin;
  return path.join(dir, typeof bin === 'string' ? bin : bin.convex);
};
const convexVersion = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(convexDir(), 'package.json'), 'utf8')).version;
  } catch {
    return '1.52.0';
  }
};

export const ownerDir = home => path.join(home, 'owner');
export const convexHome = home => path.join(ownerDir(home), 'convex-home');
const loginLog = home => path.join(ownerDir(home), 'convex-login.log');
const loginState = home => path.join(ownerDir(home), 'convex-login.json');
const keyFile = home => path.join(ownerDir(home), 'deploy-key');

export class ConvexStepError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

export function writeSecret(f, text) {
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  fs.writeFileSync(f, text, { mode: 0o600 });
  fs.chmodSync(f, 0o600);
}
const readJson = f => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

/** The deploy key, kept only on the owner's laptop. */
export const saveDeployKey = (home, key) => writeSecret(keyFile(home), key + '\n');
export const readDeployKey = home => {
  try {
    return fs.readFileSync(keyFile(home), 'utf8').trim() || null;
  } catch {
    return null;
  }
};

/** The board this laptop's setup made, with its own key, or null on any other laptop. */
export function savedTarget(home) {
  const { kind, url, site, deploymentName } = loadState(home, 'setup.json').convex ?? {};
  if (!url) return null;
  if (kind !== 'self-hosted') return readDeployKey(home) && { kind, url, site, deployKey: readDeployKey(home), deploymentName };
  try {
    return { kind, url, site, adminKey: fs.readFileSync(path.join(ownerDir(home), 'admin-key'), 'utf8').trim() };
  } catch {
    return null;
  }
}

/** Only what the Convex command needs from this laptop's environment: never another Convex login or deployment. */
function cliEnv(home, extra = {}) {
  const keep = [
    'PATH',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'TERM',
    'SystemRoot',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NO_PROXY',
    'https_proxy',
    'http_proxy',
    'no_proxy',
    'NODE_EXTRA_CA_CERTS',
  ];
  const env = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  fs.mkdirSync(convexHome(home), { recursive: true, mode: 0o700 });
  return { ...env, HOME: convexHome(home), NO_COLOR: '1', CONVEX_TELEMETRY_DISABLED: '1', ...extra };
}

async function call(base, pathname, { method = 'GET', token, body, form } = {}) {
  const headers = { 'Convex-Client': `npm-cli-${convexVersion()}` };
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    payload = new URLSearchParams(form).toString();
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(`${base}${pathname}`, { method, headers, body: payload, signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      if (attempt < 2) {
        await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
        continue;
      }
      throw new ConvexStepError(
        'network',
        `Couldn’t reach Convex (${new URL(base).host}). Check the internet connection and run setup again.`,
        String(e),
      );
    }
    if (res.status >= 500 && attempt < 2) {
      await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
      continue;
    }
    break;
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {}
  if (!res.ok) {
    const code = data?.code ?? data?.error ?? `http-${res.status}`;
    const message = data?.message ?? data?.error_description ?? text.slice(0, 300);
    throw new ConvexStepError(String(code), `Convex said: ${message} (${code})`, text.slice(0, 2000));
  }
  return data;
}

// ---------- The owner's Convex account ----------

/**
 * Starts Convex's own sign-in (`convex login`, device code) in the background, with its login kept in Telepathy's own
 * folder. Returns the link and code Convex printed, for the person to open. The sign-in keeps waiting after this run
 * ends, so an agent can show the link and come back.
 */
export async function startLogin(home, deviceName) {
  const st = readJson(loginState(home));
  if (st?.pid && isOurLogin(st.pid) && st.url && Date.now() < (st.expiresAt ?? 0) - 30_000) return st;
  if (st) stopLogin(home); // an old code: start again with a fresh one
  fs.mkdirSync(ownerDir(home), { recursive: true, mode: 0o700 });
  const log = fs.openSync(loginLog(home), 'w', 0o600);
  const child = spawn(
    process.execPath,
    [convexBin(), 'login', '--device-name', deviceName, '--no-open', '--login-flow', 'poll'],
    {
      env: cliEnv(home),
      stdio: ['ignore', log, log],
      detached: true,
      cwd: ownerDir(home),
    },
  );
  child.unref();
  fs.closeSync(log);
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    const text = fs.readFileSync(loginLog(home), 'utf8');
    const got = parseLogin(text);
    if (got) {
      const out = { pid: child.pid, at: Date.now(), expiresAt: Date.now() + expiresMs(got.expires), ...got };
      writeSecret(loginState(home), JSON.stringify(out));
      return out;
    }
    if (child.exitCode !== null || !alive(child.pid)) break;
    await new Promise(r => setTimeout(r, 150));
  }
  const text = fs.existsSync(loginLog(home)) ? fs.readFileSync(loginLog(home), 'utf8') : '';
  throw new ConvexStepError('login-start', 'Convex’s sign-in didn’t start.', text.slice(-1500));
}

/** "299 seconds" or "15 minutes", as Convex words how long its code lasts. */
export function expiresMs(words) {
  const m = /(\d+)\s*(second|minute)/.exec(String(words));
  if (!m) return 5 * 60_000;
  return Number(m[1]) * (m[2] === 'minute' ? 60_000 : 1000);
}

/** Convex's own words: "Visit <url> to finish logging in. You should see the following code which expires in 15
 * minutes: ABCD-EFGH". */
export function parseLogin(text) {
  const url = /Visit (\S+) to finish logging in/.exec(text)?.[1];
  const m = /code which expires in ([^:]+):\s*(\S+)/.exec(text);
  if (!url || !m) return null;
  return { url, code: m[2], expires: m[1].trim() };
}

/** The access token Convex's sign-in saved, once the person has signed in. */
export function loginToken(home) {
  return readJson(path.join(convexHome(home), '.convex', 'config.json'))?.accessToken ?? null;
}

/** Waits for the person to finish signing in. Resolves with the token; rejects if the sign-in ended without one. */
export async function waitForLogin(home, { ms = 10 * 60_000, onTick } = {}) {
  const end = Date.now() + ms;
  for (;;) {
    const token = loginToken(home);
    if (token) {
      fs.rmSync(loginState(home), { force: true });
      return token;
    }
    const st = readJson(loginState(home));
    if (!st?.pid || !isOurLogin(st.pid)) {
      const text = fs.existsSync(loginLog(home)) ? fs.readFileSync(loginLog(home), 'utf8') : '';
      if (loginToken(home)) return loginToken(home);
      throw new ConvexStepError(
        /expired/i.test(text) ? 'login-expired' : /denied/i.test(text) ? 'login-denied' : 'login-ended',
        /expired/i.test(text)
          ? 'The Convex sign-in code expired. Run setup again for a new one.'
          : 'The Convex sign-in ended before it finished. Run setup again.',
        text.slice(-1500),
      );
    }
    if (Date.now() > end)
      throw new ConvexStepError(
        'login-timeout',
        'Still waiting for the Convex sign-in. Run setup again once you’ve signed in.',
      );
    onTick?.();
    await new Promise(r => setTimeout(r, 1000));
  }
}

/** Stops a sign-in that's still waiting (when setup is stopped). */
export function stopLogin(home) {
  const st = readJson(loginState(home));
  if (st?.pid && isOurLogin(st.pid)) {
    try {
      process.kill(st.pid);
    } catch {}
  }
  fs.rmSync(loginState(home), { force: true });
}

/** Whether a process number is still our `convex login` (the number may belong to something else after a restart). */
function isOurLogin(pid) {
  if (!alive(pid)) return false;
  const r = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  return r.status === 0 && /convex/.test(r.stdout) && /\blogin\b/.test(r.stdout);
}

/**
 * Once the deploy key is saved, Telepathy has no use for the account-wide Convex login: it's taken back from Convex
 * (deleted there, best effort) and its file deleted here, so nothing on this laptop can reach the owner's other Convex
 * projects through Telepathy's folder. Setup signs in again only if it ever needs to make another key.
 */
export async function forgetLogin(home, token = loginToken(home)) {
  if (token)
    await call(api(), '/v1/delete_personal_access_token', { method: 'POST', token, body: { id: token } }).catch(() => {});
  fs.rmSync(path.join(convexHome(home), '.convex'), { recursive: true, force: true });
  fs.rmSync(loginState(home), { force: true });
}

/**
 * Convex's terms and anything else Convex asks a new account to accept. The person accepts them, not us. (Convex's own
 * `convex login` asks too, but only in a terminal: with none, as here, it saves the login first and then stops at that
 * question, so the login is there and this asks it instead. Read from convex 1.52.0's login.js: performLogin saves the
 * token, then optins() prompts, and promptYesNo without a terminal crashes.)
 */
export async function optIns(token) {
  const out = await call(api(), '/api/check_opt_ins', { method: 'POST', token });
  return out?.optInsToAccept ?? [];
}
export async function acceptOptIns(token, list) {
  await call(api(), '/api/accept_opt_ins', { method: 'POST', token, body: { optInsAccepted: list.map(o => o.optIn) } });
}

/** The Convex teams this login belongs to. */
export async function teams(token) {
  const out = await call(api(), '/api/teams', { token });
  return (Array.isArray(out) ? out : []).map(t => ({ id: t.id, name: t.name, slug: t.slug }));
}

export async function regionsFor(token, teamId) {
  try {
    const out = await call(api(), `/v1/teams/${teamId}/list_deployment_regions`, { token });
    return (out?.items ?? []).filter(r => r.available).map(r => r.name);
  } catch {
    return null;
  }
}

/** A new project with its production deployment, in the region picked. */
export async function createProject(token, teamId, name, region) {
  const out = await call(api(), `/v1/teams/${teamId}/create_project`, {
    method: 'POST',
    token,
    body: { projectName: name, deploymentType: 'prod', deploymentRegion: region },
  });
  if (!out?.deploymentName || !out?.deploymentUrl)
    throw new ConvexStepError('no-deployment', 'Convex made the project but no deployment in it.', JSON.stringify(out));
  return {
    projectId: out.projectId ?? out.id,
    project: out.slug,
    deploymentName: out.deploymentName,
    url: out.deploymentUrl,
  };
}

/** What the owner's deploy key may do: deploy Telepathy, read and set the project's settings, and run Telepathy's own
 * internal functions (the first invite, the team's name). Not the data, backups, logs or anything of the account. */
export const DEPLOY_ACTIONS = [
  'deployment:deploy',
  'deployment:env:view',
  'deployment:env:write',
  'deployment:functions:runInternalQueries',
  'deployment:functions:runInternalMutations',
];

export async function createDeployKey(token, deploymentName, name = 'telepathy-owner', { allowedActions } = {}) {
  const out = await call(api(), `/v1/deployments/${deploymentName}/create_deploy_key`, {
    method: 'POST',
    token,
    body: { name, ...(allowedActions ? { allowedActions } : {}) },
  });
  if (!out?.deployKey) throw new ConvexStepError('no-key', 'Convex didn’t give a deploy key.');
  return out.deployKey;
}

// ---------- No account: Convex's temporary project for agents ----------

const agentFile = home => path.join(ownerDir(home), 'convex-agent.json');

/** Registers as an anonymous agent once (kept in ~/.telepathy/owner, mode 600) and swaps that for a short-lived token. */
export async function agentToken(home) {
  let reg = readJson(agentFile(home));
  if (!reg?.identity?.assertion) {
    reg = await call(authHost(), '/agent/identity', { method: 'POST', body: { type: 'anonymous' } });
    if (!reg?.identity?.assertion)
      throw new ConvexStepError('register', 'Convex didn’t register this laptop for a temporary project.');
    writeSecret(agentFile(home), JSON.stringify(reg));
  }
  const cred = await call(authHost(), '/oauth2/token', {
    method: 'POST',
    form: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: reg.identity.assertion },
  });
  if (!cred?.access_token) throw new ConvexStepError('token', 'Convex didn’t give a token for the temporary project.');
  return cred.access_token;
}

/** The temporary project and its one deployment (asking again gives the same one back). */
export async function provisionTemporary(home) {
  const token = await agentToken(home);
  const out = await call(api(), '/api/agents/provision', { method: 'POST', token });
  const d = out?.deployment;
  if (!d?.name || !d?.deploymentUrl)
    throw new ConvexStepError('provision', 'Convex didn’t make the temporary project.', JSON.stringify(out));
  const deployKey = await createDeployKey(token, d.name, 'telepathy', { allowedActions: DEPLOY_ACTIONS });
  return {
    kind: 'try',
    deploymentName: d.name,
    url: d.deploymentUrl,
    expiresAt: d.expiresAt ?? null,
    projectId: out.project?.id,
    deployKey,
  };
}

// ---------- Deploying and the first invite ----------

export const siteOf = target =>
  target.site ||
  (/\.convex\.cloud\/?$/.test(target.url)
    ? target.url.replace(/\.convex\.cloud\/?$/, '.convex.site')
    : siteNextDoor(target.url));
function siteNextDoor(url) {
  const u = new URL(url);
  if (u.port) u.port = String(Number(u.port) + 1);
  return u.origin;
}

/**
 * A clean folder to deploy from: a copy of the functions shipped in this package, with the package's own `convex`
 * beside it. Deploying from here, not from the package, means no stray .env.local (a developer's checkout has one)
 * can point the deploy somewhere else, and nothing is written into the package.
 */
function deployFolder(home, root) {
  const dir = path.join(ownerDir(home), 'deploy');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.cpSync(path.join(root, 'convex'), path.join(dir, 'convex'), {
    recursive: true,
    filter: f => !/\.d\.ts$/.test(f) || f.includes('_generated'),
  });
  fs.copyFileSync(path.join(root, 'convex.json'), path.join(dir, 'convex.json'));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify(
      { name: 'telepathy-deploy', private: true, type: 'module', dependencies: { convex: pkg.dependencies.convex } },
      null,
      2,
    ),
  );
  fs.symlinkSync(path.dirname(convexDir()), path.join(dir, 'node_modules'));
  return dir;
}

/** Puts Telepathy's functions (the convex/ folder shipped in this package) on the team's deployment. */
export async function deploy(home, target, { root = APP_ROOT, onLine } = {}) {
  const extra =
    target.kind === 'self-hosted'
      ? { CONVEX_SELF_HOSTED_URL: target.url, CONVEX_SELF_HOSTED_ADMIN_KEY: target.adminKey }
      : { CONVEX_DEPLOY_KEY: target.deployKey };
  const args = [convexBin(), 'deploy', '--typecheck', 'disable', '--codegen', 'disable'];
  // A deploy takes seconds. One that hangs is ended, or it would hold up every update and setup on this laptop.
  const out = await run(process.execPath, args, { cwd: deployFolder(home, root), env: cliEnv(home, extra), onLine, timeoutMs: 10 * 60_000 });
  if (out.code !== 0)
    throw new ConvexStepError('deploy', 'Putting Telepathy on the Convex project failed.', out.text.slice(-3000));
  return out;
}

function run(cmd, args, { cwd, env, onLine, timeoutMs }) {
  return new Promise(resolve => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    const take = b => {
      const s = b.toString('utf8');
      text += s;
      if (onLine) for (const l of s.split('\n')) if (l.trim()) onLine(l.trim());
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const t = timeoutMs && setTimeout(() => ((text += '\nIt took too long, so it was stopped.'), child.kill('SIGKILL')), timeoutMs);
    child.on('error', e => (clearTimeout(t), resolve({ code: 1, text: text + String(e) })));
    child.on('close', code => (clearTimeout(t), resolve({ code, text })));
  });
}

/**
 * The version of Telepathy on the team's deployment; null when there's none yet. Anything else (no answer, an error) is
 * "can't tell", and throws: an older version could go over a newer one. A cloud deployment says only "Server Error" when
 * a function isn't there, so the invite page is asked too: every Telepathy board has one, and an empty deployment
 * answers 404. (Not taken for empty where a board is `known` to be.)
 */
export async function boardVersion(target, { known = false, ms = 20_000 } = {}) {
  let why;
  try {
    const r = await Promise.race([
      adminCall(target, 'query', 'setup:joinInfo', {}),
      new Promise((_, no) => setTimeout(no, ms, new Error('no answer')).unref()),
    ]);
    if (typeof r?.version === 'string') return r.version;
  } catch (e) {
    why = e.detail ?? e.message;
  }
  try {
    const res = await fetch(`${siteOf(target)}/join`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
    if (res.status === 404 && !known) return null;
    const said = res.ok ? await res.json() : null;
    if (said?.telepathy && typeof said.version === 'string') return said.version;
  } catch (e) {
    why ??= String(e);
  }
  throw new ConvexStepError(
    'board-version',
    'Couldn’t tell which version of Telepathy the team’s board runs, so nothing was put on it. Check the internet connection and try again.',
    why,
  );
}

/** Calls one of the team's internal functions with the deployment's own key (only whoever deployed it has one). */
export async function adminCall(target, kind, name, args) {
  const c = new ConvexHttpClient(target.url, { logger: process.env.TELEPATHY_DEBUG === '1' });
  c.setAdminAuth(target.kind === 'self-hosted' ? target.adminKey : target.deployKey);
  try {
    return await c[kind](name, args);
  } catch (e) {
    const d = e?.data;
    if (d && typeof d === 'object' && d.code) throw new ConvexStepError(d.code, d.message);
    throw new ConvexStepError('admin-call', `The team’s project refused ${name}.`, String(e?.message ?? e));
  }
}
