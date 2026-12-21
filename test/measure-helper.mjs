// Measures what nine open chats cost on one laptop, before (one helper per chat, the code at 7c7997a) and after (one
// shared helper, a relay per chat), against the local Convex. Not part of `npm test`: run it by hand.
//   node test/measure-helper.mjs [out.json]
// Each chat is a real process standing for Claude Code (test/fake-chat.mjs) that starts what the add-on starts. The
// chats themselves aren't counted (they stand for Claude Code); what is: every process Telepathy adds for them.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freshTeam, testDeployment, waitFor } from './convex-helpers.js';
import { ROOT } from './sandbox.js';
import { stopDaemon } from '../src/relay.js';

const N = 9;
const CLI = path.join(ROOT, 'src', 'cli.js');
const FAKE = path.join(ROOT, 'test', 'fake-chat.mjs');
const PORT = new URL(testDeployment().url).port;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-measure-')));
const CLAUDE = path.join(scratch, 'claude');
fs.symlinkSync(process.execPath, CLAUDE);

const sh = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8' }).stdout;
const rssKb = pid => Number(sh('ps', ['-o', 'rss=', '-p', String(pid)]).trim()) || 0;
const footprintKb = pid => {
  const m = /Footprint:\s+([\d.]+)\s*(B|KB|MB|GB)/.exec(sh('footprint', ['-p', String(pid)]));
  if (!m) return null;
  return Math.round(Number(m[1]) * { B: 1 / 1024, KB: 1, MB: 1024, GB: 1024 * 1024 }[m[2]]);
};
const comm = pid => sh('ps', ['-o', 'comm=', '-p', String(pid)]).trim();
const kids = pid => sh('pgrep', ['-P', String(pid)]).split('\n').filter(Boolean).map(Number);
const boardConnections = pid =>
  sh('lsof', ['-nP', '-a', '-p', String(pid), `-iTCP:${PORT}`, '-sTCP:ESTABLISHED']).split('\n').filter(l => l && !l.startsWith('COMMAND')).length;

function chat(home, mode, cli) {
  const child = spawn(CLAUDE, ['--no-warnings', FAKE, mode, cli], { env: { ...process.env, TELEPATHY_HOME: home }, stdio: ['pipe', 'pipe', 'ignore'] });
  const events = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', d => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      try {
        events.push(JSON.parse(buf.slice(0, i)));
      } catch {}
      buf = buf.slice(i + 1);
    }
  });
  return { child, state: () => events.filter(e => e.type === 'line').at(-1)?.state };
}

/** Everything a chat's add-on started (its relay or helper, and anything under it). */
function tree(pid) {
  const out = [];
  for (const k of kids(pid)) out.push(k, ...tree(k));
  return out;
}

async function measure(home, mode, cli) {
  const chats = Array.from({ length: N }, () => chat(home, mode, cli));
  await waitFor(() => chats.every(c => c.state() === 'live'), 30000);
  await sleep(3000); // settled: names loaded, first views drawn
  const procs = [];
  for (const c of chats) for (const p of tree(c.child.pid)) procs.push({ pid: p, role: 'per chat', comm: path.basename(comm(p)) });
  const lock = path.join(home, 'daemon.lock');
  if (fs.existsSync(lock)) {
    const pid = JSON.parse(fs.readFileSync(lock, 'utf8')).pid;
    procs.push({ pid, role: 'shared helper', comm: path.basename(comm(pid)) });
  }
  for (const p of procs) Object.assign(p, { rss_kb: rssKb(p.pid), footprint_kb: footprintKb(p.pid), board_connections: boardConnections(p.pid) });
  const sum = k => procs.reduce((a, p) => a + (p[k] ?? 0), 0);
  const perChat = procs.filter(p => p.role === 'per chat');
  const result = {
    mode,
    chats: N,
    processes: procs.length,
    total_rss_mb: +(sum('rss_kb') / 1024).toFixed(1),
    total_footprint_mb: +(sum('footprint_kb') / 1024).toFixed(1),
    per_chat_rss_mb: +(perChat.reduce((a, p) => a + p.rss_kb, 0) / N / 1024).toFixed(2),
    per_chat_footprint_mb: +(perChat.reduce((a, p) => a + (p.footprint_kb ?? 0), 0) / N / 1024).toFixed(2),
    board_connections: sum('board_connections'),
    procs,
  };
  for (const c of chats) c.child.stdin.end();
  await sleep(1500);
  return result;
}

const team = await freshTeam();
const home = team.owner.dir;
const old = fs.mkdtempSync(path.join(scratch, 'old-'));
spawnSync('sh', ['-c', `git -C "${ROOT}" archive 7c7997a src plugin/hooks/core.js package.json | tar -x -C "${old}"`]);
fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(old, 'node_modules'));
try {
  const before = await measure(home, 'old', path.join(old, 'src', 'cli.js'));
  const after = await measure(home, 'addon', CLI);
  const line = r =>
    `${r.mode === 'old' ? 'before (a helper per chat)' : 'after (one shared helper)'}: ${r.processes} processes, ${r.total_rss_mb} MB resident (ps), ${r.total_footprint_mb} MB footprint (Activity Monitor), ${r.board_connections} Convex connections; per chat ${r.per_chat_rss_mb} MB resident, ${r.per_chat_footprint_mb} MB footprint`;
  console.log(line(before));
  console.log(line(after));
  if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify({ at: new Date().toISOString(), node: process.version, before, after }, null, 2));
} finally {
  await stopDaemon({ home });
  await team.cleanup([team.owner]);
  fs.rmSync(scratch, { recursive: true, force: true });
}
process.exit(0);
