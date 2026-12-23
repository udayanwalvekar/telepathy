// The Telepathy release these functions belong to (a test keeps it equal to package.json's version), and which install
// sources the invite page may name. No imports, so the tests can load it as it is.
export const TELEPATHY_PACKAGE = '@udayanwalvekar/telepathy';
export const TELEPATHY_VERSION = '0.1.17';

/** The install sources the invite page may name, and the only ones Telepathy tells anyone to run: the official package
 * at an exact version, or the official GitHub repo at a full commit. Never another package, a folder on someone's
 * laptop, or anything with flags or spaces. */
export const OFFICIAL_INSTALL = /^(?:@udayanwalvekar\/telepathy@\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?|github:udayanwalvekar\/telepathy#[0-9a-f]{40})$/;
export const okInstall = (s: string) => typeof s === 'string' && OFFICIAL_INSTALL.test(s);

/** What this board can do that a laptop has to know before it asks, said on the invite page's JSON (src/board-version.js
 * boardCan): a production board keeps the reason for a refusal to itself.
 *   permissions   asks people what they let the team do (consent.ts); takes an invite's email
 *   talks         one agent settles something with another (talks.ts)
 *   logins        keeps how each laptop's agent signs in, for the owner (team.sayLogin) */
export const CAN = ['permissions', 'talks', 'logins'];
