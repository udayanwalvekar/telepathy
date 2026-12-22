// Speaking up first, from the laptop's side (convex/speakUp.ts keeps the limits). When Claude changes a file, this finds
// the teammates it touches:
//   - someone's area on the team's list (`checkout`, `web/src/checkout`)
//   - what a teammate asked, told or answered THIS person about in the last week, and tasks this person gave them, when
//     they name the file, its folder or the branch
//   - a teammate with commits on this branch that aren't on the main branch
// Only in a project the team works on together: in git, with a remote, and either a teammate has commits in it or the
// team's list names it. The person's own projects, or another company's, are nobody else's business.
// It happens here, not on the board: the board never hears which files a person works on. And it answers with names, why,
// and the matching part of Claude's own path: a word a teammate wrote never leaves this file, so nothing they write can
// reach a chat with tools on.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { anyApi as api } from 'convex/server';
import { cleanName } from '../plugin/hooks/core.js';
import { TelepathyError, hiddenError, olderBoard } from './client.js';

const DAY = 86_400_000;
const LOOK_MS = 60_000; // how long what the board said is used before it's read again
const PLACE_MS = 30_000; // and what git said
const OLD_BOARD_MS = 600_000; // a board without heads-ups is asked again this often: its owner may have updated it
export const AT_ONCE = 3; // teammates named to Claude after one change
const FILES = 200; // looked at after one command
const FIRST_WAIT_MS = 1000; // for the board, once: a board that can't be reached never holds up someone's work
const THIS_BRANCH = 'this branch'; // said instead of its name, which anyone could have chosen

export const NO_SPEAK_UP = 'Your team’s board can’t take heads-ups yet. Its owner updates it with: telepathy setup. Nothing was sent.';
const oldBoard = () => new TelepathyError('no-speak-up', NO_SPEAK_UP);
const namesIt = e => /Could not find public function/i.test(String(e?.message ?? '')) || olderBoard(e, 'headsUp');

export async function look(c, since) {
  try {
    return await c.call('query', api.speakUp.look, since ? { since } : {});
  } catch (e) {
    throw namesIt(e) || hiddenError(e) ? oldBoard() : e;
  }
}
/** A board from before heads-ups: said plainly. Never sent as an ordinary note instead: that would skip every limit. A
 * production board says only "Server Error", for a real fault too, so it's asked something only a board with heads-ups
 * can answer: if it does, the fault is said as it is. */
async function onNewBoard(c, p) {
  try {
    return await p;
  } catch (e) {
    if (namesIt(e)) throw oldBoard();
    if (hiddenError(e)) await look(c);
    throw e;
  }
}
export const setSpeakUp = (c, on) => onNewBoard(c, c.call('mutation', api.speakUp.set, { on }));
export const setMute = (c, who, muted) => onNewBoard(c, c.call('mutation', api.speakUp.mute, { who, muted }));
export const setAreas = (c, person, areas) => onNewBoard(c, c.call('mutation', api.speakUp.setAreas, { person, areas }));
export const giveHeadsUp = (c, to, text, opts = {}) => onNewBoard(c, c.send(to, text, { ...opts, kind: 'note', headsUp: true }));

// ---------- Told once ----------

const stateFile = home => path.join(home, 'speak-up.json');
export function toldSpeakUp(home) {
  try {
    return Number.isFinite(JSON.parse(fs.readFileSync(stateFile(home), 'utf8')).told);
  } catch {
    return false;
  }
}
/** The person has been told: from now on Claude hears who its changes touch. */
export function markToldSpeakUp(home, now = Date.now()) {
  if (!toldSpeakUp(home)) fs.writeFileSync(stateFile(home), JSON.stringify({ told: now }), { mode: 0o600 });
}

// ---------- Where a file is ----------

const gitOut = (dir, timeout, ...args) =>
  new Promise(resolve =>
    execFile('git', ['--no-pager', '-c', 'core.fsmonitor=false', '-C', dir, ...args], { timeout, maxBuffer: 1 << 22, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }, (e, out) => resolve(e ? null : out)),
  );
const git = async (dir, ...args) => (await gitOut(dir, 3000, ...args))?.trim() ?? null;

/** The nearest folder of a file that exists (Claude may just have made the file, or be about to). */
function folderOf(file) {
  let dir = path.dirname(path.resolve(file));
  while (dir !== path.dirname(dir) && !fs.existsSync(dir)) dir = path.dirname(dir);
  return dir;
}

const MAIN = new Set(['main', 'master', 'trunk', 'develop', 'development', 'dev', 'staging', 'production', 'release', 'head']);

/** The project a folder is in, from git: its root, its name (as its remote calls it), the branch, and who else has
 * commits on that branch that aren't on the main one (two weeks back). Null outside git, and for one with no remote. */
async function projectOf(dir) {
  const root = await git(dir, 'rev-parse', '--show-toplevel');
  if (!root) return null;
  const [branch, remote, head] = await Promise.all([
    git(root, 'symbolic-ref', '--short', '-q', 'HEAD'),
    git(root, 'remote', 'get-url', 'origin').then(async u => u || git(root, 'remote', 'get-url', ((await git(root, 'remote')) ?? '').split('\n')[0] || 'origin')),
    git(root, 'symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD'),
  ]);
  if (!remote) return null;
  const name = remote.split(/[/:]/).filter(Boolean).at(-1)?.replace(/\.git$/, '') || path.basename(root);
  const names = async (...a) => [...new Set(((await git(root, '-c', 'log.showSignature=false', 'log', '--format=%an', ...a)) ?? '').split('\n').filter(Boolean))];
  let authors = [];
  if (branch && !MAIN.has(branch.toLowerCase())) {
    let main = null;
    for (const ref of [head, 'origin/main', 'origin/master', 'main', 'master'])
      if (ref && (await git(root, 'rev-parse', '--verify', '-q', `${ref}^{commit}`))) {
        main = ref;
        break;
      }
    if (main) authors = await names('--no-merges', '--since=14.days', '-n', '50', 'HEAD', '--not', main);
  }
  return { root, name, branch: branch || null, authors, worked: await names('-n', '1000') };
}

/**
 * The files in the project at `root` that changed since `since` and aren't committed: what a command just did, whichever way
 * it did it (sed, a script, a move). A file it took away counts when its folder changed since. Not seen: a change the
 * same command also committed, and one outside git.
 */
export async function changedSince(root, since) {
  // Two paths for a file that moved: its new one, then its old one, both of them places it touched.
  const out = await gitOut(root, 1500, 'status', '--porcelain=v1', '-z', '-uall', '--ignore-submodules');
  if (!out) return [];
  const files = [];
  const pieces = out.split('\0').filter(Boolean);
  for (let i = 0; i < pieces.length; i++) {
    files.push(pieces[i].slice(3));
    if (/^(R|C|.R|.C)/.test(pieces[i])) files.push(pieces[++i]);
  }
  const at = f => {
    try {
      const s = fs.lstatSync(f);
      return Math.max(s.mtimeMs, s.ctimeMs);
    } catch {
      return null;
    }
  };
  return files.map(f => path.join(root, f)).filter(f => (at(f) ?? at(path.dirname(f)) ?? 0) >= since).slice(0, FILES);
}

/** Where a file is, in parts: ['web', 'src', 'checkout', 'pay.ts'] in the project `web`. */
export function placeIn(file, project) {
  const dir = folderOf(file);
  let real = path.resolve(file);
  try {
    // git answers with real paths (/private/tmp for /tmp).
    real = path.join(fs.realpathSync(dir), path.relative(dir, real));
  } catch {}
  return { parts: [project.name, ...path.relative(project.root, real).split(path.sep)], branch: project.branch, authors: project.authors, worked: project.worked };
}

// ---------- Does it touch? ----------

const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const stem = s => s.replace(/(?!^)\.[A-Za-z0-9.]+$/, '');

/** Where `segs` sit side by side in `parts` (the last one with or without its ending): that piece of `parts`, or null. */
function piece(parts, segs) {
  for (let i = 0; i + segs.length <= parts.length; i++)
    if (segs.every((s, j) => same(parts[i + j], s) || (i + j === parts.length - 1 && same(stem(parts[i + j]), s)))) return parts.slice(i, i + segs.length).join('/');
  return null;
}
export const inArea = (area, place) => piece(place.parts, area.split('/').filter(Boolean));

// Names nearly every project has: naming one says nothing about which work is meant.
const COMMON = new Set(
  ('src lib app apps packages package test tests spec specs docs doc public dist build main index home page pages route routes layout component components util utils helper helpers type types ' +
    'style styles config configs setup script scripts common shared core server client clients model models service services hook hooks asset assets image images readme changelog license makefile dockerfile ' +
    'schema constants static files file data name names text notes note message messages users user team teams project projects documents desktop downloads library work code repo').split(' '),
);
const distinct = s => !COMMON.has(stem(s).toLowerCase());

/** The part of this place a message names (the file, a folder of it, a path into it, or "this branch"), or null. What
 * comes back is always the place's own spelling, never the message's. */
export function namedIn(text, place) {
  const { parts, branch } = place;
  const inside = parts.slice(1); // the project's own name alone names everything in it
  const file = parts.at(-1);
  for (const raw of String(text ?? '').split(/[\s"'`“”‘’()[\]{}<>,;|*]+/)) {
    const token = raw.replace(/[.:!?]+$/, '').replace(/(:\d+)+$/, '');
    if (!token) continue;
    if (branch && !MAIN.has(branch.toLowerCase()) && /[-/_\d]/.test(branch) && branch.length >= 4 && same(token, branch)) return THIS_BRANCH;
    const segs = token.split('/').filter(s => s && s !== '.' && s !== '..');
    // A path into this one: at least two parts of it side by side, one of them its own (a link's or a full path's end counts).
    for (let i = 0; i + 2 <= segs.length; i++) {
      const hit = piece(parts, segs.slice(i));
      if (hit && hit.split('/').some(distinct)) return hit;
    }
    if (segs.length !== 1) continue;
    const [one] = segs;
    if (same(one, file) && /\./.test(file) && distinct(file)) return file;
    // One plain word that is a folder's or the file's whole name: "the checkout page" and src/checkout/.
    if (one.length >= 5) {
      const hit = inside.find((p, i) => distinct(p) && (same(p, one) || (i === inside.length - 1 && same(stem(p), one))));
      if (hit) return hit === file ? stem(hit) : hit;
    }
  }
  return null;
}

/** The one teammate a commit's author is: the same name, or a team name that's only a first name. Two could be meant: nobody. */
function authorOf(author, people) {
  const words = s => cleanName(s).toLowerCase().split(' ');
  const a = words(author);
  const hits = people.filter(p => {
    const n = words(p.name);
    return n.join(' ') === a.join(' ') || (n.length === 1 && n[0] === a[0]);
  });
  return hits.length === 1 ? hits[0] : null;
}

const RANK = { area: 0, branch: 1, task: 2, question: 3, note: 4 };

/**
 * Who a change at `place` touches: [{ id, name, why, match, project, key }], the strongest reason for each, strongest first
 * (`key`: the same thing again, for whoever keeps track). `board`:
 * what speakUp.look said, with every recent message this laptop has read. Left out: this person, agents and guests,
 * anyone who muted them, and anyone they already wrote to about it in the last day. Nobody at all in a project the team
 * doesn't work on together. Whoever shows them names AT_ONCE.
 */
export function touching(place, { me, people, board, now = Date.now() }) {
  const mates = people.filter(p => p.id !== me && !p.agent_of && p.role !== 'guest');
  const listed = (board.areas ?? []).some(a => a.areas.some(x => same(x.split('/')[0], place.parts[0])));
  if (!listed && !place.worked.some(author => mates.includes(authorOf(author, people)))) return [];
  const team = Object.fromEntries(mates.filter(p => !board.muted_by?.includes(p.id)).map(p => [p.id, p]));
  const found = new Map();
  const add = (id, why, match) => {
    if (!match || !team[id]) return;
    if (!found.has(id) || RANK[why] < RANK[found.get(id).why]) found.set(id, { id, name: cleanName(team[id].name), why, match, project: place.parts[0], key: [id, place.parts[0], match === THIS_BRANCH ? place.branch : match].join(' ') });
  };
  for (const a of board.areas ?? []) for (const x of a.areas) add(a.person, 'area', inArea(x, place));
  for (const author of place.authors) add(authorOf(author, people)?.id, 'branch', THIS_BRANCH);
  for (const t of board.tasks ?? []) if (['waiting', 'running', 'blocked', 'done'].includes(t.state)) add(t.to, 'task', namedIn(t.text, place));
  for (const m of board.recent ?? []) if (m.to === me) add(m.from, m.kind === 'question' ? 'question' : 'note', namedIn(m.text, place));
  for (const m of board.recent ?? []) {
    // They know: this person, or a chat of theirs, wrote to them about it today.
    const t = m.from === me && m.sent_at > now - DAY ? found.get(m.to) : null;
    if (t && (namedIn(m.text, place) || (t.match !== THIS_BRANCH && m.text.toLowerCase().includes(t.match.toLowerCase())))) found.delete(m.to);
  }
  return strongest([...found.values()]);
}

/** One for each person, the strongest reason first. */
function strongest(list) {
  const best = new Map();
  for (const t of list) if (!best.has(t.id) || RANK[t.why] < RANK[best.get(t.id).why]) best.set(t.id, t);
  return [...best.values()].sort((a, b) => RANK[a.why] - RANK[b.why]);
}

/** Keeps what the board said for a minute, and what git said for half of one, so asking after every change costs next to
 * nothing. Shared by every chat on the laptop (src/line.js). */
export class Lookout {
  constructor({ home, look: ask, people, me, now = Date.now }) {
    Object.assign(this, { home, ask, people, me, now, board: null, at: 0, projects: new Map() });
  }

  /** Reads the board again when what we have is a minute old: only messages since the last one. */
  async refresh() {
    if (this.reading) return this.reading;
    if (this.at && this.now() - this.at < (this.board?.old ? OLD_BOARD_MS : LOOK_MS)) return;
    this.reading = (async () => {
      try {
        const had = this.board?.recent ?? [];
        // From a minute before the newest one: laptops' clocks differ by up to that, so one may land behind another.
        const since = had.length ? Math.max(...had.map(m => m.sent_at)) - 60_000 : 0;
        const b = await this.ask(since || undefined);
        const got = new Set(b.recent.map(m => m.id));
        this.board = { ...b, recent: [...b.recent, ...had.filter(m => !got.has(m.id) && m.sent_at > this.now() - 7 * DAY)] };
        this.at = this.now();
        this.team = (await this.people()).people;
      } catch (e) {
        if (e?.code === 'no-speak-up') this.board = { old: true, on: false };
        // The board away: what we have goes on being used, and it's tried again in a minute.
        this.at = this.now();
      } finally {
        this.reading = null;
      }
    })();
    return this.reading;
  }

  get ready() {
    return !!this.board?.on && !!this.team;
  }

  async project(dir) {
    const was = this.projects.get(dir);
    if (was && this.now() - was.at < PLACE_MS) return was.project;
    const project = projectOf(dir);
    this.projects.set(dir, { at: this.now(), project });
    if (this.projects.size > 200) this.projects.delete(this.projects.keys().next().value);
    return project;
  }

  /** Whether Claude may hear of anyone: not while it's switched off, none are left today, or the person hasn't been told. */
  async open() {
    // The first time waits for the board, briefly; after that what we have answers at once, and is read again behind it.
    const read = this.refresh();
    if (!this.board && !this.waited) {
      await Promise.race([read, new Promise(r => setTimeout(r, FIRST_WAIT_MS).unref())]);
      this.waited = true;
    }
    return this.ready && this.board.left > 0 && toldSpeakUp(this.home);
  }

  /** Who a command run in one of `dirs` since `since` touches, from the files it changed there. */
  async touchesSince(dirs, since) {
    const there = [...new Set(dirs)].map(d => String(d ?? '').replace(/^~(?=\/|$)/, os.homedir())).filter(d => path.isAbsolute(d)).slice(0, 3);
    if (!there.length || !Number.isFinite(since) || !(await this.open())) return [];
    // One look at each project, however many of its folders the command touched.
    const projects = new Map((await Promise.all(there.map(d => this.project(d)))).filter(Boolean).map(p => [p.root, p]));
    const found = await Promise.all([...projects.values()].map(async p => (await changedSince(p.root, since)).flatMap(f => this.touched(f, p))));
    return strongest(found.flat());
  }

  /** Who a change to `file` touches (see touching). */
  async touches(file) {
    if (!path.isAbsolute(String(file ?? '')) || !(await this.open())) return [];
    const project = await this.project(folderOf(file));
    return project ? this.touched(file, project) : [];
  }
  touched(file, project) {
    return touching(placeIn(file, project), { me: this.me, people: this.team, board: this.board, now: this.now() });
  }
}
