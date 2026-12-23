// A brand-new, empty Convex server for one test: the same open-source backend `npx convex dev` runs locally, started
// straight from Convex's cached binary on its own ports with its own data folder, so setup deploys Telepathy onto it
// from nothing, the way it would onto a team's own server. Stopped (by its pid) and deleted afterwards.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/** Convex's cached backend. When it's missing, the tests that need a board fail and say how to get it: they used to
 * skip, and a run without them still looked green. TELEPATHY_TEST_NO_BACKEND=1 skips them on purpose (null). */
export function backendBinary() {
  const dir = path.join(os.homedir(), '.cache', 'convex', 'binaries');
  let versions = [];
  try {
    versions = fs
      .readdirSync(dir)
      .filter(d => fs.existsSync(path.join(dir, d, 'convex-local-backend')))
      .sort();
  } catch {}
  if (versions.length) return path.join(dir, versions.at(-1), 'convex-local-backend');
  if (process.env.TELEPATHY_TEST_NO_BACKEND === '1') return null;
  const e = new Error('The Convex local backend is missing, so these tests can’t run. Get it once, no account needed: CONVEX_AGENT_MODE=anonymous npx convex dev --once');
  e.stack = e.message; // the one line, without where it was thrown
  throw e;
}

const isFree = port =>
  new Promise(r => {
    const s = net.createServer();
    s.once('error', () => r(false));
    s.listen(port, '127.0.0.1', () => s.close(() => r(true)));
  });

/** Two free ports next to each other, below the ones the system hands out by itself: there, any program's next
 * connection could take the second one before the backend does. */
async function twoPorts() {
  for (;;) {
    const p = randomInt(20_000, 48_000);
    if ((await isFree(p)) && (await isFree(p + 1))) return p;
  }
}

/** Starts a fresh backend. `production`: its errors reach a client as "Server Error", as Convex's own production does.
 * Returns { url, site, adminKey, stop() }. */
export async function freshBackend({ dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-backend-')), production = false } = {}) {
  const bin = backendBinary();
  if (!bin) throw new Error('This test needs the Convex local backend, and TELEPATHY_TEST_NO_BACKEND=1 says to go without it');
  const name = 'tp-test-' + randomBytes(3).toString('hex');
  const secret = randomBytes(32).toString('hex');
  const key = spawnSync(bin, ['keygen', 'admin-key', '--instance-name', name, '--instance-secret', secret], {
    encoding: 'utf8',
  });
  if (key.status !== 0) throw new Error('keygen failed: ' + key.stderr);
  const adminKey = key.stdout.trim();
  const port = await twoPorts();
  const log = fs.openSync(path.join(dir, 'backend.log'), 'w');
  const child = spawn(
    bin,
    [
      '--port',
      String(port),
      '--site-proxy-port',
      String(port + 1),
      '--interface',
      '127.0.0.1',
      '--instance-name',
      name,
      '--instance-secret',
      secret,
      '--local-storage',
      path.join(dir, 'storage'),
      '--disable-beacon',
      ...(production ? ['--redact-logs-to-client'] : []),
      path.join(dir, 'db.sqlite3'),
    ],
    { stdio: ['ignore', log, log] },
  );
  const url = `http://127.0.0.1:${port}`;
  const end = Date.now() + 30_000;
  for (;;) {
    try {
      const r = await fetch(`${url}/version`);
      if (r.ok) break;
    } catch {}
    if (Date.now() > end || child.exitCode !== null)
      throw new Error(
        'The test backend didn’t start: ' + fs.readFileSync(path.join(dir, 'backend.log'), 'utf8').slice(-800),
      );
    await new Promise(r => setTimeout(r, 100));
  }
  return {
    url,
    site: `http://127.0.0.1:${port + 1}`,
    adminKey,
    dir,
    pid: child.pid,
    stop: async () => {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise(r => {
          const t = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {}
            r();
          }, 3000);
          child.once('exit', () => {
            clearTimeout(t);
            r();
          });
        });
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
