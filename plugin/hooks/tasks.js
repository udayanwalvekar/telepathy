// A task's state in plain words, the same in the command, the Claude Code add-on and the board page. Each word says only
// what the board's record says (convex/tasks.ts): never "done" for a task nobody said was done. No imports.
//
//   waiting    Not started yet
//   running    Kabir handed it to Claude 10:42 · Kabir took it 10:42 · Kabir's laptop is doing it 10:42 (by itself, while
//              Code Red is on)
//   done       Kabir replied 10:42 (a reply ended it) · Done 10:42
//   blocked    Blocked 10:42 (their result says why)
//   failed     Didn't finish 10:42 (their result says why) · Stopped before it finished (their laptop was stopped)
//   cancelled  Cancelled 10:42
//   unknown    Not sure how it ended: nobody said, a day after it was taken · Not sure how it ended: Kabir's laptop went
//              quiet while doing it
//   expired    Nobody took it within 3 days

export const TASK_STATES = ['waiting', 'running', 'done', 'blocked', 'failed', 'cancelled', 'unknown', 'expired'];
/** States a task never leaves by itself. A late end can still settle `unknown`. */
export const TASK_ENDED = ['done', 'blocked', 'failed', 'cancelled', 'unknown', 'expired'];
export const TASK_WAIT_DAYS = 3;

/** Whose laptop, as the reader reads it: "Your laptop", "Kabir’s laptop". */
const laptopOf = who => (/^(you|yourself)$/i.test(who) ? 'Your laptop' : `${who}’s laptop`);

/**
 * Where a task stands, in a few words. `t`: { state, at, how, why }. `who`: the first name of the person it went to
 * ("You" when that's the reader). `clock`: a time as the reader reads it.
 */
export function taskWords(t, { who = 'They', clock = ms => new Date(ms).toISOString().slice(11, 16) + ' UTC' } = {}) {
  const at = t?.at ? ` ${clock(t.at)}` : '';
  switch (t?.state) {
    case 'waiting':
      return 'Not started yet';
    case 'running':
      if (t.how === 'laptop') return `${laptopOf(who)} is doing it${at}`;
      return t.how === 'command' ? `${who} took it${at}` : `${who} handed it to Claude${at}`;
    case 'done':
      return t.how === 'reply' ? `${who} replied${at}` : `Done${at}`;
    case 'blocked':
      return `Blocked${at}`;
    case 'failed':
      return t.why === 'stopped' ? 'Stopped before it finished' : `Didn’t finish${at}`;
    case 'cancelled':
      return `Cancelled${at}`;
    case 'unknown':
      return `Not sure how it ended: ${t.why === 'run-lost' ? `${laptopOf(who).replace(/^Your/, 'your')} went quiet while doing it` : 'nobody said, a day after it was taken'}`;
    case 'expired':
      return `Nobody took it within ${TASK_WAIT_DAYS} days`;
    default:
      return 'Not started yet';
  }
}

/** Where a task stands as its trace says it: the same words without the time, or null on a board that keeps no task records. */
export const taskStands = (t, who) => (t ? taskWords(t, { who, clock: () => '' }).trim() : null);

/** What the sender of a task is told when it changes: "Kabir handed your task to Claude", "Your task to Kabir: done". */
export function taskNews(t, toName = 'They') {
  const who = String(toName ?? 'They').trim().split(/\s+/)[0] || 'They';
  switch (t?.state) {
    case 'running':
      if (t.how === 'laptop') return `${laptopOf(who)} is doing your task`;
      return t.how === 'command' ? `${who} took your task` : `${who} handed your task to Claude`;
    case 'done':
      return t.how === 'reply' ? `${who} replied to your task` : `Your task to ${who}: done`;
    case 'blocked':
      return `Your task to ${who} is blocked: their result says why`;
    case 'failed':
      return t.why === 'stopped' ? `Your task to ${who} was stopped before it finished` : `Your task to ${who} didn’t finish: their result says why`;
    case 'cancelled':
      return `Your task to ${who} was cancelled`;
    case 'unknown':
      return `Your task to ${who}: not sure how it ended. ${t.why === 'run-lost' ? `${laptopOf(who)} went quiet while doing it` : 'Nobody said, a day after it was taken'}`;
    case 'expired':
      return `Your task to ${who} ended: nobody took it within ${TASK_WAIT_DAYS} days`;
    case 'waiting':
      return `Your task to ${who} is waiting again: it went back from a chat that couldn’t take it`;
    default:
      return `Your task to ${who} changed`;
  }
}

const ENDED_WORDS = {
  done: 'This task is done already.',
  blocked: 'This task ended: it was blocked.',
  failed: 'This task ended: it didn’t finish.',
  cancelled: 'Its sender cancelled this task.',
  unknown: 'This task ended: nobody said how, a day after it was taken.',
  expired: `This task ended: nobody took it within ${TASK_WAIT_DAYS} days.`,
};

/** What the chat working on a task hears when its sender calls it off. */
export function cancelNews(fromName = 'Its sender') {
  const who = String(fromName ?? '').trim().split(/\s+/)[0] || 'Its sender';
  return `${who} called off the task this chat has. You can stop working on it.`;
}

/** Why one chat couldn't take a task (the board's fixed words), in one plain line. `how`: how whoever has it took it,
 * where that's known ('laptop': it runs by itself). */
export function takeRefusal(why, state, how) {
  if (how === 'laptop' && why === 'other-laptop') return 'Your other laptop is doing this task by itself right now.';
  if (how === 'laptop' && why === 'another-chat') return 'Your laptop is doing this task by itself right now. To take it yourself, stop it first: telepathy runs stop';
  if (why === 'other-laptop') return 'Your other laptop already has this task.';
  if (why === 'another-chat') return 'Another chat of yours already has this task.';
  if (why === 'ended') return ENDED_WORDS[state] ?? 'This task has ended.';
  return 'The board kept this task from this chat.';
}
