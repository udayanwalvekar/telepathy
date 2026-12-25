// The laptop side: this laptop's key, its pass, and the live line, which checks every message itself.
// The add-on and the command talk only through this class, so what's behind it can change.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ConvexClient } from 'convex/browser';
import { anyApi } from 'convex/server';
import { cleanName } from '../plugin/hooks/core.js';
import { plainProjectLine } from '../convex/projects.js';
import { boardCan, boardHas, readBoard } from './board-version.js';
import { joinText, messageText, newId, newKeyPair, newTraceparent, newVouchSecret, pairCodeOf, sha256, signInText, signText, traceMid, traceOf, verifyText, vouchKeyFrom, vouchText, vouchedText, waitText } from './crypto.js';

export const homeDir = () => process.env.TELEPATHY_HOME || path.join(os.homedir(), '.telepathy');
const file = (dir, name) => path.join(dir, name);
const api = anyApi;
// The team's project can send its own server logs to clients (a dev deployment does): a refused sign-in would print a
// scary stack trace in the person's terminal. Telepathy says what went wrong itself; TELEPATHY_DEBUG=1 shows them.
const CONVEX_LOGS = process.env.TELEPATHY_DEBUG === '1';

function readJson(f, fallback) {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return fallback;
  }
}
function writePrivate(f, data) {
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  fs.writeFileSync(f, JSON.stringify(data, null, 2), { mode: 0o600 });
}

export class TelepathyError extends Error {
  constructor(code, message, { retryAfter, why, holder, state, next_at } = {}) {
    super(message);
    this.code = code;
    if (retryAfter) this.retryAfter = retryAfter;
    // A task's refusal (convex/tasks.ts): why, which chat of this laptop's has it, and the state it's in.
    if (why) this.why = why;
    if (holder) this.holder = holder;
    if (state) this.state = state;
    // No heads-up left today: when the next can go (convex/speakUp.ts).
    if (next_at) this.next_at = next_at;
  }
}
/** Convex's errors carry {code, message} from the team's functions (and how long to wait, for "slow down"). */
const wrap = e => {
  const d = e?.data;
  if (d && typeof d === 'object' && d.code) return new TelepathyError(d.code, d.message, { retryAfter: d.retryAfter, why: d.why, holder: d.holder, state: d.state, next_at: d.next_at });
  return new TelepathyError('error', e?.message ?? String(e));
};

/** How long this laptop remembers a message it took, and how old a message may be when it first arrives. A message
 * older than the team's default retention can't be a new one: it's refused as a replay. */
export const SEEN_DAYS = 90;
const SEEN_MS = SEEN_DAYS * 86_400_000;
const FRESH_MS = SEEN_MS - 86_400_000;

/**
 * Every message this laptop took, by id, kept on disk (~/.telepathy/seen, one empty file per message, dated by when it
 * was sent) so a message the team's project sends again, after a restart too, is refused as a replay. Shared by every
 * chat and listener on the laptop. Pruned after 90 days; anything that old is refused anyway.
 */
export class Seen {
  constructor(dir) {
    this.dir = dir;
  }
  file(id) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(id))) throw new TelepathyError('bad-id', 'Not a message id');
    return path.join(this.dir, id);
  }
  has(id) {
    try {
      return fs.existsSync(this.file(id));
    } catch {
      return true; // an id that can't be a file name is never handed on
    }
  }
  add(id, sentAt = Date.now()) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(this.file(id), '', { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const t = new Date(Math.min(Number(sentAt) || Date.now(), Date.now()));
    try {
      fs.utimesSync(this.file(id), t, t);
    } catch {}
  }
  prune(now = Date.now()) {
    let names = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const n of names)
      try {
        if (fs.statSync(path.join(this.dir, n)).mtimeMs < now - SEEN_MS) fs.rmSync(path.join(this.dir, n), { force: true });
      } catch {}
  }
}

/**
 * The keys this laptop pinned (~/.telepathy/pins.json): for each laptop id, whose it is (person_id), its key, when it
 * was first seen and whether it's trusted. A teammate's first laptop is trusted on first sight. A laptop that shows up
 * later for someone who already has one is trusted when an active, trusted laptop of theirs vouched for it
 * (vouchHolds; `vouched_by`), else it's a new laptop until the person says `telepathy trust` (`by_hand`). A laptop seen
 * cut off is remembered as `removed`, for good, whatever the team's list says later.
 */
export function readPins(dir) {
  const raw = readJson(file(dir, 'pins.json'), {});
  const pins = {};
  for (const [id, p] of Object.entries(raw ?? {}))
    if (typeof p === 'string') pins[id] = { key: p, person_id: null, trusted: true, first_seen: 0 };
    else if (p && typeof p === 'object' && typeof p.key === 'string') pins[id] = p;
  return pins;
}

/** Where a team's board page is served, if the team's project didn't say: Convex's cloud projects serve pages from
 * .convex.site; a local one from the port after its own. */
export function siteFor(url) {
  const u = new URL(url);
  if (u.hostname.endsWith('.convex.cloud')) return url.replace('.convex.cloud', '.convex.site');
  if (u.port) u.port = String(Number(u.port) + 1);
  return u.origin;
}

/** A one-use invite code, made here: only its hash goes to the team. 128 random bits: the invite is the key. */
export const newInviteCode = () => 'tp_' + randomBytes(16).toString('hex');
/** Whether the team's board turned a call away only because it's older than this laptop and doesn't know `field`. */
/** A production board keeps its errors to itself: a laptop hears only "Server Error", also when what it asked for is
 * something an older board doesn't know. */
export const hiddenError = e => /\bServer Error\s*(?:Called by client\s*)?$/.test(String(e?.message ?? ''));
export const olderBoard = (e, field) => new RegExp('extra field `?' + field + '\\b', 'i').test(String(e?.message ?? ''));
/** How long an invite works (convex/lib.ts INVITE_MS), and how long after it its vouch still counts (VOUCH_GRACE_MS). */
export const INVITE_MS = 24 * 3600_000;
export const VOUCH_GRACE_MS = 7 * 24 * 3600_000;

/** The invite code (tp_…, it goes to the team's project) and, for another laptop of someone's, the vouch secret
 * (tpv_…, it never does) in whatever was pasted. */
export function parseToken(text) {
  const words = String(text ?? '').split(/[\s"'<>()#]+/);
  return {
    code: words.find(w => /^tp_[0-9a-f]{32}$/.test(w)) ?? null,
    secret: words.find(w => /^tpv_[0-9a-f]{32}$/.test(w)) ?? null,
  };
}

/** The vouch keys this laptop has seen used, each for the one laptop it vouched for (~/.telepathy/vouches.json), or
 * SPOILED once a key was shown for a second laptop: it never vouches for anything again here. */
const readVouches = dir => readJson(file(dir, 'vouches.json'), {}) ?? {};
const SPOILED = '!spoiled';

/** What a line the board wrote itself says where a teammate's words aren't safe (a chat with tools on, a card's
 * title, an agent's command output): fixed words and the name from the team's list, never the laptop's label, which
 * the joiner typed. The label shows on the board page and with --text. A project's address is shown when it's plain. */
export function boardWords(m, nameOf) {
  const line = m.system ?? m.board_line;
  if (line === 'projects') return plainProjectLine(m.text) ?? 'The team’s list of projects changed';
  if (line === 'permissions') return `${nameOf(m.from)} changed what they allow`;
  if (line !== 'joined') return 'The board wrote a line';
  return m.from === m.to ? 'A new laptop of yours joined' : `A new laptop joined for ${nameOf(m.from)}`;
}

/**
 * Whether a teammate's laptop `d` (from the team's list) was vouched for by another laptop of the same person that this
 * laptop already trusts: that laptop's pinned key signed the one-time key, and the one-time key signed `d`'s key. Never
 * the team's word: a vouch key used for more than one laptop, or a vouching laptop that's been cut off, counts for none.
 */
export function vouchHolds(d, pins, devices, { vouches = {}, now = Date.now() } = {}) {
  const v = d?.vouch;
  if (!v || typeof v !== 'object' || ![v.by, v.key, v.sig, v.proof].every(x => typeof x === 'string')) return false;
  // Past its signed end, a vouch grants nothing new.
  if (!(typeof v.until === 'number' && now <= v.until)) return false;
  // A one-time key vouches for one laptop: two in today's list, or another one seen before, and it counts for none.
  if (devices.filter(x => x.vouch?.key === v.key).length !== 1) return false;
  if (vouches[v.key] && vouches[v.key] !== d.id) return false;
  // The laptop vouched for must be on the team now, not just "not cut off".
  if (d.status !== 'active' || pins[d.id]?.removed) return false;
  const by = pins[v.by];
  if (!by || by.trusted !== true || by.removed || by.person_id !== d.person_id || v.by === d.id) return false;
  const issuer = devices.find(x => x.id === v.by);
  if (!issuer || issuer.status !== 'active' || issuer.person_id !== d.person_id) return false;
  return (
    verifyText(by.key, vouchText({ pid: d.person_id, key: v.key, until: v.until }), v.sig) &&
    verifyText(v.key, vouchedText({ did: d.id, publicKey: d.public_key, key: v.key }), v.proof)
  );
}

/** A name as people type it, for comparing: any case, accents off, one space between words, no "@" in front and no
 * "'s" after ("Kabir's"). */
const fold = s =>
  String(s ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .normalize('NFKC')
    .toLowerCase()
    .trim()
    .replace(/^@/, '')
    .replace(/[’']s$/u, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Who a typed name means, forgiving but never a guess: an id, a full name or a first name, in any case and without
 * accents; else the one first name that starts with it (five letters or more: "madha"); else the same without a
 * trailing "ji" ("Madhavji"). Among teammates first, then you ("me" is always you). Returns every person that matched at
 * the first step that matched anyone: one is the answer, two or more means ask which, none means nobody.
 */
export function matchPerson(people, who, meId = null) {
  const raw = String(who ?? '').trim();
  const want = fold(raw);
  const me = people.filter(p => p.id === meId);
  if (meId && (want === 'me' || want === 'myself')) return me;
  const first = p => fold(p.name).split(' ')[0];
  const steps = (list, w) => [
    list.filter(p => p.id === raw),
    list.filter(p => fold(p.name) === w),
    list.filter(p => first(p) === w),
    w.length >= 5 ? list.filter(p => first(p).startsWith(w)) : [],
  ];
  const find = (list, w) => steps(list, w).find(hits => hits.length) ?? [];
  const among = list => {
    const hits = find(list, want);
    return hits.length || !/\S\s*ji$/.test(want) ? hits : find(list, want.replace(/\s*ji$/, ''));
  };
  const others = among(people.filter(p => p.id !== meId));
  return others.length ? others : among(me);
}

/** Notes this laptop sent from a chat (~/.telepathy/sent/<id>.json: { chat, at }), so a receipt for one is said in the
 * chat that sent it, and nowhere else. Kept 30 days. */
const SENT_DAYS = 30;
export const sentDir = dir => path.join(dir, 'sent');
export function sentFrom(dir, id) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(id))) return null;
  return readJson(path.join(sentDir(dir), `${id}.json`), null);
}
function keepSent(dir, id, chat) {
  try {
    fs.mkdirSync(sentDir(dir), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(sentDir(dir), `${id}.json`), JSON.stringify({ chat: Number(chat), at: Date.now() }), { mode: 0o600 });
  } catch {}
}
function pruneSent(dir, now = Date.now()) {
  let names = [];
  try {
    names = fs.readdirSync(sentDir(dir));
  } catch {
    return;
  }
  for (const n of names)
    try {
      if (fs.statSync(path.join(sentDir(dir), n)).mtimeMs < now - SENT_DAYS * 86_400_000) fs.rmSync(path.join(sentDir(dir), n), { force: true });
    } catch {}
}

/** Where this laptop's live reads of its own records reached (~/.telepathy/receipts.json, tasks.json: the board's time
 * of the last one taken). A laptop with none yet starts a day back. */
const RECEIPT_START_MS = 24 * 3600_000;

/**
 * A live read of the person's own records changed after a time (`fn` answers { status, [list]: [...], last, more }),
 * each handed to onItem once (by keyOf), from where this laptop left off (cursor file `name`). It starts a few seconds
 * before that, so a change written with an earlier time than one already read (a sweep that finished late) still comes.
 * The board gives fifty at a time: past a full page it reads the next one too, and keeps the full one open, so a late
 * change is heard wherever it lands. Once it has handed on twenty, it opens again from the newest, so it stays small.
 * open() with the client's current pass; close() ends it.
 */
const FOLLOW_OVERLAP_MS = 15_000;
export function follower(c, fn, name, list, keyOf, onItem, stopped) {
  let reached = c.cursor(name); // the newest time taken
  let taken = 0;
  const done = new Set();
  const pages = [];
  const close = () => pages.splice(0).forEach(end => end());
  const page = from => {
    let closed = false;
    let went = false; // on to the next page, once
    const sub = c.convex.onUpdate(
      fn,
      { pass: c.pass, since: from },
      res => {
        if (stopped() || closed || res?.status !== 'ok') return;
        let last = reached;
        for (const r of res[list] ?? []) {
          if (done.has(keyOf(r))) continue;
          done.add(keyOf(r));
          taken++;
          try {
            onItem(r);
          } catch {}
          last = Math.max(last, r.at);
        }
        // With more to come, the board's own `last` is where it's safe to go on from (it re-reads its boundary);
        // otherwise the newest taken here.
        const next = res.more ? Math.max(reached, res.last ?? reached) : Math.max(last, res.last ?? last);
        if (next > reached) c.keepCursor(name, (reached = next));
        if (taken >= 20) return open();
        if (!res.more || went) return;
        went = true;
        page(Math.max(from + 1, res.last ?? 0)); // always a step on, even when a whole page has one time
      },
      () => {},
    );
    pages.push(() => {
      if (!closed) {
        closed = true;
        sub();
      }
    });
  };
  const open = () => {
    close();
    taken = 0;
    if (!stopped()) page(Math.max(0, reached - FOLLOW_OVERLAP_MS));
  };
  return { open, close };
}

export class Client {
  constructor(dir = homeDir()) {
    this.dir = dir;
    this.identity = readJson(file(dir, 'identity.json'), null);
    this.pass = null;
    this._convex = null;
    // A pass from an earlier run of `telepathy` on this laptop, while it has a while left: each command an agent runs
    // is its own process, and signing in for every one would cost a Convex call and run into the sign-in limit.
    const saved = this.identity ? readJson(file(dir, 'pass.json'), null) : null;
    if (saved?.did === this.identity?.did && saved?.pass && saved.expiresAt - 5 * 60_000 > Date.now()) this.pass = saved.pass;
  }

  get joined() {
    return !!this.identity?.did;
  }

  get convex() {
    if (!this._convex) this._convex = new ConvexClient(this.identity.url, { unsavedChangesWarning: false, logger: CONVEX_LOGS });
    return this._convex;
  }

  async close() {
    await this._convex?.close();
    this._convex = null;
  }

  /** Joins a team with an invite. The key pair is made here, and the private half never leaves this laptop. `site` is
   * where the team's project serves its pages (the board, invites), when it isn't the usual next door to `url`. */
  async join(url, invite, { name, label = os.hostname(), site, version, can } = {}) {
    // The key and ids are kept before asking, so if the answer is lost on the way back (the join went through), the
    // next try finds this laptop already on the team instead of being locked out by its own used invite.
    const pendingFile = file(this.dir, 'joining.json');
    let j = readJson(pendingFile, null);
    if (!j || j.url !== url) {
      j = { url, ...newKeyPair(), pid: newId('p_'), did: newId('d_') };
      writePrivate(pendingFile, j);
    }
    // Only the code goes to the team's project. Another laptop of someone's also has their old laptop's vouch secret:
    // this laptop's key, signed with the one-time key made from it, lets teammates trust it without asking anyone.
    const { code, secret } = parseToken(invite);
    if (!code) throw new TelepathyError('bad-invite', 'That isn’t an invite code. Paste the whole invite line.');
    invite = code;
    const time = Date.now();
    const proof = signText(j.privateKey, joinText({ invite, publicKey: j.publicKey, time }));
    let vouchProof;
    if (secret) {
      const vk = vouchKeyFrom(secret);
      vouchProof = signText(vk.privateKey, vouchedText({ did: j.did, publicKey: j.publicKey, key: vk.publicKey }));
    }
    // A board older than 0.1.2 doesn't know vouches: it's joined the old way. Its version says which (`version` and `can`,
    // from its invite page, else asked here); when it can't be asked, an error that names the field, or a production
    // board's bare "Server Error", says the same.
    const board = version !== undefined && can !== undefined ? { version, can } : await readBoard(site ?? siteFor(url));
    const has = vouchProof ? boardHas(version !== undefined ? version : board?.version, 'invites') : false;
    let vouching = !!vouchProof && has !== false;
    // Whether this laptop can ask its person what they let the team do (permissions, below), and this board keeps it.
    let asking = boardCan(board, 'permissions') !== false;
    const c = new ConvexClient(url, { unsavedChangesWarning: false, logger: CONVEX_LOGS });
    const args = { invite, publicKey: j.publicKey, name, label, time, proof, pid: j.pid, did: j.did };
    let out;
    try {
      // Each thing a board may not know is left out once it says so: its error names it, or it's a production board's bare
      // "Server Error" and what it is couldn't be asked before (it's asked again now). Only a vouch or the question is lost
      // going the old way: teammates check the laptop's code by hand, and its person is asked later.
      for (;;)
        try {
          out = await c.action(api.auth.join, { ...args, ...(vouching ? { vouchProof } : {}), ...(asking ? { asks: true } : {}) });
          break;
        } catch (e) {
          const now = hiddenError(e) && (vouching || asking) ? await readBoard(site ?? siteFor(url)) : null;
          const noVouch = vouching && (olderBoard(e, 'vouchProof') || (now !== null && has === null && boardHas(now?.version, 'invites') !== true));
          const noAsk = asking && (olderBoard(e, 'asks') || (now !== null && !board && boardCan(now, 'permissions') !== true));
          if (!noVouch && !noAsk) throw e;
          if (noVouch) vouching = false;
          if (noAsk) asking = false;
        }
    } catch (e) {
      const err = wrap(e);
      if (err.code === 'bad-invite' || err.code === 'exists') {
        const resumed = await this.resumeJoin(url, { name, site });
        if (resumed) return resumed;
      }
      throw err;
    } finally {
      await c.close();
    }
    this._keep({ url, site, did: out.did, pid: out.pid, name: out.name, publicKey: j.publicKey, privateKey: j.privateKey });
    return {
      status: out.status,
      pairCode: out.pairCode,
      person: { id: out.pid, name: out.name, role: out.role },
      // A board older than 0.1.2 doesn't say these.
      inviteKind: out.inviteKind ?? null,
      invitedBy: out.invitedBy ?? null,
      vouched: !!out.vouched,
      // Whether the board told whoever made the invite, in a line of its own.
      told: !!out.told,
    };
  }

  _keep({ url, site, did, pid, name, publicKey, privateKey }) {
    this.identity = { url, ...(site ? { site } : {}), did, pid, name, publicKey, privateKey };
    writePrivate(file(this.dir, 'identity.json'), this.identity);
    fs.rmSync(file(this.dir, 'joining.json'), { force: true });
  }

  /**
   * Finishes a join whose answer never arrived: if the key kept for it is on the team (it can sign in, or it waits for
   * approval), this laptop takes that place. Returns what join() would have, or null.
   */
  async resumeJoin(url, { name, site } = {}) {
    const j = readJson(file(this.dir, 'joining.json'), null);
    if (!j || j.url !== url) return null;
    const probe = new Client(this.dir);
    probe.identity = { url, did: j.did, pid: j.pid, publicKey: j.publicKey, privateKey: j.privateKey };
    let status;
    try {
      await probe.signIn();
      status = 'active';
    } catch (e) {
      status = e.code === 'pending' ? 'pending' : null;
    } finally {
      await probe.close();
    }
    if (!status) return null;
    this._keep({ url, site, did: j.did, pid: j.pid, name: name ?? null, publicKey: j.publicKey, privateKey: j.privateKey });
    return { status, pairCode: pairCodeOf(j.publicKey), person: { id: j.pid, name: name ?? null }, resumed: true };
  }

  /** Signs in with this laptop's key and gets a pass for 12 hours. Only the pass's hash leaves the laptop. */
  async signIn() {
    if (!this.joined) throw new TelepathyError('not-joined', 'This laptop hasn’t joined a team yet');
    const pass = randomBytes(32).toString('hex');
    const passHash = sha256(pass);
    const time = Date.now();
    const nonce = randomBytes(16).toString('hex');
    const sig = signText(this.identity.privateKey, signInText({ did: this.identity.did, passHash, time, nonce }));
    let out;
    try {
      out = await this.convex.action(api.auth.signIn, { did: this.identity.did, passHash, time, nonce, sig });
    } catch (e) {
      throw wrap(e);
    }
    this.pass = pass;
    try {
      writePrivate(file(this.dir, 'pass.json'), { did: this.identity.did, pass, expiresAt: out?.expiresAt ?? 0 });
    } catch {}
    return pass;
  }

  /** Runs one of the team's functions with this laptop's pass, signing in again once if the pass has ended. */
  async call(kind, fn, args = {}, retried = false) {
    if (!this.pass) await this.signIn();
    try {
      const out = await this.convex[kind](fn, { pass: this.pass, ...args });
      if (out && typeof out === 'object' && out.status && out.status !== 'ok') {
        if (out.status === 'no-pass' && !retried) {
          this.pass = null;
          return this.call(kind, fn, args, true);
        }
        throw new TelepathyError(out.status, out.status === 'cut-off' ? 'This laptop has been cut off from the team' : out.status);
      }
      return out;
    } catch (e) {
      const err = e instanceof TelepathyError ? e : wrap(e);
      if (err.code === 'no-pass' && !retried) {
        this.pass = null;
        return this.call(kind, fn, args, true);
      }
      throw err;
    }
  }

  me() {
    return this.call('query', api.team.me);
  }

  /**
   * Everyone on the team, and each laptop's key, pinned with its person the first time it's seen. A pin never changes
   * after that: a key or a person the team's project swaps later fails the check on every message.
   */
  async people() {
    const out = await this.call('query', api.team.people);
    const had = fs.existsSync(file(this.dir, 'pins.json'));
    const pins = readPins(this.dir);
    const vouches = readVouches(this.dir);
    let changed = false;
    let vouchesChanged = false;
    const now = Date.now();
    // A laptop seen cut off stays cut off here, whatever the list says later.
    for (const d of out.devices)
      if (d.status === 'removed' && pins[d.id] && !pins[d.id].removed) {
        pins[d.id].removed = true;
        changed = true;
      }
    for (const d of out.devices) {
      const p = pins[d.id];
      if (p && p.person_id === null && p.key === d.public_key) {
        // A pin from before pins named their person: the key was already trusted, the person is taken now.
        p.person_id = d.person_id;
        changed = true;
      }
      if (p) continue;
      // Trusted on first sight: every laptop the first time this laptop looks, this laptop's own, and a teammate's
      // first laptop. Another laptop for someone who already has one is new until the person trusts it.
      const known = Object.values(pins).some(x => x.person_id === d.person_id);
      const trusted = d.status !== 'removed' && (!had || d.id === this.identity?.did || !known);
      pins[d.id] = { person_id: d.person_id, key: d.public_key, first_seen: now, trusted, ...(d.status === 'removed' ? { removed: true } : {}) };
      changed = true;
    }
    // A one-time key shown for a second laptop (now, or against the one it was kept with) is spoiled for good: every
    // trust that came from it, for both laptops, goes. Trust a person gave by hand stays.
    for (const d of out.devices) {
      const k = d.vouch?.key;
      if (!k || vouches[k] === SPOILED) continue;
      const twice = out.devices.filter(x => x.vouch?.key === k).length > 1;
      if (twice || (vouches[k] && vouches[k] !== d.id)) {
        vouches[k] = SPOILED;
        vouchesChanged = true;
      }
    }
    // Trust that came only from a vouch is checked again on every look: it goes if the laptop that vouched has been
    // cut off or is no longer trusted here, if the laptop vouched for isn't active, or if its vouch key was spoiled.
    for (let more = true; more; ) {
      more = false;
      for (const [id, p] of Object.entries(pins)) {
        if (!p.trusted || !p.vouched_by || p.by_hand) continue;
        const by = pins[p.vouched_by];
        const issuer = out.devices.find(x => x.id === p.vouched_by);
        const self = out.devices.find(x => x.id === id);
        const key = p.vouch_key ?? self?.vouch?.key;
        if (by?.trusted === true && !by.removed && issuer?.status === 'active' && self?.status === 'active' && !p.removed && !(key && vouches[key] === SPOILED))
          continue;
        p.trusted = false;
        changed = more = true;
      }
    }
    // A laptop an active, trusted laptop of the same person vouched for is trusted too (and one it vouched for, and so
    // on). Each vouch key is kept, for good, with the one laptop it vouched for.
    for (let more = true; more; ) {
      more = false;
      for (const d of out.devices) {
        const p = pins[d.id];
        if (!p || p.trusted || p.removed || p.key !== d.public_key || p.person_id !== d.person_id) continue;
        if (!vouchHolds(d, pins, out.devices, { vouches, now })) continue;
        if (vouches[d.vouch.key] === SPOILED) continue;
        p.trusted = true;
        p.vouched_by = d.vouch.by;
        p.vouch_key = d.vouch.key;
        if (vouches[d.vouch.key] !== d.id) {
          vouches[d.vouch.key] = d.id;
          vouchesChanged = true;
        }
        changed = more = true;
      }
    }
    if (changed) writePrivate(file(this.dir, 'pins.json'), pins);
    if (vouchesChanged) writePrivate(file(this.dir, 'vouches.json'), vouches);
    this._people = out;
    return out;
  }

  /** Trusts pinned laptops: by pairing code, or every new laptop of a person. Returns what it trusted. */
  async trust(who) {
    await this.people().catch(() => {});
    const pins = readPins(this.dir);
    const w = String(who ?? '').trim();
    let hits;
    if (/^\d{3}-\d{3}$/.test(w)) hits = Object.entries(pins).filter(([, p]) => pairCodeOf(p.key) === w);
    else {
      const p = await this.findPerson(w);
      hits = Object.entries(pins).filter(([, x]) => x.person_id === p.id && !x.trusted);
    }
    if (!hits.length) throw new TelepathyError('not-found', `No new laptop matches "${w}"`);
    for (const [, p] of hits) {
      p.trusted = true;
      p.by_hand = true;
    }
    writePrivate(file(this.dir, 'pins.json'), pins);
    const names = Object.fromEntries((this._people?.people ?? []).map(p => [p.id, p.name]));
    return hits.map(([id, p]) => ({ id, person_id: p.person_id, person: names[p.person_id] ?? null, code: pairCodeOf(p.key) }));
  }

  /** Finds a teammate by what someone typed (see matchPerson). Two or more matches: ask which, never guess; none: say who
   * is on the team. */
  async findPerson(who) {
    const { people } = this._people ?? (await this.people());
    const hits = matchPerson(people, who, this.identity?.pid);
    if (hits.length === 1) return hits[0];
    const list = ps => ps.map(p => cleanName(p.name)).join(', ');
    const said = cleanName(String(who ?? ''));
    throw new TelepathyError(
      'no-person',
      hits.length
        ? `More than one person matches "${said}": ${list(hits)}. Say which one.`
        : `Nobody on the team matches "${said}". On the team: ${list(people) || 'nobody yet'}.`,
    );
  }

  /**
   * Sends a message. `chat`: the Claude Code chat it was sent from (its process), so a receipt is said there. A reply to
   * a task this person got also says which chat it's from (`session`) and may say how the task ended (`ends`: done,
   * blocked or failed); a board without tasks keeps neither, and the words still go. `trace`: the trace it belongs to
   * (32 hex; a reply passes its parent's); without one it starts its own. The message's id is made from the trace, so
   * its proof covers it (crypto.js traceMid). `headsUp`: { project }: this person's agent sends it by itself, within its limits
   * (src/speak-up.js giveHeadsUp). `talk`: { id, ends? }, the talk of this laptop's it's part of (src/talks.js).
   */
  async send(to, text, { kind = 'note', replyTo = null, chat = null, session = null, ends = null, takeOver = null, trace = null, headsUp = null, talk = null } = {}) {
    const person = String(to).startsWith('p_') ? { id: to } : await this.findPerson(to);
    const traceparent = newTraceparent(trace);
    const m = { id: traceMid(traceparent), from: this.identity.pid, from_device: this.identity.did, to: person.id, kind, text, reply_to: replyTo, sent_at: Date.now() };
    const sig = signText(this.identity.privateKey, messageText(m));
    const args = { mid: m.id, to: m.to, kind, text, ...(replyTo ? { replyTo } : {}), sentAt: m.sent_at, sig, ...(headsUp ? { headsUp } : {}), ...(talk ? { talk } : {}) };
    const task = replyTo ? { ...(session ? { chat: String(session) } : {}), ...(ends ? { ends } : {}), ...(takeOver ? { takeOver: String(takeOver) } : {}) } : {};
    let out;
    try {
      out = await this.sendTraced({ ...args, ...task }, traceparent);
    } catch (e) {
      // A board without tasks turns the task fields away: by name on a dev board, as a bare "Server Error" on a
      // production one. The words still go.
      if (!Object.keys(task).length || (!hiddenError(e) && !Object.keys(task).some(f => olderBoard(e, f)))) throw e;
      out = { ...(await this.sendTraced(args, traceparent)), task_recorded: false };
    }
    if (chat) keepSent(this.dir, m.id, chat);
    return { ...out, trace: traceOf(out) };
  }

  /** A board from before traces refuses the traceparent (and in production doesn't say why): the same message (same id,
   * same proof, so it can't go twice) goes without it. If that works, the next ones do the same for an hour. */
  async sendTraced(args, trace) {
    if (this.noTraces > Date.now()) return this.call('mutation', api.messages.send, args);
    try {
      return await this.call('mutation', api.messages.send, { ...args, trace });
    } catch (e) {
      if (!olderBoard(e, 'trace') && !hiddenError(e)) throw e;
      const out = await this.call('mutation', api.messages.send, args);
      this.noTraces = Date.now() + 3600_000;
      return out;
    }
  }

  /** This person dealt with a message in Claude (how: read, replied or claude): it counts as seen, and its sender hears.
   * (`seen`, without a call, is this laptop's record of messages it took.) */
  async markSeen(id, how) {
    try {
      return await this.call('mutation', api.messages.seen, { id, how });
    } catch (e) {
      // A board older than 0.1.3 has no receipts. A production board says only "Server Error": its version decides.
      // Asked afresh: the owner may have updated the board since this connection last asked.
      if (/Could not find/i.test(String(e?.message ?? '')) || (hiddenError(e) && (await this.boardHas('receipts', { fresh: true })) === false))
        throw new TelepathyError('old-board', 'Your team’s board doesn’t have read receipts yet. They come when its owner updates it with telepathy setup.');
      throw e;
    }
  }

  /** The board's version, read once per connection (again after ten minutes): src/board-version.js. */
  board({ fresh = false, ms } = {}) {
    if (fresh || !this._boardVersion || this._boardVersion.at < Date.now() - 600_000)
      this._boardVersion = { at: Date.now(), board: readBoard(this.site, { ms }) };
    return this._boardVersion.board;
  }
  /** Whether the team's board has a feature (FEATURE_SINCE): true, false, or null when it couldn't be asked. */
  async boardHas(feature, opts) {
    return boardHas((await this.board(opts))?.version, feature);
  }
  /** Whether the board says it can do something (convex/version.ts CAN): true, false, or null when it couldn't be asked. */
  async boardCan(what, opts) {
    return boardCan(await this.board(opts), what);
  }

  /** Where a live read of this laptop's (receipts, tasks) reached: the board's time of the last one taken here. */
  cursor(name) {
    const r = readJson(file(this.dir, `${name}.json`), null);
    return r?.did === this.identity?.did && Number.isFinite(r?.since) ? r.since : Date.now() - RECEIPT_START_MS;
  }
  keepCursor(name, since) {
    try {
      writePrivate(file(this.dir, `${name}.json`), { did: this.identity.did, since });
    } catch {}
  }

  /**
   * Checks a message's own proof against the key pinned for its sender's laptop, and that the laptop is pinned as that
   * person's. A message arriving on the live line must be to this person too (`incoming`); one read from history must
   * be to or from this person. Returns { ok, why?, newDevice, deviceCode }: newDevice when the laptop is a new one for
   * someone who already had one, not yet trusted (`telepathy trust`).
   */
  async verify(m, { incoming = true, anyone = false } = {}) {
    // A line the board wrote itself carries no one's proof: it's never taken as a message from anyone.
    if (m.system) return { ok: false, why: 'board-line', boardLine: m.system };
    let pins = readPins(this.dir);
    if (!pins[m.from_device]) {
      await this.people().catch(() => {});
      pins = readPins(this.dir);
    }
    const pin = pins[m.from_device];
    const me = this.identity.pid;
    if (!pin) return { ok: false, why: 'unknown-laptop' };
    // Seen cut off once, it stays cut off here, whatever the team's list says later.
    if (pin.removed) return { ok: false, why: 'cut-off-laptop' };
    if (pin.person_id !== m.from) return { ok: false, why: 'not-their-laptop' };
    // `anyone`: the owner reading a conversation they aren't in. The proof covers who it's to as well, so it still can't
    // be relabelled.
    if (!anyone && (incoming ? m.to !== me : m.to !== me && m.from !== me)) return { ok: false, why: 'not-to-you' };
    if (!verifyText(pin.key, messageText(m), m.sig)) return { ok: false, why: 'bad-proof' };
    return { ok: true, newDevice: pin.trusted === false, deviceCode: pairCodeOf(pin.key) };
  }

  /** This laptop's record of the messages it took (see Seen). */
  get seen() {
    return (this._seen ??= new Seen(file(this.dir, 'seen')));
  }

  /**
   * One message from the live line: refused as a replay if this laptop took it before (or it's too old to be new),
   * else checked and handed on. `onMessage` must keep it (on disk) before it resolves: only then is it marked as taken
   * here and acknowledged, so a chat that closes halfway gets it again.
   */
  async receive(m, onMessage) {
    if (this.seen.has(m.id) || !(m.sent_at > Date.now() - FRESH_MS)) {
      if (!this.seen.has(m.id)) this.refused(m, 'too-old');
      await this.call('mutation', api.messages.ack, { id: m.id }).catch(() => {});
      return;
    }
    const v = await this.verify(m);
    await onMessage({
      ...m,
      trace: traceOf(m),
      verified: v.ok,
      ...(v.boardLine ? { board_line: v.boardLine } : v.ok ? {} : { proof_problem: v.why }),
      ...(v.newDevice ? { new_device: true, device_code: v.deviceCode } : {}),
    });
    this.seen.add(m.id, m.sent_at);
    await this.call('mutation', api.messages.ack, { id: m.id }).catch(() => {});
  }

  refused(m, why) {
    try {
      fs.appendFileSync(file(this.dir, 'refused.jsonl'), JSON.stringify({ at: Date.now(), id: m.id, from: m.from, why }) + '\n', { mode: 0o600 });
    } catch {}
  }

  /** Claims the answering of a question for this laptop: true for exactly one of a person's laptops. `draft` says the
   * answer will wait for its person's Send, which the board needs to hear from someone who doesn't let their agent
   * answer by itself (it refuses otherwise). */
  async claimAnswer(id, { draft = false, talks = false } = {}) {
    const more = talks ? { talks: true } : {}; // only for a question in a talk, so only to a board that has them
    // Without `draft` a claim says the answer may go by itself, so it's left out only for a board that's known not to ask
    // people: never on a guess.
    const say = draft && (await this.boardCan('permissions')) !== false;
    let r;
    try {
      r = await this.call('mutation', api.messages.claimAnswer, { id, ...(say ? { draft: true } : {}), ...more });
    } catch (e) {
      const since = draft && !say && e?.code === 'not-agreed'; // the board was updated since it was last asked what it can do
      if (!since && !(say && olderBoard(e, 'draft'))) throw e;
      if (since) this._boardVersion = null;
      r = await this.call('mutation', api.messages.claimAnswer, { id, ...(since ? { draft: true } : {}), ...more });
    }
    return !!r?.ok;
  }

  // ---------- Settling something with a teammate's agent (src/talks.js, convex/talks.ts) ----------

  /** Opens a talk: { ok, max }. A board from before talks says so in words. */
  async startTalk(tid, to) {
    try {
      return await this.call('mutation', api.talks.start, { tid, to });
    } catch (e) {
      throw await this.noTalks(e);
    }
  }
  /** One talk and its messages, oldest first: { talk, messages }. Each message's proof is still to be checked. */
  talk(id) {
    return this.call('query', api.talks.one, { id, fresh: Math.random() });
  }
  stopTalk(id) {
    return this.call('mutation', api.talks.stop, { id });
  }
  async talks() {
    try {
      return (await this.call('query', api.talks.list, { fresh: Math.random() })).talks;
    } catch (e) {
      throw await this.noTalks(e);
    }
  }
  /** The error, or that the board doesn't have talks yet when that's what it is. */
  async noTalks(e) {
    if (e?.code && e.code !== 'error') return e;
    if (!/Could not find/i.test(String(e?.message ?? '')) && (await this.boardCan('talks', { fresh: true })) !== false) return e;
    return new TelepathyError('old-board', 'Your team’s board doesn’t have this yet: its owner updates it with telepathy setup. Until then, ask with telepathy ask');
  }

  // ---------- What I let the team do (convex/consent.ts) ----------

  /** What applies to me and whether I still have to be asked, or null on a board that doesn't ask people. */
  permissions() {
    return this._ifAsked(api.consent.mine);
  }
  async _ifAsked(fn) {
    try {
      return await this.call('query', fn);
    } catch (e) {
      if (/Could not find/i.test(String(e?.message ?? '')) || (hiddenError(e) && (await this.boardCan('permissions', { fresh: true })) === false)) return null; // asked afresh: its owner may just have updated it
      throw e;
    }
  }
  /** Keeps what I said: `how` is summary, checklist, news or change (consent.set). */
  setPermissions({ how, terms, yes, no, emailOk }) {
    return this.call('mutation', api.consent.set, {
      how,
      terms,
      ...(yes?.length ? { yes } : {}),
      ...(no?.length ? { no } : {}),
      ...(emailOk !== undefined ? { emailOk } : {}),
    });
  }
  /** The owner: per person, what they don't allow. Null on a board that doesn't ask people. */
  everyonesPermissions() {
    return this._ifAsked(api.consent.everyone);
  }
  /** The owner: what the team asks people for (on, off), and its email endings (the whole list). */
  setTeamPermissions({ on, off, domains }) {
    return this.call('mutation', api.consent.setTeam, { ...(on?.length ? { on } : {}), ...(off?.length ? { off } : {}), ...(domains ? { domains } : {}) });
  }
  /** Someone's email, from the owner or an admin. */
  setEmail(id, email) {
    return this.call('mutation', api.consent.setEmail, { id, email });
  }

  /**
   * Opens the live line. Messages are taken one at a time, oldest first (see receive): checked, kept by onMessage, then
   * acknowledged, so this laptop's place only moves past a message once it's safe. A pass that ends is renewed. When
   * signing in fails (or the laptop still waits for its approval), it tries again after 2 seconds, then 4, 8 ... up to
   * a minute (or as long as the team's project says to wait). It stops for good when the laptop is cut off
   * (onClose(4003)) or its clock is off or its key no longer matches (onClose('clock' | 'bad-key')): trying again
   * wouldn't help. With clockRetry (ms), a clock that is off is said once and tried again that often, so the line comes
   * back by itself once the clock is right. `also()` opens something else on the same pass each time the line opens (the Code Red switch,
   * src/code-red.js) and returns its close. Returns stop().
   */
  connect(onMessage, { onReady, onClose, onReceipt, onTask, onPermissions, also, minWait = 2000, maxWait = 60_000, clockRetry = 0, heldUp = 30_000 } = {}) {
    let stopped = false;
    let clockOff = false;
    let unsubscribe = null;
    // Live reads that follow this person's own records from where this laptop left off: receipts for what they sent
    // (onReceipt({ id, to, kind, how, at })), and changes to their tasks (onTask({ id, from, to, here, state, at, how, why,
    // result }). A board without these has neither: nothing comes, nothing breaks.
    const follows = [
      onReceipt && follower(this, api.messages.receipts, 'receipts', 'receipts', r => r.id, onReceipt, () => stopped),
      onTask && follower(this, api.tasks.updates, 'tasks', 'tasks', t => `${t.id}:${t.state}:${t.at}`, onTask, () => stopped),
    ].filter(Boolean);
    // What this person lets the team do (consent.mine), each time it changes. A board that doesn't ask people never says.
    let closePermissions = null;
    const openPermissions = () => {
      if (!onPermissions || stopped) return;
      closePermissions = this.convex.onUpdate(
        api.consent.mine,
        { pass: this.pass },
        r => {
          if (stopped || r?.status !== 'ok') return;
          try {
            onPermissions(r);
          } catch {}
        },
        () => {},
      );
    };
    let wait = minWait;
    let timer = null;
    let signedInAt = 0;
    const handled = new Set();
    let latest = null;
    let draining = false;
    let again = false;
    const later = ms => {
      clearTimeout(timer);
      timer = setTimeout(() => !stopped && subscribe(), ms);
      timer.unref?.();
    };
    const backoff = (min = 0) => {
      const ms = Math.max(wait, min);
      wait = Math.min(wait * 2, maxWait);
      return ms;
    };
    const drain = async () => {
      if (draining) return void (again = true);
      draining = true;
      try {
        do {
          again = false;
          for (const m of latest ?? []) {
            if (stopped) return;
            if (handled.has(m.id)) continue;
            try {
              await this.receive(m, onMessage);
              handled.add(m.id);
            } catch {
              // Not kept (a full disk, say): nothing after it is taken either, and it's tried again shortly.
              clearTimeout(timer);
              timer = setTimeout(() => !stopped && drain(), backoff());
              timer.unref?.();
              return;
            }
          }
        } while (again && !stopped);
      } finally {
        draining = false;
      }
    };
    const subscribe = async () => {
      const asked = Date.now();
      try {
        if (!this.pass) {
          await this.signIn();
          signedInAt = Date.now();
        }
      } catch (e) {
        if (['cut-off', 'no-device'].includes(e.code)) {
          stopped = true;
          return onClose?.(4003);
        }
        // A laptop that joined and waits for its approval: the line opens once it's approved (it isn't cut off).
        if (e.code === 'pending') return later(backoff(5000));
        // Offline or asleep, a sign-in waits and arrives with an old time on it: that says nothing about the clock.
        if (e.code === 'stale' && Date.now() - asked >= heldUp) return later(minWait);
        if (e.code === 'stale' && clockRetry) {
          if (!clockOff) onClose?.('clock');
          clockOff = true;
          return later(clockRetry);
        }
        if (e.code === 'stale' || e.code === 'bad-proof') {
          stopped = true;
          return onClose?.(e.code === 'stale' ? 'clock' : 'bad-key');
        }
        return later(backoff(e.retryAfter ?? 0));
      }
      let first = true;
      const sub = this.convex.onUpdate(api.messages.pending, { pass: this.pass }, res => {
        if (stopped) return;
        if (res.status === 'no-pass') {
          unsubscribe?.();
          this.pass = null;
          // A pass refused right after it was made won't do better at once: wait before signing in again.
          return Date.now() - signedInAt < 10_000 ? later(backoff()) : subscribe();
        }
        if (res.status !== 'ok') {
          stopped = true;
          unsubscribe?.();
          return onClose?.(4003);
        }
        wait = minWait;
        if (first) {
          first = false;
          clockOff = false;
          onReady?.();
        }
        latest = res.messages;
        void drain();
      });
      const closeAlso = also?.();
      // Convex's own unsubscribe fails if called twice: a line can be closed by a cut-off and again by stop().
      let closed = false;
      unsubscribe = () => {
        if (!closed) {
          closed = true;
          sub();
          for (const f of follows) f.close();
          closePermissions?.();
          closePermissions = null;
          closeAlso?.();
        }
      };
      for (const f of follows) f.open();
      openPermissions();
    };
    this.seen.prune();
    pruneSent(this.dir);
    subscribe();
    return () => {
      stopped = true;
      clearTimeout(timer);
      unsubscribe?.();
    };
  }

  // The owner's and admins' tools. The team's functions decide who may use each.
  /**
   * Makes an invite. Returns { token, instant, expiresAt }: `token` is what goes in the invite line (the code, and for
   * another laptop of mine also the vouch secret after it). On a 0.1.2 board the line lets its user in at once, for a
   * day; a board older than that keeps its old terms (seven days, and their code to approve): `instant` says which.
   */
  async makeInvite({ kind = 'person', name, role, group, email, replaces } = {}) {
    const code = newInviteCode();
    // Another laptop of mine: this laptop vouches for whichever laptop joins with this line (see vouchHolds). The
    // secret stays in the line; only the one-time key's public half goes to the team.
    let secret = null;
    let vouch;
    if (kind === 'laptop') {
      secret = newVouchSecret();
      const key = vouchKeyFrom(secret).publicKey;
      const until = Date.now() + INVITE_MS + VOUCH_GRACE_MS;
      vouch = { key, until, sig: signText(this.identity.privateKey, vouchText({ pid: this.identity.pid, key, until })) };
    }
    const args = { hash: sha256(code), kind, name, role, group };
    // A board older than 0.1.2 knows none of these: the laptop joins the old way, and teammates trust it by hand. The
    // board's version says which; when it can't be asked, an error that names one of them, or a bare "Server Error".
    const has = await this.boardHas('invites');
    let out;
    try {
      if (has === false) throw Object.assign(new Error('older board'), { older: true });
      const make = withEmail => this.call('mutation', api.team.invite, { ...args, instant: true, ...(vouch ? { vouch } : {}), ...(replaces ? { replaces } : {}), ...(withEmail ? { email } : {}) });
      // A board that doesn't ask people what they allow takes no email either.
      const can = email ? await this.boardCan('permissions') : false;
      try {
        out = await make(can !== false);
      } catch (e) {
        if (can === false || !(olderBoard(e, 'email') || (can === null && hiddenError(e)))) throw e;
        out = await make(false);
      }
    } catch (e) {
      // A bare "Server Error" when the version couldn't be asked: asked again. A board that says it's older goes the old
      // way. One that still can't say does too, unless this line replaces another: the old way can't end that one.
      let older = e.older || ['instant', 'vouch', 'replaces'].some(f => olderBoard(e, f));
      if (!older && has === null && hiddenError(e)) {
        const now = await this.boardHas('invites', { fresh: true });
        older = now === false || (now === null && !replaces);
      }
      if (!older) throw e;
      out = await this.call('mutation', api.team.invite, args);
      secret = null;
    }
    return { token: secret ? `${code} ${secret}` : code, instant: out?.instant === true, expiresAt: out?.expiresAt ?? null };
  }
  /** An invite's token (see makeInvite). */
  async invite(opts = {}) {
    return (await this.makeInvite(opts)).token;
  }
  /** Where invites this person made stand, by their hashes (see team.inviteStates). */
  inviteStates(hashes) {
    return this.call('query', api.team.inviteStates, { hashes });
  }
  devices() {
    return this.call('query', api.team.devices);
  }
  /** Tells the board how this laptop's agent signs in, in one word (claude-login.js loginWord). A board that doesn't keep
   * it is never asked. Resolves whether it was told. */
  async keepsLogins(opts) {
    return (await this.boardCan('logins', opts)) === true;
  }
  async sayLogin(how) {
    if (!(await this.keepsLogins())) return false;
    await this.call('mutation', api.team.sayLogin, { how });
    return true;
  }
  /** For the owner: what each person's laptops said, or null on a board that doesn't keep it. */
  async logins(opts) {
    return (await this.keepsLogins(opts)) ? (await this.call('query', api.team.logins)).people : null;
  }
  /** A one-time link that opens this person's board in a browser: five minutes, one use. The token is made here and
   * goes in the link's fragment (#t=...), which browsers never send to a server; only its hash goes to the team. */
  async boardLink() {
    const token = randomBytes(24).toString('base64url');
    const hash = sha256(token);
    const { expiresAt, site } = await this.call('mutation', api.board.makeLink, { hash });
    const base = (site || this.site).replace(/\/+$/, '');
    return { url: `${base}/board#t=${token}`, expiresAt, hash };
  }
  /** What became of a board link: not opened, or opened (approved). */
  linkState(hash) {
    return this.call('query', api.board.linkState, { hash });
  }
  /** Where the team's project serves its pages. */
  get site() {
    return (this.identity?.site || siteFor(this.identity.url)).replace(/\/+$/, '');
  }
  /** The line a teammate pastes into their own Claude. The code rides in the link's #fragment, which no server log sees.
   * Another laptop's line also carries the vouch secret after the link, outside it: the invite page never reads it. */
  inviteLine(token) {
    const { code, secret } = parseToken(token);
    return `Join my team on Telepathy: ${this.site}/join#${code}${secret ? ` ${secret}` : ''}`;
  }
  /**
   * Waits, live, for this laptop's pairing code to be approved. Calls onStatus({ status, pairCode? }) on each change;
   * resolves with the final status: 'active', 'not-approved', 'cut-off', or 'timeout' after `ms`.
   */
  waitForApproval(onStatus = () => {}, ms = 30 * 60_000) {
    const sig = signText(this.identity.privateKey, waitText(this.identity.did));
    return new Promise(resolve => {
      let stop = null;
      const done = status => {
        clearTimeout(timer);
        stop?.();
        resolve(status);
      };
      const timer = setTimeout(() => done('timeout'), ms);
      stop = this.convex.onUpdate(
        api.board.pairing,
        { did: this.identity.did, sig },
        r => {
          onStatus(r);
          if (r.status === 'active' || r.status === 'not-approved' || r.status === 'cut-off') done(r.status);
        },
        () => {},
      );
    });
  }
  /** Laptops and browsers waiting for approval that this person may approve, with the code each one shows. */
  async pending() {
    const { devices } = await this.devices();
    return devices.filter(d => d.status === 'pending');
  }
  /** Questions and tasks to me with no answer yet. */
  waiting() {
    return this.call('query', api.board.waiting);
  }
  /** My conversations, newest first. */
  threads() {
    return this.call('query', api.board.threads, { scope: 'mine' });
  }
  /** One message I may read. */
  message(id) {
    return this.call('query', api.board.one, { id });
  }
  /** Whether this laptop's connection to the board is up at this moment. */
  connected() {
    return this._convex?.connectionState().isWebSocketConnected === true;
  }
  /** A trace, by its id or by a message in it: who, which laptop, what step, when. Never any words (convex/traces.ts). */
  trace(id) {
    return this.callTraces('query', api.traces.one, { id });
  }
  /** The record of what this laptop did about a message (src/trace.js). */
  recordTrace(mid, record) {
    return this.callTraces('mutation', api.traces.record, { mid, record: JSON.stringify(record) });
  }
  /** Deletes the records this person's laptops made in a trace (the owner: everyone's in it). */
  async forgetTrace(id) {
    let deleted = 0;
    for (;;) {
      const r = await this.callTraces('mutation', api.traces.forget, { id });
      deleted += r.deleted;
      if (!r.more) return { ok: true, deleted };
    }
  }
  /** The team's switch for traces: { on, changed_at, by }. */
  traceTeam() {
    return this.callTraces('query', api.traces.team, {});
  }
  /** Turns traces on or off for the whole team (the owner only). */
  setTraceTeam(on) {
    return this.callTraces('mutation', api.traces.setTeam, { on });
  }
  /** Hears the team's switch now and whenever it changes: onState(on). A board that couldn't say (older ones have none):
   * onState(null), which changes nothing this laptop heard before. */
  followTalks(onStopped) {
    // A board from before talks doesn't have this: nothing comes, nothing breaks.
    return this.convex.onUpdate(api.talks.stopped, { pass: this.pass }, r => r?.status === 'ok' && onStopped(r.ids), () => {});
  }

  followTraces(onState) {
    let open = true;
    const say = on => open && onState(on);
    const stop = this.convex.onUpdate(api.traces.team, { pass: this.pass }, r => r?.status === 'ok' && say(r.on !== false), () => say(null));
    return () => {
      open = false;
      stop();
    };
  }
  /** What the team's laptops did between two times, added up (the owner only). */
  traceDay(from, to) {
    return this.callTraces('query', api.traces.day, { from, to, fresh: Math.random() });
  }
  /** Whether this laptop is the one that shows the owner the card about a day ('2026-12-21'). */
  takeTraceDay(day) {
    return this.callTraces('mutation', api.traces.takeDay, { day });
  }
  /** A board from before traces can't find these, and in production doesn't say so. */
  async callTraces(kind, fn, args) {
    try {
      return await this.call(kind, fn, args);
    } catch (e) {
      if (!hiddenError(e) && !/could not find/i.test(String(e?.message ?? ''))) throw e;
      throw new TelepathyError('old-board', 'Your team’s board couldn’t do that. If it doesn’t have traces yet, its owner updates it with: telepathy setup');
    }
  }
  /** The latest messages in a conversation (thread key "a|b"). */
  history(thread) {
    return this.call('query', api.board.history, { thread });
  }
  approve(id) {
    return this.call('mutation', api.team.approve, { id });
  }
  removeDevice(id) {
    return this.call('mutation', api.team.removeDevice, { id });
  }
  removePerson(id) {
    return this.call('mutation', api.team.removePerson, { id });
  }
  settings() {
    return this.call('query', api.team.getSettings);
  }
  setSettings({ rules, guidelines, goals, team, startingPoint }) {
    return this.call('mutation', api.team.setSettings, {
      ...(team !== undefined ? { team } : {}),
      ...(startingPoint !== undefined ? { startingPoint } : {}),
      ...(rules !== undefined ? { rules: JSON.stringify(rules) } : {}),
      ...(guidelines !== undefined ? { guidelines } : {}),
      ...(goals !== undefined ? { goals } : {}),
    });
  }
  between(withId, before) {
    return this.call('query', api.messages.between, { with: withId, ...(before ? { before } : {}) });
  }
}
