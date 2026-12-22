// The board page's own small decisions, apart from the page so they can be tested without a browser.

const day = t => new Date(t).setHours(0, 0, 0, 0);
/** Whether message `i` starts a day: only when the line above it, whoever wrote it, is from another day. */
export const startsDay = (list, i) => !i || day(list[i - 1].sent_at) !== day(list[i].sent_at);

/** What a message's "Trace" is a trace of, or null when nothing happened behind it (a plain note). Every question and
 * task has one, however it ended: a task that was stopped is the one people ask about. */
export const traceOf = m => (m.kind === 'question' || m.kind === 'task' ? m.kind : m.kind === 'result' ? 'answer' : m.reply_to ? 'reply' : null);

/** Whose laptops haven't heard Code Red's newest switch, each person once: "Kabir’s laptop", and when they have more than
 * one, how many of them, since the one that runs things may be the one that heard. */
export function notHeard(laptops, { me, person }) {
  const late = laptops.filter(l => !l.heard);
  return [...new Set(late.map(l => l.person_id))].map(id => {
    const all = laptops.filter(l => l.person_id === id).length;
    const n = late.filter(l => l.person_id === id).length;
    const { name, agent } = person(id);
    const many = n < all ? `${n} of ` : '';
    if (id === me) return all > 1 ? `${many}your ${all} laptops` : 'your laptop';
    return all > 1 ? `${many}${name}’s ${all} laptops` : agent ? name : `${name}’s laptop`;
  });
}
