// Two questions a chat asks the person, and the words for them: what they let the team do with them (the list and its
// words come from the helper, convex/permissions.js), and "do this automatically next time?" (src/auto.js). The cards are
// drawn by hooks/register.tsx. Plain JavaScript, no chat needed.
//
// Nothing here answers for the person: a card only shows what came, and what's sent is what they left on screen when
// they pressed.
import { cleanName, firstWord, oneLine } from './core.js';

const NEEDED = ['summary', 'checklist', 'news', 'domain'];
const ID = /^[a-z][a-z0-9-]{0,40}$/;
const list = x => (Array.isArray(x) ? x : []);

/**
 * What the helper says the person still has to be asked, made safe to show; null when there's nothing to ask. Only what
 * the team asks for is on it. `ticked`: how it starts, as the team set it, or the person's own no from before.
 */
export function permissionsAsk(ev) {
  if (!NEEDED.includes(ev?.needed)) return null;
  const news = list(ev.news);
  const items = list(ev.items)
    .filter(i => i && ID.test(i.id ?? '') && i.team === true && (ev.needed !== 'news' || news.includes(i.id)))
    .map(i => ({ id: i.id, label: oneLine(i.label, 120), detail: oneLine(i.detail, 400), ticked: i.no !== true }));
  if (ev.needed !== 'domain' && !items.length) return null;
  return {
    needed: ev.needed,
    team: oneLine(ev.team, 40) || null,
    owner: cleanName(ev.owner ?? 'The owner'),
    email: oneLine(ev.email, 80) || null,
    terms: Number(ev.terms) || 0,
    items,
  };
}

/** Where the person is in it, in one chat: nothing pressed yet. */
export const CHOOSING0 = Object.freeze({ open: false, list: false, notMine: false, ticks: {}, row: null });

/** Whether an item is ticked: what the person made of it, else how it started. */
export const isTicked = (item, c) => c.ticks[item.id] ?? item.ticked;

/** The command that keeps the team's terms as they are (`summary`), or every item shown as a yes or a no. */
export function permissionsAnswer(ask, c) {
  const email = ask.needed === 'summary' && ask.email ? { emailOk: !c.notMine } : {};
  if (ask.needed === 'summary' && !c.list) return { op: 'permissions', how: 'summary', terms: ask.terms, yes: [], no: [], ...email };
  return {
    op: 'permissions',
    how: ask.needed === 'news' ? 'news' : 'checklist',
    terms: ask.terms,
    yes: ask.items.filter(i => isTicked(i, c)).map(i => i.id),
    no: ask.items.filter(i => !isTicked(i, c)).map(i => i.id),
    ...email,
  };
}

/** A card's title. `short`: the one line it is while teammates' notes wait above it. */
export function permissionsTitle(ask, { listed = false, short = false } = {}) {
  if (ask.needed === 'domain') return 'What’s your work email?';
  const team = ask.team ?? 'Your team';
  if (ask.needed === 'news') return short ? `${team} asks for something new` : `${team} asks for something new: untick it if you don’t want it`;
  return listed && !short ? `${team} on Telepathy: untick what you don’t want` : `${team} on Telepathy: what the team does with you`;
}
/** Beside the list until a line is in focus. With one line there's nothing to choose between: what it means shows at once. */
export const listHint = ask =>
  ask.items.length === 1
    ? `${ask.items[0].detail} ${ask.owner} sees it if you say no.`
    : `Click a line, or press Enter on it, to change it. Nothing is sent until you press Save. ${ask.owner} sees what you don’t allow.`;
/** On the one-OK card, which shows no detail: what saying no can't do. The list says the same beside its line. */
export const accountLine = ask => `${ask.owner} owns the board, so they can always open its data.`;
/** Why the owner is asked for their email. */
export const DOMAIN_WHY =
  'People with the same email ending join with one OK, anyone else chooses for themselves. Teammates here now are asked once too.';

// A toast holds three lines of about 40 characters, so each says one thing.
export const CHANGE_LATER = 'To change it later, tell Claude “change my permissions”.';
export const PUT_OFF = 'Put off until tomorrow, in every chat. Until then nothing changes.';
/** What's said once an answer is kept. */
export function savedWords(ask, sent) {
  if (sent.how === 'summary') return `Done. ${CHANGE_LATER}`;
  const no = sent.no.length;
  const all = ask.items.length;
  const what = all === 1 ? 'it' : no && no < all ? `${no} of the ${all}` : `all ${all}`;
  return `Saved. You ${no ? 'don’t allow' : 'allow'} ${what}. ${CHANGE_LATER}`;
}
export const domainSavedWords = email => `Saved. People at ${oneLine(String(email).split('@').pop(), 60).toLowerCase()} join with one OK.`;
export const NO_DOMAIN = 'Saved. Everyone who joins chooses for themselves.';

// ---------- "Do this automatically next time?" ----------

/** The questions waiting for the person's yes or no, made safe to show. Folders under their home read as ~/... */
export function autoAsks(ev, home) {
  return list(ev?.asks)
    .filter(a => a && typeof a.id === 'string' && a.id && (a.kind === 'answer' || a.kind === 'task') && oneLine(a.words))
    .map(a => ({
      id: a.id,
      kind: a.kind,
      from_name: cleanName(a.from_name),
      words: oneLine(a.words, 160),
      folders: a.kind === 'answer' ? list(a.folders).map(f => oneLine(tilde(f, home), 80)).filter(Boolean) : [],
    }));
}
const tilde = (folder, home) => {
  const f = String(folder ?? '');
  const h = String(home ?? '').replace(/\/+$/, '');
  return h && (f === h || f.startsWith(`${h}/`)) ? `~${f.slice(h.length)}` : f;
};

const short = name => oneLine(firstWord(name), 16);
export const autoYesWords = ask =>
  ask.kind === 'task'
    ? `It’s on, while Code Red is on. To stop it, tell Claude “stop running ${short(ask.from_name)}’s tasks automatically”.`
    : `It’s on. To stop it, tell Claude “stop answering ${short(ask.from_name)} automatically”.`;
export const autoNoWords = ask =>
  ask.kind === 'task' ? `OK. Tasks from ${short(ask.from_name)} keep waiting for you as cards.` : `OK. Answers to ${short(ask.from_name)} keep waiting for your Send.`;
export const autoOffWords = name => `Stopped. Answers to ${short(name)} wait for your Send again.`;

/** What the owner can ask when someone changed what they allow. */
export function askWhatTheyAllow(name) {
  const who = firstWord(name);
  return who === 'someone' ? 'ask Claude “who allows what?”' : `ask Claude “what does ${who} allow?”`;
}

// ---------- A press that says yes ----------

/** The buttons that say yes for the person, and which card a button above the prompt is on. */
export const saysYes = key => /^(perm-(ok|save)$|auto-yes-)/.test(key);
export const cardOf = key => (key.startsWith('perm-') && key !== 'perm-open' ? 'perm' : key.replace(/^auto-(yes|no)-/, 'auto:'));

// ---------- Laying the list out ----------

/** How many rows a text takes at a width, broken between words. */
export function rowsAt(text, width) {
  let rows = 1;
  let at = 0;
  for (const word of String(text).split(' ')) {
    const w = Array.from(word).length;
    if (at && at + 1 + w > width) {
      rows++;
      at = w;
    } else at += (at ? 1 : 0) + w;
  }
  return rows;
}

/**
 * Where a line's meaning goes, so that no line of the list moves under the pointer when it changes: beside the list when
 * the window is wide enough for every one of them to fit in the list's own rows, else under it, with room kept for the
 * longest. `texts`: everything that may be shown there.
 */
export function listLayout(labels, texts, columns) {
  const left = Math.max(...labels.map(l => Array.from(l).length)) + 6;
  const right = columns - left - 4;
  const tall = width => Math.max(...texts.map(t => rowsAt(t, width)));
  if (right >= 40 && tall(right) <= labels.length) return { beside: true, left, right, rows: labels.length };
  const under = Math.max(20, columns - 4);
  return { beside: false, left: under, right: under, rows: tall(under) };
}
