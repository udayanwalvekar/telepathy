// Beside tidy (github.com/udayanwalvekar/tidy) in Claude Code (claude plugin test plugin):
//   - tidy says it has room (its `seat`): nothing of Telepathy's is above the prompt; its count and its cards are drawn
//     for tidy's ✦ and side panel, with the same buttons; no tidy, or no room: the cards are above the prompt as before
//   - tools off, or notes that can't arrive, is a line under the prompt then, gone when it's over
//   - a note that comes is said once, not what waited when the chat opened, nor one the open panel already shows
//   - Read opens the note on its own card, and closes it there
import { expect, mock, test } from 'claude-code/testing'
import type { Engine, TestBody } from 'claude-code/testing'

import { arrivedWords, hasWords } from '../hooks/core.js'

type On = Parameters<TestBody>[1]
const NOW = Date.UTC(2026, 11, 23, 8, 30)
const NOTE = {
  id: 'm_0123456789abcdef01234567',
  from: 'p_kabir',
  from_name: 'Kabir Shah',
  kind: 'question',
  text: 'Is Atlas live?\nI want to switch the pricing page over tonight.',
  reply_to: null as string | null,
  sent_at: NOW - 4 * 60_000,
  verified: true,
  mine: false,
}
const HEADS_UP = { ...NOTE, id: 'm_1123456789abcdef01234567', from_name: 'Meera Iyer', kind: 'note', heads_up: true, text: 'Coupons round differently now.' }
const BAND = {
  plugin: 'telepathy',
  component: 'AbovePrompt',
  surface: 'terminal',
  props: { hasSurvey: false, isCollapsed: false, isFocused: false, isWorking: false, maxRows: 20, bodyColumns: 140, scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const
const PANEL = {
  plugin: 'tidy',
  component: 'Pane',
  requestId: 'tidy-name',
  surface: 'terminal',
  props: { title: 'This chat', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

// tidy, as far as Telepathy can tell: it has room, and its panel holds Telepathy's count and cards.
const tidy = {
  name: 'tidy',
  register(on: On) {
    on('ui.render', { plugin: 'tidy', component: 'seat' }, async ($, e, next) => {
      const { Text } = $.ui.resolve(e)
      return (await $.env.get('ROOM')) === 'yes' ? <Text>yes</Text> : next(e)
    })
    on('ui.render', { component: 'Pane', requestId: 'tidy-name' }, async ($, e) => {
      const { Box, Text } = $.ui.resolve(e)
      return (
        <Box flexDirection="column">
          <Text>count:</Text>
          {await $.ui.render({ plugin: 'telepathy', component: 'badge', props: {} })}
          {await $.ui.render({ plugin: 'telepathy', component: 'messages', props: { columns: 55, isFocused: e.props.isFocused } })}
        </Box>
      )
    })
  },
}
const WITH = { plugins: [tidy] }

type Stand = { room: string; ops: { op: string; id?: string; how?: string; text?: string }[]; toasts: string[]; status: (string | undefined)[]; opened: string[]; say: (o: unknown) => Promise<void>; clock: ReturnType<typeof mock.clock> }
/** Stands in for the laptop's helper and Claude Code around the add-on (as tasks.test.tsx does). */
async function start($: Engine, on: On, room = 'yes', notes: unknown[] = [NOTE]): Promise<Stand> {
  const clock = mock.clock(on, { now: NOW })
  const lines: string[] = []
  const put = (o: unknown) => void lines.push(JSON.stringify(o) + '\n')
  const settle = async () => {
    for (let i = 0; i < 6; i++) await clock.advance(10)
  }
  const s: Stand = { room, ops: [], toasts: [], status: [], opened: [], clock, say: async o => (put(o), settle()) }
  on('env.get', (_, e) => ({ value: e.name === 'ROOM' ? s.room : undefined }) as never)
  on('fs.exists', () => ({ value: false }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.open', () => ({ value: { token: 'relay-1' } }) as never)
  on('process.read', (async () => {
    while (!lines.length) await clock.sleep(10)
    return { value: { stream: 'stdout', text: lines.shift()! } }
  }) as never)
  on('process.send', (_, e) => {
    const cmd = JSON.parse(e.text)
    if (cmd.op !== 'hello') {
      s.ops.push(cmd)
      put({ type: 'result', req: cmd.req, ok: true, to: 'Kabir Shah' })
    }
    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    if (e.text && !e.place) s.toasts.push(e.text)
    return { value: undefined } as never
  })
  on('ui.status', (_, e) => {
    s.status.push((e as { text?: string }).text)
    return { value: undefined } as never
  })
  on('ui.open', (_, e) => {
    s.opened.push(e.id)
    return { value: { isPlaced: true } } as never
  })
  on('ui.close', () => ({ value: undefined }))
  on('ui.focus', () => ({ value: undefined }) as never)
  put({ type: 'chat', pid: 4242 })
  put({ type: 'line', state: 'live', me: 'Udayan' })
  put({ type: 'view', notes })
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await settle()
  return s
}
const shown = async ($: Engine, what: typeof BAND | typeof PANEL) => {
  const ui = await $.ui.mount(what as never)
  const all = JSON.stringify(await ui.drawn())
  await ui.unmount()
  return all
}
/** Presses a button of the cards in tidy's panel, and lets the helper's answers arrive. */
async function press($: Engine, s: Stand, key: string) {
  const ui = await $.ui.mount(PANEL as never)
  const pressed = ui.press({ key, plugin: 'telepathy' })
  for (let i = 0; i < 10; i++) await s.clock.advance(10)
  await pressed
  await ui.unmount()
}

test('with room in tidy: nothing above the prompt; its count and cards are in tidy’s panel', WITH, async ($, on) => {
  const s = await start($, on, 'yes', [NOTE, HEADS_UP])
  expect(await shown($, BAND)).not.toContain('Kabir')
  const panel = await shown($, PANEL)
  expect(panel).toMatch(/count:.*"2"/)
  expect(panel).toContain('Kabir Shah')
  expect(panel).toContain('Is Atlas live?')
  for (const key of ['read', 'reply', 'ask', 'later']) expect(panel).toContain(`${key}-${NOTE.id}`)
  expect(panel).not.toContain('▌')
  await s.say({ type: 'view', notes: [] })
  const empty = await shown($, PANEL)
  expect(empty).not.toMatch(/"\d"/)
  expect(empty).not.toContain('Kabir')
})

test('no tidy, or a tidy with no room: the cards are above the prompt, and nothing is said twice', WITH, async ($, on) => {
  const s = await start($, on, '')
  const band = await shown($, BAND)
  expect(band).toContain('Kabir Shah')
  expect(band).toContain('▌')
  await s.say({ type: 'view', notes: [NOTE, HEADS_UP] })
  await s.clock.advance(1000)
  await s.say({ type: 'line', state: 'cut-off' })
  expect(await shown($, BAND)).toContain('cut off from the team')
  expect(s.toasts).toEqual([])
  expect(s.status.filter(Boolean)).toEqual([])
})

test('a note that comes is said once: not what waited at the start, nor what the open panel shows', WITH, async ($, on) => {
  const s = await start($, on)
  await shown($, BAND)
  await s.clock.advance(1000)
  expect(s.toasts).toEqual([])
  await s.say({ type: 'view', notes: [NOTE, HEADS_UP] })
  await s.clock.advance(1000)
  expect(s.toasts).toEqual(['A heads-up from Meera’s agent. Click ✦ to see it.'])
  await s.say({ type: 'view', notes: [HEADS_UP] })
  await s.say({ type: 'view', notes: [NOTE, HEADS_UP] }) // back from Later: known already
  await s.clock.advance(1000)
  expect(s.toasts.length).toBe(1)
  const ui = await $.ui.mount(PANEL as never)
  await s.say({ type: 'view', notes: [NOTE, HEADS_UP, { ...NOTE, id: 'm_2123456789abcdef01234567' }] })
  await ui.redraw()
  await s.clock.advance(1000)
  await ui.unmount()
  expect(s.toasts.length).toBe(1)
})

test('a note that comes while the row above the prompt is folded: how to bring the ✦ back is said', WITH, async ($, on) => {
  const s = await start($, on, 'yes', [])
  await shown($, { ...BAND, props: { ...BAND.props, isCollapsed: true } } as never)
  await s.say({ type: 'view', notes: [NOTE] })
  await s.clock.advance(1000)
  expect(s.toasts).toEqual(['Kabir asks you something. Click “plugin panel hidden”, then ✦, to see it.'])
})

test('a laptop cut off from the team is a line under the prompt, and goes when it’s back', WITH, async ($, on) => {
  const s = await start($, on)
  await shown($, BAND)
  await s.say({ type: 'line', state: 'cut-off' })
  expect(await shown($, BAND)).not.toContain('cut off')
  expect(s.status.at(-1)).toBe('this laptop was cut off from the team. Notes no longer arrive here.')
  await s.say({ type: 'line', state: 'live', me: 'Udayan' })
  await shown($, BAND)
  expect(s.status.at(-1)).toBe(undefined)
})

test('a wrong clock, or a key the board no longer takes, is said too, and goes when it’s back', WITH, async ($, on) => {
  const s = await start($, on)
  await shown($, BAND)
  await s.say({ type: 'line', state: 'offline', why: 'clock' })
  await shown($, BAND)
  expect(s.status.at(-1)).toMatch(/clock is off by more than a minute.*Set it right and they come within a minute/)
  await s.say({ type: 'line', state: 'live', me: 'Udayan' })
  await shown($, BAND)
  expect(s.status.at(-1)).toBe(undefined)
  await s.say({ type: 'line', state: 'offline', why: 'bad-key' })
  await shown($, BAND)
  expect(s.status.at(-1)).toMatch(/doesn’t accept this laptop’s key any more/)
  await s.say({ type: 'line', state: 'offline' })
  await shown($, BAND)
  expect(s.status.at(-1)).toBe(undefined)
})

test('tools off and cut off at the same time: both are said, what to do first', WITH, async ($, on) => {
  on('state.get', ($, e, next) =>
    e.plugin === 'telepathy' && e.key === 'lock' ? ({ value: { value: { shape: 'lock-1', value: { on: true, entering: null, person: [], turn: null } }, version: 1 } } as never) : next(e),
  )
  const s = await start($, on)
  await s.say({ type: 'line', state: 'cut-off' })
  await shown($, BAND)
  expect(s.status.at(-1)).toMatch(/^Tools are off until you type your own message.*cut off from the team/)
  s.room = ''
  const band = await shown($, BAND)
  expect(band).toContain('Tools are off')
  expect(band).toContain('cut off from the team')
})

test('another screen on the same chat, without the ✦, changes nothing said in the terminal', WITH, async ($, on) => {
  const s = await start($, on)
  await s.say({ type: 'line', state: 'cut-off' })
  await shown($, BAND)
  s.room = ''
  expect(await shown($, { ...BAND, surface: 'desktop' } as never)).toContain('Kabir')
  expect(s.status.at(-1)).toMatch(/cut off from the team/)
  await s.say({ type: 'view', notes: [NOTE, HEADS_UP] })
  await s.clock.advance(1000)
  expect(s.toasts).toEqual(['A heads-up from Meera’s agent. Click ✦ to see it.'])
})

test('Read opens the note on its card in the panel, taken by this chat, and Show less closes it', WITH, async ($, on) => {
  const s = await start($, on)
  await press($, s, `read-${NOTE.id}`)
  expect(s.ops.map(o => `${o.op}:${o.how ?? ''}`)).toEqual(['take:read'])
  expect(s.opened).toEqual([]) // no second panel
  let panel = await shown($, PANEL)
  expect(panel).toContain('I want to switch the pricing page over tonight.')
  expect(panel).toContain('Proof checked')
  expect(panel).toContain('Show less')
  await press($, s, `read-${NOTE.id}`)
  panel = await shown($, PANEL)
  expect(panel).not.toContain('Proof checked')
  expect(s.ops.length).toBe(1)
})

test('Reply in the panel: the note stays in sight, the box replaces its buttons, and Enter sends it', WITH, async ($, on) => {
  const s = await start($, on)
  await press($, s, `reply-${NOTE.id}`)
  const ui = await $.ui.mount(PANEL as never)
  const panel = JSON.stringify(await ui.drawn())
  expect(panel).toContain('Is Atlas live?')
  expect(panel).toContain(`reply-box-${NOTE.id}`)
  expect(panel).toContain(`cancel-${NOTE.id}`)
  expect(panel).not.toContain(`later-${NOTE.id}`)
  expect(panel).toContain('press ctrl+x tab, then type') // the panel hasn't the keyboard: typing would go to Claude
  const sent = ui.input({ key: `reply-box-${NOTE.id}`, text: 'Yes, since six', plugin: 'telepathy' })
  for (let i = 0; i < 10; i++) await s.clock.advance(10)
  await sent
  await ui.unmount()
  expect(s.ops.at(-1)).toMatchObject({ op: 'reply', id: NOTE.id, text: 'Yes, since six' })
})

test('the count is what the panel shows: a question it holds back is not counted', WITH, async ($, on) => {
  const s = await start($, on)
  await s.say({ type: 'permissions', needed: 'summary', team: 'Plant Shop', owner: 'Meera Iyer', terms: 1, items: [{ id: 'answers', team: true, label: 'Your agent can answer teammates', detail: 'x' }] })
  expect(await shown($, PANEL)).toMatch(/count:.*"2"/)
  await press($, s, `reply-${NOTE.id}`) // a box is open: the question waits
  const panel = await shown($, PANEL)
  expect(panel).not.toContain('Plant Shop')
  expect(panel).toMatch(/count:.*"1"/)
})

test('what’s said when a note comes: who, and what it is', () => {
  const said = (o: object) => arrivedWords([{ ...NOTE, ...o }])
  expect(arrivedWords([])).toBe(null)
  expect(said({})).toBe('Kabir asks you something. Click ✦ to see it.')
  expect(said({ kind: 'note' })).toBe('Kabir sent you a note. Click ✦ to see it.')
  expect(said({ kind: 'task' })).toBe('Kabir has a task for you. Click ✦ to see it.')
  expect(said({ kind: 'draft' })).toBe('An answer for Kabir waits for your yes. Click ✦ to see it.')
  expect(said({ verified: false })).toBe('A note whose proof didn’t check out. Click ✦ to see it.')
  expect(said({ board_line: 'joined' })).toBe('News from the board. Click ✦ to see it.')
  expect(arrivedWords([NOTE, HEADS_UP])).toBe('2 new messages. Click ✦ to see them.')
  expect(arrivedWords([NOTE], true)).toBe('Kabir asks you something. Click “plugin panel hidden”, then ✦, to see it.')
  expect(hasWords({ type: 'Text', children: ['yes'] })).toBe(true)
  expect(hasWords({ type: 'Box', children: [] })).toBe(false)
  expect(hasWords(undefined)).toBe(false)
})
