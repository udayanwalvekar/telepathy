// Send on a drafted answer, a typed reply, and Save on what the person lets the team do, when the team's board is slow
// (claude plugin test plugin): the helper goes on with it after the chat stops waiting, so "Not sent" or "Not saved"
// would be untrue. The chat says there's no word yet, and then how it ended.
import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

const NOW = Date.UTC(2026, 11, 22, 8, 30)
const TICK = 50
const card = { from: 'p_kabir', from_name: 'Kabir', reply_to: null, sent_at: NOW, verified: true, mine: false }
const draft = { ...card, id: 'a_m_000000000000000000000002', kind: 'draft', text: 'Sara owns it.', question: 'Who owns the launch?', question_id: 'm_000000000000000000000002', files: [], refused: [] }
const note = { ...card, id: 'm_000000000000000000000003', kind: 'note', text: 'Can your agent stay out of lib/pricing.ts?' }
const item = (id: string, label: string) => ({ id, label, detail: 'What it means.', on: true, team: true, no: false })
const ASK = { type: 'permissions', needed: 'checklist', news: [], team: 'Northwind', owner: 'Meera', email: null, inside: false, terms: 3, items: [item('answers', 'Your agent answers teammates by itself'), item('tasks', 'Teammates can give your agent tasks')] }
const BAND = {
  plugin: 'telepathy',
  component: 'AbovePrompt',
  surface: 'terminal',
  props: { hasSurvey: false, isCollapsed: false, isFocused: true, isWorking: false, maxRows: 20, bodyColumns: 160, scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const
const WAITING = (what: string) => `No word yet on your ${what} to Kabir. It may still go. If it does, its card goes away.`

const SAVING = 'No word yet on whether that was saved. If it was, this card goes away.'
const HELD = ['send-draft', 'reply', 'permissions', 'team-domain']

const cards = (...notes: object[]) => ({ type: 'view', notes })

/** A chat that shows `shown`, on a helper that answers what's sent or saved only when the test says so. */
async function chat([$, on]: Parameters<TestBody>, shown: object) {
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, { HOME: '/Users/meera' })
  const lines: string[] = []
  const asked: { req: number; op: string }[] = []
  const toasts: string[] = []
  let ended = false
  const say = async (...evs: object[]) => {
    for (const ev of evs) lines.push(JSON.stringify(ev) + '\n')
    for (let i = 0; i <= evs.length + 1; i++) await clock.advance(TICK)
  }
  on('fs.exists', () => ({ value: false }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.open', () => ({ value: { token: 'relay-1' } }) as never)
  on('process.read', (async () => {
    while (!lines.length && !ended) await clock.sleep(TICK)
    return { value: lines.length ? { stream: 'stdout', text: lines.shift()! } : { exit: { code: 0 } } }
  }) as never)
  on('process.send', (_, e) => {
    const c = JSON.parse(e.text ?? '')
    if (HELD.includes(c.op)) asked.push(c)
    else if (c.op !== 'hello') lines.push(JSON.stringify({ type: 'result', req: c.req, ok: true }) + '\n')
    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    if (e.text && !e.place) toasts.push(e.text)
    return { value: undefined } as never
  })
  on('ui.focus', { plugin: '*' }, () => ({}))
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await say({ type: 'chat', pid: 4242 }, { type: 'line', state: 'live', me: 'Meera' }, shown)
  const ui = await $.ui.mount(BAND)
  const press = async (key: string) => {
    await clock.advance(2000)
    const p = ui.press({ key })
    for (let i = 0; i < 5; i++) await clock.advance(TICK)
    return p
  }
  return {
    clock, asked, toasts, say, ui, press,
    answer: (i: number, out: object) => say({ type: 'result', req: asked[i]!.req, ...out }),
    end: async () => {
      ended = true
      for (let i = 0; i < 3; i++) await clock.advance(TICK)
    },
  }
}

test('Send on a draft, and the board is slow: no word yet, never "Not sent"; then "Answer sent" when it has gone', async (...kit) => {
  const c = await chat(kit, cards(draft))
  void c.press(`send-${draft.id}`)
  await c.clock.advance(3000)
  expect(c.asked.map(a => a.op)).toEqual(['send-draft'])
  expect(c.toasts).toEqual([])
  await c.clock.advance(20_000)
  expect(c.toasts).toEqual([WAITING('answer')])
  // Pressed again while it's on its way: the helper says it is, and so does the chat.
  void c.press(`send-${draft.id}`)
  await c.clock.advance(3000)
  await c.answer(1, { ok: false, code: 'sending', error: 'That draft is already being sent' })
  expect(c.toasts.slice(1)).toEqual(['Your first answer to Kabir is still on its way. Its card goes away once it’s sent.'])
  await c.answer(0, { ok: true, to: 'Kabir' })
  expect(c.toasts.slice(2)).toEqual(['Answer sent to Kabir.'])
})

test('a slow Send that the board turns away in the end says "Not sent", with the reason', async (...kit) => {
  const c = await chat(kit, cards(draft))
  void c.press(`send-${draft.id}`)
  await c.clock.advance(23_000)
  await c.answer(0, { ok: false, code: 'forbidden', error: 'Kabir isn’t on the team any more' })
  expect(c.toasts).toEqual([WAITING('answer'), 'Not sent: Kabir isn’t on the team any more'])
})

test('the relay ends while it’s on its way: no word yet, said once', async (...kit) => {
  const early = await chat(kit, cards(draft))
  void early.press(`send-${draft.id}`)
  await early.clock.advance(3000)
  await early.end()
  expect(early.toasts).toEqual([WAITING('answer')])
})

test('the relay ends after the chat already said so: nothing more', async (...kit) => {
  const c = await chat(kit, cards(draft))
  void c.press(`send-${draft.id}`)
  await c.clock.advance(23_000)
  await c.end()
  expect(c.toasts).toEqual([WAITING('answer')])
})

test('a typed reply on a slow board: the same words, and its box stays until it has gone', async (...kit) => {
  const c = await chat(kit, cards(note))
  await c.press(`reply-${note.id}`)
  void c.ui.input({ key: `reply-box-${note.id}`, text: 'Yes, all day.', kind: 'submit' })
  await c.clock.advance(23_000)
  expect(c.toasts).toEqual([WAITING('reply')])
  expect((await c.ui.find({ key: `reply-box-${note.id}` }))?.key).toBe(`reply-box-${note.id}`)
  await c.answer(0, { ok: true, to: 'Kabir' })
  expect(c.toasts.slice(1)).toEqual(['Reply sent to Kabir.'])
  expect(await c.ui.find({ key: `reply-box-${note.id}` })).toBe(undefined)
})

test('Save on what you let the team do, and the board is slow: no word yet, never "Not saved"; then what was saved', async (...kit) => {
  const c = await chat(kit, ASK)
  await c.press('perm-row-tasks')
  void c.press('perm-save')
  await c.clock.advance(23_000)
  expect(c.asked.map(a => a.op)).toEqual(['permissions'])
  expect(c.toasts).toEqual([SAVING])
  expect((await c.ui.find({ key: 'perm-row-tasks' }))?.key).toBe('perm-row-tasks')
  await c.answer(0, { ok: true })
  expect(c.toasts.length).toBe(2)
  expect(c.toasts[1]).toMatch(/^Saved\. You don’t allow 1 of the 2\./)
  expect(await c.ui.find({ key: 'perm-row-tasks' })).toBe(undefined)
})

test('a slow Save that the board turns away in the end says "Not saved", with the reason, and the card stays', async (...kit) => {
  const c = await chat(kit, ASK)
  void c.press('perm-save')
  await c.clock.advance(23_000)
  await c.answer(0, { ok: false, code: 'changed', error: 'What the team asks for changed while you were choosing. Look at it again.' })
  expect(c.toasts).toEqual([SAVING, 'Not saved: What the team asks for changed while you were choosing. Look at it again.'])
  expect((await c.ui.find({ key: 'perm-save' }))?.key).toBe('perm-save')
})

test('the owner’s own email, on a slow board: the same', async (...kit) => {
  const c = await chat(kit, { ...ASK, needed: 'domain' })
  void c.ui.input({ key: 'perm-email', text: 'meera@northwind.example', kind: 'submit' })
  await c.clock.advance(23_000)
  expect(c.asked.map(a => a.op)).toEqual(['team-domain'])
  await c.answer(0, { ok: true })
  expect(c.toasts).toEqual([SAVING, 'Saved. People at northwind.example join with one OK.'])
})
