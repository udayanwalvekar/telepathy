// `telepathy heads-up ...` and `telepathy speak-up ...`: a heads-up nobody asked for, switching that off, muting
// someone's, whose area is what, and who a change touches (for agents without the add-on). The board keeps the limits.
import fs from 'node:fs';
import path from 'node:path';
import { SPEAK_UP_NOTICE, saidWords } from '../plugin/hooks/speak-up.js';
import { cleanName } from '../plugin/hooks/core.js';
import { chatAbove } from './grants.js';
import { homeDir } from './client.js';
import { AT_ONCE, Lookout, addressIn, allow, giveHeadsUp, isListed, look, markToldSpeakUp, projectOf, setAreas, setMute, setProject, setSpeakUp, takePermit, toldSpeakUp } from './speak-up.js';
import { traceForSend } from './trace.js';
import { projectAddress } from '../convex/projects.js';

export const SPEAK_UP_HELP = `Speaking up first (your agent gives a teammate a short heads-up when its work touches theirs, and tells you). Only in
projects on your team's list:
  telepathy speak-up projects add [github.com/acme/web] | projects remove [github.com/acme/web]
                                                         the project you're in, or the one you name. The owner only, with their
                                                         Touch ID each time
  telepathy heads-up <who> "<words>"                     the heads-up itself, to someone speak-up just named: 5 a day at most
  telepathy speak-up                                     is it on, how many went today, which projects, whom you muted, whose area is what
  telepathy speak-up off | on                            stop your agents doing it, on every laptop of yours, or start again
  telepathy speak-up mute <who | everyone> | unmute <who | everyone>   heads-ups from their agent (notes they ask for still come)
  telepathy speak-up areas add <who | me> <folder or file>... | areas remove <who | me> <folder or file>...
                                                         what someone looks after: acme/web/src/checkout, or src/checkout from
                                                         inside that project
  telepathy speak-up check <file>...                     who a change there touches, and why
  telepathy speak-up told                                for agents: your person has now been told about this
  The team's own limit: telepathy rules, limits.heads_ups_per_day (0 switches it off for everyone).`;

// In a terminal a person reads it. An agent's own command never is one.
const TERMINAL = !!process.stdout.isTTY;
/** The nearest folder that exists: the file may be about to be made. */
const nearest = dir => (fs.existsSync(dir) || dir === path.dirname(dir) ? dir : nearest(path.dirname(dir)));
const folders = n => `${n} ${n === 1 ? 'folder or file' : 'folders or files'}`;
const clock = ms => new Date(ms).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });

export async function runSpeakUp(cmd, { c, pos, out, fail, nameOf, json }) {
  const home = homeDir();

  if (cmd === 'heads-up') {
    const [who, ...words] = pos;
    const text = words.join(' ').trim();
    if (!who || !text) fail('Usage: telepathy heads-up <who> "<what you’re changing, and where>"');
    // Nobody's first heads-up goes before they've been told. A card tells them in Claude Code. Where none can (Codex), the
    // agent does and then says so (`told`); trying again isn't that. In a terminal, the person is reading it now.
    if (!toldSpeakUp(home)) {
      if (TERMINAL) {
        markToldSpeakUp(home);
        fail(`Not sent yet. ${SPEAK_UP_NOTICE} Run the same command again to send it.`, 'tell-first');
      }
      fail(`Not sent. Your person hasn’t been told about this yet. Say this to them first: “${SPEAK_UP_NOTICE}” Once you have, run: telepathy speak-up told. Then run the same command again.`, 'tell-first');
    }
    // Only to someone this laptop just named, about the listed project it named them for. Claude's own idea isn't enough.
    const p = await c.findPerson(who);
    const project = takePermit(home, p.id);
    if (!project)
      fail(
        'Not sent. A heads-up goes only to a teammate Telepathy named in the last ten minutes, for a change in a project on your team’s list, and once each time. To look again: telepathy speak-up check <file you changed>. Don’t send it as an ordinary note instead, unless your person asks for that.',
        'not-named',
      );
    try {
      const m = await giveHeadsUp(c, p.id, text, { project, chat: chatAbove(), trace: traceForSend(home) });
      const to = (await nameOf())(m.to);
      return out({ ok: true, id: m.id, to: m.to, to_name: to, said: saidWords(to, text) }, saidWords(to, text));
    } catch (e) {
      // Its words were the trouble: with better ones it may still go.
      if (['heads-up-long', 'heads-up-quote', 'secret'].includes(e?.code)) allow(home, [{ id: p.id, project }]);
      if (e?.next_at) fail(`${e.message}. The next one can go ${clock(e.next_at)}`, e.code);
      throw e;
    }
  }

  const [what, ...rest] = pos;
  const notLooked = why => out({ ok: true, touches: [], what_to_do: null, not_looked: why }, `Not looked: ${why}.`);
  const me = c.identity.pid;
  if (what === 'told') {
    markToldSpeakUp(home);
    return out({ ok: true, told: true }, 'Noted: your person knows. Heads-ups can go now.');
  }
  if (what === 'on' || what === 'off') {
    const r = await setSpeakUp(c, what === 'on');
    markToldSpeakUp(home);
    if (what === 'on' && !r.on) return out({ ok: true, on: false }, 'Still off: the person this agent belongs to has it off.');
    return out({ ok: true, on: r.on }, r.on ? 'On: your agent gives a teammate a heads-up when its work touches theirs, and tells you.' : 'Off, on every laptop of yours: your agents no longer send heads-ups by themselves. Notes you ask for still go.');
  }
  if (what === 'mute' || what === 'unmute') {
    const who = rest.join(' ').trim();
    if (!who) fail(`Usage: telepathy speak-up ${what} <who | everyone>`);
    const all = /^(everyone|all|\*)$/i.test(who);
    const p = all ? { id: '*' } : await c.findPerson(who);
    const { mutes } = await setMute(c, p.id, what === 'mute');
    const from = all ? 'anyone’s agent' : `${cleanName(p.name)}’s agent`;
    if (what === 'unmute' && mutes.includes('*')) return out({ ok: true, muted: true, who: p.id, everyone_muted: true }, `Still muted: you have everyone’s heads-ups muted. To hear them again: telepathy speak-up unmute everyone`);
    return out({ ok: true, muted: what === 'mute', who: p.id }, what === 'mute' ? `Muted: heads-ups from ${from} no longer reach you. Notes they ask for still do.` : `Heads-ups from ${from} reach you again.`);
  }
  if (what === 'check') {
    if (!rest.length) fail('Usage: telepathy speak-up check <file>...');
    const first = !toldSpeakUp(home);
    if (first && TERMINAL) markToldSpeakUp(home);
    const lookout = new Lookout({ home, look: since => look(c, since), people: () => c.people(), me, told: () => true }); // sending one waits until they're told; this only looks
    const can = await look(c); // a board without heads-ups says so here
    const places = await Promise.all(rest.map(f => projectOf(fs.existsSync(f) && fs.statSync(f).isDirectory() ? path.resolve(f) : nearest(path.dirname(path.resolve(f))))));
    if (!can.on || !can.left || !places.some(p => isListed(p?.address, can))) {
      const why = !can.on || !can.left ? null : 'this project isn’t on your team’s list, so nobody hears about it';
      return notLooked(why ?? (!can.max ? 'the team’s rules allow no heads-ups' : !can.on ? 'they’re switched off' : `today’s ${can.max} have gone`));
    }
    await lookout.refresh();
    const found = new Map();
    for (const f of rest) for (const t of await lookout.touches(path.resolve(f))) if (!found.has(t.id)) found.set(t.id, t);
    const touches = [...found.values()].slice(0, AT_ONCE).map(({ key, ...t }) => t);
    const { nudgeWords } = await import('../plugin/hooks/speak-up.js');
    allow(home, touches);
    const todo = nudgeWords(touches);
    return out({ ok: true, touches, what_to_do: todo, ...(first ? { tell_person_once: SPEAK_UP_NOTICE, then_run: 'telepathy speak-up told' } : {}) }, [...(first ? [SPEAK_UP_NOTICE, ''] : []), todo ?? 'Nobody on the team, as far as the board, this branch and your own notes show.'].join('\n'));
  }

  if (what === 'projects' && rest.length) {
    const [verb, where] = rest;
    if (!['add', 'remove'].includes(verb) || rest.length > 2) fail('Usage: telepathy speak-up projects add|remove [github.com/acme/web]');
    const project = where ? ((await addressIn(where)) ?? projectAddress(where)) : (await projectOf(process.cwd()))?.address;
    if (!project) fail(where ? 'Say where the project lives, in full: github.com/acme/web' : 'This folder isn’t in a project with a remote. Run it inside one, or name it in full: github.com/acme/web');
    const asked = team => json || console.log(`Touch ID: a window asks you to ${verb === 'add' ? `let agents on ${team} speak up about ${project}` : `stop agents on ${team} speaking up about ${project}`}. Put your finger on the sensor to agree.`);
    const r = await setProject(c, project, verb === 'add', asked);
    const said = verb === 'add' ? (r.changed ? `On the list: ${project}. Your team’s agents now give each other a heads-up about work in it.` : `${project} was already on the list.`) : r.changed ? `Off the list: ${project}. No heads-up is given about it any more.` : `${project} wasn’t on the list.`;
    return out({ ok: true, project, listed: r.listed, changed: r.changed }, said);
  }

  const now = await look(c);
  const name = await nameOf();
  if (what === 'areas' && rest.length) {
    const [verb, who, ...list] = rest;
    if (!['add', 'remove'].includes(verb) || !who || !list.length) fail('Usage: telepathy speak-up areas add|remove <who | me> <folder or file>...');
    const p = /^(me|myself)$/i.test(who) ? { id: me } : await c.findPerson(who);
    const had = now.areas.find(a => a.person === p.id)?.areas ?? [];
    // An area starts with its project's full name. Run inside the project, that's put in front of a folder or file there.
    const here = await projectOf(process.cwd());
    const full = here && `${here.owner}/${here.name}`;
    const tidy = list.flatMap(x => x.split(',')).map(x => x.trim().replace(/^\.?\/+|\/+$/g, '')).filter(Boolean).map(x => {
      if (!here || `${x}/`.toLowerCase().startsWith(`${full}/`.toLowerCase())) return x;
      if (fs.existsSync(path.join(here.root, x))) return `${full}/${x}`;
      if (verb === 'remove' || x.split('/')[0].toLowerCase() === here.owner.toLowerCase()) return x;
      return fail(`There’s no ${cleanName(x)} in ${full}. For another project, start with its full name and run this outside this one, like ${full}/src/checkout`);
    });
    const next = verb === 'add' ? [...new Set([...had, ...tidy])] : had.filter(x => !tidy.some(y => y.toLowerCase() === x.toLowerCase()));
    const r = await setAreas(c, p.id, next);
    const whose = p.id === me ? 'You look' : `${name(p.id)} looks`;
    const n = r.areas.length;
    if (p.id !== me && !TERMINAL) return out({ ok: true, person: p.id, count: n }, `${whose} after ${folders(n)} now.`);
    return out({ ok: true, person: p.id, count: n, areas: r.areas }, n ? `${whose} after: ${r.areas.join(', ')}.` : `${p.id === me ? 'You have' : `${name(p.id)} has`} no areas now.`);
  }
  if (what && what !== 'status' && what !== 'areas' && what !== 'projects') fail(`Not a speak-up command: ${cleanName(what)}. See telepathy help.`);
  // Teammates typed their own areas: an agent hears how many each has, and a person in a terminal reads them.
  const areas = now.areas.map(a => ({ person: a.person, name: name(a.person), count: a.areas.length, ...(a.person === me || TERMINAL ? { areas: a.areas } : {}) }));
  const muted = now.mutes.map(x => (x === '*' ? 'everyone' : name(x)));
  const state = now.guest ? 'Off: a guest’s agents don’t speak up first, and the team’s projects aren’t shown to guests.' : !now.max ? 'Off for the whole team: its rules allow no heads-ups.' : now.on ? `On: your agent gives a teammate a heads-up when its work touches theirs. ${now.sent} of ${now.max} went in the last day.` : 'Off: your agents send no heads-ups by themselves.';
  const here = (await projectOf(process.cwd()))?.address ?? null;
  const listed = now.guest
    ? ''
    : !now.projects.length
    ? 'Your team has listed no projects, so no heads-ups go. The owner lists one, from inside it: telepathy speak-up projects add'
    : `Projects on the team’s list: ${TERMINAL ? now.projects.join(', ') : now.projects.length}.${here ? ` This one (${here}) ${isListed(here, now) ? 'is' : 'isn’t'} on it.` : ''}`;
  return out(
    { on: now.on && now.max > 0, sent: now.sent, max: now.max, left: now.left, next_at: now.next_at, projects: now.projects.length, here: here && { project: here, listed: isListed(here, now) }, muted, areas },
    [state, ...(listed ? [listed] : []), ...(muted.length ? [`Muted: ${muted.join(', ')}.`] : []), ...(areas.length ? ['Who looks after what:', ...areas.map(a => `  ${a.name}: ${a.areas ? a.areas.join(', ') : folders(a.count)}`), ...(areas.some(a => !a.areas) ? ['Which ones: run this in a terminal yourself.'] : [])] : now.guest ? [] : ['Nobody has an area yet: telepathy speak-up areas add <who | me> <project’s full name/folder>'])].join('\n'),
  );
}
