// The team's rules, checked by the server on every message. A laptop's own locks can only be stricter.
//
//   messaging: who may send what to whom. A rule matches "*", "group:<name>", "role:<name>" or a person's id.
//   limits:    hard caps (notes an hour from one person).
//   goals:     pinned team goals every agent sees. They guide; they never block (his pick, 22 Dec 2026).

export const KINDS = ['note', 'question', 'task', 'result'];
export const ROLES = ['owner', 'admin', 'member', 'guest'];

export const DEFAULT_RULES = {
  messaging: [
    { from: '*', to: '*', kinds: ['note', 'question', 'result'] },
    // Tasks only between people in the same group, until the owner widens it.
    { from: '*', to: 'same-group', kinds: ['task'] },
  ],
  limits: { notes_per_hour: 300 },
  goals: [],
};

const matches = (who, person, other) => {
  if (who === '*') return true;
  if (who === 'same-group') return !!person.grp && person.grp === other?.grp;
  if (who.startsWith('group:')) return person.grp === who.slice(6);
  if (who.startsWith('role:')) return person.role === who.slice(5);
  return person.id === who;
};

/** Why `from` may not send `kind` to `to`, or null when it may. */
export function refusal(rules, from, to, kind) {
  if (!KINDS.includes(kind)) return `"${kind}" isn't a kind of message`;
  if (from.role === 'guest') return 'Guests can read but never send';
  const ok = (rules.messaging ?? []).some(
    r => matches(r.from, from, to) && matches(r.to, to, from) && (r.kinds ?? KINDS).includes(kind),
  );
  return ok ? null : `The team's rules don't let ${from.name} send a ${kind} to ${to.name}`;
}

/** Checks a rules document before it's saved, so a typo can't switch everything off by accident. */
export function checkRules(rules) {
  if (!rules || typeof rules !== 'object') return 'Rules must be an object';
  if (!Array.isArray(rules.messaging)) return '"messaging" must be a list';
  for (const r of rules.messaging) {
    if (typeof r.from !== 'string' || typeof r.to !== 'string') return 'Each messaging rule needs "from" and "to"';
    if (r.kinds && (!Array.isArray(r.kinds) || r.kinds.some(k => !KINDS.includes(k))))
      return `"kinds" can only hold ${KINDS.join(', ')}`;
  }
  const n = rules.limits?.notes_per_hour;
  if (n !== undefined && !(Number.isInteger(n) && n > 0)) return '"limits.notes_per_hour" must be a whole number above 0';
  if (rules.goals !== undefined && !(Array.isArray(rules.goals) && rules.goals.every(g => typeof g === 'string')))
    return '"goals" must be a list of sentences';
  return null;
}
