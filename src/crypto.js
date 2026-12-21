// Keys and proofs. Each laptop has its own Ed25519 key pair; the private key never leaves the laptop.
// Every request carries proof it came from that laptop, stamped with a time and a one-time number so it
// can't be sent twice. Every message also carries its sender's own proof, so the receiving laptop checks
// who sent it without taking the server's word for it.
import { createHash, generateKeyPairSync, createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'node:crypto';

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

/** Signing in: the laptop makes a random pass, sends only its hash, and signs that. */
export const signInText = ({ did, passHash, time, nonce }) => ['TP-SIGNIN-1', did, passHash, String(time), nonce].join('\n');

/** A joining laptop proves it holds the private key for the public key it registers. */
export const joinText = ({ invite, publicKey, time }) => ['TP-JOIN-1', invite, publicKey, String(time)].join('\n');

/** A laptop that just joined proves it holds its key while it waits for its pairing code to be approved. */
export const waitText = did => ['TP-WAIT-1', did].join('\n');

/** The six-digit pairing code both screens show for a laptop, from its public key (convex/lib.ts makes the same). */
export function pairCodeOf(publicKey) {
  const d = String(parseInt(sha256('TP-PAIR-1\n' + publicKey).slice(0, 8), 16) % 1_000_000).padStart(6, '0');
  return `${d.slice(0, 3)}-${d.slice(3)}`;
}
