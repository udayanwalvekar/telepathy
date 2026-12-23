// For Telepathy's own tests: wipes the board and makes a fresh owner invite. Only an admin key can call it,
// and only on a deployment where TELEPATHY_ALLOW_RESET is set to 1. A team's real project never sets it.
import { v } from 'convex/values';
import { internalMutation, internalQuery } from './_generated/server';
import { mayRun } from './consent';
import { INVITE_MS, refuse } from './lib';

const TABLES = ['people', 'devices', 'sessions', 'invites', 'messages', 'threads', 'boardLinks', 'nonces', 'settings', 'log', 'limits', 'inboxes', 'codeRed', 'codeRedTouch', 'codeRedOff', 'codeRedKeys', 'codeRedHeard', 'traceLinks', 'traceRuns', 'runs', 'consents', 'speakUp', 'speakUpProjects', 'headsUps', 'talks', 'agentLogins'] as const;

export const reset = internalMutation({
  args: { ownerInviteHash: v.string() },
  handler: async (ctx, { ownerInviteHash }) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Reset is switched off on this deployment');
    for (const t of TABLES) for (const row of await ctx.db.query(t).take(10_000)) await ctx.db.delete(t, row._id);
    await ctx.db.insert('invites', { hash: ownerInviteHash, kind: 'person', role: 'owner', expiresAt: Date.now() + INVITE_MS });
    return { ok: true };
  },
});

/** Tests change a stored message (its words, or who it says sent it) to prove the receiving laptop catches it. */
export const tamper = internalMutation({
  args: { mid: v.string(), text: v.optional(v.string()), from: v.optional(v.string()) },
  handler: async (ctx, { mid, text, from }) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const m = await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', mid)).unique();
    if (m) await ctx.db.patch('messages', m._id, { ...(text !== undefined ? { text } : {}), ...(from !== undefined ? { from } : {}) });
  },
});

/** Tests play a project that sends a laptop old messages again: its place goes back. */
export const rewind = internalMutation({
  args: { did: v.string(), cursor: v.number() },
  handler: async (ctx, { did, cursor }) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const d = await ctx.db.query('devices').withIndex('by_did', q => q.eq('did', did)).unique();
    if (d) await ctx.db.patch('devices', d._id, { cursor });
  },
});

/** Tests play a scheduled delete that runs late: a laptop's passes are past their time but still there. */
export const overdue = internalMutation({
  args: { did: v.string() },
  handler: async (ctx, { did }) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    for (const s of await ctx.db.query('sessions').withIndex('by_did', q => q.eq('did', did)).take(100))
      await ctx.db.patch('sessions', s._id, { expiresAt: Date.now() - 1000 });
  },
});

/** Tests ask what a run would be told when it starts: null when it may (consent.mayRun). */
export const mayRunNow = internalQuery({
  args: { from: v.string(), to: v.string() },
  handler: async (ctx, a) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    return mayRun(ctx, a);
  },
});

/** Tests look at a few rows: a counter, a conversation's row, how many log rows and invites there are. */
export const peek = internalQuery({
  args: { limitKey: v.optional(v.string()), thread: v.optional(v.string()) },
  handler: async (ctx, a) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    return {
      limit: a.limitKey ? await ctx.db.query('limits').withIndex('by_key', q => q.eq('key', a.limitKey!)).unique() : null,
      thread: a.thread ? await ctx.db.query('threads').withIndex('by_key', q => q.eq('key', a.thread!)).unique() : null,
      log: (await ctx.db.query('log').take(10_000)).length,
      invites: (await ctx.db.query('invites').take(10_000)).length,
      traceLinks: (await ctx.db.query('traceLinks').take(10_000)).length,
      traceRuns: (await ctx.db.query('traceRuns').take(1000)).length,
    };
  },
});

/** Tests let a day pass for someone's heads-ups: each was given `ms` earlier than it was. */
export const ageHeadsUps = internalMutation({
  args: { pid: v.string(), ms: v.number() },
  handler: async (ctx, { pid, ms }) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    for (const h of await ctx.db.query('headsUps').withIndex('by_from', q => q.eq('from', pid)).take(100)) await ctx.db.patch('headsUps', h._id, { at: h.at - ms });
  },
});

/** Tests age a board link, an invite (by its hash) or a waiting browser to prove an old one is refused. */
export const age = internalMutation({
  args: { link: v.optional(v.string()), invite: v.optional(v.string()), did: v.optional(v.string()), ms: v.number() },
  handler: async (ctx, a) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    if (a.invite) {
      const i = await ctx.db.query('invites').withIndex('by_hash', q => q.eq('hash', a.invite!)).unique();
      if (i) await ctx.db.patch('invites', i._id, { expiresAt: i.expiresAt - a.ms });
    }
    if (a.link) {
      const l = await ctx.db.query('boardLinks').withIndex('by_hash', q => q.eq('hash', a.link!)).unique();
      if (l) await ctx.db.patch('boardLinks', l._id, { expiresAt: l.expiresAt - a.ms });
    }
    if (a.did) {
      const d = await ctx.db.query('devices').withIndex('by_did', q => q.eq('did', a.did!)).unique();
      if (d?.until) await ctx.db.patch('devices', d._id, { until: d.until - a.ms });
    }
    return {};
  },
});

/** What a laptop said about its login, `ms` longer ago. */
export const ageLogin = internalMutation({
  args: { did: v.string(), ms: v.number() },
  handler: async (ctx, { did, ms }) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const w = await ctx.db.query('agentLogins').withIndex('by_did', q => q.eq('did', did)).unique();
    if (w) await ctx.db.patch('agentLogins', w._id, { at: w.at - ms });
  },
});

/** The demo board (scripts/board-demo.js) moves a message back in time, so screenshots show real days. Its proof
 * no longer matches; that's fine on a test board, and the board's own checks never read it. */
export const backdate = internalMutation({
  args: { mid: v.string(), ms: v.number(), delivered: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const m = await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', a.mid)).unique();
    if (!m) return;
    const sentAt = m.sentAt - a.ms;
    await ctx.db.patch('messages', m._id, {
      sentAt,
      ...(a.delivered ? { deliveredAt: sentAt + 40_000 } : m.deliveredAt ? { deliveredAt: m.deliveredAt - a.ms } : {}),
    });
    if (m.replyTo) {
      const p = await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', m.replyTo!)).unique();
      if (p?.answeredBy === m.mid) await ctx.db.patch('messages', p._id, { answeredAt: sentAt });
    }
    const t = m.thread ? await ctx.db.query('threads').withIndex('by_key', q => q.eq('key', m.thread!)).unique() : null;
    if (t && t.lastMid === m.mid) await ctx.db.patch('threads', t._id, { lastAt: sentAt });
  },
});

/** The demo board names its team. */
export const nameTeam = internalMutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const row = await ctx.db.query('settings').withIndex('by_key', q => q.eq('key', 'team_name')).unique();
    if (row) await ctx.db.patch('settings', row._id, { value: JSON.stringify(name) });
    else await ctx.db.insert('settings', { key: 'team_name', value: JSON.stringify(name) });
  },
});

/** Tests knock on the doors until they're turned away, then open them again for the next test. */
export const clearLimits = internalMutation({
  args: {},
  handler: async ctx => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    for (const row of await ctx.db.query('limits').take(10_000)) await ctx.db.delete('limits', row._id);
  },
});

/** Tests play a busy hour: one counter stands at `count`. */
export const setLimit = internalMutation({
  args: { key: v.string(), count: v.number() },
  handler: async (ctx, { key, count }) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const row = await ctx.db.query('limits').withIndex('by_key', q => q.eq('key', key)).unique();
    if (row) await ctx.db.patch('limits', row._id, { count });
  },
});

/** Tests play a laptop or browser that joined before 0.1.2 and still waits for its code to be approved (since 0.1.2 an
 * invite or a board link lets it in at once). `newPerson` also plays their person not let in yet. */
export const pend = internalMutation({
  args: { did: v.string(), newPerson: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const d = await ctx.db.query('devices').withIndex('by_did', q => q.eq('did', a.did)).unique();
    if (!d) return {};
    await ctx.db.patch('devices', d._id, {
      status: 'pending',
      approvedBy: undefined,
      ...(d.kind === 'browser' ? { until: Date.now() + 15 * 60_000 } : {}),
    });
    for (const s of await ctx.db.query('sessions').withIndex('by_did', q => q.eq('did', a.did)).take(100)) await ctx.db.delete('sessions', s._id);
    if (a.newPerson) {
      const p = await ctx.db.query('people').withIndex('by_pid', q => q.eq('pid', d.pid)).unique();
      if (p) await ctx.db.patch('people', p._id, { approved: false });
    }
    return {};
  },
});

/** Tests play an invite left in the board from before 0.1.2: no `instant`, no laptop recorded, seven days. */
export const oldInvite = internalMutation({
  args: { hash: v.string(), name: v.string(), createdBy: v.string() },
  handler: async (ctx, a) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    await ctx.db.insert('invites', { hash: a.hash, kind: 'person', name: a.name, role: 'member', createdBy: a.createdBy, expiresAt: Date.now() + 7 * 86_400_000 });
    return {};
  },
});

/** Tests play a board that lies: a cut-off laptop shown as active again. */
export const revive = internalMutation({
  args: { did: v.string() },
  handler: async (ctx, a) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const d = await ctx.db.query('devices').withIndex('by_did', q => q.eq('did', a.did)).unique();
    if (d) await ctx.db.patch('devices', d._id, { status: 'active' });
    return {};
  },
});

/** Tests make a laptop look older (when it joined), for the first-day rule on cutting off. */
export const ageDevice = internalMutation({
  args: { did: v.string(), ms: v.number() },
  handler: async (ctx, a) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const d = await ctx.db.query('devices').withIndex('by_did', q => q.eq('did', a.did)).unique();
    if (d) await ctx.db.patch('devices', d._id, { joinedAt: (d.joinedAt ?? d._creationTime) - a.ms });
    return {};
  },
});

/** Tests look at everything the board keeps about invites, laptops and its log (to prove a secret never got here). */
export const dump = internalQuery({
  args: {},
  handler: async ctx => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    return {
      invites: await ctx.db.query('invites').take(10_000),
      devices: await ctx.db.query('devices').take(10_000),
      log: await ctx.db.query('log').take(10_000),
      messages: await ctx.db.query('messages').take(10_000),
      traceLinks: await ctx.db.query('traceLinks').take(10_000),
      traceRuns: await ctx.db.query('traceRuns').take(1000),
    };
  },
});

/** Tests play a message from before traces: no trace on it, and none that finds it. */
export const untrace = internalMutation({
  args: { mid: v.string() },
  handler: async (ctx, { mid }) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const m = await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', mid)).unique();
    if (m) await ctx.db.patch('messages', m._id, { trace: undefined });
    for (const l of await ctx.db.query('traceLinks').take(10_000)) if (l.mid === mid) await ctx.db.delete('traceLinks', l._id);
    return {};
  },
});

/** Tests play a board that lies: one laptop's vouch shown on another laptop too. */
export const copyVouch = internalMutation({
  args: { from: v.string(), to: v.string() },
  handler: async (ctx, a) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const f = await ctx.db.query('devices').withIndex('by_did', q => q.eq('did', a.from)).unique();
    const t = await ctx.db.query('devices').withIndex('by_did', q => q.eq('did', a.to)).unique();
    if (f?.vouch && t) await ctx.db.patch('devices', t._id, { vouch: f.vouch });
    return {};
  },
});

/** Tests play a board from before "seen" meant dealt with in Claude: a conversation's count of what one side opened. */
export const oldSeen = internalMutation({
  args: { thread: v.string(), a: v.optional(v.number()), b: v.optional(v.number()) },
  handler: async (ctx, x) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const t = await ctx.db.query('threads').withIndex('by_key', q => q.eq('key', x.thread)).unique();
    if (t) await ctx.db.patch('threads', t._id, { ...(x.a !== undefined ? { seenA: x.a } : {}), ...(x.b !== undefined ? { seenB: x.b } : {}) });
    for (const key of ['seen_backfilled', 'seen_backfill_after']) {
      const s = await ctx.db.query('settings').withIndex('by_key', q => q.eq('key', key)).unique();
      if (s) await ctx.db.delete('settings', s._id);
    }
  },
});

/** Tests age a task (when it last changed) to prove the sweep ends it: expired when nobody took it, unknown when taken. */
export const ageTask = internalMutation({
  args: { mid: v.string(), ms: v.number() },
  handler: async (ctx, a) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const m = await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', a.mid)).unique();
    if (m?.taskAt) await ctx.db.patch('messages', m._id, { taskAt: m.taskAt - a.ms });
  },
});

/** Tests make a task look like one sent before tasks had records, to prove the sweep gives it one. */
export const untask = internalMutation({
  args: { mid: v.string() },
  handler: async (ctx, a) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const m = await ctx.db.query('messages').withIndex('by_mid', q => q.eq('mid', a.mid)).unique();
    if (m) await ctx.db.patch('messages', m._id, { taskState: undefined, taskAt: undefined, taskHow: undefined, taskBy: undefined, taskChat: undefined });
    const s = await ctx.db.query('settings').withIndex('by_key', q => q.eq('key', 'tasks_recorded')).unique();
    if (s) await ctx.db.delete('settings', s._id);
  },
});

/** Tests make a run look like it started earlier, for the limits on how many start in an hour and how long one goes on. */
export const ageRun = internalMutation({
  args: { rid: v.string(), ms: v.number() },
  handler: async (ctx, a) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const r = await ctx.db.query('runs').withIndex('by_rid', q => q.eq('rid', a.rid)).unique();
    if (r) await ctx.db.patch('runs', r._id, { startedAt: r.startedAt - a.ms });
  },
});

/** Tests age a talk, to prove one nobody touched for a day is over. */
export const ageTalk = internalMutation({
  args: { tid: v.string(), ms: v.number() },
  handler: async (ctx, { tid, ms }) => {
    if (process.env.TELEPATHY_ALLOW_RESET !== '1') throw refuse('forbidden', 'Switched off on this deployment');
    const t = await ctx.db.query('talks').withIndex('by_tid', q => q.eq('tid', tid)).unique();
    if (t) await ctx.db.patch('talks', t._id, { at: t.at - ms, lastAt: t.lastAt - ms });
  },
});
