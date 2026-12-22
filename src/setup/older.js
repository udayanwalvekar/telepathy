// An older Telepathy never goes over a newer one by itself. Setup and join stop before they change anything when what
// they'd put on this laptop is older than what's there (an old line pasted again, say). `--allow-older` is the way to do
// it on purpose. The board is held the same way: see boardVersion in convex.js, and owner.js and board.js.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { newer } from '../releases.js';
import { ConvexStepError } from './convex.js';
import { PKG, VERSION, installedRoot, npmCommand, readMarker, sourceSpec } from './install.js';

const versionIn = dir => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
};

/** The version a source holds, asked before it's installed; null when npm can't say. */
export function versionOf(spec, { npm = npmCommand() } = {}) {
  if (!process.env.TELEPATHY_SOURCE && spec === sourceSpec()) return VERSION; // the copy that's running
  const named = spec.startsWith(`${PKG.name}@`) && spec.slice(PKG.name.length + 1);
  if (/^\d+\.\d+\.\d+/.test(named || '')) return named;
  if (path.isAbsolute(spec) && fs.existsSync(path.join(spec, 'package.json'))) return versionIn(spec);
  const ask = through =>
    spawnSync(npm.cmd, [...npm.args, ...through, 'pack', '--dry-run', '--json', '--ignore-scripts', '--loglevel=error', '--', spec], {
      encoding: 'utf8',
      env: { ...process.env, PATH: [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter), npm_config_update_notifier: 'false' },
      timeout: 5 * 60_000,
    });
  let r = ask([]);
  if (r.status !== 0 && spec.startsWith('github:')) r = ask(['exec', '--yes', '--', 'npm@11']); // npm 10 can't
  try {
    return JSON.parse(r.stdout)[0].version ?? null;
  } catch {
    return null;
  }
}

/**
 * Stops a setup or join that would put an older Telepathy on this laptop, before it changes anything. `again`: the
 * command that does the same with the version that's here. `board`: this run puts its own functions on the team's board
 * too. Returns whether this run goes back on purpose.
 */
export function stopIfOlder(home, { spec, allow, again, board = false }) {
  const have = versionIn(installedRoot(home));
  if (!have || readMarker(home)?.spec === spec) return false;
  const version = versionOf(spec);
  if (version && !newer(have, version)) return false;
  if (allow) return true;
  if (!version)
    throw new ConvexStepError(
      'older',
      `Couldn’t tell which version of Telepathy ${spec} is, so nothing was changed: this laptop has ${have}, and it doesn’t go back to an older one by itself. Check the internet connection and try again, or keep ${have}: ${again}`,
    );
  throw new ConvexStepError(
    'older',
    `This laptop has Telepathy ${have}, and this line is for ${version}, which is older. Nothing was changed. To do the same with ${have}, run: ${again}\n` +
      `To go back to ${version} on purpose, run this line again with --allow-older. It puts ${version} on this laptop${board && version === VERSION ? ' and on the team’s board' : ''}, and what came after ${version} stops working. Telepathy then moves to the newest again within about a day, unless you turn that off (telepathy updates off).`,
  );
}

/** Going back on purpose: a newer copy that's built and waiting would otherwise go in the moment nothing runs. */
export const dropWaiting = home => fs.rmSync(path.join(home, 'app.next'), { recursive: true, force: true });
