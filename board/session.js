// The board's side of signing in and reading, shared by the page (bundled into it) and the tests, so the tests run
// the same code a browser does. Only WebCrypto: no keys leave the browser, and the private key can't be read even
// by this page's own code (it's made non-extractable and kept in IndexedDB as a key object).
//
// The texts each proof covers match convex/lib.ts field for field.

const enc = new TextEncoder();
const b64 = buf => {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s);
};
const hex = buf => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
export const randomHex = n => hex(crypto.getRandomValues(new Uint8Array(n)));
export const sha256hex = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));

export const boardText = (token, publicKey, alg, time) => ['TP-BOARD-1', token, publicKey, alg, String(time)].join('\n');
export const signInText = (did, passHash, time, nonce) => ['TP-SIGNIN-1', did, passHash, String(time), nonce].join('\n');
export const waitText = did => ['TP-WAIT-1', did].join('\n');

/** This browser's own key: Ed25519 where the browser has it, else ECDSA P-256. The private half can sign but can
 * never be exported. */
export async function newBrowserKey({ forceP256 = false } = {}) {
  if (!forceP256) {
    try {
      const k = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify']);
      return { alg: 'ed25519', privateKey: k.privateKey, publicKey: b64(await crypto.subtle.exportKey('spki', k.publicKey)) };
    } catch {
      // Not in this browser: fall through to P-256.
    }
  }
  const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  return { alg: 'p256', privateKey: k.privateKey, publicKey: b64(await crypto.subtle.exportKey('spki', k.publicKey)) };
}

export async function signWith(key, text) {
  const how = key.alg === 'ed25519' ? { name: 'Ed25519' } : { name: 'ECDSA', hash: 'SHA-256' };
  return b64(await crypto.subtle.sign(how, key.privateKey, enc.encode(text)));
}

/** Reads the token from a board link's fragment (#t=...). The token is never in the path or the query. */
export const tokenFrom = hash => {
  const m = /(?:^#|&)t=([A-Za-z0-9_-]{16,200})(?:&|$)/.exec(hash || '');
  return m ? m[1] : null;
};

/** A short name for this browser, shown in `telepathy devices` so a person knows which one to cut off. */
export function browserLabel(ua = '') {
  const app = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${app} on ${os}` : app;
}

export class BoardError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}
const wrap = e => {
  const d = e?.data;
  if (d && typeof d === 'object' && d.code) return new BoardError(d.code, d.message);
  return new BoardError('network', e?.message ?? String(e));
};

/**
 * One browser's session with the board: redeem a link, wait for approval, sign in, and read.
 * `convex` is a ConvexClient. `key` is { alg, privateKey, publicKey, did? }.
 * Live views go through `watch`: each gets the current pass, comes back with a new one when the pass is renewed,
 * and stops for good when the browser is cut off (onEnd is told why).
 */
export class BoardSession {
  constructor(convex, key, { onEnd } = {}) {
    this.convex = convex;
    this.key = key;
    this.pass = null;
    this.expiresAt = 0;
    this.onEnd = onEnd;
    this.ended = null;
    this.watches = new Set();
    this._renewing = null;
    this._timer = null;
  }

  /** Redeems a one-time link with this browser's key. The browser now waits for its pairing code to be approved. */
  async redeem(token, label = 'Browser') {
    const did = 'd_' + randomHex(12);
    const time = Date.now();
    const proof = await signWith(this.key, boardText(token, this.key.publicKey, this.key.alg, time));
    try {
      const out = await this.convex.action('board:redeem', { token, publicKey: this.key.publicKey, alg: this.key.alg, did, label, time, proof });
      this.key.did = did;
      return out;
    } catch (e) {
      throw wrap(e);
    }
  }

  /** Live: this browser's approval. Calls back with { status, pairCode?, until? }. Returns stop(). */
  async watchApproval(cb) {
    const sig = await signWith(this.key, waitText(this.key.did));
    return this.convex.onUpdate('board:pairing', { did: this.key.did, sig }, cb, () => {});
  }

  /** Signs in with this browser's key: a fresh pass, of which only the hash leaves the browser. */
  async signIn() {
    const pass = randomHex(32);
    const passHash = await sha256hex(pass);
    const time = Date.now();
    const nonce = randomHex(16);
    const sig = await signWith(this.key, signInText(this.key.did, passHash, time, nonce));
    let out;
    try {
      out = await this.convex.action('auth:signIn', { did: this.key.did, passHash, time, nonce, sig });
    } catch (e) {
      throw wrap(e);
    }
    this.pass = pass;
    this.expiresAt = out.expiresAt;
    this._schedule();
    return pass;
  }

  /** Renews the pass a little before it ends, so the board never blinks. */
  _schedule() {
    clearTimeout(this._timer);
    const left = this.expiresAt - Date.now();
    const at = Math.max(1000, Math.min(left - 60_000, left / 2));
    this._timer = setTimeout(() => this.renew().catch(() => {}), at);
  }

  /** A new pass, then every live view moves onto it. One renewal at a time. */
  renew() {
    if (this.ended) return Promise.resolve();
    if (!this._renewing)
      this._renewing = (async () => {
        try {
          await this.signIn();
          for (const w of this.watches) w.restart();
        } catch (e) {
          if (['cut-off', 'pending', 'no-device', 'bad-proof'].includes(e.code)) this.end(e.code === 'pending' ? 'pending' : 'cut-off');
          else throw e;
        } finally {
          this._renewing = null;
        }
      })();
    return this._renewing;
  }

  end(why) {
    if (this.ended) return;
    this.ended = why;
    clearTimeout(this._timer);
    for (const w of this.watches) w.stop();
    this.watches.clear();
    this.onEnd?.(why);
  }

  /** One read, with the current pass. A pass that ended is renewed once. */
  async read(fn, args = {}, retried = false) {
    if (this.ended) throw new BoardError(this.ended, this.ended);
    if (!this.pass) await this.renew();
    let out;
    try {
      out = await this.convex.query(fn, { pass: this.pass, ...args });
    } catch (e) {
      throw wrap(e);
    }
    if (out?.status === 'no-pass' && !retried) {
      await this.renew();
      return this.read(fn, args, true);
    }
    if (out?.status === 'cut-off' || out?.status === 'pending') {
      this.end(out.status);
      throw new BoardError(out.status, out.status);
    }
    return out;
  }

  /** Signs this browser out. True only once the board confirmed it (this browser is cut off there); false when it
   * didn't (no network, a refusal): then this browser can still read, and the page must not say it signed out. */
  async signOut() {
    try {
      const r = await this.write('board:signOut');
      return r?.ok === true;
    } catch {
      return false;
    }
  }

  async write(fn, args = {}) {
    if (!this.pass) await this.renew();
    try {
      return await this.convex.mutation(fn, { pass: this.pass, ...args });
    } catch (e) {
      const err = wrap(e);
      if (err.code === 'no-pass') {
        await this.renew();
        return this.convex.mutation(fn, { pass: this.pass, ...args });
      }
      throw err;
    }
  }

  /** A live view. `args` may change (call set(newArgs)). The callback sees only results whose status is ok, or
   * 'forbidden'; a pass that ended is renewed under it, and a cut-off ends the whole session at once. */
  watch(fn, args, cb, onError) {
    const s = this;
    const w = {
      args,
      unsub: null,
      start() {
        if (s.ended || !s.pass) return;
        const pass = s.pass;
        let off = false;
        const sub = s.convex.onUpdate(
          fn,
          { pass, ...w.args },
          res => {
            if (off) return;
            if (res?.status === 'no-pass') return void s.renew().catch(e => onError?.(e));
            if (res?.status === 'cut-off' || res?.status === 'pending') return void s.end(res.status);
            cb(res);
          },
          e => onError?.(wrap(e)),
        );
        w.unsub = () => {
          if (!off) {
            off = true;
            sub();
          }
        };
      },
      stop() {
        w.unsub?.();
        w.unsub = null;
      },
      restart() {
        w.stop();
        w.start();
      },
      set(next) {
        w.args = next;
        w.restart();
      },
      close() {
        w.stop();
        s.watches.delete(w);
      },
    };
    this.watches.add(w);
    if (this.pass) w.start();
    else this.renew().catch(e => onError?.(e));
    return w;
  }

  close() {
    clearTimeout(this._timer);
    for (const w of this.watches) w.stop();
    this.watches.clear();
  }
}
