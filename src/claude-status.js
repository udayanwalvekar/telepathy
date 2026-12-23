// The program behind authStatusNow (src/account-email.js): asks `claude auth status` as its standard input says, and prints
// what it answered, or null. A process of its own, so that whoever has to wait for it in one go can, and a Claude Code that
// renews the person's login just then is never ended half way.
import fs from 'node:fs';

import { authStatus } from './account-email.js';

process.stdout.write(JSON.stringify(await authStatus(JSON.parse(fs.readFileSync(0, 'utf8')))));
