// Reading teammates' words into an agent's chat. `telepathy read`, `inbox` and `answers` show what teammates wrote only
// with --text. In a terminal (a person reading), that's all it takes. Run by an agent (no terminal), the words go into
// that agent's context, where they could steer it: so the command shows them only when the chat's Telepathy add-on has
// just switched that chat's tools off until the person types their next message. The add-on says so by asking its
// helper (`telepathy line`, started by that chat's Claude Code) for a grant: a file named after the chat's Claude Code
// process, good for one read within a minute. The command looks for a grant from one of its own parent processes and
// uses it up. Codex and other agents have no add-on, so they get counts and names, never the words.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const GRANT_MS = 60_000;
const grantFile = (home, pid) => path.join(home, 'grants', `${Number(pid)}.json`);

/** The add-on's helper: this chat (Claude Code process `pid`) has its tools off; one read of teammates' words may go in. */
export function grantText(home, pid, ms = GRANT_MS) {
  fs.mkdirSync(path.join(home, 'grants'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(grantFile(home, pid), JSON.stringify({ pid: Number(pid), until: Date.now() + ms }), { mode: 0o600 });
}

/** This process's parents, nearest first (from one `ps`). */
export function ancestors(pid = process.pid) {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 5000 });
  const parent = new Map();
  for (const line of (r.stdout ?? '').split('\n')) {
    const [a, b] = line.trim().split(/\s+/).map(Number);
    if (a) parent.set(a, b);
  }
  const out = [];
  for (let p = parent.get(pid); p && p > 1 && out.length < 40; p = parent.get(p)) out.push(p);
  return out;
}

/** Uses up a grant made for one of this process's parents. True when there was one, still good. */
export function takeGrant(home, parents = ancestors()) {
  for (const p of parents) {
    const f = grantFile(home, p);
    let g;
    try {
      g = JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
      continue;
    }
    try {
      fs.rmSync(f); // one read per grant: whoever removes it has it
    } catch {
      continue;
    }
    if (g?.pid === p && g.until > Date.now()) return true;
  }
  return false;
}
