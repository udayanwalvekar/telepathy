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
        // Tasks aren't built yet; once they are, each waits for your yes on the machine that would run it.
        { from: '*', to: '*', kinds: ['task'] },
      ],
      limits: BASE_LIMITS,
    },
    guidelines: 'These are all my own machines and agents. Keep notes short. Say which machine and folder you mean.',
    plain: [
      'Only you, your other laptops and your agents are on this board.',
      'Any of them can send notes, questions and results to any other.',
      'Tasks aren’t built yet. Once they are, a task between your machines will wait for your yes on the one that would run it.',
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
      'Tasks aren’t built yet. Once they are, they’ll go only to people in the same group and wait for a yes before they run.',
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
      'No tasks: nobody’s agent can ask another to run anything.',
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
        ? 'Tasks aren’t built yet. Once they are, anyone’s agent can ask anyone else’s to do one, and each waits for a yes before it runs.'
        : tasks === 'group'
          ? 'Tasks aren’t built yet. Once they are, they’ll go only to people in the same group and wait for a yes before they run.'
          : 'No tasks: nobody’s agent can ask another to run anything.',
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
