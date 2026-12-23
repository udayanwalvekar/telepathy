import { defineSchema, defineTable } from 'convex/server';
import { v } from 'convex/values';

/** A task's states. Plain words for each: plugin/hooks/tasks.js taskWords. */
export const taskState = v.union(
  v.literal('waiting'),
  v.literal('running'),
  v.literal('done'),
  v.literal('blocked'),
  v.literal('failed'),
  v.literal('cancelled'),
  v.literal('unknown'),
  v.literal('expired'),
);

/** Where a run is: a task one laptop does by itself while Code Red is on (convex/runs.ts). */
export const runState = v.union(
  v.literal('running'),
  v.literal('stopping'), // told to stop; the laptop hasn't said yet that nothing of it is left
  v.literal('done'),
  v.literal('blocked'),
  v.literal('failed'),
  v.literal('stopped'),
  v.literal('unknown'), // nobody knows how it ended, or whether all of it ended
);
/** Why a run stopped, in fixed words. */
export const runWhy = v.union(
  v.literal('code-red-off'),
  v.literal('cancelled'),
  v.literal('person'),
  v.literal('lease'),
  v.literal('time'),
  v.literal('helper-stopped'),
  v.literal('not-agreed'),
  v.literal('team-off'),
  v.literal('run-lost'),
  v.literal('other'),
);

// One Convex project = one team's board. Ids are Telepathy's own (p_, d_, m_), because each message's proof
// covers them and laptops pin keys by them.
export default defineSchema({
  people: defineTable({
    pid: v.string(),
    name: v.string(),
    role: v.union(v.literal('owner'), v.literal('admin'), v.literal('member'), v.literal('guest')),
    group: v.optional(v.string()),
    // An agent member belongs to a person, who answers for it.
    agentOf: v.optional(v.string()),
    removed: v.optional(v.boolean()),
    // Set once their first laptop is approved. Until then they aren't listed and can't be messaged.
    approved: v.optional(v.boolean()),
    // Who may give them tasks, on top of the team's rules: "*" (anyone the rules allow), people's ids and "group:<name>".
    // Unset: anyone the rules allow. Tasks to yourself always go.
    tasksFrom: v.optional(v.array(v.string())),
  })
    .index('by_pid', ['pid'])
    .index('by_agentOf', ['agentOf']),

  devices: defineTable({
    did: v.string(),
    pid: v.string(),
    publicKey: v.string(),
    label: v.string(),
    kind: v.union(v.literal('laptop'), v.literal('browser')),
    status: v.union(v.literal('active'), v.literal('pending'), v.literal('removed')),
    approvedBy: v.optional(v.string()),
    // A laptop's key is Ed25519. A browser's is Ed25519 where the browser has it, else ECDSA P-256.
    alg: v.optional(v.union(v.literal('ed25519'), v.literal('p256'))),
    // A browser waiting for approval gives up at this time: an old code can't be approved later by mistake.
    until: v.optional(v.number()),
    // Who made the invite this laptop joined with, and what kind it was. Since 0.1.2 the invite itself lets a laptop in;
    // a laptop that joined an older board and still waits is approved by them (team.approve).
    invitedBy: v.optional(v.string()),
    inviteKind: v.optional(v.union(v.literal('person'), v.literal('laptop'), v.literal('agent'))),
    // Delivery is per laptop: the place (rseq) of the last message to its person this laptop took. Every laptop of a
    // person gets every message.
    cursor: v.optional(v.number()),
    // When it joined (since 0.1.2; older rows use their creation time): a laptop in its first day can't cut off its
    // person's older laptops.
    joinedAt: v.optional(v.number()),
    // Another laptop of a person's: the laptop whose invite it used, vouched for or not. Cutting that one off names
    // this one.
    addedBy: v.optional(v.string()),
    // Another laptop of a person, vouched for by one of theirs (lib.vouchText): which laptop, the one-time key, until
    // when, that laptop's signature, and this laptop's own signature with the one-time key. Teammates check it.
    vouch: v.optional(v.object({ by: v.string(), key: v.string(), until: v.number(), sig: v.string(), proof: v.string() })),
  })
    .index('by_did', ['did'])
    .index('by_pid', ['pid'])
    .index('by_publicKey', ['publicKey'])
    .index('by_status', ['status']),

  // A pass: made by a laptop when it signs in with its key. Only the pass's hash is kept here.
  sessions: defineTable({
    hash: v.string(),
    did: v.string(),
    pid: v.string(),
    expiresAt: v.number(),
  })
    .index('by_hash', ['hash'])
    .index('by_did', ['did'])
    .index('by_expiresAt', ['expiresAt']),

  // Only the invite code's hash is kept; the code exists only where it was made and where it was sent.
  invites: defineTable({
    hash: v.string(),
    kind: v.union(v.literal('person'), v.literal('laptop'), v.literal('agent')),
    name: v.optional(v.string()),
    role: v.optional(v.union(v.literal('owner'), v.literal('admin'), v.literal('member'), v.literal('guest'))),
    group: v.optional(v.string()),
    // The email its maker says this person has (consent.ts): it decides which screen they get, never who they are.
    email: v.optional(v.string()),
    forPid: v.optional(v.string()),
    createdBy: v.optional(v.string()),
    // The laptop that made it: an invite from a laptop that's been cut off since lets nobody in.
    madeByDevice: v.optional(v.string()),
    // A laptop invite carries its laptop's vouch for the laptop that will join with it (lib.vouchText).
    vouch: v.optional(v.object({ key: v.string(), until: v.number(), sig: v.string() })),
    // Made by a 0.1.2 laptop, which told its maker the line lets its user in at once, for a day. Without it (made
    // before 0.1.2, or by an older laptop) the laptop that uses it waits for its pairing code to be approved.
    instant: v.optional(v.boolean()),
    expiresAt: v.number(),
    usedAt: v.optional(v.number()),
    // The laptop that used it (since 0.1.2): setup says "waiting for your approval" while that laptop waits.
    usedBy: v.optional(v.string()),
  })
    .index('by_hash', ['hash'])
    .index('by_expiresAt', ['expiresAt']),

  messages: defineTable({
    mid: v.string(),
    from: v.string(),
    fromDevice: v.string(),
    to: v.string(),
    kind: v.union(v.literal('note'), v.literal('question'), v.literal('task'), v.literal('result')),
    text: v.string(),
    replyTo: v.optional(v.string()),
    sentAt: v.number(),
    sig: v.string(),
    // The trace it belongs to: the traceparent its sender signed (its id is made from it), or just the trace's id where
    // the board worked it out (a reply stays in its parent's; a laptop older than traces signs none). traceLinks finds
    // a trace's messages, so this needs no index here.
    trace: v.optional(v.string()),
    // When the first of the recipient's laptops took it (for the board's "delivered"). Each laptop keeps its own
    // place (devices.cursor), so this never decides what a laptop is sent.
    deliveredAt: v.optional(v.number()),
    // Its place among every message to `to` (1, 2, 3...): each laptop of theirs is sent what's after its cursor.
    rseq: v.optional(v.number()),
    // The laptop that answers a question for its person: one per question, so two laptops never both answer.
    claimedBy: v.optional(v.string()),
    claimedAt: v.optional(v.number()),
    // For the board: which conversation, its place in it (1, 2, 3...), and its number among the messages to `to`
    // in it, so the board reads only what's new. A question or task stays `open` until `to` replies to it.
    thread: v.optional(v.string()),
    seq: v.optional(v.number()),
    nth: v.optional(v.number()),
    open: v.optional(v.boolean()),
    answeredAt: v.optional(v.number()),
    answeredBy: v.optional(v.string()),
    // A line the board itself wrote (no one's proof): "joined" when an invite let someone in, to whoever made it;
    // "permissions" when what someone allows changed, to the team's owner.
    system: v.optional(v.union(v.literal('joined'), v.literal('permissions'), v.literal('projects'))),
    // When its person first dealt with it in Claude, and how: read it (Read on its card), replied (Reply), or handed it
    // to Claude (Ask Claude). That's the one meaning of "seen": opening the board marks nothing. The sender hears it.
    seenAt: v.optional(v.number()),
    seenHow: v.optional(v.union(v.literal('read'), v.literal('replied'), v.literal('claude'))),
    seenQuiet: v.optional(v.boolean()), // read while its person didn't allow read receipts: its sender never hears it
    // A task's record (kind 'task' only; tasks sent before records existed get one from the sweep). It waits until one of its person's chats takes it (Ask Claude, or
    // the command) or they reply, runs while one has it, and ends: done, blocked, failed, cancelled by its sender,
    // unknown (no end heard within a day of being taken) or expired (nobody took it within three days). Every change is
    // one write, here; its sender hears each one.
    taskState: v.optional(taskState),
    taskAt: v.optional(v.number()), // when it last changed
    taskBy: v.optional(v.string()), // the laptop that has it, or ended it
    taskChat: v.optional(v.string()), // which chat on that laptop has it (never shown to the sender)
    // 'laptop': its person's laptop runs it by itself (runs.ts), and taskChat is the run's id.
    taskHow: v.optional(v.union(v.literal('reply'), v.literal('claude'), v.literal('command'), v.literal('laptop'))),
    // An end nobody wrote. 'stopped': the laptop's run was stopped before it finished; 'run-lost': nobody knows how it ended.
    taskWhy: v.optional(v.union(v.literal('nobody-took-it'), v.literal('no-end-heard'), v.literal('stopped'), v.literal('run-lost'))),
    taskResult: v.optional(v.string()), // the message that ended it
    // A heads-up its sender's agent gave by itself: nobody asked for it, and its card says so (speakUp.ts).
    headsUp: v.optional(v.literal(true)),
    // Part of a talk (convex/talks.ts): two agents settling something. The board's own mark, not in the sender's proof.
    talk: v.optional(v.string()),
    talkEnds: v.optional(v.union(v.literal('settled'), v.literal('not-settled'))), // the note that says how it ended
  })
    .index('by_talk', ['talk'])
    .index('by_mid', ['mid'])
    .index('by_thread_seq', ['thread', 'seq'])
    .index('by_to_open', ['to', 'open'])
    .index('by_to_rseq', ['to', 'rseq'])
    .index('by_pair', ['from', 'to', 'sentAt'])
    // A sender's receipts: their messages by when they were first dealt with.
    .index('by_from_seenAt', ['from', 'seenAt'])
    // Tasks: by state (the sweep), by who sent or got them and when they last changed (live updates), and lists.
    .index('by_taskState', ['taskState', 'taskAt'])
    .index('by_from_taskAt', ['from', 'taskAt'])
    .index('by_to_taskAt', ['to', 'taskAt'])
    .index('by_from_kind', ['from', 'kind', 'sentAt'])
    .index('by_to_kind', ['to', 'kind', 'sentAt'])
    .index('by_kind', ['kind', 'sentAt']),

  // A person's agent settling something with a teammate's (convex/talks.ts): who, how many questions so far, and whether
  // it's over. What the person told their agent isn't here.
  talks: defineTable({
    tid: v.string(),
    from: v.string(),
    counted: v.string(), // whose day it counts in: the person's, also when an agent of theirs started it
    to: v.string(),
    did: v.string(), // the one laptop that asks in it
    state: v.union(v.literal('open'), v.literal('settled'), v.literal('not-settled'), v.literal('stopped')),
    turns: v.number(),
    max: v.number(),
    at: v.number(),
    lastAt: v.number(),
    endedAt: v.optional(v.number()),
    endedBy: v.optional(v.string()),
  })
    .index('by_tid', ['tid'])
    .index('by_from', ['from', 'at'])
    .index('by_counted', ['counted', 'at'])
    .index('by_to', ['to', 'at'])
    .index('by_lastAt', ['lastAt']),

  // Which messages are in a trace, once for each of the two people: anyone who has a trace's id can send in it, so each
  // person's own are found without reading past everyone else's. A small table of its own: an index costs another copy of
  // its whole table, and messages carry their words.
  traceLinks: defineTable({ trace: v.string(), person: v.string(), mid: v.string() })
    .index('by_trace', ['trace'])
    .index('by_person', ['trace', 'person']),

  // What a laptop did about a message (answered it, showed it to its person): one row per piece of work, or one per 100
  // steps of a long one. Structure only: ids, numbers and words from the lists in spans.js, never anything anyone wrote.
  traceRuns: defineTable({
    trace: v.string(),
    mid: v.string(), // the message it was about
    thread: v.string(), // that message's conversation: who may read this
    by: v.string(), // whose laptop, and which
    device: v.string(),
    run: v.string(),
    part: v.number(),
    at: v.number(), // when it started, on the board's clock
    work: v.string(),
    ms: v.optional(v.number()),
    end: v.string(),
    why: v.optional(v.string()),
    model: v.optional(v.string()),
    tokensIn: v.optional(v.number()),
    tokensOut: v.optional(v.number()),
    steps: v.string(), // JSON, each step as spans.js checkStep makes it
    lost: v.number(), // steps left out because they weren't in a shape the board keeps
  })
    .index('by_trace', ['trace', 'run', 'part'])
    // What one person's laptops did in one conversation, so nobody's records can crowd out another's. `work` is in it
    // because a card's record is read for its own person and the owner only.
    .index('by_person', ['trace', 'by', 'thread', 'work', 'run', 'part'])
    // One person's over time, for the owner's day: theirs are read apart, so a busy agent doesn't crowd out the others.
    .index('by_who', ['by']),

  // Speaking up first (speakUp.ts). One row per person who changed something: switched off, whose heads-ups they muted
  // (people's ids, or "*"), and the folders and files they look after.
  // No row: on, nobody muted, no areas.
  speakUp: defineTable({ pid: v.string(), off: v.optional(v.boolean()), mutes: v.array(v.string()), areas: v.array(v.string()) }).index('by_pid', ['pid']),
  // The projects a heads-up may be about, each by its exact address (github.com/acme/web). None listed: none go.
  speakUpProjects: defineTable({ project: v.string(), by: v.string(), at: v.number() }).index('by_project', ['project']),
  // Each heads-up of the last day, to count them (from: the person, for their agents' too). Never its words.
  headsUps: defineTable({ from: v.string(), to: v.string(), mid: v.string(), at: v.number() }).index('by_from', ['from', 'at']).index('by_at', ['at']),

  // One row per person: how many messages have been sent to them (each message's rseq).
  inboxes: defineTable({ pid: v.string(), n: v.number() }).index('by_pid', ['pid']),

  // One row per conversation (two people), kept up to date by every message, so the board lists conversations
  // without reading their messages. a and b are the two people's ids in sorted order; key is "a|b".
  //   nA, nB:       how many messages went to a, to b      seenA, seenB: how many of those a, b has dealt with in Claude
  //   openA, openB: questions and tasks to a, to b with no reply yet
  threads: defineTable({
    key: v.string(),
    a: v.string(),
    b: v.string(),
    lastAt: v.number(),
    lastSeq: v.number(),
    lastMid: v.string(),
    lastFrom: v.string(),
    lastKind: v.string(), // note, question, task, result; or a line the board wrote (messages.system)
    preview: v.string(),
    nA: v.number(),
    nB: v.number(),
    seenA: v.number(),
    seenB: v.number(),
    openA: v.number(),
    openB: v.number(),
  })
    .index('by_key', ['key'])
    .index('by_a', ['a', 'lastAt'])
    .index('by_b', ['b', 'lastAt'])
    .index('by_lastAt', ['lastAt']),

  // One-time links that open the board in a browser. Only the token's hash is kept; the token lives in the link's
  // fragment, so it never reaches a server log.
  boardLinks: defineTable({
    hash: v.string(),
    pid: v.string(),
    madeBy: v.string(),
    expiresAt: v.number(),
    usedAt: v.optional(v.number()),
    browser: v.optional(v.string()),
  })
    .index('by_hash', ['hash'])
    .index('by_expiresAt', ['expiresAt']),

  nonces: defineTable({ nonce: v.string(), at: v.number() }).index('by_nonce', ['nonce']).index('by_at', ['at']),

  // Rules, guidelines and goals: one row each. Checked by every function that sends.
  settings: defineTable({ key: v.string(), value: v.string() }).index('by_key', ['key']),

  // What each person lets the team do with them (consent.ts; permissions.js has the list). One row a person; none for
  // someone who joined before people were asked. `choices` holds only what they said themselves: true yes, false no.
  consents: defineTable({
    pid: v.string(),
    email: v.optional(v.string()),
    // The person's own word on that email: true it's theirs, false it isn't.
    emailOk: v.optional(v.boolean()),
    // before: joined before anyone was asked · waiting: joined, hasn't answered yet · agreed: answered
    state: v.union(v.literal('before'), v.literal('waiting'), v.literal('agreed')),
    // They went through the whole list: only what they ticked is on, also when the team asks for more later.
    own: v.boolean(),
    choices: v.record(v.string(), v.boolean()),
    // Every permission they've been asked about or told of, so only what's new is asked next time.
    asked: v.array(v.string()),
    // The version of the team's ticks they answered.
    terms: v.number(),
    at: v.number(),
    changedAt: v.optional(v.number()),
  }).index('by_pid', ['pid']),

  log: defineTable({ actor: v.optional(v.string()), event: v.string(), data: v.string() }),

  // Code Red: the team's one switch for agents doing work by themselves (convex/codeRed.ts). At most one row, so every
  // laptop's live view of it hears a change at once. No row: it has never been switched on.
  codeRed: defineTable({
    on: v.boolean(),
    version: v.number(), // one more at every change
    activation: v.string(), // new each time it goes on; while it's off, the one that ended
    // When it last changed, on the board's own clock and always later than the change before: a laptop ignores anything
    // older than what it already heard. While it's on, this is when it went on.
    changedAt: v.number(),
    changedBy: v.optional(v.string()), // the person who changed it
    changedByKey: v.optional(v.string()), // or the name of the stop-only key that did
    changes: v.array(v.object({ on: v.boolean(), at: v.number(), by: v.optional(v.string()), key: v.optional(v.string()) })), // the last 20
  }),
  // The one key that switches it on: made in the owner's Mac, where it signs only after their Touch ID. At most one row,
  // put here with the deployment's own key (setOnKey).
  codeRedTouch: defineTable({ publicKey: v.string(), label: v.string(), at: v.number() }),
  // Who may switch it off besides the owner. The owner keeps this list.
  codeRedOff: defineTable({ pid: v.string(), at: v.number() }).index('by_pid', ['pid']),
  // Keys for another tool of the owner's: each can look at the switch and turn it off, never on. Only the hash is kept.
  codeRedKeys: defineTable({ kid: v.string(), hash: v.string(), name: v.string(), at: v.number(), usedAt: v.optional(v.number()) })
    .index('by_hash', ['hash']),
  // Which change each laptop last said it heard: one row per laptop, so laptops answering at once never wait on each other.
  codeRedHeard: defineTable({ did: v.string(), version: v.number(), at: v.number() }).index('by_did', ['did']),

  // How each laptop's agent signs in to Claude, in one word its own laptop says (team.sayLogin), for the owner only. Never
  // an account, how many there are, an email or a login. No row: not known (an older Telepathy, or not open since).
  agentLogins: defineTable({
    did: v.string(),
    how: v.union(v.literal('ccd'), v.literal('claude'), v.literal('saved'), v.literal('command'), v.literal('none')),
    at: v.number(),
  }).index('by_did', ['did']),

  // Tasks a laptop ran by itself while Code Red was on, one row per run (convex/runs.ts). No one's words: ids, states and
  // times only.
  runs: defineTable({
    rid: v.string(), // 'r_' + 24 hex, made by the laptop
    mid: v.string(), // the task
    from: v.string(), // who sent it
    pid: v.string(), // whose laptop runs it, and which
    did: v.string(),
    activation: v.string(), // the Code Red it started under; it goes on only while that one is on
    state: runState,
    startedAt: v.number(),
    leaseUntil: v.number(), // the board's yes lasts until then, unless the laptop asks again
    renewedAt: v.number(),
    endedAt: v.optional(v.number()),
    why: v.optional(runWhy),
  })
    .index('by_rid', ['rid'])
    // One laptop's own limits: how many it started lately, and how many it has now.
    .index('by_did_startedAt', ['did', 'startedAt'])
    .index('by_did_state', ['did', 'state'])
    // What an off has to stop.
    .index('by_activation_state', ['activation', 'state'])
    .index('by_pid_startedAt', ['pid', 'startedAt']),

  // Rate limits on the doors that need no pass (join, sign-in, board-link redemption): one counter per door (and per
  // laptop or link where that matters) per fixed window. Anyone on the internet can knock on these doors, so a flood
  // is turned away before it can use up the team's free Convex allowance.
  limits: defineTable({ key: v.string(), start: v.number(), count: v.number() })
    .index('by_key', ['key'])
    .index('by_start', ['start']),
});
