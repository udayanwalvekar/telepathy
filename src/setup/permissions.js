// What a person lets the team do with them, asked: the same screens for `telepathy join` and `telepathy permissions`.
//
//   summary     someone with the team's own email: what applies, and OK (or "that isn't my email", then the list)
//   checklist   anyone else: their email first, then every line, ticked as the team set it. Unticked is a no.
//   news        someone who answered before, and the team now asks for more: the list, with only what's new
//
// Setup's side is at the end: the emails in "who's on it", and the email ending that's the team's own.
//
// The words of each line are convex/permissions.js's, for the board and every laptop alike: never written here.
//
// Run by an agent, or with nobody at the terminal, the run ends with a question (Need) that has every line to show the
// person and how to pass back what they said. An answer counts only for a list that was shown before, at the version the
// team's ticks are at now, and only when it names every line: an agent never ticks for its person, and nothing is assumed.
import { cleanName } from '../../plugin/hooks/core.js';
import { cleanEmail, domainOf, isPublicMail, noWords, worded } from '../../convex/permissions.js';
import { Need, wrap } from './ui.js';

export const NOT_ASKED = 'Your team’s board doesn’t ask people about permissions yet: its owner updates it with telepathy setup.';
const CHANGED = 'What the team asks for changed since the list was shown. Look at it again';
const HOW_TO_CHANGE = 'telepathy permissions, or ask your agent';

/** The flags an answer comes back in: `telepathy join`'s, and `telepathy permissions`' own (src/permissions-cli.js). */
export const JOIN_FLAGS = { ok: '--agree', yes: '--allow', no: '--dont-allow' };

const teamOf = p => (p.team ? cleanName(p.team) : 'your team');
const ownerOf = p => cleanName(p.owner ?? 'The owner');

/** What the team asks this person for, in words: something it doesn't ask for is never shown as a choice. The owner's own
 * list has no lines about what the owner sees. */
export const askedOf = p =>
  worded(
    p.items.filter(i => i.team && !(p.is_owner && i.id.startsWith('owner-'))),
    ownerOf(p),
  );

/** How a person's own no reads to them ("the owner reading your conversations"). */
export const yourNo = ids => noWords(ids).map(s => s.replace(/\btheir\b/g, 'your'));
const list = xs => (xs.length < 2 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

/** What someone allows, who sees that, and how to change it: said when they're done. */
export function allowedWords(p) {
  const lines = askedOf(p);
  const off = lines.filter(i => !i.on).map(i => i.id);
  const what = !off.length
    ? 'You allow everything the team asks for.'
    : off.length === lines.length
      ? 'You allow none of what the team asks for. You still send and get notes.'
      : `You allow everything the team asks for, except ${list(yourNo(off))}.`;
  return `${what} ${p.is_owner ? '' : `${ownerOf(p)} can see this. `}To change it: ${HOW_TO_CHANGE}.`;
}

/** Why someone's answers wait for them whatever their locks say, or null when their agent may answer by itself. */
export function answersWait(p) {
  const item = p?.items.find(i => i.id === 'answers');
  if (!item || item.on) return null;
  if (!item.team) return 'Each answer waits for you to send it: your team doesn’t have agents answer by themselves.';
  return 'Each answer waits for you to send it, because you don’t let your agent answer by itself. To change that: telepathy permissions yes answers';
}

/** Said to the owner: whose conversations they can read, now that people are asked. */
export const OWNER_READS =
  'As the team’s owner, you can read every conversation on the board, except those of anyone who says no to that. Each teammate is asked when they join.';

const ids = s =>
  String(s ?? '')
    .split(/[\s,]+/)
    .map(x => x.trim().toLowerCase())
    .filter(Boolean);
/** What was said so far, with this run's flags added: { ok, answers: { id: yes or no }, email: yes or no, terms }. One
 * named both ways in the same run counts as not answered. */
export function heard(said = {}, { ok, yes, no, emailOk, notMine } = {}) {
  const answers = { ...said.answers };
  const [y, n] = [ids(yes), ids(no)];
  for (const id of y) answers[id] = true;
  for (const id of n) {
    if (y.includes(id)) delete answers[id];
    else answers[id] = false;
  }
  return {
    ...said,
    ...(Object.keys(answers).length ? { answers } : {}),
    ...(ok ? { ok: true } : {}),
    ...(notMine ? { email: false } : emailOk ? { email: true } : {}),
  };
}

const ASKS = ['summary', 'checklist', 'news'];
const linesFor = p => askedOf(p).filter(i => p.needed !== 'news' || p.news.includes(i.id));

/** The question for whoever runs this for the person: every line to show, and how to pass back what they said. */
function question(p, { problem = null, wholeList = p.needed !== 'summary', flags, again }) {
  const items = linesFor(p).map(i => ({ id: i.id, label: i.label, detail: i.detail, ticked: !i.no }));
  const mail = p.needed !== 'news' && p.email ? p.email : null;
  const team = teamOf(p);
  const ask = !wholeList
    ? `This applies to everyone with ${team === 'your team' ? 'the team' : team}’s own email. You were invited as ${mail}. Is that your email, and is this OK?`
    : p.needed === 'news'
      ? `${ownerOf(p)} now also asks the team for this. Do you allow it?`
      : `What do you let ${team} do?`;
  const answer = wholeList
    ? `${flags.yes} "<what they allow>" ${flags.no} "<what they don’t>"${mail && p.needed === 'checklist' ? ' --email-ok (or --not-my-email)' : ''}`
    : `${flags.ok} (or --not-my-email)`;
  const then = wholeList
    ? [
        'Show the person every line, with what it means, and let them tick what they allow.',
        'Each starts ticked, as the team set it, and what they leave unticked is a no. Take their own ticks: never tick for them.',
        'They need none of it to send and get notes.',
        ...(mail && p.needed === 'checklist' ? [`Ask too whether ${mail} is their email.`] : []),
        `Then ${again} ${flags.yes} "<ids they ticked>" ${flags.no} "<ids they didn’t>", which together name every line${mail && p.needed === 'checklist' ? ', and --email-ok or --not-my-email' : ''}.`,
      ]
    : [
        'Show the person every line, with what it means, and the email they were invited as. Don’t answer for them.',
        `If they say OK, ${again} ${flags.ok}. If that isn’t their email, ${again} --not-my-email: they then go through the list themselves.`,
        'They can change any of it at any time: telepathy permissions.',
      ];
  return new Need({
    id: 'permissions',
    question: ask,
    hint: wholeList ? 'What they allow is ticked. None of it is needed to send and get notes.' : 'They can change any of it at any time: telepathy permissions',
    flag: wholeList ? flags.yes : flags.ok,
    ...(wholeList ? { many: true } : {}),
    ...(problem ? { error: problem } : {}),
    more: { team: p.team ?? null, email: mail, items, terms: p.terms },
    answer,
    then: `${then.join(' ')} The answers so far are kept.`,
    // With nobody at the terminal and no --json: the same, as plain lines.
    lines: ['', ...items.flatMap(i => [`  ${i.id}: ${i.label}`, ...wrap(i.detail, 90).map(l => `      ${l}`)]), ''],
  });
}

/** What the flags said, as an answer for the board; throws the question again when it isn't a whole one. */
function fromFlags(p, said, way, problem) {
  const wholeList = p.needed !== 'summary' || said.email === false;
  const again = why => question(p, { ...way, wholeList, problem: why });
  const answers = said.answers ?? {};
  const named = Object.keys(answers);
  if (problem) throw again(problem);
  if (!said.ok && !named.length) throw again(null);
  if (said.terms !== p.terms) throw again(said.terms === undefined ? 'Show them the list first, then pass back what they said' : CHANGED);
  // Join's question asks about the email in the same breath, so one OK is a yes to both; a command on its own says which.
  if (said.ok && !wholeList && !named.length) return { how: 'summary', ...(said.email || !way.apart ? { emailOk: true } : {}) };
  const lines = linesFor(p).map(i => i.id);
  const wrong = named.filter(id => !lines.includes(id));
  // OK to what's new is a yes to each of them, for someone with the team's own email.
  if (said.ok && !named.length && p.needed === 'news' && p.inside) for (const id of lines) answers[id] = true;
  const missing = lines.filter(id => answers[id] === undefined);
  const why = [
    ...(wrong.length ? [`Not on the list: ${wrong.join(', ')}`] : []),
    ...(said.ok && !named.length && missing.length ? ['One OK is only for people with the team’s own email'] : []),
    ...(missing.length ? [`Say yes or no to each one. Missing: ${missing.join(', ')}`] : []),
    ...(p.needed !== 'news' && p.email && said.email === undefined ? [`Say whether ${p.email} is their email: --email-ok or --not-my-email`] : []),
  ];
  if (why.length) throw again(why.join('. '));
  return {
    how: p.needed === 'news' ? 'news' : 'checklist',
    yes: lines.filter(id => answers[id]),
    no: lines.filter(id => !answers[id]),
    ...(p.needed !== 'news' && p.email ? { emailOk: said.email } : {}),
  };
}

/** The screens, in a terminal. */
async function onScreen(ui, p, problem) {
  const items = linesFor(p);
  const team = teamOf(p);
  if (problem) ui.warn(`${problem}.`);
  let emailOk;
  if (p.needed === 'summary') {
    ui.line('');
    ui.line(ui.bold(team === 'your team' ? 'What applies on your team' : `${team}: what applies`));
    ui.line(ui.dim(`You were invited as ${p.email}`));
    ui.line('');
    const airy = (ui.out.rows || 24) >= 40;
    items.forEach((i, n) => {
      if (n && airy) ui.line('');
      ui.para(i.label, { lead: ` ${ui.teal('·')} `, indent: '   ' });
      ui.para(i.detail, { lead: '   ', indent: '   ', style: ui.dim });
    });
    const a = await ui.pick({
      id: 'permissions',
      question: 'Is that OK?',
      short: 'What applies',
      hint: 'You can change any of it at any time: telepathy permissions',
      options: [
        { value: 'ok', label: 'OK' },
        { value: 'not-me', label: 'That isn’t my email', note: 'you then go through the list' },
      ],
    });
    if (a === 'ok') return { how: 'summary', emailOk: true };
    emailOk = false;
  } else if (p.needed === 'checklist' && p.email) {
    emailOk =
      (await ui.pick({
        id: 'permissions',
        question: `You were invited as ${p.email}. Is that your email?`,
        short: p.email,
        options: [
          { value: 'yes', label: 'Yes, that’s mine' },
          { value: 'no', label: 'No, that isn’t my email' },
        ],
      })) === 'yes';
  }
  const news = p.needed === 'news';
  const yes = await ui.pickMany({
    id: 'permissions',
    question: news ? `${ownerOf(p)} now also asks for this. Do you allow it?` : `What do you let ${team} do?`,
    short: 'You allow',
    hint: 'What’s ticked is what you allow. You need none of it to send and get notes.',
    options: items.map(i => ({ value: i.id, label: i.label, detail: i.detail })),
    initial: items.filter(i => !i.no).map(i => i.id),
    none: 'none of it',
    said: v => (v.length === items.length ? 'all of it' : v.length ? `${v.length} of ${items.length}` : 'none of it'),
  });
  return { how: news ? 'news' : 'checklist', yes, no: items.map(i => i.id).filter(id => !yes.includes(id)), ...(emailOk === undefined ? {} : { emailOk }) };
}

/**
 * Asks this person what they let the team do, when they still have to be asked, and keeps it on the board. Returns
 * permissions() as it is after: null on a board that doesn't ask people.
 *   said    what flags said so far (heard)
 *   way     { flags, again: how to say "run it again with", apart: true when an OK alone says nothing about the email }
 *   keep    called with what was said, and for which list, before the question goes out
 */
export async function askPermissions(ui, client, { said = {}, way = {}, keep = () => {} } = {}) {
  way = { flags: JOIN_FLAGS, again: 'run the same command again with', ...way };
  let problem = null;
  for (;;) {
    const p = await client.permissions();
    if (!p || !ASKS.includes(p.needed)) return p;
    let answer;
    if (ui.interactive) {
      try {
        answer = await onScreen(ui, p, problem);
      } catch (e) {
        if (!(e instanceof Need)) throw e; // nobody there after all: the question, in lines
        keep({ terms: p.terms });
        throw question(p, way);
      }
    } else {
      try {
        answer = fromFlags(p, said, way, problem);
      } catch (e) {
        // An answer to an older list, or to none that was shown, isn't kept for this one.
        if (e instanceof Need) keep(problem || said.terms !== p.terms ? { terms: p.terms } : said);
        throw e;
      }
    }
    try {
      await client.setPermissions({ terms: p.terms, ...answer });
    } catch (e) {
      if (e.code !== 'changed' && e.code !== 'checklist') throw e;
      problem = CHANGED;
    }
  }
}

// ---------- Setup: who's on the team, with emails, and the team's own email ending ----------

/**
 * "Who's on it" with emails, as people type it: "you <me@acme.com>, Meera <meera@acme.com>, Sam sam@outside.io, Kabir".
 * { people: names as before, emails: { name: email }, email: the owner's own, bad: what's wrong with an entry, in words }.
 * `entries` is the answer split at its commas. The owner is "you" or "me", or an entry with the email they were offered
 * (`suggested`) or with their own name (`me`).
 */
export function parseTeam(entries, { me = null, suggested = null } = {}) {
  const out = { people: [], emails: {}, email: null, bad: [] };
  for (const entry of entries) {
    const typed = entry.match(/[^\s<>()"']*@[^\s<>()"']*/g) ?? [/<([^<>]*)>/.exec(entry)?.[1]].filter(x => x !== undefined);
    if (typed.length > 1) {
      out.bad.push(`“${entry}” has two emails: put a comma between people`);
      continue;
    }
    const email = typed.length ? cleanEmail(typed[0]) : null;
    if (typed.length && !email) {
      out.bad.push(`“${typed[0] || entry}” isn’t an email address`);
      continue;
    }
    const name = (typed.length ? entry.replace(typed[0], ' ').replace(/<\s*>|\(\s*\)|"\s*"/g, ' ') : entry).trim().replace(/\s+/g, ' ');
    const you = /^(you|me|myself)$/i.test(name);
    if (you || (email && (email === suggested || (me && name.toLowerCase() === me.toLowerCase())))) {
      if (email) out.email = email;
      continue;
    }
    // Only an email: the name before the @, as a name ("meera.shah@…" is Meera Shah).
    const who =
      name ||
      email
        .split(/[@+]/)[0]
        .split(/[._-]+/)
        .filter(Boolean)
        .map(w => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
    out.people.push(who);
    if (email) out.emails[who] = email;
  }
  return out;
}
/** The answer as it's shown and kept: "you <me@acme.com>, Meera <meera@acme.com>, Kabir". */
export const teamWords = A =>
  [...(A.email ? [`you <${A.email}>`] : []), ...A.people.map(n => (A.emails?.[n] ? `${n} <${A.emails[n]}>` : n))].join(', ');
/** Keeps what was said about who's on it. An email given before stays when this answer leaves it out. */
export function keepTeam(A, t) {
  const had = A.emails ?? {};
  A.people = t.people;
  A.emails = Object.fromEntries(t.people.filter(n => t.emails[n] ?? had[n]).map(n => [n, t.emails[n] ?? had[n]]));
  if (t.email) A.email = t.email;
}
/** The email ending that's a team's own, from its owner's email, or null: anyone can have an address at gmail.com. */
const endingOf = email => (email && !isPublicMail(domainOf(email)) ? domainOf(email) : null);

/**
 * The owner's own email and the team's email ending, on the board, as they said. Leaves the team's endings in
 * st.done.endings: [] none, null when the owner hasn't said, undefined on a board that doesn't ask people what they allow.
 * What the owner set since with `telepathy permissions domain` stays, until they give setup another email. A team from
 * before this question had emails in it isn't settled here: its people would all be asked at once, so its owner is asked.
 */
export async function saveEnding(client, st, A, save) {
  const team = await client.everyonesPermissions();
  st.done.endings = undefined;
  if (!team) return;
  const [email, before] = [A.email ?? null, st.done.ownerEmail ?? null];
  if (email && email !== before) await client.setEmail(client.identity.pid, email);
  let { domains } = team;
  if (domains === null ? email || A.emailsAsked || A.use === 'solo' : email && email !== before) {
    const keep = (domains ?? []).filter(d => d !== endingOf(before));
    domains = [...new Set([...keep, ...(endingOf(email) ? [endingOf(email)] : [])])];
    await client.setTeamPermissions({ domains });
  }
  if (email) st.done.ownerEmail = email;
  st.done.endings = domains;
  save();
}

/** The email of someone who joined with a line made without it: only when exactly one person has that very name. */
export async function emailFor(client, name, email) {
  const same = (await client.people()).people.filter(p => !p.agent_of && p.name.toLowerCase() === name.toLowerCase());
  if (same.length !== 1) return false;
  await client.setEmail(same[0].id, email);
  return true;
}

/** Which screen people will see when they join, from the team's email endings; null when there's nothing to say. */
export function endingWords(A, endings) {
  if (endings === undefined || A.use === 'solo') return null;
  if (endings === null)
    return 'Which email ending is your team’s own? Until you say, nobody already on the team is asked what they allow: telepathy permissions domain acme.com (or none).';
  if (!endings.length)
    return `${A.email ? `Anyone can have an address at ${domainOf(A.email)}, so your team has no email ending of its own` : 'Your team has no email ending of its own'}: everyone says what they allow, line by line, when they join. To name one: telepathy permissions domain acme.com`;
  return `People with an email at ${endings.join(' or ')} see what the team asks for and say OK. Anyone else goes through it line by line and ticks what they allow.`;
}
