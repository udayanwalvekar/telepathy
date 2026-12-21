// This laptop's shared inbox: one folder every open chat reads, so a note shows in each open chat and only one of
// them takes it. A chat takes a note by creating its <id>.taken file; the file system lets exactly one creation
// win, whichever chat or Claude account it comes from. The other chats see the file and drop the card.
//
//   <id>.json    the note as it arrived (written once, by whichever chat's line got it first)
//   <id>.taken   which chat holds it: { session, pid, how, at }; released when that chat closes or the note is put off
//   <id>.later   put off for everyone until { until }
//   <id>.done    dealt with: { how, session, at }; gone from every chat
import fs from 'node:fs';
import path from 'node:path';

const ID = /^[A-Za-z0-9_-]{1,64}$/; // whatever ids the board makes, as long as they are safe file names
const readJson = f => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

export class Inbox {
  constructor(dir, { session, pid = process.pid, now = () => Date.now(), isAlive = alive } = {}) {
    this.dir = dir;
    this.session = session;
    this.pid = pid;
    this.now = now;
    this.isAlive = isAlive;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  file(id, ext) {
    if (!ID.test(id)) throw new Error('Not a note id');
    return path.join(this.dir, `${id}.${ext}`);
  }

  /** Creates a file only if it isn't there. True when this call made it. */
  create(f, data) {
    try {
      fs.writeFileSync(f, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (e) {
      if (e.code === 'EEXIST') return false;
      throw e;
    }
  }

  /** Keeps a note that arrived. Several chats' lines get the same note: the first keeps it, the rest change nothing. */
  add(note) {
    return this.create(this.file(note.id, 'json'), { ...note, received_at: this.now() });
  }

  holder(id) {
    const t = readJson(this.file(id, 'taken'));
    // A chat that closed without letting go (it crashed) holds nothing.
    if (t && t.session !== this.session && !this.isAlive(t.pid)) return null;
    return t;
  }

  isDone(id) {
    return fs.existsSync(this.file(id, 'done'));
  }

  /** This chat takes the note. False when another open chat has it, or it was dealt with. */
  take(id, how) {
    if (!fs.existsSync(this.file(id, 'json')) || this.isDone(id)) return false;
    const mine = { session: this.session, pid: this.pid, how, at: this.now() };
    if (this.create(this.file(id, 'taken'), mine)) return true;
    const t = readJson(this.file(id, 'taken'));
    if (t?.session === this.session) return true;
    if (t && this.isAlive(t.pid)) return false;
    // Its holder is gone: take it over, still one winner. Move the dead chat's file aside; if what moved is no longer
    // that file (another chat took it over a moment ago), put it back and lose.
    const taken = this.file(id, 'taken');
    const aside = `${taken}.${this.pid}.${Date.now()}`;
    try {
      fs.renameSync(taken, aside);
    } catch {
      return false;
    }
    const moved = readJson(aside);
    if (moved?.session !== t?.session || moved?.pid !== t?.pid) {
      try {
        fs.linkSync(aside, taken);
      } catch {}
      fs.rmSync(aside, { force: true });
      return false;
    }
    fs.rmSync(aside, { force: true });
    return this.create(taken, mine);
  }

  /** Dealt with, by this chat: gone from every chat. Only the chat holding it can close it. */
  done(id, how) {
    if (this.holder(id)?.session !== this.session) return false;
    this.create(this.file(id, 'done'), { how, session: this.session, at: this.now() });
    fs.rmSync(this.file(id, 'taken'), { force: true });
    return true;
  }

  /** Put off for an hour (or until `until`), in every chat. Lets go of it if this chat held it. */
  later(id, until = this.now() + 3600_000) {
    if (this.isDone(id)) return false;
    const h = this.holder(id);
    if (h && h.session !== this.session) return false;
    fs.writeFileSync(this.file(id, 'later'), JSON.stringify({ until, session: this.session }), { mode: 0o600 });
    if (h) fs.rmSync(this.file(id, 'taken'), { force: true });
    return true;
  }

  /** Lets go of every note this chat took and didn't finish, so the other chats show them again. */
  release() {
    for (const f of fs.readdirSync(this.dir).filter(f => f.endsWith('.taken'))) {
      const t = readJson(path.join(this.dir, f));
      if (t?.session === this.session) fs.rmSync(path.join(this.dir, f), { force: true });
    }
  }

  note(id) {
    return readJson(this.file(id, 'json'));
  }

  /**
   * What this chat shows: every note not dealt with, not held by another open chat and not put off, oldest first.
   * `mine` marks the ones this chat holds.
   */
  view() {
    const out = [];
    for (const f of fs.readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue;
      const id = f.slice(0, -5);
      if (!ID.test(id) || this.isDone(id)) continue;
      const h = this.holder(id);
      if (h && h.session !== this.session) continue;
      const later = readJson(this.file(id, 'later'));
      if (!h && later && later.until > this.now()) continue;
      const n = this.note(id);
      if (n) out.push({ ...n, mine: !!h });
    }
    return out.sort((a, b) => a.sent_at - b.sent_at);
  }

  /** When the next note put off comes back, so a chat can show it then. */
  nextLater() {
    let next = Infinity;
    for (const f of fs.readdirSync(this.dir))
      if (f.endsWith('.later')) {
        const l = readJson(path.join(this.dir, f));
        if (l && l.until > this.now()) next = Math.min(next, l.until);
      }
    return next;
  }

  /** Forgets notes dealt with more than `days` ago. */
  prune(days = 30) {
    const cut = this.now() - days * 86400_000;
    for (const f of fs.readdirSync(this.dir).filter(f => f.endsWith('.done'))) {
      const d = readJson(path.join(this.dir, f));
      if (d && d.at < cut) {
        const id = f.slice(0, -5);
        for (const ext of ['json', 'taken', 'later', 'done']) fs.rmSync(path.join(this.dir, `${id}.${ext}`), { force: true });
      }
    }
  }
}
