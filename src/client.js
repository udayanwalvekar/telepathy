// The laptop side: this laptop's key, its pass, and the live line, which checks every message itself.
// The add-on and the command talk only through this class, so what's behind it can change.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { ConvexClient } from 'convex/browser';
import { anyApi } from 'convex/server';
import { joinText, messageText, newId, newKeyPair, sha256, signInText, signText, verifyText } from './crypto.js';

export const homeDir = () => process.env.TELEPATHY_HOME || path.join(os.homedir(), '.telepathy');
const file = (dir, name) => path.join(dir, name);
const api = anyApi;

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
  }

  get joined() {
    return !!this.identity?.did;
  }

  get convex() {
    if (!this._convex) this._convex = new ConvexClient(this.identity.url, { unsavedChangesWarning: false });
    return this._convex;
  }

  async close() {
    await this._convex?.close();
    this._convex = null;
  }

  /** Joins a team with an invite. The key pair is made here, and the private half never leaves this laptop. */
  async join(url, invite, { name, label = os.hostname() } = {}) {
    const keys = newKeyPair();
    const time = Date.now();
    const pid = newId('p_');
    const did = newId('d_');
    const proof = signText(keys.privateKey, joinText({ invite, publicKey: keys.publicKey, time }));
    const c = new ConvexClient(url, { unsavedChangesWarning: false });
    let out;
    try {
      out = await c.mutation(api.auth.join, { invite, publicKey: keys.publicKey, name, label, time, proof, pid, did });
    } catch (e) {
      throw wrap(e);
    } finally {
      await c.close();
    }
    this.identity = { url, did: out.did, pid: out.pid, name: out.name, publicKey: keys.publicKey, privateKey: keys.privateKey };
    writePrivate(file(this.dir, 'identity.json'), this.identity);
    return { status: out.status, pairCode: out.pairCode, person: { id: out.pid, name: out.name, role: out.role } };
  }

  /** Signs in with this laptop's key and gets a pass for 12 hours. Only the pass's hash leaves the laptop. */
  async signIn() {
    if (!this.joined) throw new TelepathyError('not-joined', 'This laptop hasn’t joined a team yet');
    const pass = randomBytes(32).toString('hex');
    const passHash = sha256(pass);
    const time = Date.now();
    const nonce = randomBytes(16).toString('hex');
    const sig = signText(this.identity.privateKey, signInText({ did: this.identity.did, passHash, time, nonce }));
    try {
      await this.convex.mutation(api.auth.signIn, { did: this.identity.did, passHash, time, nonce, sig });
    } catch (e) {
      throw wrap(e);
    }
    this.pass = pass;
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
    const { expiresAt, site } = await this.call('mutation', api.board.makeLink, { hash: sha256(token) });
    const base = (site || siteFor(this.identity.url)).replace(/\/+$/, '');
    return { url: `${base}/board#t=${token}`, expiresAt };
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
  setSettings({ rules, guidelines, goals }) {
    return this.call('mutation', api.team.setSettings, {
      ...(rules !== undefined ? { rules: JSON.stringify(rules) } : {}),
      ...(guidelines !== undefined ? { guidelines } : {}),
      ...(goals !== undefined ? { goals } : {}),
    });
  }
  between(withId, before) {
    return this.call('query', api.messages.between, { with: withId, ...(before ? { before } : {}) });
  }
}
