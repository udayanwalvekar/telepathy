// What the team's owner hears about how the team's agents sign in to Claude (convex/team.ts logins), in plain words. Only
// that: whether an agent answers is also up to its person's folders and yeses. What a laptop didn't say, or said long ago,
// is "not known", never "can't".
const list = names => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
const big = line => line[0].toUpperCase() + line.slice(1);

/** `people`: [{ id, said: [one for each laptop: its word, or null: not known] }]; `nameOf(id)`; `me`: the owner's own id.
 * Lines, most useful first; none when nobody's laptop said anything. */
export function loginLines(people, nameOf, me) {
  if (!people.some(p => p.said.some(Boolean))) return [];
  const who = ps => list(ps.map(p => (p.id === me ? 'you' : nameOf(p.id))));
  const whose = ps => list(ps.map(p => (p.id === me ? 'your' : /s$/i.test(nameOf(p.id)) ? `${nameOf(p.id)}’` : `${nameOf(p.id)}’s`)));
  // The owner first, as "you".
  const all = [...people].sort((a, b) => (b.id === me) - (a.id === me));
  const has = all.filter(p => p.said.length);
  const none = has.filter(p => p.said.every(w => w === 'none'));
  const some = has.filter(p => !none.includes(p) && p.said.includes('none') && p.said.some(w => w && w !== 'none'));
  const unknown = has.filter(p => p.said.includes(null) && p.said.every(w => !w || w === 'none'));
  const away = all.filter(p => !p.said.length);
  const ccd = has.filter(p => p.said.includes('ccd'));
  const lines = [];
  if (none.length) lines.push(`${whose(none)} agent${none.length > 1 ? 's' : ''} can’t sign in to Claude yet, so ${none.length > 1 ? 'they' : 'it'} can’t answer teammates. On ${none.length > 1 ? 'each of their laptops' : none[0].id === me ? 'your laptop' : 'their laptop'}, \`telepathy locks\` says the one step.`);
  if (some.length) lines.push(`On one of ${whose(some)} laptops the agent can’t sign in to Claude yet: \`telepathy locks\` there says the one step.`);
  const settled = !none.length && !some.length && !unknown.length && !away.length && people.length > 1;
  if (settled && all.every(p => p.said.every(w => w === 'ccd'))) lines.push('Everyone on your team already uses ccd, so each agent signs in with its own person’s ccd accounts. There’s nothing to sign in to.');
  else {
    if (settled) lines.push('Everyone’s agent has a way to sign in to Claude.');
    if (ccd.length) lines.push(`${who(ccd)} ${ccd.length > 1 || ccd[0].id === me ? 'use' : 'uses'} ccd.`);
  }
  if (unknown.length) lines.push(`Not known for ${who(unknown)}: a laptop says it once Claude Code is on it, and Telepathy there is up to date and open.`);
  if (away.length) lines.push(`${who(away)} ${away.length > 1 || away[0].id === me ? 'have' : 'has'} no laptop on the board now.`);
  return lines.map(big);
}
