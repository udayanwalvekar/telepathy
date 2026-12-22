// `telepathy heads-up ...` and `telepathy speak-up ...`: a heads-up nobody asked for, switching that off, muting
// someone's, whose area is what, and who a change touches (for agents without the add-on). The board keeps the limits.
import path from 'node:path';
import { SPEAK_UP_NOTICE, saidWords } from '../plugin/hooks/speak-up.js';
import { cleanName } from '../plugin/hooks/core.js';
import { chatAbove } from './grants.js';
import { homeDir } from './client.js';
import { AT_ONCE, Lookout, giveHeadsUp, look, markToldSpeakUp, setAreas, setMute, setSpeakUp, toldSpeakUp } from './speak-up.js';
import { traceForSend } from './trace.js';

export const SPEAK_UP_HELP = `Speaking up first (your agent gives a teammate a short heads-up when its work touches theirs, and tells you):
  telepathy heads-up <who> "<words>"                     the heads-up itself: one or two sentences, 5 a day at most
  telepathy speak-up                                     is it on, how many went today, whom you muted, whose area is what
  telepathy speak-up off | on                            stop your agents doing it, on every laptop of yours, or start again
  telepathy speak-up mute <who | everyone> | unmute <who | everyone>   heads-ups from their agent (notes they ask for still come)
  telepathy speak-up areas add <who | me> <folder or file>... | areas remove <who | me> <folder or file>...
                                                         what someone looks after: checkout, web/src/checkout
  telepathy speak-up check <file>...                     who a change there touches, and why
  The team's own limit: telepathy rules, limits.heads_ups_per_day (0 switches it off for everyone).`;

const clock = ms => new Date(ms).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });

export async function runSpeakUp(cmd, { c, pos, out, fail, nameOf }) {
  const home = homeDir();
  // The command says it too, once, for a laptop where no card could (Codex, a terminal).
  const firstTime = () => {
    if (toldSpeakUp(home)) return {};
    markToldSpeakUp(home);
    return { tell_person_once: SPEAK_UP_NOTICE };
  };

  if (cmd === 'heads-up') {
    const [who, ...words] = pos;
    const text = words.join(' ').trim();
    if (!who || !text) fail('Usage: telepathy heads-up <who> "<what you’re changing, and where>"');
    try {
      const m = await giveHeadsUp(c, who, text, { chat: chatAbove(), trace: traceForSend(home) });
      const to = (await nameOf())(m.to);
      return out({ ok: true, id: m.id, to: m.to, to_name: to, said: saidWords(to, text), ...firstTime() }, saidWords(to, text));
    } catch (e) {
      if (e?.next_at) fail(`${e.message}. The next one can go ${clock(e.next_at)}`, e.code);
      throw e;
    }
  }

  const [what, ...rest] = pos;
  const me = c.identity.pid;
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
    await setMute(c, p.id, what === 'mute');
    const from = all ? 'anyone’s agent' : `${cleanName(p.name)}’s agent`;
    return out({ ok: true, muted: what === 'mute', who: p.id }, what === 'mute' ? `Muted: heads-ups from ${from} no longer reach you. Notes they ask for still do.` : `Heads-ups from ${from} reach you again.`);
  }
  if (what === 'check') {
    if (!rest.length) fail('Usage: telepathy speak-up check <file>...');
    const first = firstTime();
    const lookout = new Lookout({ home, look: since => look(c, since), people: () => c.people(), me });
    await look(c); // a board without heads-ups says so here
    const found = new Map();
    for (const f of rest) for (const t of await lookout.touches(path.resolve(f))) if (!found.has(t.id)) found.set(t.id, t);
    const touches = [...found.values()].slice(0, AT_ONCE);
    const { nudgeWords } = await import('../plugin/hooks/speak-up.js');
    return out({ ok: true, touches, what_to_do: nudgeWords(touches), ...first }, nudgeWords(touches) ?? 'Nobody on the team, as far as the board, this branch and your own notes show.');
  }

  const now = await look(c);
  const name = await nameOf();
  if (what === 'areas' && rest.length) {
    const [verb, who, ...list] = rest;
    if (!['add', 'remove'].includes(verb) || !who || !list.length) fail('Usage: telepathy speak-up areas add|remove <who | me> <folder or file>...');
    const p = /^(me|myself)$/i.test(who) ? { id: me } : await c.findPerson(who);
    const had = now.areas.find(a => a.person === p.id)?.areas ?? [];
    const tidy = list.flatMap(x => x.split(',')).map(x => x.trim().replace(/^\.?\/+|\/+$/g, '')).filter(Boolean);
    const next = verb === 'add' ? [...new Set([...had, ...tidy])] : had.filter(x => !tidy.some(y => y.toLowerCase() === x.toLowerCase()));
    const r = await setAreas(c, p.id, next);
    const whose = p.id === me ? 'You look' : `${name(p.id)} looks`;
    return out({ ok: true, person: p.id, areas: r.areas }, r.areas.length ? `${whose} after: ${r.areas.join(', ')}.` : `${p.id === me ? 'You have' : `${name(p.id)} has`} no areas now.`);
  }
  if (what && what !== 'status' && what !== 'areas') fail(`Not a speak-up command: ${cleanName(what)}. See telepathy help.`);
  const areas = now.areas.map(a => ({ person: a.person, name: name(a.person), areas: a.areas }));
  const muted = now.mutes.map(x => (x === '*' ? 'everyone' : name(x)));
  const state = !now.max ? 'Off for the whole team: its rules allow no heads-ups.' : now.on ? `On: your agent gives a teammate a heads-up when its work touches theirs. ${now.sent} of ${now.max} went in the last day.` : 'Off: your agents send no heads-ups by themselves.';
  return out(
    { on: now.on && now.max > 0, sent: now.sent, max: now.max, left: now.left, next_at: now.next_at, muted, areas },
    [state, ...(muted.length ? [`Muted: ${muted.join(', ')}.`] : []), ...(areas.length ? ['Who looks after what:', ...areas.map(a => `  ${a.name}: ${a.areas.join(', ')}`)] : ['Nobody has an area yet: telepathy speak-up areas add <who | me> <folder>'])].join('\n'),
  );
}
