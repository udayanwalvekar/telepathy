// Scrubbing: before an answer leaves this laptop, and before a file's text reaches the answerer at all, keys,
// tokens, private keys, JWTs and card numbers are taken out. Each pattern is tested in test/step3.test.js.
//
// This catches secrets that look like secrets. A password written as a plain word inside a normal document can't be
// told apart from any other word, so it can still be read and quoted: the never-read list and the person's choice of
// folders are the first line, this is the second.

import { PATTERNS } from '../convex/secrets.js';

export { PATTERNS };

/**
 * Takes out every secret the patterns catch. Returns the text with each one replaced by "[removed: <what>]" and a
 * count of what was found, by kind. With `keepLines`, a secret that ran over several lines leaves that many lines
 * behind, so the line numbers of the rest stay those of the file. Always scrub a whole file before cutting lines out
 * of it or searching it: a cut can lose the line that marks a secret (a private key's BEGIN line), and a search over
 * the unscrubbed text tells which letters a secret starts with.
 */
export function scrub(input, { keepLines = false } = {}) {
  let text = String(input ?? '');
  const found = {};
  for (const p of PATTERNS) {
    text = text.replace(p.re, (...args) => {
      const m = args[0];
      if (p.test && !p.test(m)) return m;
      found[p.kind] = (found[p.kind] ?? 0) + 1;
      const out = p.keep ? p.keep(...args) : `[removed: ${p.kind}]`;
      return keepLines ? out + '\n'.repeat(Math.max(0, (m.match(/\n/g) ?? []).length - (out.match(/\n/g) ?? []).length)) : out;
    });
  }
  return { text, found, count: Object.values(found).reduce((a, b) => a + b, 0) };
}
