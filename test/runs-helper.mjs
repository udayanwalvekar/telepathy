// The real helper for one test laptop, as a program of its own (test/live-runs.mjs starts it):
//   node --no-warnings test/runs-helper.mjs <settings.json>      { home, runnerOptions }
// It's what `telepathy daemon` runs (runDaemon, a LineHub, its Runner), with two things a real one must never take from
// its environment: the address of a stand-in model, and leave to use that model's made-up key. Here they come from a file
// the test wrote. The helper also doesn't look for changes to Telepathy's own code, so someone saving a file in this
// checkout doesn't restart it in the middle of a check.
import './no-keychain.js';
import fs from 'node:fs';
import { runDaemon } from '../src/daemon.js';
import { LineHub } from '../src/line.js';

const { home, runnerOptions } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const log = line => process.stderr.write(`${new Date().toISOString()} ${line}\n`);
const r = await runDaemon({ home, watchCode: false, makeHub: h => new LineHub({ home: h, runnerOptions: { ...runnerOptions, log } }) });
if (!r.ok) {
  process.stderr.write(`the helper didn’t start: ${r.why}${r.error ? ` (${r.error})` : ''}\n`);
  process.exit(3);
}
// How each run's guard said it ended goes in the log too: the helper removes the guard's own file once it has read it.
const { runner } = r.hub;
const over = runner.over.bind(runner);
runner.over = run => {
  log(`run ${run.rec.rid}: its guard said ${JSON.stringify(run.end)}`);
  return over(run);
};
