// Speaking up first: a person's agent gives a teammate a short heads-up nobody asked for, because what it's changing
// touches something they're on. The laptop finds who (src/speak-up.js) and the agent writes the words; every limit is
// kept here, in the same write that sends the note (messages.send with headsUp), so no laptop can skip one:
//   - only about a project on the team's list: none listed, none go. The owner changes it, with their Touch ID each time.
//     A laptop's pass isn't enough, because every program on the owner's Mac can use it, their agents too
//   - the team's messaging rules, as for any note; to people only, never a guest or an agent
//   - its person can switch it off, for their agents too; the owner can switch it off for the whole team
//   - the teammate can mute heads-ups from someone, or everyone's; notes people ask for still arrive
//   - 5 a day from one person, their agents' included (the team can change it), 400 characters each
//   - never another teammate's words passed on
import { v } from 'convex/values';
import type { Doc } from './_generated/dataModel';
import { type MutationCtx, mutation, type QueryCtx, query } from './_generated/server';
import { SKEW_MS, callerByPass, getSetting, inboxCount, isAdmin, log, person, projectText, refuse, requireLaptop, setSetting, sha256, thisBoard, touchKey, verifySig } from './lib';
import { deliver } from './messages';
import { projectAddress, projectLine } from './projects.js';
import { DEFAULT_RULES, type Rules } from './rules';
import { stateOf } from './tasks';

type Person = Doc<'people'>;
const DAY = 86_400_000;
export const HEADS_UP_CHARS = 400;
// A busy person sends a note or two a day, of every kind. Five leaves room for a big day, and stops a confused agent early.
export const HEADS_UPS_A_DAY = 5;
const RECENT_MS = 7 * DAY;
const QUOTE_WORDS = 6; // this many words in a row, the same as in someone else's note, is passing it on

const prefs = (ctx: QueryCtx, pid: string) => ctx.db.query('speakUp').withIndex('by_pid', q => q.eq('pid', pid)).unique();
const sentToday = (ctx: QueryCtx, pid: string, now: number) =>
  ctx.db.query('headsUps').withIndex('by_from', q => q.eq('from', pid).gt('at', now - DAY)).take(1000);
const perDay = async (ctx: QueryCtx) => (await getSetting<Rules>(ctx, 'rules', DEFAULT_RULES)).limits?.heads_ups_per_day ?? HEADS_UPS_A_DAY;

const isListed = async (ctx: QueryCtx, project: string) => !!(await ctx.db.query('speakUpProjects').withIndex('by_project', q => q.eq('project', project)).unique());

/** Switched off by its person. An agent of theirs follows them. A guest's agents never speak up first. */
async function isOff(ctx: QueryCtx, me: Person) {
  if (me.role === 'guest') return true;
  if ((await prefs(ctx, me.pid))?.off) return true;
  return !!me.agentOf && !!(await prefs(ctx, me.agentOf))?.off;
}

/** Whose count a heads-up is on: its person's, whichever of their laptops or agents sends it. */
const counted = (me: Person) => me.agentOf ?? me.pid;

/** How many can still go now, and when the next one can if none. */
async function room(ctx: QueryCtx, pid: string, now: number) {
  const max = await perDay(ctx);
  const sent = await sentToday(ctx, pid, now);
  const left = Math.max(0, max - sent.length);
  // Oldest first: the next can go once enough of them are a day old.
  return { max, sent: sent.length, left, next_at: left || !max ? null : sent[sent.length - max].at + DAY };
}

const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}._/-]*/gu)?.map(w => w.replace(/[._/-]+$/, '')) ?? [];
const runsOf = (s: string) => {
  const w = words(s);
  return w.slice(0, Math.max(0, w.length - QUOTE_WORDS + 1)).map((_, i) => w.slice(i, i + QUOTE_WORDS).join(' '));
};

/** Whether `text` repeats what someone other than `to` wrote to this person in the last week. */
async function passesOn(ctx: QueryCtx, me: Person, to: Person, text: string, now: number) {
  const mine = new Set(runsOf(text));
  if (!mine.size) return false;
  for (const kind of ['note', 'question', 'task', 'result'] as const) {
    const got = await ctx.db
      .query('messages')
      .withIndex('by_to_kind', q => q.eq('to', me.pid).eq('kind', kind).gt('sentAt', now - RECENT_MS))
      .order('desc')
      .take(100);
    for (const m of got) if (m.from !== to.pid && m.from !== me.pid && !m.system && runsOf(m.text).some(r => mine.has(r))) return true;
  }
  return false;
}

/** messages.send's part for a heads-up: refuses it with the reason, or counts it. A refused one counts nothing. */
export async function takeHeadsUp(ctx: MutationCtx, me: Person, to: Person, m: { mid: string; kind: string; text: string; replyTo?: string }, project: string) {
  const now = Date.now();
  if (m.kind !== 'note' || m.replyTo) throw refuse('bad-request', 'A heads-up is a note, and answers nothing');
  if (!(await isListed(ctx, project)))
    throw refuse('heads-up-project', 'Not sent: that project isn’t on your team’s list, and a heads-up is only about one that is. The owner adds it, from inside it: telepathy speak-up projects add');
  if (to.pid === me.pid || to.agentOf || to.role === 'guest') throw refuse('rules', 'A heads-up goes to a teammate: not to yourself, an agent or a guest');
  if (await isOff(ctx, me)) throw refuse('heads-up-off', 'Not sent: speaking up first is switched off for you');
  const mutes = (await prefs(ctx, to.pid))?.mutes ?? [];
  if (mutes.includes('*') || mutes.includes(me.pid) || (me.agentOf && mutes.includes(me.agentOf)))
    throw refuse('heads-up-muted', `Not sent: ${to.name} has heads-ups from your agent muted. A note you ask for still goes`);
  if (m.text.length > HEADS_UP_CHARS) throw refuse('heads-up-long', `Not sent: a heads-up is short, up to ${HEADS_UP_CHARS} characters`);
  const { max, left, next_at } = await room(ctx, counted(me), now);
  if (!max) throw refuse('heads-up-limit', 'Not sent: your team has speaking up first switched off');
  if (!left) throw refuse('heads-up-limit', `Not sent: that’s ${max} heads-up${max === 1 ? '' : 's'} in a day, the team’s limit for one person`, { next_at: next_at! });
  if (await passesOn(ctx, me, to, m.text, now))
    throw refuse('heads-up-quote', 'Not sent: it repeats what another teammate wrote. Say only what you’re changing, in your own words');
  await ctx.db.insert('headsUps', { from: counted(me), to: to.pid, mid: m.mid, at: now });
}

/**
 * What this person's laptop needs to see who a change touches: everyone's areas, and this person's own recent messages
 * with each teammate (never anyone else's, the owner's included). It matches them there and tells the agent no words.
 * `since`: only messages after it (it keeps the rest). A guest hears nothing of the team's projects or who looks after what.
 */
export const look = query({
  args: { pass: v.string(), since: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const c = await callerByPass(ctx, a.pass);
    if ('error' in c) return { status: c.error };
    const me = c.person;
    const now = Date.now();
    const since = Math.max(a.since ?? 0, now - RECENT_MS);
    const mine = await prefs(ctx, me.pid);
    const guest = me.role === 'guest';
    const areas = [];
    const muted_by = []; // whose agents' heads-ups to skip without asking: the board would refuse them
    for (const p of guest ? [] : await ctx.db.query('speakUp').take(1000)) {
      if (p.mutes.some(x => x === '*' || x === me.pid || x === me.agentOf)) muted_by.push(p.pid);
      if (!p.areas.length) continue;
      const who = await person(ctx, p.pid);
      if (who && !who.removed && who.approved) areas.push({ person: p.pid, areas: p.areas });
    }
    const projects = guest ? [] : (await ctx.db.query('speakUpProjects').take(PROJECTS)).map(p => p.project);
    const recent = [];
    // With no project listed nothing is ever matched, so nobody's words are read.
    if (projects.length) for (const kind of ['note', 'question', 'result'] as const) {
      const got = await ctx.db
        .query('messages')
        .withIndex('by_to_kind', q => q.eq('to', me.pid).eq('kind', kind).gt('sentAt', since))
        .order('desc')
        .take(50);
      const sent = await ctx.db
        .query('messages')
        .withIndex('by_from_kind', q => q.eq('from', me.pid).eq('kind', kind).gt('sentAt', Math.max(since, now - DAY)))
        .order('desc')
        .take(50);
      for (const m of [...got, ...sent])
        if (!m.system && m.from !== m.to) recent.push({ id: m.mid, from: m.from, to: m.to, kind: m.kind, text: m.text.slice(0, 4000), sent_at: m.sentAt });
    }
    // Tasks this person gave a teammate: where each stands changes, so they come whole every time.
    const gave = guest ? [] : await ctx.db
      .query('messages')
      .withIndex('by_from_kind', q => q.eq('from', me.pid).eq('kind', 'task').gt('sentAt', now - RECENT_MS))
      .order('desc')
      .take(50);
    const tasks = gave.filter(m => m.to !== me.pid).map(m => ({ id: m.mid, to: m.to, text: m.text.slice(0, 4000), state: stateOf(m), sent_at: m.sentAt }));
    return { status: 'ok' as const, now, guest, on: !(await isOff(ctx, me)), mine_off: mine?.off === true, ...(await room(ctx, counted(me), now)), mutes: mine?.mutes ?? [], muted_by, projects, areas, recent, tasks };
  },
});

async function save(ctx: MutationCtx, pid: string, change: { off?: boolean; mutes?: string[]; areas?: string[] }) {
  const row = await prefs(ctx, pid);
  if (row) await ctx.db.patch('speakUp', row._id, change);
  else await ctx.db.insert('speakUp', { pid, mutes: [], areas: [], ...change });
}

/** This person's agents speak up first, or don't: every laptop of theirs, from the next one on. */
export const set = mutation({
  args: { pass: v.string(), on: v.boolean() },
  handler: async (ctx, a) => {
    const { person: me } = await requireLaptop(ctx, a.pass);
    await save(ctx, me.pid, { off: a.on ? undefined : true });
    await log(ctx, me.pid, a.on ? 'speakup.on' : 'speakup.off', {});
    return { ok: true, on: !(await isOff(ctx, me)) };
  },
});

/** Heads-ups from this teammate's agent ("*": everyone's) no longer reach me, or do again. */
export const mute = mutation({
  args: { pass: v.string(), who: v.string(), muted: v.boolean() },
  handler: async (ctx, a) => {
    const { person: me } = await requireLaptop(ctx, a.pass);
    const was = (await prefs(ctx, me.pid))?.mutes ?? [];
    if (a.muted && a.who !== '*') {
      const p = await person(ctx, a.who);
      if (!p || p.removed || !p.approved || p.pid === me.pid) throw refuse('bad-request', 'Name a teammate, or everyone');
    }
    const mutes = a.muted ? [...new Set([...was, a.who])].slice(-500) : a.who === '*' ? [] : was.filter(x => x !== a.who);
    await save(ctx, me.pid, { mutes });
    return { ok: true, mutes };
  },
});

const PROJECTS = 200;
const LAST_YES = 'speak_up_projects_at'; // when the owner agreed to the last change of the list, by their Mac's clock

/**
 * Puts a project on the team's list, or takes it off: the owner, with their Touch ID. It decides what agents may tell the
 * team about, so no agent decides it. `sig` signs this board, the project and which of the two, at the moment they agreed
 * (`at`), and is good for a minute. One from before the last change is refused, so none can be used again.
 */
export const setProject = mutation({
  args: { pass: v.string(), project: v.string(), listed: v.boolean(), at: v.optional(v.number()), sig: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const { person: me } = await requireLaptop(ctx, a.pass);
    if (me.role !== 'owner' || me.agentOf) throw refuse('forbidden', 'Nothing changed. Only the team’s owner keeps the list of projects.');
    const project = projectAddress(a.project);
    if (!project) throw refuse('bad-request', 'A project is where it lives, in full: github.com/acme/web');
    const noTouch = () => refuse('touch-id', 'Nothing changed. Changing the list of projects takes the owner’s Touch ID.');
    if (!a.sig || !a.at) throw noTouch();
    const had = await ctx.db.query('speakUpProjects').withIndex('by_project', q => q.eq('project', project)).unique();
    if (a.listed === !!had) return { ok: true, project, listed: a.listed, changed: false };
    const now = Date.now();
    if (Math.abs(now - a.at) > SKEW_MS) throw refuse('stale', 'Nothing changed. That was asked more than a minute ago, or this laptop’s clock is off.');
    const touch = await touchKey(ctx);
    if (!touch || !(await verifySig('p256', touch.publicKey, projectText(thisBoard(), a.listed, project, a.at), a.sig))) throw noTouch();
    if (a.at <= (await getSetting<number>(ctx, LAST_YES, 0))) throw refuse('changed', 'Nothing changed. The list changed while you were asking. Say it again if you still want this.');
    if (a.listed && (await ctx.db.query('speakUpProjects').take(PROJECTS)).length === PROJECTS) throw refuse('bad-request', `Up to ${PROJECTS} projects`);
    if (had) await ctx.db.delete('speakUpProjects', had._id);
    else await ctx.db.insert('speakUpProjects', { project, by: me.pid, at: now });
    await setSetting(ctx, LAST_YES, a.at);
    await log(ctx, me.pid, a.listed ? 'project.listed' : 'project.unlisted', { project });
    await tellOwner(ctx, me.pid, projectLine(project, a.listed), now);
    return { ok: true, project, listed: a.listed, changed: true };
  },
});

/** The board's own line about a change to the list, on every laptop of the owner's and on their board. Nobody else gets
 * it: a project listed by mistake would be told to the whole team by the very line about it. */
async function tellOwner(ctx: MutationCtx, pid: string, text: string, now: number) {
  const { n } = await inboxCount(ctx, pid);
  const mid = 'm_' + (await sha256(`TP-PROJECTS-1\n${pid}\n${n}\n${now}`)).slice(0, 24);
  await deliver(ctx, { mid, from: pid, fromDevice: '', to: pid, kind: 'note', text, sentAt: now, sig: '', system: 'projects' });
}

const AREA = /^[A-Za-z0-9._@/-]{1,80}$/;

/** Someone's areas: folders or files they look after. Your own, or anyone's for the owner and admins. The whole list at once. */
export const setAreas = mutation({
  args: { pass: v.string(), person: v.string(), areas: v.array(v.string()) },
  handler: async (ctx, a) => {
    const { person: me } = await requireLaptop(ctx, a.pass);
    const p = await person(ctx, a.person);
    if (!p || p.removed || !p.approved || p.agentOf || p.role === 'guest') throw refuse('bad-request', 'Areas belong to people on the team');
    if (p.pid !== me.pid && !isAdmin(me)) throw refuse('forbidden', 'You set your own areas. The owner or an admin sets someone else’s');
    const areas = [...new Set(a.areas.map(x => x.replace(/^\.?\/+|\/+$/g, '')))];
    if (areas.length > 20) throw refuse('bad-request', 'Up to 20 areas each');
    for (const x of areas) {
      if (!AREA.test(x) || x.split('/').length < 2 || x.split('/').some(s => !s || s === '.' || s === '..'))
        throw refuse('bad-request', 'An area starts with its project’s full name: acme/web, or acme/web/src/checkout for a folder or file in it. Letters, numbers, dots, dashes and slashes, no spaces');
    }
    await save(ctx, p.pid, { areas });
    await log(ctx, me.pid, 'areas.changed', { person: p.pid, count: areas.length });
    return { ok: true, person: p.pid, areas };
  },
});
