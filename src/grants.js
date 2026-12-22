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

function processes() {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8', timeout: 5000 });
  const parent = new Map();
  const comm = new Map();
  for (const line of (r.stdout ?? '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) {
      parent.set(Number(m[1]), Number(m[2]));
      comm.set(Number(m[1]), m[3]);
    }
  }
  return { parent, comm };
}

/** This process's parents, nearest first (from one `ps`). */
export function ancestors(pid = process.pid) {
  const { parent } = processes();
  const out = [];
  for (let p = parent.get(pid); p && p > 1 && out.length < 40; p = parent.get(p)) out.push(p);
  return out;
}

/** The chat's own Claude Code process, for its helper (whose parent it normally is): the nearest of `pid` and its
 * parents that is Claude Code, else `pid`. A grant goes to that one process, never to a shell or terminal above it,
 * which other programs share. */
export function chatProcess(pid = process.ppid) {
  const { parent, comm } = processes();
  for (let p = pid, n = 0; p && p > 1 && n < 6; p = parent.get(p), n++) if (/claude/i.test(comm.get(p) ?? '')) return p;
  return pid;
}

/** The Claude Code chat this command runs in: the nearest of its parents that is Claude Code, or null (a terminal, a
 * script). A receipt for a note it sends is said in that chat. */
export function chatAbove(pid = process.pid) {
  try {
    const { parent, comm } = processes();
    for (let p = parent.get(pid), n = 0; p && p > 1 && n < 12; p = parent.get(p), n++) if (/claude/i.test(comm.get(p) ?? '')) return p;
  } catch {}
  return null;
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
