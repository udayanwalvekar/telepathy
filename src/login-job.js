// The login job: on a Mac that was turned on for tasks (`telepathy runs on`), macOS makes sure Telepathy's helper runs,
// when the person signs in and every ten seconds after. It starts the helper and nothing else. What the helper may do is
// decided in src/runner.js: with the laptop off, paused, or Code Red off, a running helper runs no task.
//
//   - Ten seconds, because it's also what ends a run whose helper and guard were both killed: a helper that starts ends
//     what the last one left.
//   - One LaunchAgent per Telepathy folder: its name is made from the folder's real path, so two folders on one Mac
//     never share a job, and turning one off never touches the other's.
//   - launchd starts it with the account's own home and a bare PATH, whatever the shell that loaded it had. So the
//     folder, the home and the PATH are written in the file itself.
//   - A job that's already right is left alone: macOS tells the person each time one is added.
//   - Only ever loaded for the person's real home. A folder under some other HOME (a test, a trial) is refused before
//     anything is written, because launchd would run the job as the real account all the same. Tests name a stand-in
//     loader in TELEPATHY_LAUNCHCTL.
//   - Linux has no such job here: after a restart, a run needs a chat opened once. And a run whose helper and guard were
//     both killed goes on there until a chat opens, or it's done.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256 } from './crypto.js';
import { logPath } from './relay.js';

const NAME = 'co.udayan.telepathy.helper';
export const EVERY_S = 10; // as long as a run may outlive an off
const sleep = ms => new Promise(r => setTimeout(r, ms));

const real = p => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};
export const jobLabel = home => `${NAME}.${sha256(real(home)).slice(0, 12)}`;
export const jobFile = ({ home, userHome = os.homedir() }) => path.join(userHome, 'Library', 'LaunchAgents', `${jobLabel(home)}.plist`);

const domain = () => `gui/${process.getuid()}`;
function launchctl(...args) {
  const r = spawnSync(process.env.TELEPATHY_LAUNCHCTL || '/bin/launchctl', args, { encoding: 'utf8', timeout: 15_000 });
  return { ok: r.status === 0, said: (r.stderr || r.stdout || r.error?.message || '').trim().slice(-300) };
}
const isLoaded = label => launchctl('print', `${domain()}/${label}`).ok;

/** Why the job can't be handled for this home, or null. `node --test` with no stand-in loader is refused too. */
function notHere(userHome) {
  if (process.env.TELEPATHY_LAUNCHCTL) return null;
  if (process.env.NODE_TEST_CONTEXT) return 'this is a test with no stand-in loader';
  return real(userHome) === real(os.userInfo().homedir) ? null : 'this isn’t your Mac account’s own home folder';
}

const xml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unxml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** The job's file. ProcessType: without it macOS limits a job's processor and disk use, and the helper that runs tasks can
 * be started from here. ThrottleInterval: macOS otherwise holds a job back to once in ten seconds, counted from its last
 * start. What `--ensure` prints when all is well is dropped (a line every ten seconds); what goes wrong is in
 * helper.log. */
export function jobText({ home, userHome, cli, node, path: PATH }) {
  const str = s => `<string>${xml(s)}</string>`;
  const env = { HOME: userHome, PATH, TELEPATHY_HOME: home };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Telepathy: made by "telepathy runs on", removed by "telepathy runs off". It keeps Telepathy's helper running. -->
<plist version="1.0">
<dict>
  <key>Label</key>
  ${str(jobLabel(home))}
  <key>ProgramArguments</key>
  <array>
${[node, '--no-warnings', cli, 'daemon', '--ensure'].map(s => `    ${str(s)}`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([k, v]) => `    <key>${k}</key>\n    ${str(v)}`).join('\n')}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>${EVERY_S}</integer>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  ${str(logPath(home))}
</dict>
</plist>
`;
}

/**
 * The same Node by a name that lasts. Node says where it really is ("…/Cellar/node/24.1.0/bin/node"), a folder the next
 * upgrade deletes; the name on the PATH that leads there stays. Falls back to where it is.
 */
export function steadyNode(node = process.execPath, PATH = process.env.PATH) {
  if (!/\/Cellar\//.test(node)) return node;
  for (const d of String(PATH ?? '').split(path.delimiter)) {
    const f = path.join(d, 'node');
    if (path.isAbsolute(d) && !/\/Cellar\//.test(d) && real(f) === real(node)) return f;
  }
  return node;
}

/** Makes sure the job is there and loaded. { ok, supported, changed, label, file, why? }; nothing is touched when it's
 * right already. Not ok: `why` in a few plain words (the laptop still runs tasks, until its next restart). */
export async function installJob({ home, userHome = os.homedir(), cli, node = steadyNode(), path: PATH = process.env.PATH, platform = process.platform, waitMs = 300 }) {
  if (platform !== 'darwin') return { ok: true, supported: false, changed: false };
  const label = jobLabel(home);
  const file = jobFile({ home, userHome });
  const no = notHere(userHome);
  if (no) return { ok: false, supported: true, changed: false, label, file, why: no };
  const text = jobText({ home, userHome, cli, node, path: PATH });
  let had = null;
  try {
    had = fs.readFileSync(file, 'utf8');
  } catch {}
  const loaded = isLoaded(label);
  if (had === text && loaded) return { ok: true, supported: true, changed: false, label, file };
  try {
    if (had !== text) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = path.join(path.dirname(file), `.${label}.${process.pid}.tmp`);
      fs.writeFileSync(tmp, text, { mode: 0o600 });
      fs.renameSync(tmp, file);
    }
  } catch (e) {
    return { ok: false, supported: true, changed: false, label, file, why: `its file couldn’t be written (${e.code ?? e.message})` };
  }
  if (loaded) await unload(label, waitMs);
  // Right after an old one went, launchd can still be putting it away: a few tries.
  let said = '';
  for (let i = 0; i < 4; i++) {
    if (i) await sleep(waitMs);
    const r = launchctl('bootstrap', domain(), file);
    if (r.ok || isLoaded(label)) return { ok: true, supported: true, changed: true, label, file };
    said = r.said;
  }
  return { ok: false, supported: true, changed: true, label, file, why: `macOS didn’t start it${said ? ` (${said.split('\n').at(-1)})` : ''}` };
}

async function unload(label, waitMs) {
  launchctl('bootout', `${domain()}/${label}`);
  for (let i = 0; i < 10 && isLoaded(label); i++) await sleep(waitMs);
  return !isLoaded(label);
}

/** Unloads the job and deletes its file. The helper it started goes on. { ok, supported, changed, label, file, why? } */
export async function removeJob({ home, userHome = os.homedir(), platform = process.platform, waitMs = 300 }) {
  if (platform !== 'darwin') return { ok: true, supported: false, changed: false };
  const label = jobLabel(home);
  const file = jobFile({ home, userHome });
  const there = fs.existsSync(file);
  const no = notHere(userHome);
  if (no) return { ok: !there, supported: true, changed: false, label, file, ...(there ? { why: no } : {}) };
  const loaded = isLoaded(label);
  if (!there && !loaded) return { ok: true, supported: true, changed: false, label, file };
  // The file first: if unloading fails, the job is still gone from the next sign-in on.
  try {
    fs.rmSync(file, { force: true });
  } catch (e) {
    return { ok: false, supported: true, changed: false, label, file, why: `its file couldn’t be deleted (${e.code ?? e.message})` };
  }
  if (loaded && !(await unload(label, waitMs))) return { ok: false, supported: true, changed: true, label, file, why: 'macOS didn’t let it go yet; it’s gone after your next restart' };
  return { ok: true, supported: true, changed: true, label, file };
}

/** { supported, label, file, installed, loaded, missing }. `loaded` is null when it can't be asked here; `missing` names a
 * program the job starts that isn't there any more. */
export function jobState({ home, userHome = os.homedir(), platform = process.platform }) {
  if (platform !== 'darwin') return { supported: false, installed: false, loaded: false, missing: null };
  const label = jobLabel(home);
  const file = jobFile({ home, userHome });
  let text = null;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {}
  const args = [...(/<array>([\s\S]*?)<\/array>/.exec(text ?? '')?.[1] ?? '').matchAll(/<string>([^<]*)<\/string>/g)].map(m => unxml(m[1]));
  const missing = [args[0], args[2]].find(f => f && path.isAbsolute(f) && !fs.existsSync(f)) ?? null;
  return { supported: true, label, file, installed: text !== null, loaded: notHere(userHome) ? null : isLoaded(label), missing };
}
