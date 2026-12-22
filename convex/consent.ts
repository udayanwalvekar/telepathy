// What each person lets the team do with them (permissions.js has the list). The owner sets the team's ticks; people
// with the team's own email ending see them as they are and say OK; anyone else goes through the list and unticks what
// they don't want to give. Nothing is on for someone new before they've answered, whatever their email. Everyone can change their own later. The board holds everyone to it: every function that
// would do one of these things to a person asks here first (allows, mayRead, mayRun, mayTask, ownerSeesRuns), whatever
// the laptop asking says.
//
// The email is the inviter's word (it's their team) and the person confirms it. It only decides which screen they
// get, never who they are.
import { v } from 'convex/values';
import type { Doc } from './_generated/dataModel';
import { mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { callerByPass, cleanText, getSetting, inboxCount, isAdmin, log, person, refuse, requireLaptop, setSetting, sha256, threadPeople } from './lib';
import { deliver } from './messages';
import { IDS, TODAY, cleanDomain, cleanEmail, isInside, isPermission, isPublicMail, noWords } from './permissions';

type Person = Doc<'people'>;
type Row = Doc<'consents'>;
type Terms = { version: number; off: string[]; at?: number; by?: string };

const NO_TERMS: Terms = { version: 0, off: [] };
const teamTerms = (ctx: QueryCtx) => getSetting<Terms>(ctx, 'terms', NO_TERMS);
/** The team's email endings, or null while its owner hasn't said (a team from before people were asked). */
const domainsSet = (ctx: QueryCtx) => getSetting<string[] | null>(ctx, 'domains', null);
const teamDomains = async (ctx: QueryCtx) => (await domainsSet(ctx)) ?? [];
const rowOf = (ctx: QueryCtx, pid: string) => ctx.db.query('consents').withIndex('by_pid', q => q.eq('pid', pid)).unique();
const ownerOf = async (ctx: QueryCtx) =>
  (await ctx.db.query('people').take(1000)).find(p => p.role === 'owner' && !p.agentOf && !p.removed) ?? null;

/**
 * Whether a permission is on for someone. The team not asking for it, or their own no, always wins. Otherwise:
 *   joined before anyone was asked   what applied then (TODAY), until they answer, whatever their email
 *   joined, hasn't answered yet      nothing. Their email is only the inviter's word, so it turns nothing on by itself
 *   went through the list            only what they ticked
 *   said OK to the team's ticks      what they said OK to. What the owner adds later is asked first
 */
function on(id: string, who: { person: Person; row: Row | null }, terms: Terms): boolean {
  if (terms.off.includes(id)) return false;
  const said = who.row?.choices[id];
  if (said !== undefined) return said;
  if (who.person.role === 'owner') return true;
  const state = who.row?.state ?? 'before';
  if (state === 'before') return TODAY.includes(id);
  if (state === 'waiting') return false;
  return !who.row!.own && who.row!.asked.includes(id);
}

/** Whose choices count for this person: an agent's are its person's. */
async function whose(ctx: QueryCtx, pid: string) {
  let p = await person(ctx, pid);
  if (p?.agentOf) p = await person(ctx, p.agentOf);
  return p ? { person: p, row: await rowOf(ctx, p.pid) } : null;
}
const insideTeam = async (ctx: QueryCtx, who: { person: Person; row: Row | null }) =>
  who.person.role === 'owner' || (who.row?.emailOk !== false && isInside(who.row?.email, await teamDomains(ctx)));

/** Whether this person lets the team do this. The one check everything else is made of. */
export async function allows(ctx: QueryCtx, pid: string, id: string): Promise<boolean> {
  const who = await whose(ctx, pid);
  if (!who || !isPermission(id)) return false;
  return on(id, who, await teamTerms(ctx));
}

/** Why something is off for this person, or null when it's on: the team doesn't ask for it, they said no, or they haven't
 * been asked yet. */
export async function whyOff(ctx: QueryCtx, pid: string, id: string): Promise<'team-off' | 'not-agreed' | 'not-asked' | null> {
  const who = await whose(ctx, pid);
  if (!who) return 'not-agreed';
  const terms = await teamTerms(ctx);
  if (on(id, who, terms)) return null;
  if (terms.off.includes(id)) return 'team-off';
  return who.row?.choices[id] === false ? 'not-agreed' : 'not-asked';
}

/** Whether `me` may read a conversation: the two people in it always; the team's owner when both of them let the owner
 * read theirs (one with the owner's own agent counts as the owner's). */
export const mayRead = (ctx: QueryCtx, me: { pid: string; role: string }, key: string): Promise<boolean> => reader(ctx, me)(key);

/** mayRead for a list of conversations: each person is looked up once. */
export function reader(ctx: QueryCtx, me: { pid: string; role: string }) {
  const lets = new Map<string, Promise<{ ok: boolean; mine: boolean }>>();
  const look = (pid: string) => {
    let l = lets.get(pid);
    if (!l) {
      l = (async () => ({ ok: await allows(ctx, pid, 'owner-reads'), mine: (await person(ctx, pid))?.agentOf === me.pid }))();
      lets.set(pid, l);
    }
    return l;
  };
  return async (key: string): Promise<boolean> => {
    const two = threadPeople(key);
    if (!two) return false;
    if (two.includes(me.pid)) return true;
    if (me.role !== 'owner') return false;
    const [a, b] = await Promise.all([look(two[0]), look(two[1])]);
    return a.mine || b.mine || (a.ok && b.ok);
  };
}

/** Whether `me` may see what someone's agent did about a message: that person, whoever they're talking with, and the
 * owner when that person lets them. (Which conversations `me` may read at all is mayRead's.) */
export async function ownerSeesRuns(ctx: QueryCtx, me: { pid: string }, run: { by: string; thread: string }): Promise<boolean> {
  if (run.by === me.pid || threadPeople(run.thread)?.includes(me.pid)) return true;
  return allows(ctx, run.by, 'owner-traces');
}

/** Whether senders may hear that this person read their note. */
export const seesReceipts = (ctx: QueryCtx, pid: string) => allows(ctx, pid, 'receipts');

/** Whether two members are the same person: themselves, or an agent of theirs. */
async function samePerson(ctx: QueryCtx, a: string, b: string) {
  if (a === b) return true;
  const root = async (pid: string) => (await person(ctx, pid))?.agentOf ?? pid;
  return (await root(a)) === (await root(b));
}

/** Why `from` can't give `to` a task, or null. A task to yourself, or between you and an agent of yours, always goes. */
export async function mayTask(ctx: QueryCtx, from: { pid: string }, to: { pid: string; name: string }): Promise<string | null> {
  const why = await whyOff(ctx, to.pid, 'tasks');
  if (!why || (await samePerson(ctx, from.pid, to.pid))) return null;
  if (why === 'team-off') return 'Your team doesn’t give each other’s agents tasks. Send it as a note instead.';
  if (why === 'not-asked') return `${to.name} hasn’t said yet whether teammates may give them tasks. Send it as a note instead.`;
  return `${to.name} doesn’t take tasks from teammates. Send it as a note instead.`;
}

/**
 * Whether a task may run by itself on its person's laptop: null when it may, else why not. Asked when a run starts and
 * each time its lease is renewed, so someone who changes their mind stops it. It never says whether Code Red is on.
 */
export async function mayRun(ctx: QueryCtx, task: { from: string; to: string }): Promise<{ why: 'not-agreed' | 'not-asked' | 'team-off'; message: string } | null> {
  const why = (await whyOff(ctx, task.to, 'code-red')) ?? ((await samePerson(ctx, task.from, task.to)) ? null : await whyOff(ctx, task.to, 'tasks'));
  if (!why) return null;
  const name = (await person(ctx, task.to))?.name ?? 'Nobody here';
  if (why === 'team-off') return { why, message: 'The team doesn’t let tasks run by themselves' };
  if (why === 'not-agreed') return { why, message: `${name} doesn’t let tasks run by themselves` };
  return { why, message: `${name} hasn’t said yet whether tasks may run by themselves` };
}

// ---------- Someone's own choices ----------

/** What this person still has to be asked: the team's terms to say OK to, the whole list, or only what's new. */
function needed(who: { person: Person; row: Row | null }, terms: Terms, inside: boolean, domains: string[] | null) {
  const row = who.row;
  if (who.person.agentOf) return { needed: null, news: [] as string[] };
  // The owner says once which email ending is the team's: that's who gets the team's ticks with one OK.
  if (who.person.role === 'owner') return { needed: domains ? null : ('domain' as const), news: [] as string[] };
  // Someone from before anyone was asked is asked once the owner has said so: else the whole team would get the list.
  if ((!row || row.state === 'before') && !domains) return { needed: null, news: [] as string[] };
  if (!row || row.state !== 'agreed') return { needed: inside ? ('summary' as const) : ('checklist' as const), news: [] as string[] };
  const news = IDS.filter(id => !terms.off.includes(id) && !row.asked.includes(id) && row.choices[id] === undefined);
  return { needed: news.length ? ('news' as const) : null, news };
}

/** What applies to me, what the team asks for, and whether I still have to be asked. Live on every laptop. */
export const mine = query({
  args: { pass: v.string() },
  handler: async (ctx, { pass }) => {
    const c = await callerByPass(ctx, pass);
    if ('error' in c) return { status: c.error };
    const who = (await whose(ctx, c.person.pid)) ?? { person: c.person, row: null };
    const terms = await teamTerms(ctx);
    const inside = await insideTeam(ctx, who);
    const domains = await domainsSet(ctx);
    const owner = await ownerOf(ctx);
    return {
      status: 'ok' as const,
      team: await getSetting<string | null>(ctx, 'team_name', null),
      owner: owner?.name ?? 'The owner',
      is_owner: c.person.role === 'owner' && !c.person.agentOf,
      // An agent's are its person's to change.
      agent_of: c.person.agentOf ? who.person.name : null,
      email: who.row?.email ?? null,
      inside,
      state: who.row?.state ?? ('before' as const),
      terms: terms.version,
      ...needed({ person: c.person, row: who.row }, terms, inside, domains),
      items: IDS.map(id => ({ id, on: on(id, who, terms), team: !terms.off.includes(id), no: who.row?.choices[id] === false })),
    };
  },
});

const ids = v.array(v.string());

/**
 * Keeps what I said. `how`:
 *   summary     OK to the team's terms (only for the team's own people; `emailOk`: that's my email)
 *   checklist   the whole list: every permission the team asks for is in `yes` or in `no`, so nothing is assumed
 *   news        what the team added since
 *   change      any of them, later
 * `terms` is the version of the team's ticks they were shown: changed since, and they're asked to look again. The
 * owner gets a line of the board's own when what someone doesn't allow changes.
 */
export const set = mutation({
  args: {
    pass: v.string(),
    how: v.union(v.literal('summary'), v.literal('checklist'), v.literal('news'), v.literal('change')),
    terms: v.number(),
    yes: v.optional(ids),
    no: v.optional(ids),
    emailOk: v.optional(v.boolean()),
  },
  handler: async (ctx, a) => {
    const { person: me } = await requireLaptop(ctx, a.pass);
    if (me.agentOf) throw refuse('forbidden', 'An agent’s person decides what the team may do with it');
    const yes = a.yes ?? [];
    const no = a.no ?? [];
    const all = [...yes, ...no];
    if (all.some(id => !isPermission(id)) || new Set(all).size !== all.length) throw refuse('bad-request', 'Name each permission once');
    const terms = await teamTerms(ctx);
    if (a.how !== 'change' && a.terms !== terms.version)
      throw refuse('changed', 'What the team asks for changed while you were choosing. Look at it again.');
    const row = await rowOf(ctx, me.pid);
    const before = { person: me, row };
    const emailOk = a.emailOk ?? row?.emailOk;
    const inside = me.role === 'owner' || (emailOk !== false && isInside(row?.email, await teamDomains(ctx)));
    const asks = IDS.filter(id => !terms.off.includes(id));
    const now = Date.now();
    await slow(ctx, me.pid, now);

    const next = {
      pid: me.pid,
      email: row?.email,
      emailOk,
      state: 'agreed' as const,
      own: row?.own ?? false,
      choices: { ...(row?.choices ?? {}) },
      asked: row?.asked ?? [],
      terms: terms.version,
      at: row?.at ?? now,
      changedAt: now,
    };
    if (a.how === 'summary') {
      if (!inside) throw refuse('checklist', 'Go through the list: the team’s terms are only for people with the team’s own email');
      if (all.length) throw refuse('bad-request', 'Say OK, or go through the list');
      Object.assign(next, { own: false, asked: asks, at: now });
    } else if (a.how === 'checklist') {
      const left = asks.filter(id => !all.includes(id));
      if (left.length) throw refuse('bad-request', `Say yes or no to each one. Missing: ${left.join(', ')}`);
      Object.assign(next, { own: !inside, asked: asks, at: now });
    } else if (a.how === 'news') {
      if (row?.state !== 'agreed') throw refuse('checklist', 'Say what you allow first: nothing is new to someone who hasn’t been asked');
      const news = needed(before, terms, inside, []).news;
      // The team's own people may say OK to all of it at once; anyone else says yes or no to each.
      if (all.some(id => !news.includes(id))) throw refuse('bad-request', 'That isn’t new');
      if ((row.own || !inside) && news.some(id => !all.includes(id))) throw refuse('bad-request', 'Say yes or no to each new one');
      next.asked = [...new Set([...next.asked, ...news])];
    } else {
      if (!all.length) throw refuse('bad-request', 'Say which permission to change');
      // Changing one isn't an answer to the whole list: someone who hasn't been asked still will be.
      if (row?.state !== 'agreed' && me.role !== 'owner') Object.assign(next, { state: row?.state ?? 'before', asked: row?.asked ?? [] });
      next.asked = [...new Set([...next.asked, ...all])];
    }
    for (const id of yes) next.choices[id] = true;
    for (const id of no) next.choices[id] = false;
    if (row) await ctx.db.replace('consents', row._id, next);
    else await ctx.db.insert('consents', next);

    // Only what the team asks for: a no to something it doesn't is kept, and is no news to the owner.
    const saidNo = (r: { choices: Record<string, boolean> } | null) => asks.filter(id => r?.choices[id] === false);
    const was = saidNo(row);
    const is = saidNo(next);
    await log(ctx, me.pid, 'permissions.set', { how: a.how, no: is });
    if (was.join() !== is.join()) {
      const everything = asks.every(id => on(id, { person: me, row: next as Row }, terms));
      await tellOwner(ctx, me, is, was.filter(id => !is.includes(id)), everything, now);
    }
    return { ok: true, no: is };
  },
});

/** At most 30 changes an hour from one person: each may write the owner a line. */
async function slow(ctx: MutationCtx, pid: string, now: number) {
  const start = Math.floor(now / 3600_000) * 3600_000;
  const key = `permissions:${pid}`;
  const row = await ctx.db.query('limits').withIndex('by_key', q => q.eq('key', key)).unique();
  const count = row && row.start === start ? row.count : 0;
  if (count >= 30) throw refuse('limit', 'That’s a lot of changes in an hour. Try again later.');
  if (row) await ctx.db.patch('limits', row._id, { start, count: count + 1 });
  else await ctx.db.insert('limits', { key, start, count: 1 });
}

/** The board's own line to the owner, in fixed words: what someone doesn't allow, or, with no "no" left, what they allow
 * now (`lifted`; someone who hasn't gone through the list yet still has the rest off). */
async function tellOwner(ctx: MutationCtx, me: Person, no: string[], lifted: string[], everything: boolean, now: number) {
  const owner = await ownerOf(ctx);
  if (!owner || owner.pid === me.pid) return;
  const { n } = await inboxCount(ctx, owner.pid);
  const name = cleanText(me.name);
  await deliver(ctx, {
    mid: 'm_' + (await sha256(`TP-PERMISSIONS-1\n${me.pid}\n${n}\n${now}`)).slice(0, 24),
    from: me.pid,
    fromDevice: '',
    to: owner.pid,
    kind: 'note',
    text: no.length ? `${name} doesn’t allow: ${noWords(no).join(', ')}` : everything ? `${name} now allows everything the team asks for` : `${name} now allows: ${noWords(lifted).join(', ')}`,
    sentAt: now,
    sig: '',
    system: 'permissions',
  });
}

// ---------- The owner's side ----------

/** Per person: their email, whether they've been asked, and what they don't allow. The owner's alone. */
export const everyone = query({
  args: { pass: v.string() },
  handler: async (ctx, { pass }) => {
    const c = await callerByPass(ctx, pass);
    if ('error' in c) return { status: c.error };
    if (c.person.role !== 'owner' || c.person.agentOf) return { status: 'forbidden' as const };
    const terms = await teamTerms(ctx);
    const domains = await domainsSet(ctx);
    const rows = new Map((await ctx.db.query('consents').take(1000)).map(r => [r.pid, r]));
    const people = (await ctx.db.query('people').take(1000)).filter(p => p.approved && !p.removed && !p.agentOf);
    return {
      status: 'ok' as const,
      domains,
      asks: IDS.filter(id => !terms.off.includes(id)),
      off: IDS.filter(id => terms.off.includes(id)),
      people: people.map(p => {
        const row = rows.get(p.pid) ?? null;
        const inside = p.role === 'owner' || (row?.emailOk !== false && isInside(row?.email, domains ?? []));
        const list = IDS.filter(id => !terms.off.includes(id));
        return {
          id: p.pid,
          name: p.name,
          email: row?.email ?? null,
          email_ok: row?.emailOk ?? null,
          inside,
          answered: p.role === 'owner' || row?.state === 'agreed',
          // What they said no to, and what's off only because they haven't been asked yet.
          no: list.filter(id => row?.choices[id] === false),
          not_yet: list.filter(id => row?.choices[id] !== false && !on(id, { person: p, row }, terms)),
          changed_at: row?.changedAt ?? null,
        };
      }),
    };
  },
});

/** The team's ticks and its email endings: the owner's alone. Turning one off turns it off for everyone; turning one on
 * asks everyone who hasn't been asked about it, and it's off for them until they say yes. */
export const setTeam = mutation({
  args: { pass: v.string(), on: v.optional(ids), off: v.optional(ids), domains: v.optional(v.array(v.string())) },
  handler: async (ctx, a) => {
    const { person: me } = await requireLaptop(ctx, a.pass);
    if (me.role !== 'owner' || me.agentOf) throw refuse('forbidden', 'Only the team’s owner decides what the team asks people for');
    const all = [...(a.on ?? []), ...(a.off ?? [])];
    if (all.some(id => !isPermission(id)) || new Set(all).size !== all.length) throw refuse('bad-request', 'Name each permission once');
    const terms = await teamTerms(ctx);
    const off = IDS.filter(id => (a.off ?? []).includes(id) || (terms.off.includes(id) && !(a.on ?? []).includes(id)));
    if (off.join() !== terms.off.join())
      await setSetting(ctx, 'terms', { version: terms.version + 1, off, at: Date.now(), by: me.pid } satisfies Terms);
    if (a.domains) {
      const domains: string[] = [];
      for (const d of a.domains) {
        const clean = cleanDomain(d);
        if (!clean) throw refuse('bad-request', `"${cleanText(d, 60)}" isn’t an email ending, like acme.com`);
        if (isPublicMail(clean)) throw refuse('public-mail', `Anyone can have an address at ${clean}, so it can’t be the team’s own`);
        if (!domains.includes(clean)) domains.push(clean);
      }
      if (domains.length > 20) throw refuse('bad-request', 'Up to 20 email endings');
      await setSetting(ctx, 'domains', domains);
    }
    await log(ctx, me.pid, 'permissions.team', { off, ...(a.domains ? { domains: a.domains.length } : {}) });
    return { ok: true, off, domains: await teamDomains(ctx) };
  },
});

/** Someone's email, from the owner or an admin (the same people whose invites carry one). Once they've answered it
 * changes no choice of theirs, and an address they haven't seen is never one they confirmed. */
export const setEmail = mutation({
  args: { pass: v.string(), id: v.string(), email: v.string() },
  handler: async (ctx, a) => {
    const { person: me } = await requireLaptop(ctx, a.pass);
    if (!isAdmin(me)) throw refuse('forbidden', 'Only the owner or an admin can set someone’s email');
    const p = await person(ctx, a.id);
    if (!p || p.removed || p.agentOf) throw refuse('no-person', 'Nobody on the team with that id');
    const email = cleanEmail(a.email);
    if (!email) throw refuse('bad-request', 'That doesn’t look like an email address');
    const row = await rowOf(ctx, p.pid);
    if (row) await ctx.db.patch('consents', row._id, { email, ...(row.email !== email ? { emailOk: undefined } : {}) });
    else await ctx.db.insert('consents', newConsent(p.pid, email, 'before'));
    await log(ctx, me.pid, 'permissions.email', { id: p.pid });
    return { ok: true, email, inside: isInside(email, await teamDomains(ctx)) };
  },
});

/** The record someone starts with when they join (auth.joinTx). */
export const newConsent = (pid: string, email: string | undefined, state: 'before' | 'waiting') => ({
  pid,
  email,
  state,
  own: false,
  choices: {} as Record<string, boolean>,
  asked: [] as string[],
  terms: 0,
  at: Date.now(),
});
