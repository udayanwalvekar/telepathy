// What the team's board can do, from the version of Telepathy it runs. A board on Convex's cloud keeps its errors to
// itself: a laptop that asks it for something it doesn't know hears only "Server Error", never "extra field" or "Could
// not find". So a laptop newer than its board reads the board's version (the board's invite page tells it to
// Telepathy) and picks the way that board understands. An error's words are only a second guard.

/** The release each board feature came in. A board older than that doesn't have it. */
export const FEATURE_SINCE = {
  // the invite is the key: in at once, for a day (team.invite `instant`); a new line ends the one it replaces
  // (`replaces`); another laptop of someone's vouched for by their old one (team.invite `vouch`, auth.join `vouchProof`)
  invites: '0.1.2',
  // read receipts: this person dealt with a note in Claude, and its sender hears (messages.seen)
  receipts: '0.1.3',
  // Code Red's switch (codeRed.*)
  codeRed: '0.1.4',
};

const VERSION = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:$|[-+])/;
/** Whether version a is at least b; null when either isn't a version. */
export function atLeast(a, b) {
  const x = VERSION.exec(String(a));
  const y = VERSION.exec(String(b));
  if (!x || !y) return null;
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) > Number(y[i]);
  return true;
}

/**
 * The board's version, from its invite page (`<site>/join` answers Telepathy with JSON, and every board has said its
 * version there since before 0.1.0). null: it answered without one, so it's taken as the oldest. undefined: it couldn't
 * be asked (no answer, or not a Telepathy board).
 */
export const readBoardVersion = async (site, opts) => (await readBoard(site, opts))?.version;
/** The same answer whole: { version (null when it didn't say), can (what it says it can do, convex/version.ts CAN) }, or
 * undefined when it couldn't be asked. */
export async function readBoard(site, { ms = 10_000 } = {}) {
  try {
    const res = await fetch(`${String(site).replace(/\/+$/, '')}/join`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(ms),
    });
    if (!res.ok) return undefined;
    const info = await res.json();
    if (!info?.telepathy) return undefined;
    return { version: typeof info.version === 'string' ? info.version : null, can: Array.isArray(info.can) ? info.can : [] };
  } catch {
    return undefined;
  }
}

/** Whether a board at `version` has `feature`: true, false, or null when its version couldn't be asked. */
export function boardHas(version, feature) {
  if (version === undefined) return null;
  if (version === null) return false;
  return atLeast(version, FEATURE_SINCE[feature]);
}

/** Whether a board (readBoard's answer) says it can do `what`: true, false, or null when it couldn't be asked. No release
 * number to keep: a board that doesn't list it can't. */
export const boardCan = (board, what) => (board ? board.can.includes(what) : null);
