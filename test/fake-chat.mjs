// A stand-in for one open Claude Code chat with the Telepathy add-on, as a real process (the tests start it through a
// link named `claude`, so it looks like Claude Code to `ps`). It starts the same relay the add-on starts
// (relayArgv in plugin/hooks/core.js), says hello when the relay says which chat it is, and starts the relay again
// when it ends, on the add-on's own timing (relayRetry). Everything the helper says comes out on stdout; commands
// for the helper go in on stdin.
//
//   node fake-chat.mjs addon <cli.js>        the add-on's relay (nc, else the node relay)
//   node fake-chat.mjs addon-node <cli.js>   the node relay
//   node fake-chat.mjs old <cli.js>          an add-on from before the shared helper: `telepathy line` from that copy,
//                                            never restarted
//
// Its own lines out: { type: 'fake', relay: pid } | { type: 'fake', exit: code } | { type: 'fake', req, ran }.
// Its own commands in: { op: 'fake-run', req, argv } runs a command as this chat's child (as Claude's Bash tool
// would); { op: 'fake-restart' } ends the relay (a reload of the add-on), which then starts again.
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { helloFor, relayArgv, relayRetry } from '../plugin/hooks/core.js';

const [mode, cli] = process.argv.slice(2);
const out = ev => process.stdout.write(JSON.stringify(ev) + '\n');
let relay = null;
let retry = relayRetry(undefined, Infinity);
let closing = false;

function start() {
  const argv = mode === 'old' ? [process.execPath, '--no-warnings', cli, 'line'] : relayArgv(cli, { node: mode === 'addon-node' || retry.node });
  const began = Date.now();
  const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
  relay = child;
  out({ type: 'fake', relay: child.pid });
  child.stdin.on('error', () => {});
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', d => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const one = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const hello = helloFor(one);
      if (hello) child.stdin.write(hello);
      else process.stdout.write(one + '\n');
    }
  });
  child.stderr.resume();
  child.on('exit', code => {
    if (relay === child) relay = null;
    out({ type: 'fake', exit: code });
    if (closing || mode === 'old') return;
    retry = relayRetry(retry, Date.now() - began);
    setTimeout(start, retry.wait);
  });
}

readline.createInterface({ input: process.stdin }).on('line', raw => {
  let c;
  try {
    c = JSON.parse(raw);
  } catch {
    return;
  }
  if (c.op === 'fake-run') {
    const p = spawn(c.argv[0], c.argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...(c.env ?? {}) } });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', d => (stdout += d));
    p.stderr.on('data', d => (stderr += d));
    p.on('close', code => out({ type: 'fake', req: c.req, ran: { code, stdout, stderr } }));
    return;
  }
  if (c.op === 'fake-restart') return void relay?.kill('SIGTERM');
  relay?.stdin.write(raw + '\n');
});
process.stdin.on('end', () => {
  // The chat closed: Claude Code ends what its add-on started.
  closing = true;
  relay?.kill('SIGTERM');
  setTimeout(() => process.exit(0), 50);
});
start();
