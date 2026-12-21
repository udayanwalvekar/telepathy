import { defineSchema, defineTable } from 'convex/server';
import { v } from 'convex/values';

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
    forPid: v.optional(v.string()),
    createdBy: v.optional(v.string()),
    expiresAt: v.number(),
    usedAt: v.optional(v.number()),
  }).index('by_hash', ['hash']),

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
    deliveredAt: v.optional(v.number()),
  })
    .index('by_mid', ['mid'])
    .index('by_to_delivered', ['to', 'deliveredAt'])
    .index('by_from_sentAt', ['from', 'sentAt'])
    .index('by_pair', ['from', 'to', 'sentAt']),

  nonces: defineTable({ nonce: v.string(), at: v.number() }).index('by_nonce', ['nonce']).index('by_at', ['at']),

  // Rules, guidelines and goals: one row each. Checked by every function that sends.
  settings: defineTable({ key: v.string(), value: v.string() }).index('by_key', ['key']),

  log: defineTable({ actor: v.optional(v.string()), event: v.string(), data: v.string() }),
});
