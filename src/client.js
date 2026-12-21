// The laptop side: this laptop's key, signed requests, and the live line that checks every message itself.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { joinText, messageText, newId, newKeyPair, signRequest, signText, verifyText } from './crypto.js';

export const homeDir = () => process.env.TELEPATHY_HOME || path.join(os.homedir(), '.telepathy');
const file = (dir, name) => path.join(dir, name);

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
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class Client {
  constructor(dir = homeDir()) {
    this.dir = dir;
    this.identity = readJson(file(dir, 'identity.json'), null);
  }

  get joined() {
    return !!this.identity?.deviceId;
  }

  /** Joins a team with an invite. The key pair is made here and the private key never leaves this laptop. */
  async join(server, invite, { name, label = os.hostname() } = {}) {
    const keys = this.identity?.privateKey ? this.identity : newKeyPair();
    const time = Date.now();
    const proof = signText(keys.privateKey, joinText({ invite, publicKey: keys.publicKey, time }));
    const res = await fetch(new URL('/join', server), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ invite, publicKey: keys.publicKey, name, label, time, proof }),
    });
    const out = await res.json();
    if (!res.ok) throw new TelepathyError(res.status, out.error);
    this.identity = {
      server: String(server).replace(/\/$/, ''),
      deviceId: out.device.id,
      personId: out.person.id,
      name: out.person.name,
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
    };
    writePrivate(file(this.dir, 'identity.json'), this.identity);
    return out;
  }

  async request(method, pathAndQuery, body) {
    if (!this.joined) throw new TelepathyError(0, 'This laptop hasn’t joined a team yet');
    const raw = body === undefined ? '' : JSON.stringify(body);
    const headers = signRequest(this.identity, { method, path: pathAndQuery, body: raw });
    if (raw) headers['content-type'] = 'application/json';
    const res = await fetch(this.identity.server + pathAndQuery, { method, headers, body: raw || undefined });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new TelepathyError(res.status, out.error ?? `The server answered ${res.status}`);
    return out;
  }

  /** Everyone on the team, and each laptop's key, pinned the first time it's seen. */
  async people() {
    const out = await this.request('GET', '/people');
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
    throw new TelepathyError(404, hits.length ? `More than one person matches "${who}"` : `Nobody on the team matches "${who}"`);
  }

  async send(to, text, { kind = 'note', replyTo = null } = {}) {
    const person = to.startsWith?.('p_') ? { id: to } : await this.findPerson(to);
    const m = {
      id: newId('m_'),
      from_device: this.identity.deviceId,
      to: person.id,
      kind,
      text,
      reply_to: replyTo,
      sent_at: Date.now(),
    };
    m.sig = signText(this.identity.privateKey, messageText(m));
    return (await this.request('POST', '/messages', m)).message;
  }

  /**
   * Checks a message's own proof against the sender laptop's pinned key. The server can't forge or change a
   * message without this failing. A laptop whose key changed after it was pinned fails too.
   */
  async verify(m) {
    let pins = readJson(file(this.dir, 'pins.json'), {});
    if (!pins[m.from_device]) {
      await this.people();
      pins = readJson(file(this.dir, 'pins.json'), {});
    }
    const key = pins[m.from_device];
    if (!key) return false;
    return verifyText(key, messageText({ ...m, to: m.to }), m.sig);
  }

  /**
   * Opens the live line and keeps it open (it reconnects after a drop). Each message is checked before it's
   * handed on, then acknowledged so it isn't sent again. Returns a function that closes it.
   */
  connect(onMessage, { onReady, onClose } = {}) {
    let ws;
    let stopped = false;
    let wait = 500;
    const open = () => {
      const q = signRequest(this.identity, { method: 'GET', path: '/live', body: '' });
      const url = new URL('/live', this.identity.server.replace(/^http/, 'ws'));
      url.searchParams.set('device', q['x-tp-device']);
      url.searchParams.set('time', q['x-tp-time']);
      url.searchParams.set('nonce', q['x-tp-nonce']);
      url.searchParams.set('sig', q['x-tp-sig']);
      ws = new WebSocket(url);
      ws.on('message', async data => {
        const ev = JSON.parse(String(data));
        if (ev.type === 'ready') {
          wait = 500;
          onReady?.();
        }
        if (ev.type !== 'message') return;
        const verified = await this.verify(ev.message);
        await onMessage({ ...ev.message, verified });
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ack', id: ev.message.id }));
      });
      ws.on('error', () => {});
      // Refused at the door: cut off, or waiting for approval. Knocking again won't help.
      ws.on('unexpected-response', (_req, res) => {
        if (res.statusCode === 403) {
          stopped = true;
          onClose?.(4003);
        }
        ws.terminate();
      });
      ws.on('close', code => {
        onClose?.(code);
        // Cut off by the team: never knock again.
        if (stopped || code === 4003) return;
        setTimeout(open, wait);
        wait = Math.min(wait * 2, 30_000);
      });
    };
    open();
    return () => {
      stopped = true;
      ws?.close();
    };
  }
}
