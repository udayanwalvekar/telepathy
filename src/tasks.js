// Tasks from the laptop's side (convex/tasks.ts is the board's): one chat takes a task before it reaches Claude, gives
// it back if Claude couldn't take it, and its sender can call it off. The person says who may give them tasks. Words for
// a task's state: plugin/hooks/tasks.js.
import { anyApi as api } from 'convex/server';

/** The name a chat goes by on the board: its Claude Code process, as the laptop's helper names it. */
export const chatName = pid => (pid ? `chat-${pid}` : undefined);

/** This chat takes the task (how: 'claude' for Ask Claude, 'command' for `telepathy task take`). { ok, why?, state,
 * holder? }. `takeOver`: the chat of this laptop's that has it, checked gone (chatGone): taken over only if that very
 * chat still has it on the board. */
export const takeTask = (c, id, how, chat, takeOver = null) =>
  c.call('mutation', api.tasks.take, { id, how, ...(chat ? { chat } : {}), ...(takeOver ? { takeOver } : {}) });

/** Whether a chat of this laptop's, by its name on the board ("chat-<its Claude Code process>"), is gone: closed, or
 * restarted as a new process. A name this laptop can't read as one of its chats counts as still there. */
export function chatGone(holder, mine) {
  const m = /^chat-(\d+)$/.exec(String(holder ?? ''));
  if (!m || holder === mine) return false;
  try {
    process.kill(Number(m[1]), 0);
    return false;
  } catch (e) {
    return e.code !== 'EPERM';
  }
}

/** Takes a task for this chat, taking it over from a chat of this laptop's that's gone. */
export async function takeOrTakeOver(c, id, how, chat) {
  const r = await takeTask(c, id, how, chat);
  return !r.ok && r.why === 'another-chat' && chatGone(r.holder, chat) ? takeTask(c, id, how, chat, r.holder) : r;
}

/** Sends a reply that ends a task, taking it over from a chat of this laptop's that's gone. */
export async function sendTaking(c, to, text, opts) {
  try {
    return await c.send(to, text, opts);
  } catch (e) {
    if (e?.code === 'taken' && e.why === 'another-chat' && chatGone(e.holder, opts.session)) return c.send(to, text, { ...opts, takeOver: e.holder });
    throw e;
  }
}
/** The chat that took it gives it back: it waits again. */
export const releaseTask = (c, id, chat) => c.call('mutation', api.tasks.release, { id, ...(chat ? { chat } : {}) });
/** Its sender calls it off. { ok, state }. */
export const cancelTask = (c, id) => c.call('mutation', api.tasks.cancel, { id });
/** Tasks this person sent or got, newest first; `with` one person; `everyone` for the owner. */
export const listTasks = (c, { withId, everyone, limit } = {}) =>
  c.call('query', api.tasks.list, { ...(withId ? { with: withId } : {}), ...(everyone ? { everyone: true } : {}), ...(limit ? { limit } : {}) });
/** Who may give this person tasks: null for anyone the team's rules allow. */
export const setTasksFrom = (c, list) => c.call('mutation', api.tasks.setTasksFrom, { list });
