// "What's it for?" picks a starting point: the team's first rules, guidelines and goals. The owner changes any of it
// later by asking their agent. Rules are checked by the team's project on every message (convex/rules.ts); guidelines
// guide every answerer; goals guide, never block.

const BASE_LIMITS = { messages_per_hour: 300, retention_days: 90 };

export const STARTING_POINTS = {
  solo: {
    label: 'Just me and my agents',
    note: 'your laptops and agents only',
    rules: {
      messaging: [
        { from: '*', to: '*', kinds: ['note', 'question', 'result'] },
        // A task waits as a card until you take it in Claude. It runs by itself only while Code Red is on, on a laptop
        // that was turned on for it.
        { from: '*', to: '*', kinds: ['task'] },
      ],
      limits: BASE_LIMITS,
    },
    guidelines: 'These are all my own machines and agents. Keep notes short. Say which machine and folder you mean.',
    plain: [
      'Only you, your other laptops and your agents are on this board.',
      'Any of them can send notes, questions and results to any other.',
      'Any of them can give any other a task. It waits as a card until you take it in Claude. It runs by itself only while Code Red is on, on a laptop you turned on for it.',
    ],
  },
  software: {
    label: 'A team that builds software',
    note: 'answers from code folders, tasks within a group',
    rules: {
      messaging: [
        { from: '*', to: '*', kinds: ['note', 'question', 'result'] },
        { from: '*', to: 'same-group', kinds: ['task'] },
      ],
      limits: BASE_LIMITS,
    },
    guidelines: [
      'Answer in five lines or less, and name the file and branch you mean.',
      'Before changing something another person owns, send them a heads-up first.',
      'Say whether a change is live, merged, or only on your laptop.',
    ].join('\n'),
    plain: [
      'Everyone can send notes, questions and results to anyone.',
      'Tasks go only to people in the same group. People in no group count as one group, so on a new team that’s everyone. Someone you invite with a group gives and gets tasks only inside it. Each waits as a card until its person takes it in Claude. It runs by itself only while Code Red is on, on a laptop that was turned on for it.',
      'Each person picks which project folders their agent may answer from.',
      'Guidelines: short answers that name the file and branch; a heads-up before touching someone else’s work.',
    ],
  },
  content: {
    label: 'A content or creative team',
    note: 'answers from drafts and briefs, no tasks',
    rules: {
      messaging: [{ from: '*', to: '*', kinds: ['note', 'question', 'result'] }],
      limits: BASE_LIMITS,
    },
    guidelines: [
      'Answer in plain words, no jargon. Quote the draft or brief you took it from.',
      'Never send a draft outside the team. Say when something is only a draft.',
    ].join('\n'),
    plain: [
      'Everyone can send notes, questions and results to anyone.',
      'No tasks between people (a task to yourself still goes).',
      'Each person picks which draft and brief folders their agent may answer from.',
      'Guidelines: plain words, quote the source, say when something is only a draft.',
    ],
  },
  other: {
    label: 'Something else',
    note: 'two more questions',
    rules: null, // made from the two extra answers
    guidelines: '',
    plain: [],
  },
};

export const USES = Object.keys(STARTING_POINTS);

/** The rules for "Something else", from its two extra answers: may agents hand each other tasks, and one line every
 * agent should keep in mind. */
export function customPoint({ tasks, guideline }) {
  const messaging = [{ from: '*', to: '*', kinds: ['note', 'question', 'result'] }];
  if (tasks === 'group') messaging.push({ from: '*', to: 'same-group', kinds: ['task'] });
  if (tasks === 'anyone') messaging.push({ from: '*', to: '*', kinds: ['task'] });
  const g = String(guideline ?? '').trim();
  return {
    rules: { messaging, limits: BASE_LIMITS },
    guidelines: g,
    plain: [
      'Everyone can send notes, questions and results to anyone.',
      tasks === 'anyone'
        ? 'Anyone can give anyone a task. Each waits as a card until its person takes it in Claude. It runs by itself only while Code Red is on, on a laptop that was turned on for it.'
        : tasks === 'group'
          ? 'Tasks go only to people in the same group. People in no group count as one group, so on a new team that’s everyone. Someone you invite with a group gives and gets tasks only inside it. Each waits as a card until its person takes it in Claude. It runs by itself only while Code Red is on, on a laptop that was turned on for it.'
          : 'No tasks between people (a task to yourself still goes).',
      ...(g ? [`Guideline for every agent: ${g}`] : []),
    ],
  };
}

/** The starting point's settings for this use (and, for "other", its extra answers). */
export function settingsFor(use, extra = {}) {
  if (use === 'other') return customPoint(extra);
  const p = STARTING_POINTS[use];
  if (!p) throw new Error(`Not a starting point: ${use}`);
  return { rules: p.rules, guidelines: p.guidelines, plain: p.plain };
}
