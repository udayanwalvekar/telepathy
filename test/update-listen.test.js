// A laptop that only runs `telepathy listen` (a Mac that's always on, with no chat open) moves to a new release too: the
// listener does the daily check itself, and once the new version is in place it carries on as that version, in the same
// terminal, missing nothing. On the real board (the local Convex) with a signed release from
// a local source.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { ping, stopDaemon } from '../src/relay.js';
import { freshTeam, waitFor } from './convex-helpers.js';
import { releaseSource } from './release-source.js';

const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('a laptop that only listens', () => {
  let source, team, tara, listener;
  before(async () => {
    source = await releaseSource();
    team = await freshTeam();
    tara = source.laptop('tara', '0.1.3');
  });
  after(async () => {
    if (listener && listener.exitCode === null) listener.kill('SIGKILL');
    if (tara) await stopDaemon({ home: tara.tp, timeoutMs: 5000 }).catch(() => {});
    await team?.cleanup([team.owner]);
    tara?.cleanup();
    await source?.close();
  });

  it('updates by itself, and hears what comes after as the new version', async () => {
    const line = await team.owner.invite({ name: 'Tara' });
    const [code, secret] = line.split(' ');
    const joined = await tara.installed(['join', team.url, code, ...(secret ? [secret] : []), '--json']);
    assert.equal(joined.json?.status, 'active', joined.stdout + joined.stderr);

    source.publish('0.1.4');
    listener = spawn(path.join(tara.tp, 'bin', 'telepathy'), ['listen', '--json'], {
      env: { ...tara.env, TELEPATHY_UPDATE_AFTER_MS: '300', TELEPATHY_UPDATE_SETTLE_MS: '300' },
      cwd: tara.home,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let said = '';
    listener.stdout.on('data', b => (said += b));
    listener.stderr.on('data', b => (said += b));
    const heard = id => said.includes(id);

    const early = await team.owner.send('Tara', 'before the update');
    await waitFor(() => heard(early.id), 20_000);
    // It found, built and put in place the new version, and carries on as it; it never started a helper, which would
    // take notes the listener should print.
    await waitFor(() => /updated 0\.1\.3 -> 0\.1\.4/.test(said), 60_000);
    const late = await team.owner.send('Tara', 'after the update');
    await waitFor(() => heard(late.id), 20_000);
    assert.equal(said.split(late.id).length - 1, 1, 'heard once');
    assert.ok(alive(listener.pid), 'the terminal’s own program is still the one that was started');
    assert.match((await tara.installed(['version'])).stdout, /0\.1\.4/);
    assert.equal(await ping(tara.tp), null, 'no helper was started');
    // Stopping it stops the one it carries on as.
    listener.kill('SIGTERM');
    await waitFor(() => listener.exitCode !== null || listener.signalCode !== null, 5000);
  });
});
