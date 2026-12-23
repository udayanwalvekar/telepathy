// Import this in every test that starts the real Claude Code (test/no-keychain.test.js checks that they do). In a throwaway home there's no keychain, and macOS then asks
// whoever sits at this Mac what to do ("Keychain Not Found") each time something is kept in it. So the first folder on
// the PATH here has:
//   - `security`, a stand-in that finds nothing, keeps nothing and notes what it was asked, so Claude Code uses its file;
//   - `claude`, the real one, started where macOS refuses to run /usr/bin/security at all, however it's called.
// Not on Linux, where Claude Code has no keychain to ask.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const NET = '(version 1)(allow default)(allow process-exec* (literal "/bin/ps") (with no-sandbox))(deny process-exec* (literal "/usr/bin/security"))';
const isProgram = f => {
  try {
    fs.accessSync(f, fs.constants.X_OK);
    return fs.statSync(f).isFile();
  } catch {
    return false;
  }
};
const find = PATH => PATH.split(path.delimiter).filter(path.isAbsolute).map(d => path.join(d, 'claude')).find(isProgram);

/** Makes that folder for the Claude Code at `real` (none: only the stand-in). */
export function makeSafe(dir, real) {
  const put = (name, text) => fs.writeFileSync(path.join(dir, name), text, { mode: 0o755 });
  put('security', `#!/bin/sh\necho "$1 $2 $3 $4 $5" >> "${dir}/asked.txt"\nexit 44\n`);
  if (!real) return dir;
  // Already inside the net, a second one can't be put up: the first holds. With neither, nothing is started.
  put(
    'claude',
    `#!/bin/sh
if /usr/bin/sandbox-exec -p '${NET}' /usr/bin/true 2>/dev/null; then exec /usr/bin/sandbox-exec -p '${NET}' "${real}" "$@"; fi
if /usr/bin/security help >/dev/null 2>&1; then echo "refusing to start Claude Code: it could reach the keychain" >&2; exit 97; fi
exec "${real}" "$@"
`,
  );
  return dir;
}

/** The real Claude Code's file, or null when it isn't installed here. */
export const REAL_CLAUDE = find([process.env.PATH ?? '', path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin'].join(path.delimiter)) ?? null;
/** The folder to put first on the PATH of anything a test starts with a PATH of its own. */
export const SAFE = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-no-keychain-')));
if (process.platform === 'darwin') {
  makeSafe(SAFE, REAL_CLAUDE);
  process.env.PATH = `${SAFE}${path.delimiter}${process.env.PATH ?? ''}`;
} else if (REAL_CLAUDE) fs.symlinkSync(REAL_CLAUDE, path.join(SAFE, 'claude'));
process.on('exit', () => fs.rmSync(SAFE, { recursive: true, force: true }));
