// The Telepathy release these functions belong to (a test keeps it equal to package.json's version), and which install
// sources the invite page may name. No imports, so the tests can load it as it is.
export const TELEPATHY_PACKAGE = '@udayanwalvekar/telepathy';
export const TELEPATHY_VERSION = '0.1.0';

/** An install source the invite page may name: an npm package at an exact version, a GitHub repo at a commit, or a
 * folder on this computer (for trying a copy before it's published). Nothing a shell would read as more than one word
 * once it's in double quotes. */
export const okInstall = (s: string) => s.length <= 300 && /^[A-Za-z0-9@._/:#+~ -]+$/.test(s) && !/^\s|\s$/.test(s);
