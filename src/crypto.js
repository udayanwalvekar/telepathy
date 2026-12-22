// Keys and proofs. Each laptop has its own Ed25519 key pair; the private key never leaves the laptop.
// Every request carries proof it came from that laptop, stamped with a time and a one-time number so it
// can't be sent twice. Every message also carries its sender's own proof, so the receiving laptop checks
// who sent it without taking the server's word for it.
import { createHash, generateKeyPairSync, createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import { isTrace, readTraceparent } from '../convex/spans.js';

export const sha256 = data => createHash('sha256').update(data ?? '').digest('hex');
export const newId = (prefix = '') => prefix + randomBytes(12).toString('hex');

export function newKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  };
}

const priv = b64 => createPrivateKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'pkcs8' });
const pub = b64 => createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });

export const signText = (privateKey, text) => sign(null, Buffer.from(text), priv(privateKey)).toString('base64');
export function verifyText(publicKey, text, signature) {
  try {
    return verify(null, Buffer.from(text), pub(publicKey), Buffer.from(String(signature), 'base64'));
  } catch {
    return false;
  }
}

/** What a request's proof covers: the method, the path with its query, the body, the time and a one-time number. */
export const requestText = ({ method, path, body, time, nonce }) =>
  ['TP1', method.toUpperCase(), path, sha256(body ?? ''), String(time), nonce].join('\n');

export function signRequest(identity, { method, path, body = '' }) {
  const time = Date.now();
  const nonce = randomBytes(16).toString('hex');
  return {
    'x-tp-device': identity.deviceId,
    'x-tp-time': String(time),
    'x-tp-nonce': nonce,
    'x-tp-sig': signText(identity.privateKey, requestText({ method, path, body, time, nonce })),
  };
}

/** What a message's own proof covers: its id, the sending person and their laptop, who it's for, what it is and says,
 * and when. Field order is fixed, so sender and receiver build the same text (convex/lib.ts builds it too). */
export const messageText = m =>
  JSON.stringify(['TP-MSG-2', m.id, m.from, m.from_device, m.to, m.kind, m.text, m.reply_to ?? null, m.sent_at]);

/**
 * Trace ids. Every message belongs to a trace: one id that follows a piece of work from the ask to the answer. It isn't a
 * field of the proof above, so laptops older than traces check messages as before: the message's own id is made from it
 * (traceMid), and the proof covers that id. The board works these out the same way (convex/lib.ts).
 */
export const newTraceparent = trace => `00-${isTrace(trace) ? trace : randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-01`;
export const traceMid = traceparent => 'm_' + sha256('TP-TRACE-1\n' + traceparent).slice(0, 24);
/** The trace of a message that was sent without one (an older laptop) and answers nothing. */
export const derivedTrace = mid => sha256('TP-TRACE-0\n' + mid).slice(0, 32);
/** The trace a message belongs to. A traceparent its id wasn't made from isn't its sender's: it's ignored. */
export function traceOf(m) {
  const signed = readTraceparent(m?.trace);
  if (signed && traceMid(m.trace) === m.id) return signed.trace;
  return isTrace(m?.trace) ? m.trace : derivedTrace(m?.id);
}

/** Signing in: the laptop makes a random pass, sends only its hash, and signs that. */
export const signInText = ({ did, passHash, time, nonce }) => ['TP-SIGNIN-1', did, passHash, String(time), nonce].join('\n');

/** What the owner's Touch ID signs to switch Code Red on (convex/lib.ts and touch-id.swift build the same text). */
export const codeRedOnText = ({ board, version, activation, at }) => ['TP-CODE-RED-ON-1', board, String(version), activation ?? '', String(at)].join('\n');

/** What it signs to put a project on the team's list of projects agents may speak up about, or take it off (the same two
 * build this text too). */
export const projectText = ({ board, listed, project, at }) => ['TP-PROJECT-1', board, listed ? 'add' : 'remove', project, String(at)].join('\n');

/** What a person's Touch ID signs to let tasks run by themselves on their Mac (touch-id.swift builds the same text): this
 * laptop, and exactly these connected tools of theirs. */
export const runsOnText = ({ did, tools, at }) => ['TP-RUNS-ON-1', did, JSON.stringify(tools), String(at)].join('\n');

/** A joining laptop proves it holds the private key for the public key it registers. */
export const joinText = ({ invite, publicKey, time }) => ['TP-JOIN-1', invite, publicKey, String(time)].join('\n');

/** A laptop that just joined proves it holds its key while it waits for its pairing code to be approved. */
export const waitText = did => ['TP-WAIT-1', did].join('\n');

/**
 * A laptop vouches for the next laptop of its person (convex/lib.ts builds the same texts). The one-time key comes from
 * a second secret in the invite line (tpv_…), never from the invite's code: the code goes to the team's project when
 * the line is used, but this secret sits after the link, outside it, so neither the project nor its invite page ever
 * sees it. So the project can't make the key, and can't add a laptop to someone's name that teammates trust.
 */
export const vouchText = ({ pid, key, until }) => ['TP-VOUCH-1', pid, key, String(until)].join('\n');
export const vouchedText = ({ did, publicKey, key }) => ['TP-VOUCH-2', did, publicKey, key].join('\n');
// An Ed25519 private key as PKCS#8 DER is this header followed by its 32-byte seed (RFC 8410).
const ED25519_PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
/** A laptop invite's second secret: 128 random bits, carried in the invite line after the link. */
export const newVouchSecret = () => 'tpv_' + randomBytes(16).toString('hex');
/** The one-time key made from a laptop invite's vouch secret: the same on the laptop that made the invite and the one
 * that uses it. */
export function vouchKeyFrom(vouchSecret) {
  if (!/^tpv_[0-9a-f]{32}$/.test(String(vouchSecret))) throw new Error('Not a vouch secret');
  const seed = createHash('sha256').update('TP-VOUCH-SEED-2\n' + vouchSecret).digest();
  const privateKey = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, seed]), format: 'der', type: 'pkcs8' });
  return {
    publicKey: createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  };
}

/** The six-digit pairing code both screens show for a laptop, from its public key (convex/lib.ts makes the same). */
export function pairCodeOf(publicKey) {
  const d = String(parseInt(sha256('TP-PAIR-1\n' + publicKey).slice(0, 8), 16) % 1_000_000).padStart(6, '0');
  return `${d.slice(0, 3)}-${d.slice(3)}`;
}
