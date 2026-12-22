// The shapes of secrets (keys, tokens, private keys, JWTs, card numbers, Telepathy's own invite codes), in one place for
// the board and the laptop. The board refuses a message with one in it (looksSecret, convex/messages.ts send); the laptop
// takes them out of what its answerer reads and sends (src/scrub.js). Plain JavaScript with no imports: the board's
// functions are deployed from this folder alone, and the laptop's code imports this file as it is.

const luhn = digits => {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
};
// Card networks by their first digits (Visa, Mastercard, Amex, Discover, Diners, JCB, RuPay, Maestro, UnionPay).
const CARD_START = /^(4|5[1-5]|2[2-7]|3[47]|6011|64[4-9]|65|3[068]|35|60|81|82|50|5[6-9]|62)/;
const isCard = raw => {
  const d = raw.replace(/[ -]/g, '');
  return d.length >= 13 && d.length <= 19 && CARD_START.test(d) && luhn(d) && !/^(\d)\1+$/.test(d);
};

/** Each pattern: a name for what was found, and a regular expression. `keep` keeps a label in front of the value. */
export const PATTERNS = [
  // Private keys, whole blocks (PEM, OpenSSH, PGP), and one cut off before its end line.
  { kind: 'private key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g },
  { kind: 'JWT', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { kind: 'Anthropic key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: 'OpenAI key', re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/g },
  { kind: 'Stripe key', re: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|\bwhsec_[A-Za-z0-9]{20,}/g },
  { kind: 'AWS key', re: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g },
  { kind: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{36,}|\bgithub_pat_[A-Za-z0-9_]{22,}/g },
  { kind: 'GitLab token', re: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { kind: 'Slack token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}|https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]+/g },
  { kind: 'Google key', re: /\bAIza[0-9A-Za-z_-]{35}\b|\bya29\.[0-9A-Za-z_-]{20,}|\bGOCSPX-[A-Za-z0-9_-]{20,}/g },
  { kind: 'npm token', re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: 'SendGrid key', re: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g },
  { kind: 'Twilio key', re: /\bSK[0-9a-f]{32}\b/g },
  // Deploy keys (prod:name|…, and project keys with two colons, project:team:project|…) and a self-hosted admin key
  // (instance-name|hex).
  { kind: 'Convex key', re: /\b(?:prod|dev|preview|project):[A-Za-z0-9:_-]+\|[A-Za-z0-9+/=_-]{20,}|\b[a-z0-9][a-z0-9-]*\|[0-9a-f]{40,}\b/g },
  // An invite's code and a laptop line's vouch secret (tpv_), together or on their own.
  { kind: 'Telepathy invite', re: /\btpv?_[0-9a-f]{32}\b/g },
  // A key that can only stop Code Red.
  { kind: 'Telepathy stop key', re: /\btps_[0-9a-f]{32}\b/g },
  { kind: 'password in a link', re: /\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+(@)/gi, keep: (m, a, b) => `${a}[removed: password]${b}` },
  { kind: 'bearer token', re: /\b(Bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/g, keep: (m, a) => `${a}[removed: bearer token]` },
  // A value written next to a word that says it is secret: api_key = ..., "password": "...", SECRET=...
  {
    kind: 'secret value',
    re: /\b((?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|apikey|secret|token|passw(?:or)?d|pwd|client[_-]?secret|access[_-]?key|private[_-]?key|auth)(?:[_-][A-Za-z0-9]+)*["']?\s*[:=]\s*["']?)((?!\[removed)[^\s"',;]{8,})/gi,
    keep: (m, a) => `${a}[removed: secret value]`,
    // For refusing a message: the value has letters and digits, or is long, like a real secret.
    refuse: (m, a, value) => (/[0-9]/.test(value) && /[A-Za-z]/.test(value)) || value.length >= 20,
  },
  // Card numbers: 13 to 19 digits, spaces or dashes allowed, that pass the Luhn check and start like a card.
  { kind: 'card number', re: /\b\d(?:[ -]?\d){12,18}\b/g, test: isCard },
];

/**
 * What kind of secret a message seems to hold, or null. Used by the board to refuse a message before it's stored. Every
 * shape the scrubber takes out counts, except that a value written next to a word like "password" or "token" counts only
 * when it looks made up rather than like an ordinary word ("password: changed" is a sentence, "password: hunter22" isn't).
 * It can miss a secret written as plain words: the rule stays "never put a key in a note".
 */
export function looksSecret(input) {
  const text = String(input ?? '');
  for (const p of PATTERNS) {
    for (const m of text.matchAll(p.re)) {
      if (p.test && !p.test(m[0])) continue;
      if (p.refuse && !p.refuse(...m)) continue;
      return p.kind;
    }
  }
  return null;
}
