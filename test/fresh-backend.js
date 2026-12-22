// A brand-new, empty Convex server for one test: the same open-source backend `npx convex dev` runs locally, started
// straight from Convex's cached binary on its own ports with its own data folder, so setup deploys Telepathy onto it
// from nothing, the way it would onto a team's own server. Stopped (by its pid) and deleted afterwards.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export function backendBinary() {
  const dir = path.join(os.homedir(), '.cache', 'convex', 'binaries');
  try {
    const versions = fs
      .readdirSync(dir)
      .filter(d => fs.existsSync(path.join(dir, d, 'convex-local-backend')))
      .sort();
    return versions.length ? path.join(dir, versions.at(-1), 'convex-local-backend') : null;
  } catch {
    return null;
  }
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });

async function twoPorts() {
  for (;;) {
    const p = await freePort();
    const ok = await new Promise(r => {
      const s = net.createServer();
      s.once('error', () => r(false));
      s.listen(p + 1, '127.0.0.1', () => s.close(() => r(true)));
    });
    if (ok) return p;
  }
}

/** Starts a fresh backend. `production`: its errors reach a client as "Server Error", as Convex's own production does.
 * Returns { url, site, adminKey, stop() }. */
export async function freshBackend({ dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-backend-')), production = false } = {}) {
  const bin = backendBinary();
  if (!bin) throw new Error('No Convex backend binary cached (run `npx convex dev --local` once)');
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
