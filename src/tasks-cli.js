// `telepathy tasks ...` and `telepathy task ...`: what happened to a task, taking one, saying how it ended, calling one
// off, and who may give you tasks. Every answer in JSON with --json. Teammates' words never show here: a task's own text
// is read with `telepathy read <who> --text`.
import { takeRefusal, taskWords } from '../plugin/hooks/tasks.js';
import { chatAbove } from './grants.js';
import { hiddenError } from './client.js';
import { traceOf } from './crypto.js';
import { cancelTask, chatName, listTasks, sendTaking, setTasksFrom, takeOrTakeOver } from './tasks.js';

const when = ms => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
/** A board without task records (set up before tasks): what to say, and how to tell. */
export const NO_TASKS =
  'Your team’s board doesn’t keep tasks yet, so it can’t say where one stands or who has it. Its owner updates it with: telepathy setup';
// A board without the task functions says so by name (a dev board), or only "Server Error" (a production one).
const noTasksFn = e => /Could not find public function/i.test(String(e?.message ?? '')) || hiddenError(e);
const ID = /^m_[0-9a-f]{24}$/;

export const TASKS_HELP = `Tasks (a task asks a teammate's agent, or your own laptop, to do something. It waits as a card until
its person takes it. While Code Red is on, it runs by itself on a laptop that was turned on for it):
  telepathy send <who> <task> --kind task                give a task ("me" for yourself)
  telepathy tasks [--with <who>] [--everyone]            what happened to your tasks: sent and given to you
  telepathy task <id>                                    where one task stands
  telepathy task take <id>                               take a task you were given, in this chat
  telepathy task done <id> [what was done]               say it's done; its sender hears it
  telepathy task blocked <id> <why> | failed <id> <why>  say it can't go on, or didn't finish, and why
  telepathy task cancel <id>                             call off a task you gave
  telepathy tasks from [everyone | nobody | <who or group:Name>, ...]  who may give you tasks
  A task nobody takes ends after 3 days; one taken with no end heard for a day ends as "not sure".`;

/** One task as the commands show it: who, which way, its state in plain words. No words of anyone's. */
function shape(t, me, name) {
  const theirs = t.to === me ? 'You' : name(t.to).split(' ')[0];
  return {
    id: t.id,
    from: t.from,
    from_name: name(t.from),
    to: t.to,
    to_name: name(t.to),
    sent_at: t.sent_at,
    // A board without task records has none to show.
    state: t.task?.state ?? null,
    words: t.task ? taskWords(t.task, { who: theirs, clock: when }) : 'Not kept on this board',
    at: t.task?.at ?? null,
    how: t.task?.how ?? null,
    why: t.task?.why ?? null,
    result: t.task?.result ?? null,
  };
}
const line = (t, me) =>
  `${t.id}  ${t.from === me && t.to === me ? 'to yourself' : t.from === me ? `to ${t.to_name}` : `from ${t.from_name}`}, ${when(t.sent_at)}: ${t.words}`;

export async function runTaskCommand(cmd, { c, pos, flags, out, fail, nameOf }) {
  const me = c.identity.pid;
  const name = await nameOf();
  const forbidden = e => {
    if (e?.code === 'forbidden') fail('Only the team’s owner can see everyone’s tasks.', 'forbidden');
    if (noTasksFn(e)) fail(NO_TASKS, 'no-tasks');
    throw e;
  };

  if (cmd === 'tasks' && pos[0] === 'from') {
    const words = pos.slice(1);
    if (words.length) {
      let list;
      if (words.length === 1 && /^(everyone|anyone)$/i.test(words[0])) list = null;
      else if (words.length === 1 && /^(nobody|no one|none)$/i.test(words[0])) list = [];
      else {
        // "Meera, Kabir Shah and group:Design", or the same as separate words: a chunk that isn't one person's name is
        // tried word by word.
        list = [];
        for (const chunk of words.join(' ').split(/\s*,\s*|\s+and\s+/).filter(Boolean)) {
          const groups = chunk.split(/\s+/).filter(w => w.startsWith('group:'));
          const rest = chunk.split(/\s+/).filter(w => w && !w.startsWith('group:'));
          list.push(...groups);
          if (!rest.length) continue;
          const whole = await c.findPerson(rest.join(' ')).catch(() => null);
          if (whole) list.push(whole.id);
          else for (const w of rest) list.push((await c.findPerson(w)).id);
        }
      }
      await setTasksFrom(c, list).catch(forbidden);
    }
    const from = (await c.me()).person.tasks_from ?? null;
    const said =
      from === null
        ? 'Anyone the team’s rules allow can give you tasks.'
        : from.length === 0
          ? 'Nobody but you can give you tasks.'
          : `Only ${from.map(e => (e === '*' ? 'anyone the rules allow' : e.startsWith('group:') ? `the ${e.slice(6)} group` : name(e))).join(', ')} can give you tasks (and you).`;
    return out({ tasks_from: from, words: said }, said);
  }

  if (cmd === 'tasks') {
    const withId = flags.with ? (await c.findPerson(flags.with)).id : undefined;
    const { tasks } = await listTasks(c, { withId, everyone: !!flags.everyone }).catch(forbidden);
    const list = tasks.map(t => shape(t, me, name));
    return out({ tasks: list }, () => (list.length ? list.map(t => line(t, me)).join('\n') : 'No tasks yet, sent or given to you.'));
  }

  // telepathy task <id> | task take|done|blocked|failed|cancel <id> [words]
  const verbs = ['take', 'done', 'blocked', 'failed', 'cancel'];
  const verb = verbs.includes(pos[0]) ? pos[0] : 'show';
  const id = verb === 'show' ? pos[0] : pos[1];
  if (!ID.test(id ?? '')) fail(`Give the task's id (m_…): telepathy task ${verb === 'show' ? '' : `${verb} `}<id>. Your tasks: telepathy tasks`, 'bad-request');
  const { message: m } = await c.message(id);
  if (!m || m.kind !== 'task') fail('No task you can see with that id.', 'not-found');
  const t = shape({ ...m, task: m.task }, me, name);
  // A board set up before tasks keeps no record: where it stands, taking and calling off need it updated. Saying how it
  // ended still goes, as a plain reply in words.
  const recorded = !!m.task;
  if (!recorded && ['show', 'take', 'cancel'].includes(verb)) fail(NO_TASKS, 'no-tasks');

  if (verb === 'show') return out({ task: t }, line(t, me));

  if (verb === 'cancel') {
    if (m.from !== me) fail('Only whoever gave a task can call it off.', 'forbidden');
    const r = await cancelTask(c, id);
    // Words from the board's answer, not from before the call: in a race it may have ended a moment ago.
    return r.ok ? out({ ok: true, state: 'cancelled' }, `Called off. ${t.to_name.split(' ')[0]} no longer sees it as waiting for them.`) : fail(`It had already ended: ${taskWords({ state: r.state }, { who: t.to_name.split(' ')[0], clock: when })}.`, 'ended');
  }

  if (m.to !== me) fail('Only the person a task went to can take it or say how it ended.', 'forbidden');
  const pid = chatAbove();
  // The chat this runs in, as the laptop's helper names it (TELEPATHY_CHAT, as for the helper, where it's set).
  const session = process.env.TELEPATHY_CHAT || chatName(pid);
  if (verb === 'take') {
    const r = await takeOrTakeOver(c, id, 'command', session);
    return r.ok ? out({ ok: true, state: 'running' }, 'Taken, in this chat. Its sender sees you took it.') : fail(takeRefusal(r.why, r.state, r.how), r.why);
  }
  // done, blocked, failed: a result to its sender, and the task's end, in one write on the board.
  const words = pos.slice(2).join(' ').trim();
  if (verb !== 'done' && !words) fail(`Say why: telepathy task ${verb} ${id} <why>`, 'bad-request');
  const text = words || 'Done.';
  // It stays in the task's trace (the board keeps it there too).
  const trace = m.trace ? traceOf(m) : null;
  if (!recorded) {
    // No record to change: the reply carries how it ended in its own words.
    const said = verb === 'done' ? text : `${verb === 'blocked' ? 'Blocked' : 'Didn’t finish'}: ${text}`;
    const r = await c.send(m.from, said, { kind: 'result', replyTo: id, chat: pid, trace });
    const who = name(m.from).split(' ')[0];
    return out(
      { ok: true, id: r.id, recorded: false },
      `Sent to ${who}. Your team's board doesn't keep tasks yet, so it can't record how this one ended: its owner updates it with telepathy setup.`,
    );
  }
  try {
    const r = await sendTaking(c, m.from, text, { kind: 'result', replyTo: id, chat: pid, session, ends: verb, trace });
    const who = name(m.from).split(' ')[0];
    if (r.task_recorded === false) return out({ ok: true, id: r.id, recorded: false }, `Sent to ${who}. Your team's board doesn't keep tasks yet, so it can't record how this one ended: its owner updates it with telepathy setup.`);
    return out({ ok: true, id: r.id, state: verb }, `${verb === 'done' ? 'Done' : verb === 'blocked' ? 'Blocked' : 'Didn’t finish'}: ${who} hears it, with your words.`);
  } catch (e) {
    if (e?.code === 'taken') fail(takeRefusal(e.why ?? (/other laptop/i.test(e.message) ? 'other-laptop' : 'another-chat'), undefined, t.how), 'taken');
    if (e?.code === 'ended') fail(takeRefusal('ended', e.state), 'ended');
    throw e;
  }
}
