// Speaking up first, from the laptop's side (convex/speakUp.ts keeps the limits). When Claude changes a file, this finds
// the teammates it touches:
//   - someone's area on the team's list (`acme/web/src/checkout`: the project's full name on its remote, then the folder)
//   - what a teammate asked, told or answered THIS person about in the last week, and tasks this person gave them, when
//     they name the file, its folder or the branch
//   - a teammate with commits on this branch that aren't on the main branch
// Only inside a project on the team's list, matched by its exact address (github.com/acme/web). In any other nothing is
// looked at and nobody is named, whoever worked there or wrote about it: a person's own projects, or a client's, are
// nobody else's business. And a heads-up can go only to someone named here a moment ago (allow, takePermit).
// It happens here, not on the board: the board never hears which files a person works on. And it answers with names, why,
// and the matching part of Claude's own path: a word a teammate wrote never leaves this file, so nothing they write can
// reach a chat with tools on.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { anyApi as api } from 'convex/server';
import { cleanName } from '../plugin/hooks/core.js';
import { addressOf, remoteParts } from '../convex/projects.js';
import { TelepathyError, hiddenError, olderBoard } from './client.js';
import { readCodeRed } from './code-red.js';
import { sha256 } from './crypto.js';
import { touchProject } from './touch-id.js';

const DAY = 86_400_000;
const LOOK_MS = 60_000; // how long what the board said is used before it's read again
const PLACE_MS = 30_000; // and what git said
const OLD_BOARD_MS = 600_000; // a board without heads-ups is asked again this often: its owner may have updated it
export const AT_ONCE = 3; // teammates named to Claude after one change
const FILES = 200; // looked at after one command
const FIRST_WAIT_MS = 1000; // for the board, once: a board that can't be reached never holds up someone's work
const SLOW_MS = 600_000; // a project whose changes take git too long to list isn't asked about again for this long
const THIS_BRANCH = 'this branch'; // said instead of its name, which anyone could have chosen
const THIS_PROJECT = 'this project'; // someone whose area is all of it
const PERMIT_MS = 600_000; // how long someone named can be told: a piece of work may be finished first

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
/**
 * Puts a project on the team's list, or takes it off. The owner agrees each time, with their Touch ID in a window that
 * names it, and the board checks that: an agent can make the window appear, and can't answer it. `onAsk(team)` is called
 * right before it shows. Nothing to change: no window.
 */
export async function setProject(c, project, listed, onAsk) {
  const now = await look(c);
  const r = await readCodeRed(c).catch(e => {
    throw e?.code === 'no-answer' ? new TelepathyError('no-answer', 'The team’s board didn’t answer. Nothing changed.') : e;
  });
  if (!r.may.on || !r.on_with) throw new TelepathyError('forbidden', 'Nothing changed. Only the team’s owner keeps the list of projects.');
  if (now.projects.includes(project) === listed) return { ok: true, project, listed, changed: false };
  const yes = await touchProject(c, r.on_with, { project, listed }, onAsk);
  return onNewBoard(c, c.call('mutation', api.speakUp.setProject, { project, listed, ...yes }));
}
/** `project`: the listed project it's about. The board refuses one that isn't on the team's list. */
export const giveHeadsUp = (c, to, text, { project = '', ...opts } = {}) => onNewBoard(c, c.send(to, text, { ...opts, kind: 'note', headsUp: { project } }));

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

// ---------- Whom it may go to ----------

const permits = home => path.join(home, 'speak-up-permits');
/** These teammates were just named to an agent: each may get one heads-up about that project, in the next ten minutes. */
export function allow(home, touches, now = Date.now()) {
  if (!touches.length) return;
  fs.mkdirSync(permits(home), { recursive: true, mode: 0o700 });
  for (const t of touches)
    if (/^[\w-]{1,64}$/.test(t.id)) fs.writeFileSync(path.join(permits(home), `${t.id}.${sha256(t.project).slice(0, 16)}`), JSON.stringify({ project: t.project, at: now }), { mode: 0o600 });
}
/** Uses up the newest one for this person: the project it's about, or null. Whoever removes the file has it, once. */
export function takePermit(home, id, now = Date.now()) {
  let files = [];
  try {
    files = fs.readdirSync(permits(home)).map(f => path.join(permits(home), f));
  } catch {}
  const good = [];
  for (const f of files)
    try {
      const p = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (!(p.at > now - PERMIT_MS && p.at <= now + 1000)) fs.rmSync(f, { force: true });
      else if (path.basename(f).startsWith(`${id}.`)) good.push({ ...p, f });
    } catch {}
  for (const p of good.sort((a, b) => b.at - a.at))
    try {
      fs.unlinkSync(p.f);
      return p.project;
    } catch {}
  return null;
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

/** The server an ssh name goes to, by the person's own ~/.ssh/config: someone with two accounts gives one a name of its own
 * (git@github-work:acme/web). ssh says, without connecting. Null when it wouldn't. Three seconds, as a busy laptop's
 * first ssh of the day can take more than one. */
const sshServer = name =>
  /^[A-Za-z0-9][\w.-]*$/.test(name) ? new Promise(resolve => execFile('ssh', ['-G', name], { timeout: 3000 }, (e, out) => resolve(/^hostname (\S+)$/m.exec(out ?? '')?.[1] ?? null))) : null;

/** A project's exact address, from what its remote says: github.com/acme/web, however it's written. Null for one that
 * isn't on a server (a folder on this laptop), or whose address is anything but plain. */
export async function addressIn(remote) {
  const p = remoteParts(remote);
  return p?.ssh ? addressOf(remote, (await sshServer(p.host)) ?? undefined) : addressOf(remote);
}

/** The project a folder is in, from git: its root, its address and the last two parts of that (acme, web), and, for one
 * `wanted` says is of use, the branch and who has commits on it that aren't on the main one (two weeks back). Null
 * outside git, and for one with no remote on a server, or several and none called origin. */
export async function projectOf(dir, wanted = () => true) {
  const root = await git(dir, 'rev-parse', '--show-toplevel');
  if (!root) return null;
  const remotes = ((await git(root, 'remote')) ?? '').split('\n').filter(Boolean);
  const remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : null;
  const address = remote && (await addressIn(await git(root, 'remote', 'get-url', remote)));
  if (!address) return null;
  const [owner, name] = address.split('/').slice(-2);
  if (!wanted(address)) return { root, address, owner, name, branch: null, authors: [] };
  const [branch, head] = await Promise.all([git(root, 'symbolic-ref', '--short', '-q', 'HEAD'), git(root, 'symbolic-ref', '--short', '-q', `refs/remotes/${remote}/HEAD`)]);
  let authors = [];
  if (branch && !MAIN.has(branch.toLowerCase())) {
    let main = null;
    for (const ref of [head, 'origin/main', 'origin/master', 'main', 'master'])
      if (ref && (await git(root, 'rev-parse', '--verify', '-q', `${ref}^{commit}`))) {
        main = ref;
        break;
      }
    if (main) authors = [...new Set(((await git(root, '-c', 'log.showSignature=false', 'log', '--no-merges', '--since=14.days', '-n', '50', '--format=%an', 'HEAD', '--not', main)) ?? '').split('\n').filter(Boolean))];
  }
  return { root, address, owner, name, branch: branch || null, authors };
}

/**
 * The files of the project at `root` that changed since `since` and aren't committed: what a command just did, whichever
 * way it did it (sed, a script, a move). A file it took away counts when its folder changed since. Never one that belongs
 * to another project kept inside this one's folder. Not seen: a change the same command also committed, one outside git,
 * and one deeper inside a folder that git doesn't know yet, unless that folder is new too (looking there is what makes
 * this slow). Null when git took too long or wouldn't say.
 */
export async function changedSince(root, since) {
  // Two paths for a file that moved: its new one, then its old one, both of them places it touched.
  const out = await gitOut(root, 1000, 'status', '--porcelain=v1', '-z', '-unormal', '--ignore-submodules');
  if (out === null) return null;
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
  const changed = files.filter(f => (at(path.join(root, f)) ?? at(path.dirname(path.join(root, f))) ?? 0) >= since);
  // A folder git doesn't know yet is one line here, "deep/", whatever is in it: which files, git says when asked.
  const folders = changed.filter(f => f.endsWith('/')).slice(0, FILES);
  const inside = folders.length ? await gitOut(root, 1000, '--literal-pathspecs', 'ls-files', '-z', '--others', '--exclude-standard', '--', ...folders) : '';
  if (inside === null) return null;
  const known = changed.filter(f => !f.endsWith('/')).map(f => path.join(root, f));
  const found = inside.split('\0').filter(Boolean).map(f => path.join(root, f)).filter(f => (at(f) ?? 0) >= since);
  const own = [];
  for (const f of [...known, ...found]) if (own.length < FILES && isOwn(root, f)) own.push(f);
  return own;
}

/** Whether a file is the project's own, and not another one's (a client's, cloned somewhere inside the team's): going up
 * from it, the first folder with a .git is `root`. However deep, and the same answer git gives for a file changed by hand. */
function isOwn(root, f) {
  for (let dir = f; path.relative(root, dir); dir = path.dirname(dir)) if (dir === path.dirname(dir) || fs.existsSync(path.join(dir, '.git'))) return false;
  return true;
}

/** Where a file is, in parts: ['web', 'src', 'checkout', 'pay.ts'] in the project `web`. */
export function placeIn(file, project) {
  const dir = folderOf(file);
  let real = path.resolve(file);
  try {
    // git answers with real paths (/private/tmp for /tmp).
    real = path.join(fs.realpathSync(dir), path.relative(dir, real));
  } catch {}
  const { address, owner, name, branch, authors } = project;
  return { address, owner, name, parts: [name, ...path.relative(project.root, real).split(path.sep)], branch, authors };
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
/** The part of this place an area names, or null. An area starts with its project's full name (acme/web), so the same
 * folder in another project is never meant. */
export function inArea(area, place) {
  const segs = area.split('/').filter(Boolean);
  const all = [place.owner, ...place.parts];
  // The file itself may be named with or without its ending.
  const hit = segs.length >= 2 && segs.length <= all.length && segs.every((s, k) => same(s, all[k]) || (k > 1 && k === all.length - 1 && same(s, stem(all[k]))));
  if (!hit) return null;
  return segs.length === 2 ? THIS_PROJECT : all.slice(2, segs.length).join('/');
}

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

/** The one teammate a commit's author is: exactly the same name. Two could be meant: nobody. */
function authorOf(author, people) {
  const hits = people.filter(p => same(cleanName(p.name), cleanName(author)));
  return hits.length === 1 ? hits[0] : null;
}

/** Whether a project is on the team's list, by its exact address. Nothing else counts: not who worked there, not what
 * anyone wrote. Told only that a teammate looks after a folder, Claude once wrote to them about a client's project. */
export const isListed = (address, board) => !!address && (board?.projects ?? []).includes(address);

const RANK = { area: 0, branch: 1, task: 2, question: 3, note: 4 };

/**
 * Who a change at `place` touches: [{ id, name, why, match, project, key }], the strongest reason for each, strongest first
 * (`key`: the same thing again, for whoever keeps track). `board`:
 * what speakUp.look said, with every recent message this laptop has read. Left out: this person, agents and guests,
 * anyone who muted them, and anyone they already wrote to about it in the last day. Nobody at all in
 * a project that isn't on the team's list. Whoever shows them names AT_ONCE.
 */
export function touching(place, { me, people, board, now = Date.now() }) {
  if (!isListed(place.address, board)) return [];
  const project = place.address;
  const team = Object.fromEntries(people.filter(p => p.id !== me && !p.agent_of && p.role !== 'guest').filter(p => !board.muted_by?.includes(p.id)).map(p => [p.id, p]));
  const found = new Map();
  const add = (id, why, match) => {
    if (!match || !team[id]) return;
    if (!found.has(id) || RANK[why] < RANK[found.get(id).why]) found.set(id, { id, name: cleanName(team[id].name), why, match, project, key: [id, project, match === THIS_BRANCH ? place.branch : match].join(' ') });
  };
  for (const a of board.areas ?? []) for (const x of a.areas) add(a.person, 'area', inArea(x, place));
  for (const author of place.authors) add(authorOf(author, people)?.id, 'branch', THIS_BRANCH);
  for (const t of board.tasks ?? []) if (['waiting', 'running', 'blocked', 'done'].includes(t.state)) add(t.to, 'task', namedIn(t.text, place));
  for (const m of board.recent ?? []) if (m.to === me) add(m.from, m.kind === 'question' ? 'question' : 'note', namedIn(m.text, place));
  for (const m of board.recent ?? []) {
    // They know: this person, or a chat of theirs, wrote to them about it today. Naming the branch tells them of the
    // branch only: someone's own folder that changes on it later is news to them.
    const t = m.from === me && m.sent_at > now - DAY ? found.get(m.to) : null;
    if (!t) continue;
    const branch = t.match === THIS_BRANCH;
    if (namedIn(m.text, branch ? place : { ...place, branch: null }) || (!branch && m.text.toLowerCase().includes(t.match.toLowerCase()))) found.delete(m.to);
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
  constructor({ home, look: ask, people, me, told = () => toldSpeakUp(home), now = Date.now }) {
    Object.assign(this, { told, ask, people, me, now, board: null, at: 0, projects: new Map(), slow: new Map() });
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
    const project = projectOf(dir, address => isListed(address, this.board));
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
    return this.ready && this.board.projects?.length > 0 && this.board.left > 0 && this.told();
  }

  /** Who a command run in one of `dirs` since `since` touches, from the files it changed there. */
  async touchesSince(dirs, since) {
    const there = [...new Set(dirs)].map(d => String(d ?? '').replace(/^~(?=\/|$)/, os.homedir())).filter(d => path.isAbsolute(d)).slice(0, 3);
    if (!there.length || !Number.isFinite(since) || !(await this.open())) return [];
    // One look at each project, however many of its folders the command touched. Whether it's on the team's list comes
    // first, from what's already known: in one that isn't, git isn't asked what changed at all.
    const projects = new Map((await Promise.all(there.map(d => this.project(d)))).filter(p => p && isListed(p.address, this.board)).map(p => [p.root, p]));
    const found = await Promise.all([...projects.values()].map(async p => ((await this.changed(p.root, since)) ?? []).flatMap(f => this.touched(f, p))));
    return strongest(found.flat());
  }
  /** What changed there, unless git was too slow about it a moment ago: then commands there aren't held up again. */
  async changed(root, since) {
    if (this.slow.get(root) > this.now()) return null;
    const files = await changedSince(root, since);
    if (!files) this.slow.set(root, this.now() + SLOW_MS);
    return files;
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
