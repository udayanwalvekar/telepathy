// How something your agent was settling with a teammate's ended, drawn by the add-on itself (claude plugin test plugin):
// one card with Read / Reply / Done, and the whole of it in the panel Read opens.
import { expect, test } from 'claude-code/testing'

const NOW = Date.UTC(2026, 11, 22, 8, 30)
const done = {
  id: 's_t_000000000000000000000001',
  from: 'p_kabir',
  from_name: 'Kabir',
  kind: 'settled',
  settled: true,
  text: 'Kabir fixes the login test by Friday.',
  question: 'Who fixes the login test, and by when',
  question_id: 'm_000000000000000000000001',
  said: [
    { mine: true, text: 'Who owns the login test?' },
    { mine: false, text: 'Kabir owns it.\u202e' },
  ],
  files: [],
  reply_to: null,
  sent_at: NOW,
  verified: true,
  mine: false,
}
const stuck = { ...done, id: 's_t_000000000000000000000002', settled: false, text: 'Kabir stopped it.', question_id: undefined, said: [] }
const props = { hasSurvey: false, isCollapsed: false, isFocused: true, isWorking: false, maxRows: 20, bodyColumns: 160, scroll: { offset: 0, bodyRows: 20 }, view: {} }
const BAND = { plugin: 'telepathy', component: 'AbovePrompt', props } as const
const state = (on: any, values: Record<string, unknown>) =>
  on('state.get', ($: any, e: any, next: any) => (e.plugin === 'telepathy' && e.key in values ? { value: { value: values[e.key], version: 1 } } : next(e)))

test('settled, and not settled: one card each, never handed to Claude', async ($, on) => {
  on('clock.now', () => ({ value: NOW + 4 * 60_000 }))
  state(on, { notes: { shape: 'notes-2', value: [done, stuck] } })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /^Settled with Kabir$/ }))?.text).toBe('Settled with Kabir')
    expect((await ui.find({ type: 'Text', text: /^Not settled with Kabir$/ }))?.text).toBe('Not settled with Kabir')
    expect((await ui.find({ type: 'Text', text: /fixes the login test by Friday/ }))?.text).toBe('  Kabir fixes the login test by Friday.')
    for (const key of [`read-${done.id}`, `reply-${done.id}`, `done-${done.id}`, `read-${stuck.id}`, `done-${stuck.id}`]) expect((await ui.find({ key }))?.key).toBe(key)
    for (const key of [`ask-${done.id}`, `ask-${stuck.id}`, `later-${done.id}`, `reply-${stuck.id}`]) expect(await ui.find({ key })).toBe(undefined)
    await ui.unmount()
  }
})

test('Read shows what I asked for and all that was said, hidden characters out', async ($, on) => {
  on('clock.now', () => ({ value: NOW }))
  state(on, { notes: { shape: 'notes-2', value: [done] }, reading: done.id })
  const ui = await $.ui.mount({ plugin: 'telepathy', component: 'Pane', requestId: 'telepathy-note', surface: 'terminal', props: {} } as any)
  for (const text of ['You asked it to settle', 'Who fixes the login test, and by when', 'Your agent', 'Who owns the login test?', 'Kabir’s side', 'Kabir owns it.', 'Your files used: none'])
    expect((await ui.find({ type: 'Text', text: new RegExp(`^${text.replace(/[?.]/g, '\\$&')}$`) }))?.text).toBe(text)
  await ui.unmount()
})

test('the teammate’s side: how it ended, with everything their agent answered and what was refused', async ($, on) => {
  on('clock.now', () => ({ value: NOW }))
  const note = { ...done, id: 'm_000000000000000000000009', kind: 'note', settled: undefined, question: undefined, question_id: undefined, text: "Settled, as Udayan's agent understood it. Udayan didn't write this.\n\nKabir does it.", from_name: 'Udayan', said: [{ mine: false, text: 'Who owns it?' }, { mine: true, text: 'Kabir owns it.' }], files: ['kabir/owners.md'], refused: [{ tool: 'read', path: '/secret', why: 'outside' }] }
  state(on, { notes: { shape: 'notes-2', value: [note] }, reading: note.id })
  const ui = await $.ui.mount({ plugin: 'telepathy', component: 'Pane', requestId: 'telepathy-note', surface: 'terminal', props: {} } as any)
  for (const text of ['What your agent answered for you in it:', 'Udayan’s agent', 'Who owns it?', 'Your agent', 'Kabir owns it.', 'Your files used: kabir/owners.md', '  /secret  (outside your folders)'])
    expect((await ui.find({ type: 'Text', text: new RegExp(`^${text.replace(/[?.()]/g, '\\$&')}$`) }))?.text).toBe(text)
  await ui.unmount()
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /1 read refused by your locks/ }))?.text).toBe(' · 1 read refused by your locks')
  await band.unmount()
})
