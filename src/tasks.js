// Tasks from the laptop's side (convex/tasks.ts is the board's): one chat takes a task before it reaches Claude, gives
// it back if Claude couldn't take it, and its sender can call it off. The person says who may give them tasks. Words for
// a task's state: plugin/hooks/tasks.js.
import { anyApi as api } from 'convex/server';

/** The name a chat goes by on the board: its Claude Code process, as the laptop's helper names it. */
export const chatName = pid => (pid ? `chat-${pid}` : undefined);

/** This chat takes the task (how: 'claude' for Ask Claude, 'command' for `telepathy task take`). { ok, why?, state }. */
export const takeTask = (c, id, how, chat) => c.call('mutation', api.tasks.take, { id, how, ...(chat ? { chat } : {}) });
/** The chat that took it gives it back: it waits again. */
export const releaseTask = (c, id, chat) => c.call('mutation', api.tasks.release, { id, ...(chat ? { chat } : {}) });
/** Its sender calls it off. { ok, state }. */
export const cancelTask = (c, id) => c.call('mutation', api.tasks.cancel, { id });
/** Tasks this person sent or got, newest first; `with` one person; `everyone` for the owner. */
export const listTasks = (c, { withId, everyone, limit } = {}) =>
  c.call('query', api.tasks.list, { ...(withId ? { with: withId } : {}), ...(everyone ? { everyone: true } : {}), ...(limit ? { limit } : {}) });
/** Who may give this person tasks: null for anyone the team's rules allow. */
export const setTasksFrom = (c, list) => c.call('mutation', api.tasks.setTasksFrom, { list });
