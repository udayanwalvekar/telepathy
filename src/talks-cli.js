// `telepathy settle` and `telepathy talks`: the person's agent settles something with a teammate's, and they see or stop
// it. The work itself is the helper's (src/talks.js). Only names, times, counts and the person's own words are shown here:
// what a teammate's side said is on the card.
import { clean, cleanName, firstWord, oneLine } from '../plugin/hooks/core.js';
import { loginFirst } from './claude-login.js';
import { readLocks } from './locks.js';
import { ping } from './relay.js';
import { MAX_GOAL, newTalkId, readTalk, saveTalk } from './talks.js';

export const TALKS_HELP = `Settle something with a teammate's agent (yours asks, reads the answer and asks again, then stops):
  telepathy settle <who> "<what to settle>"              you get a card with how it ended. What you write can reach
                                                         them, so keep private reasons out of it
  telepathy talks                                        what's being settled, by whom, and how the last ones ended
  telepathy talks stop <id>                              stop one; either of the two can`;

const STATE = {
  open: 'going on',
  settled: 'settled',
  'not-settled': 'not settled',
  stopped: 'stopped',
  expired: 'over: nothing new in it for a day',
};

const clock = ms => new Date(ms).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });

export async function settleCommand(c, pos, { home, out, fail, nameOf }) {
  const [who, ...words] = pos;
  const goal = words.join(' ').trim();
  if (!who || !goal) fail('Say who with, and what to settle: telepathy settle Kabir "who fixes the login test, and by when"', 'usage');
  if (goal.length > MAX_GOAL) fail(`Say it in up to ${MAX_GOAL} characters.`, 'usage');
  const { locks, problem } = readLocks(home);
  if (problem) fail(`Your locks can’t be read: ${problem}`, 'locks-broken');
  // Its agent is the one that answers for you: the same login, or nothing would happen.
  const login = loginFirst(home, locks);
  if (login) fail(`Not started: ${login}`, 'no-login');
  const person = who.startsWith('p_') ? { id: who } : await c.findPerson(who);
  const name = (await nameOf())(person.id);
  const id = newTalkId();
  let max;
  try {
    ({ max } = await c.startTalk(id, person.id));
  } catch (e) {
    if (e?.next_at) fail(`${e.message}. The next one can start ${clock(e.next_at)}`, e.code);
    throw e;
  }
  try {
    saveTalk(home, { id, to: person.id, to_name: name, goal, at: Date.now(), max, state: 'open', tries: 0 });
  } catch (e) {
    await c.stopTalk(id).catch(() => {});
    throw e;
  }
  const running = !!(await ping(home));
  const theirs = `${firstWord(name)}’s agent`;
  // Its agent is told to keep limits and reasons to itself. That's a request to a model, not a lock, so it's said.
  const open = `What you wrote isn’t sent as it is, but anything in it can reach ${firstWord(name)} in what your agent asks.`;
  return out(
    { ok: true, id, to: person.id, to_name: name, max_questions: max, running, private: open },
    [
      running ? `Your agent is asking ${theirs} now. It asks at most ${max} question${max === 1 ? '' : 's'}, and you get a card when it ends.` : `Kept. Your agent starts asking ${theirs} once a Claude Code chat is open on this laptop.`,
      open,
      `See it or stop it: telepathy talks`,
    ].join('\n'),
  );
}

export async function talksCommand(c, pos, { home, out, fail, nameOf }) {
  if (pos[0] === 'stop') {
    if (!/^t_[0-9a-f]{24}$/.test(pos[1] ?? '')) fail('Say which one: telepathy talks stop <id> (telepathy talks shows the ids)', 'usage');
    // Said here first: this laptop's agent sends nothing more, also while the board is asked.
    const mine = readTalk(home, pos[1]);
    if (mine?.state === 'open') saveTalk(home, { ...mine, state: 'by-me', ended_at: Date.now() });
    let r;
    try {
      r = await c.stopTalk(pos[1]);
    } catch (e) {
      if (mine?.state === 'open' && e?.code !== 'not-found') saveTalk(home, mine);
      throw e;
    }
    return out({ ok: true, id: pos[1], stopped: r.first, state: r.talk.state }, r.first ? 'Stopped. Nothing more is asked in it.' : `It was already over: ${STATE[r.talk.state]}.`);
  }
  if (pos.length) fail('Usage: telepathy talks | telepathy talks stop <id>', 'usage');
  const name = await nameOf();
  const me = c.identity.pid;
  const talks = (await c.talks()).map(t => {
    const yours = t.from === me;
    const kept = yours ? readTalk(home, t.id) : null;
    const other = yours ? t.to : t.from;
    return { id: t.id, yours, with: other, with_name: name(other), state: t.state, questions: t.turns, max_questions: t.max, started_at: t.at, last_at: t.last_at, ...(kept ? { what: clean(kept.goal).text } : {}) };
  });
  return out({ talks }, () =>
    talks.length
      ? talks
          .map(t => {
            const who = cleanName(t.with_name);
            const head = t.yours ? `Your agent with ${firstWord(who)}’s` : `${firstWord(who)}’s agent with yours`;
            const asked = `${t.questions} of ${t.max_questions} questions asked`;
            return [`${head}: ${STATE[t.state] ?? t.state}, ${asked}  ${t.id}`, ...(t.what ? [`  ${oneLine(t.what, 100)}`] : [])].join('\n');
          })
          .join('\n')
      : 'Nothing is being settled. To start: telepathy settle <who> "<what to settle>"',
  );
}
