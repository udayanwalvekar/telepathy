// The laptop side: this laptop's key, its pass, and the live line, which checks every message itself.
// The add-on and the command talk only through this class, so what's behind it can change.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ConvexClient } from 'convex/browser';
import { anyApi } from 'convex/server';
import { joinText, messageText, newId, newKeyPair, pairCodeOf, sha256, signInText, signText, verifyText, waitText } from './crypto.js';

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
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
/** Convex's errors carry {code, message} from the team's functions. */
const wrap = e => {
  const d = e?.data;
  if (d && typeof d === 'object' && d.code) return new TelepathyError(d.code, d.message);
  return new TelepathyError('error', e?.message ?? String(e));
};

/** Where a team's board page is served, if the team's project didn't say: Convex's cloud projects serve pages from
 * .convex.site; a local one from the port after its own. */
export function siteFor(url) {
  const u = new URL(url);
  if (u.hostname.endsWith('.convex.cloud')) return url.replace('.convex.cloud', '.convex.site');
  if (u.port) u.port = String(Number(u.port) + 1);
  return u.origin;
}

/** A one-use invite code, made here: only its hash goes to the team. */
export const newInviteCode = () => 'tp_' + randomBytes(16).toString('hex');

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
  async join(url, invite, { name, label = os.hostname(), site } = {}) {
    // The key and ids are kept before asking, so if the answer is lost on the way back (the join went through), the
    // next try finds this laptop already on the team instead of being locked out by its own used invite.
    const pendingFile = file(this.dir, 'joining.json');
    let j = readJson(pendingFile, null);
    if (!j || j.url !== url) {
      j = { url, ...newKeyPair(), pid: newId('p_'), did: newId('d_') };
      writePrivate(pendingFile, j);
    }
    const time = Date.now();
    const proof = signText(j.privateKey, joinText({ invite, publicKey: j.publicKey, time }));
    const c = new ConvexClient(url, { unsavedChangesWarning: false, logger: CONVEX_LOGS });
    let out;
    try {
      out = await c.action(api.auth.join, { invite, publicKey: j.publicKey, name, label, time, proof, pid: j.pid, did: j.did });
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
    return { status: out.status, pairCode: out.pairCode, person: { id: out.pid, name: out.name, role: out.role } };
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

  /** Everyone on the team, and each laptop's key, pinned the first time it's seen. */
  async people() {
    const out = await this.call('query', api.team.people);
    const pins = readJson(file(this.dir, 'pins.json'), {});
    let changed = false;
    for (const d of out.devices)
      if (!pins[d.id]) {
        pins[d.id] = d.public_key;
        changed = true;
      }
    if (changed) writePrivate(file(this.dir, 'pins.json'), pins);
    this._people = out;
    return out;
  }

  /** Finds a teammate by id, full name or first name. Several matches: ask, never guess. */
  async findPerson(who) {
    const { people } = this._people ?? (await this.people());
    const w = String(who).trim().toLowerCase();
    const hits = people.filter(p => p.id === who || p.name.toLowerCase() === w || p.name.toLowerCase().split(' ')[0] === w);
    if (hits.length === 1) return hits[0];
    throw new TelepathyError('no-person', hits.length ? `More than one person matches "${who}"` : `Nobody on the team matches "${who}"`);
  }

  async send(to, text, { kind = 'note', replyTo = null } = {}) {
    const person = String(to).startsWith('p_') ? { id: to } : await this.findPerson(to);
    const m = { id: newId('m_'), from_device: this.identity.did, to: person.id, kind, text, reply_to: replyTo, sent_at: Date.now() };
    const sig = signText(this.identity.privateKey, messageText(m));
    return this.call('mutation', api.messages.send, {
      mid: m.id,
      to: m.to,
      kind,
      text,
      ...(replyTo ? { replyTo } : {}),
      sentAt: m.sent_at,
      sig,
    });
  }

  /** Checks a message's own proof against the sender laptop's pinned key. A key that changed after it was
   * pinned fails too: the team's project can't swap a laptop's key unseen. */
  async verify(m) {
    let pins = readJson(file(this.dir, 'pins.json'), {});
    if (!pins[m.from_device]) {
      await this.people();
      pins = readJson(file(this.dir, 'pins.json'), {});
    }
    const key = pins[m.from_device];
    return !!key && verifyText(key, messageText(m), m.sig);
  }

  /**
   * Opens the live line. Each message is checked before it's handed on, then acknowledged so it isn't sent
   * again. A pass that ends is renewed; a laptop that's cut off stops for good (onClose(4003)). Returns stop().
   */
  connect(onMessage, { onReady, onClose } = {}) {
    let stopped = false;
    let unsubscribe = null;
    const seen = new Set();
    const subscribe = async () => {
      try {
        if (!this.pass) await this.signIn();
      } catch (e) {
        if (['cut-off', 'pending', 'no-device'].includes(e.code)) {
          stopped = true;
          onClose?.(4003);
        } else setTimeout(() => !stopped && subscribe(), 2000);
        return;
      }
      let first = true;
      const sub = this.convex.onUpdate(api.messages.pending, { pass: this.pass }, async res => {
        if (stopped) return;
        if (res.status === 'no-pass') {
          unsubscribe?.();
          this.pass = null;
          return subscribe();
        }
        if (res.status !== 'ok') {
          stopped = true;
          unsubscribe?.();
          return onClose?.(4003);
        }
        if (first) {
          first = false;
          onReady?.();
        }
        for (const m of res.messages) {
          if (seen.has(m.id)) continue;
          seen.add(m.id);
          const verified = await this.verify(m);
          await onMessage({ ...m, verified });
          await this.call('mutation', api.messages.ack, { id: m.id }).catch(() => seen.delete(m.id));
        }
      });
      // Convex's own unsubscribe fails if called twice: a line can be closed by a cut-off and again by stop().
      let done = false;
      unsubscribe = () => {
        if (!done) {
          done = true;
          sub();
        }
      };
    };
    subscribe();
    return () => {
      stopped = true;
      unsubscribe?.();
    };
  }

  // The owner's and admins' tools. The team's functions decide who may use each.
  async invite({ kind = 'person', name, role, group } = {}) {
    const code = newInviteCode();
    await this.call('mutation', api.team.invite, { hash: sha256(code), kind, name, role, group });
    return code;
  }
  devices() {
    return this.call('query', api.team.devices);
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
  /** What became of a board link: not opened, a browser waiting with its pairing code, or approved. */
  linkState(hash) {
    return this.call('query', api.board.linkState, { hash });
  }
  /** Where the team's project serves its pages. */
  get site() {
    return (this.identity?.site || siteFor(this.identity.url)).replace(/\/+$/, '');
  }
  /** The line a teammate pastes into their own Claude. The code rides in the link's #fragment, which no server sees. */
  inviteLine(code) {
    return `Join my team on Telepathy: ${this.site}/join#${code}`;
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
