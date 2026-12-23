// The team's rules, checked on every message. A laptop's own locks can only be stricter.
//   messaging: who may send what to whom ("*", "same-group", "group:<name>", "role:<name>" or a person's id). People in no
//              group count as one group, so on a new team that's everyone. Someone invited with a group is in the same
//              one only as the others in it, so not as the owner
//   limits:    hard caps
//   Guidelines (sentences for every agent) and goals (they guide, never block: his pick, 22 Dec 2026) live
//   beside the rules as their own settings.

export const KINDS = ['note', 'question', 'task', 'result'] as const;
export type Kind = (typeof KINDS)[number];
export type Rule = { from: string; to: string; kinds?: Kind[] };
export type Rules = { messaging: Rule[]; limits: { messages_per_hour?: number; retention_days?: number; heads_ups_per_day?: number; talk_questions?: number; talks_per_day?: number } };
type P = { pid: string; name: string; role: string; group?: string };

export const DEFAULT_RULES: Rules = {
  messaging: [
    { from: '*', to: '*', kinds: ['note', 'question', 'result'] },
    // Tasks only between people in the same group, until the owner widens it.
    { from: '*', to: 'same-group', kinds: ['task'] },
  ],
  limits: { messages_per_hour: 300, retention_days: 90 },
};

const matches = (who: string, p: P, other: P) => {
  if (who === '*') return true;
  if (who === 'same-group') return (p.group || null) === (other.group || null);
  if (who.startsWith('group:')) return p.group === who.slice(6);
  if (who.startsWith('role:')) return p.role === who.slice(5);
  return p.pid === who;
};

/** Why `from` may not send `kind` to `to`, or null when it may. */
export function refusal(rules: Rules, from: P, to: P, kind: string): string | null {
  if (!(KINDS as readonly string[]).includes(kind)) return `"${kind}" isn't a kind of message`;
  if (from.role === 'guest') return 'Guests can read but never send';
  const ok = rules.messaging.some(
    r => matches(r.from, from, to) && matches(r.to, to, from) && (r.kinds ?? KINDS).includes(kind as Kind),
  );
  if (ok) return null;
  const no = `The team's rules don't let ${from.name} send a ${kind} to ${to.name}`;
  return kind === 'task' ? `${no}. The team's owner or an admin can change that` : no;
}

/** Checks a rules document before it's saved, so a typo can't switch everything off by accident. */
export function checkRules(r: unknown): string | null {
  const rules = r as Rules;
  if (!rules || typeof rules !== 'object') return 'Rules must be an object';
  if (!Array.isArray(rules.messaging)) return '"messaging" must be a list';
  for (const x of rules.messaging) {
    if (typeof x?.from !== 'string' || typeof x?.to !== 'string') return 'Each messaging rule needs "from" and "to"';
    if (x.kinds && (!Array.isArray(x.kinds) || x.kinds.some(k => !(KINDS as readonly string[]).includes(k))))
      return `"kinds" can only hold ${KINDS.join(', ')}`;
  }
  for (const k of ['messages_per_hour', 'retention_days'] as const) {
    const n = rules.limits?.[k];
    if (n !== undefined && !(Number.isInteger(n) && n > 0)) return `"limits.${k}" must be a whole number above 0`;
  }
  // 0 switches it off for the whole team.
  const h = rules.limits?.heads_ups_per_day;
  if (h !== undefined && !(Number.isInteger(h) && h >= 0)) return '"limits.heads_ups_per_day" must be a whole number, 0 or more';
  // How many questions an agent may ask while it settles something (talks.ts). 0: agents on this team don't.
  const talk = rules.limits?.talk_questions;
  if (talk !== undefined && !(Number.isInteger(talk) && talk >= 0 && talk <= 50)) return '"limits.talk_questions" must be a whole number from 0 to 50';
  // How many of those one person may start in a day, their agents' included. 0: nobody does.
  const day = rules.limits?.talks_per_day;
  if (day !== undefined && !(Number.isInteger(day) && day >= 0 && day <= 1000)) return '"limits.talks_per_day" must be a whole number from 0 to 1000';
  return null;
}
