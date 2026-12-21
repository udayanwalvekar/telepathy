// What the person sees when their answerer answered for them, drawn by the add-on itself (claude plugin test plugin):
// "Answered Anmol for you" with Read / Reply / Done, and in approve mode a draft with Send / Edit / Don't send.
import { expect, test } from 'claude-code/testing'

const NOW = Date.UTC(2026, 11, 22, 8, 30)
const answered = {
  id: 'a_m_000000000000000000000001',
  from: 'p_anmol',
  from_name: 'Anmol',
  kind: 'answered',
  text: 'Launch is 14 January 2027 (plan.md). deploy-notes.md is locked to me.',
  reply_to: null,
  sent_at: NOW,
  verified: true,
  mine: false,
  question: 'When is the Groot 2 launch?',
  question_id: 'm_000000000000000000000001',
  files: ['launch-notes/plan.md'],
  refused: [{ tool: 'read', path: '/x/launch-notes/deploy-notes.md', why: 'never-read', pattern: '.env' }],
}
const draft = {
  ...answered,
  id: 'a_m_000000000000000000000002',
  kind: 'draft',
  text: 'Anmol owns it; pricing copy waits on Dev.',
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
    expect((await ui.find({ type: 'Text', text: /^Answered Anmol for you$/ }))?.text).toBe('Answered Anmol for you')
    expect((await ui.find({ type: 'Text', text: / · 4m$/ }))?.text).toBe(' · 4m')
    expect((await ui.find({ type: 'Text', text: /1 read refused by your locks/ }))?.text).toBe(' · 1 read refused by your locks')
    expect((await ui.find({ type: 'Text', text: /Q: When is the Groot 2 launch/ }))?.text).toMatch(/→ {2}Launch is 14 January 2027/)
    expect((await ui.find({ type: 'Text', text: /^Draft answer for Anmol$/ }))?.text).toBe('Draft answer for Anmol')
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
