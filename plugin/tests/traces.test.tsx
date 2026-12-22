// Traces in the add-on (claude plugin test plugin): each turn of the main conversation is told to the helper, which
// keeps a random id for what that turn sends, and never holds a turn up; and the one card that tells the person about
// traces shows its whole text, with Done and nothing else.
import { expect, test } from 'claude-code/testing'

const NOW = Date.UTC(2026, 11, 22, 8, 30)
// Stands in for the real notice (src/trace.js TRACE_NOTICE), which the helper sends: any long text, shown whole.
const NOTICE = `First words of a long line from the board. ${'It goes on for a while so that it has to wrap. '.repeat(6)}Its very last words.`

const settle = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise(r => setTimeout(r, 5))
}

let drawing = false
/** A chat whose relay is up and never answers: what it was sent, and a way to start the chat. */
function quietHelper(on: any, send: (text: string) => unknown) {
  const pieces: unknown[] = [{ stream: 'stdout', text: '{"type":"chat","pid":4242}\n' }]
  on('clock.now', () => ({ value: NOW }))
  // The helper's own 20 seconds never pass here, so a turn that waited for its answer would hang.
  on('clock.after', () => new Promise(() => {}))
  on('clock.sleep', () => new Promise(() => {}))
  // Drawing the band needs this clock, so it works as usual once a test draws.
  on('clock.every', ($: unknown, e: never, next: (e: never) => unknown) => (drawing ? next(e) : { value: undefined }))
  on('fs.exists', () => ({ value: false }))
  on('session.start', ($: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('process.open', () => ({ value: { token: 'relay-1' } }))
  on('process.read', () => (pieces.length ? { value: pieces.shift() } : new Promise(() => {})))
  on('process.send', ($: unknown, e: { text: string }) => ({ value: send(e.text) }))
}

test('each turn of the main conversation is told to the helper, and no turn waits for it', async ($, on) => {
  const sent: string[] = []
  quietHelper(on, text => void sent.push(text))
  on('turn.start', ($, e) => ({ turnId: e.turnId }) as never)
  await $.session.start({ cwd: '/x', isInteractive: true, source: 'startup' } as never)
  await settle(() => sent.some(s => s.includes('"hello"')))
  const turns = () => sent.filter(s => s.includes('"op":"turn"')).map(s => JSON.parse(s))
  // The helper never answers: the turn starts all the same.
  const first = await Promise.race([$.turn.start({ turnId: 't1', text: 'ship it' } as never), new Promise(r => setTimeout(() => r('held up'), 1500))])
  expect(first).not.toBe('held up')
  await settle(() => turns().length === 1)
  expect(turns().length).toBe(1)
  // Nothing of the turn goes with it.
  expect(Object.keys(turns()[0]).sort().join()).toBe('op,req')
  // A subagent's run isn't a turn of the person's.
  await $.turn.start({ turnId: 't2', text: 'look around', agentId: 'a1' } as never)
  await new Promise(r => setTimeout(r, 40))
  expect(turns().length).toBe(1)
})

test('a helper that can’t be reached never fails a turn', async ($, on) => {
  let tried = 0
  quietHelper(on, text => {
    if (text.includes('"op":"turn"')) {
      tried++
      throw new Error('the relay is gone')
    }
  })
  on('turn.start', ($, e) => ({ turnId: e.turnId }) as never)
  await $.session.start({ cwd: '/x', isInteractive: true, source: 'startup' } as never)
  await new Promise(r => setTimeout(r, 60))
  const out = await $.turn.start({ turnId: 't1', text: 'ship it' } as never)
  expect((out as { turnId?: string }).turnId).toBe('t1')
  await settle(() => tried === 1)
  expect(tried).toBe(1)
})

for (const [id, board_line, what] of [['t_trace', 'trace', 'the card about traces'], ['t_day_2026-12-21', 'trace-day', 'the owner’s card about yesterday']] as const)
test(`${what}: its whole text, Done, and no Read, Reply, Ask Claude, Later or Dismiss`, async ($, on) => {
  const note = { id, from: 'p_me', from_name: 'Telepathy', kind: 'trace', text: NOTICE, reply_to: null, sent_at: NOW, verified: false, mine: false, board_line }
  on('clock.now', () => ({ value: NOW + 60_000 }))
  on('state.get', ($, e, next) =>
    e.plugin === 'telepathy' && e.key === 'notes' ? { value: { value: { shape: 'notes-2', value: [note] }, version: 1 } } : next(e),
  )
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({
      plugin: 'telepathy',
      component: 'AbovePrompt',
      props: { hasSurvey: false, isCollapsed: false, isFocused: true, isWorking: false, maxRows: 20, bodyColumns: 80, scroll: { offset: 0, bodyRows: 20 }, view: {} },
      surface,
    } as never)
    const text = (await ui.find({ type: 'Text', text: /First words of a long line/ })) as { text?: string; props?: { wrap?: string } }
    expect(text?.text).toBe(NOTICE)
    expect(text?.props?.wrap ?? 'wrap').toBe('wrap')
    expect((await ui.find({ key: `done-${id}` }))?.key).toBe(`done-${id}`)
    for (const key of ['read', 'reply', 'ask', 'later', 'dismiss']) expect(await ui.find({ key: `${key}-${id}` })).toBe(undefined)
    expect(await ui.find({ type: 'Text', text: /proof didn’t check out/ })).toBe(undefined)
    await ui.unmount()
  }
})

test('the helper hears that the card about traces is on screen when it is, not while other cards keep it off', async ($, on) => {
  const sent: string[] = []
  quietHelper(on, text => void sent.push(text))
  const trace = { id: 't_trace', from: '', from_name: 'Board', kind: 'trace', text: NOTICE, reply_to: null, sent_at: NOW, verified: false, mine: false, board_line: 'trace' }
  const older = [1, 2, 3].map(i => ({ id: `n${i}`, from: 'p_k', from_name: 'Kabir', kind: 'note', text: `note ${i}`, reply_to: null, sent_at: NOW - i, verified: true, mine: false }))
  let notes: unknown[] | null = null // the chat's own, until it has started
  on('state.get', ($, e, next) =>
    notes && e.plugin === 'telepathy' && e.key === 'notes' ? { value: { value: { shape: 'notes-2', value: notes }, version: 1 } } : next(e),
  )
  const shown = () => sent.filter(s => s.includes('"op":"shown"')).map(s => JSON.parse(s).id)
  const draw = async () => {
    const ui = await $.ui.mount({
      plugin: 'telepathy',
      component: 'AbovePrompt',
      props: { hasSurvey: false, isCollapsed: false, isFocused: true, isWorking: false, maxRows: 20, bodyColumns: 80, scroll: { offset: 0, bodyRows: 20 }, view: {} },
      surface: 'terminal',
    } as never)
    await new Promise(r => setTimeout(r, 40))
    await ui.unmount()
  }
  await $.session.start({ cwd: '/x', isInteractive: true, source: 'startup' } as never)
  await settle(() => sent.some(s => s.includes('"hello"')))
  drawing = true
  // The owner's day is the same kind of card, and says nothing about whether anyone was told.
  notes = [{ ...trace, id: 't_day_2026-12-21', board_line: 'trace-day' }]
  await draw()
  expect(shown().length).toBe(0)
  notes = [...older, trace]
  await draw()
  expect(shown().length).toBe(0)
  notes = [trace]
  await draw()
  expect(shown().join()).toBe('t_trace')
  await draw()
  expect(shown().length).toBe(1)
  drawing = false
})
