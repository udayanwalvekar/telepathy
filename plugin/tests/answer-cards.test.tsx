// What the person sees when their answerer answered for them, drawn by the add-on itself (claude plugin test plugin):
// "Answered Kabir for you" with Read / Reply / Done, and in approve mode a draft with Send / Edit / Don't send.
import { expect, test } from 'claude-code/testing'

const NOW = Date.UTC(2026, 11, 22, 8, 30)
const answered = {
  id: 'a_m_000000000000000000000001',
  from: 'p_kabir',
  from_name: 'Kabir',
  kind: 'answered',
  text: 'Launch is 14 January 2027 (plan.md). deploy-notes.md is locked to me.',
  reply_to: null,
  sent_at: NOW,
  verified: true,
  mine: false,
  question: 'When is the Atlas 2 launch?',
  question_id: 'm_000000000000000000000001',
  files: ['launch-notes/plan.md'],
  refused: [{ tool: 'read', path: '/x/launch-notes/deploy-notes.md', why: 'never-read', pattern: '.env' }],
}
const draft = {
  ...answered,
  id: 'a_m_000000000000000000000002',
  kind: 'draft',
  text: 'Kabir owns it; pricing copy waits on Dev.',
  question: 'Who owns the launch?',
  question_id: 'm_000000000000000000000002',
  refused: [],
}
const BAND = {
  plugin: 'telepathy',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isFocused: true,
    isWorking: false,
    maxRows: 20,
    bodyColumns: 160,
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

test('an answer sent for you, and a draft that waits, as cards above the prompt', async ($, on) => {
  on('clock.now', () => ({ value: NOW + 4 * 60_000 }))
  on('state.get', ($, e, next) =>
    e.plugin === 'telepathy' && e.key === 'notes'
      ? { value: { value: { shape: 'notes-2', value: [answered, draft] }, version: 1 } }
      : next(e),
  )
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /^Answered Kabir for you$/ }))?.text).toBe('Answered Kabir for you')
    expect((await ui.find({ type: 'Text', text: / · 4m$/ }))?.text).toBe(' · 4m')
    expect((await ui.find({ type: 'Text', text: /1 read refused by your locks/ }))?.text).toBe(' · 1 read refused by your locks')
    expect((await ui.find({ type: 'Text', text: /Q: When is the Atlas 2 launch/ }))?.text).toMatch(/→ {2}Launch is 14 January 2027/)
    expect((await ui.find({ type: 'Text', text: /^Draft answer for Kabir$/ }))?.text).toBe('Draft answer for Kabir')
    expect((await ui.find({ type: 'Text', text: /waits for you/ }))?.text).toBe(' · waits for you')
    for (const key of [`read-${answered.id}`, `reply-${answered.id}`, `done-${answered.id}`, `send-${draft.id}`, `edit-${draft.id}`, `drop-${draft.id}`])
      expect((await ui.find({ key }))?.key).toBe(key)
    expect(await ui.find({ key: `ask-${answered.id}` })).toBe(undefined)
    await ui.unmount()
  }
})

test('Edit opens the draft in a box holding its words', async ($, on) => {
  on('clock.now', () => ({ value: NOW }))
  on('state.get', ($, e, next) =>
    e.plugin === 'telepathy' && e.key === 'notes'
      ? { value: { value: { shape: 'notes-2', value: [draft] }, version: 1 } }
      : e.plugin === 'telepathy' && e.key === 'editing'
        ? { value: { value: draft.id, version: 1 } }
        : next(e),
  )
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const box = await ui.find({ key: `edit-box-${draft.id}` })
  expect(box?.key).toBe(`edit-box-${draft.id}`)
  expect((box as { props?: { value?: string } })?.props?.value).toBe(draft.text)
  await ui.unmount()
})

test('a line the board wrote itself ("… joined from …") shows as the board’s, with Done only: no Read, Reply or Ask Claude', async ($, on) => {
  const line = {
    id: 'm_000000000000000000000009',
    from: 'p_riya',
    from_name: 'Riya Sen',
    kind: 'note',
    text: 'Riya Sen joined from Riya’s MacBook Air',
    reply_to: null,
    sent_at: NOW,
    verified: false,
    mine: false,
    board_line: 'joined',
  }
  on('clock.now', () => ({ value: NOW + 2 * 60_000 }))
  on('state.get', ($, e, next) =>
    e.plugin === 'telepathy' && e.key === 'notes' ? { value: { value: { shape: 'notes-2', value: [line] }, version: 1 } } : next(e),
  )
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^Board · $/ }))?.text).toBe('Board · ')
  expect((await ui.find({ type: 'Text', text: /^Riya Sen joined from Riya’s MacBook Air$/ }))?.text).toBe('Riya Sen joined from Riya’s MacBook Air')
  expect((await ui.find({ key: `done-${line.id}` }))?.key).toBe(`done-${line.id}`)
  for (const key of [`read-${line.id}`, `reply-${line.id}`, `ask-${line.id}`, `dismiss-${line.id}`]) expect(await ui.find({ key })).toBe(undefined)
  expect(await ui.find({ type: 'Text', text: /proof didn’t check out/ })).toBe(undefined)
  await ui.unmount()
})
