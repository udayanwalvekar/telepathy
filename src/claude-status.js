// The program behind authStatusNow (src/account-email.js): asks `claude auth status` as its standard input says, and prints
// what it answered, or null. A process of its own, so that whoever has to wait for it in one go can, and a Claude Code that
// renews the person's login just then is never ended half way.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { authStatus } from './account-email.js';
import { stopStartedToo } from './proc.js';

// Only when it's the program that was started: an update loads every file here first, to see that the new version works.
if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  stopStartedToo(); // Ctrl-C, or a wait that's over, ends it too
  process.stdout.write(JSON.stringify(await authStatus(JSON.parse(fs.readFileSync(0, 'utf8')))));
}
