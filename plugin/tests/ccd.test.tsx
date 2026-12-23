// The card about ccd (claude plugin test plugin): its words whole, three buttons and what each one tells the helper; the line
// to paste, with what it does, once they pressed Set it up; the same in tidy's panel.
import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

type On = Parameters<TestBody>[1]
const NOW = Date.UTC(2026, 11, 23, 9, 30)
const OFFER = {
  id: 't_ccd', from: '', from_name: 'Board', kind: 'ccd', board_line: 'ccd', reply_to: null as string | null, sent_at: NOW, verified: false, mine: false,
  text: 'All of it.',
  ccd: { at: 'offer', head: 'Your Claude account ran out. Have another one?', then: ['ccd, a free tool, holds all your Claude accounts. Your agent uses one with usage left.'] } as Record<string, unknown>,
}
const LINE = 'curl -fsSL https://raw.githubusercontent.com/udayanwalvekar/ccd/main/ccd.sh | bash'
const GOING = { ...OFFER, ccd: { at: 'going', head: 'Copied. Paste this in a new terminal tab:', line: LINE, then: ['It installs ccd, then offers to add your other accounts.'] } }
const BAND = { plugin: 'telepathy', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false, isCollapsed: false, isFocused: true, isWorking: false, maxRows: 20, bodyColumns: 160, scroll: { offset: 0, bodyRows: 20 }, view: {} } } as const
const PANEL = { plugin: 'tidy', component: 'Pane', requestId: 'tidy-name', surface: 'terminal', props: { title: 'This chat', isFocused: true, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } } as const
// tidy, as far as Telepathy can tell: it has room, and its panel holds Telepathy's cards.
const tidy = {
  name: 'tidy',
  register(on: On) {
    on('ui.render', { plugin: 'tidy', component: 'seat' }, ($, e) => {
      const { Text } = $.ui.resolve(e)
      return <Text>yes</Text>
    })
    on('ui.render', { component: 'Pane', requestId: 'tidy-name' }, async $ => $.ui.render({ plugin: 'telepathy', component: 'messages', props: { columns: 55, isFocused: true } }))
  },
}

type Cmd = { op: string; do?: string; req?: number }
function standIn(on: On, card: unknown, ok = true) {
  const clock = mock.clock(on, { now: NOW })
  const lines: string[] = []
  const say = (o: unknown) => void lines.push(JSON.stringify(o) + '\n')
  const s = { ops: [] as Cmd[], toasts: [] as string[], clock, view: async (notes: unknown[]) => (say({ type: 'view', notes }), void (await clock.advance(30)), void (await clock.advance(1000))) }
  on('fs.exists', () => ({ value: false }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('process.open', () => ({ value: { token: 'relay-1' } }) as never)
  on('process.read', (async () => {
    while (!lines.length) await clock.sleep(10)
    return { value: { stream: 'stdout', text: lines.shift()! } }
  }) as never)
  on('process.send', ($, e) => {
    const cmd = JSON.parse(e.text) as Cmd
    if (cmd.op !== 'hello') {
      s.ops.push(cmd)
      say({ type: 'result', req: cmd.req, ok, ...(ok ? {} : { error: 'No.' }) })
    }
    return { value: undefined }
  })
  on('ui.toast', ($, e) => {
    if (e.text && !e.place) s.toasts.push(e.text)
    return { value: undefined } as never
  })
  say({ type: 'chat', pid: 4242 })
  say({ type: 'line', state: 'live', me: 'Udayan' })
  say({ type: 'view', notes: [card] })
  return s
}

for (const [where, what, how] of [['above the prompt', BAND, {}], ['in tidy’s panel', PANEL, { plugins: [tidy] }]] as const) {
  test(`ccd, offered ${where}: the whole of it, and each button tells the helper once`, how, async ($, on) => {
    const s = standIn(on, OFFER)
    await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
    for (let i = 0; i < 4; i++) await s.clock.advance(10)
    const ui = await $.ui.mount(what as never)
    const words = (await ui.find({ type: 'Text', text: /Your agent uses one with usage left\./ })) as { props?: { wrap?: string } } | undefined
    expect(words?.props?.wrap).toBe('wrap')
    expect(await ui.find({ type: 'Text', text: /proof didn’t check out/ })).toBe(undefined)
    for (const [key, label] of [['ccd-start', 'Set it up'], ['ccd-later', 'Remind me in a week'], ['ccd-never', 'Don’t ask again']] as const) {
      expect(((await ui.find({ key })) as { props?: { label?: string } } | undefined)?.props?.label).toBe(label)
      const pressed = ui.press({ key, plugin: 'telepathy' })
      for (let i = 0; i < 6; i++) await s.clock.advance(10)
      await pressed
    }
    expect(s.ops.filter(o => o.op === 'ccd').map(o => o.do)).toEqual(['start', 'later', 'never'])
    expect(s.toasts).toEqual(['It comes back in a week.', 'You won’t be asked about ccd again.'])
    await ui.unmount()
  })

  test(`ccd, being set up ${where}: the line to paste, what it does, and no second offer`, how, async ($, on) => {
    const s = standIn(on, GOING)
    await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
    for (let i = 0; i < 4; i++) await s.clock.advance(10)
    const ui = await $.ui.mount(what as never)
    for (const text of [/^Copied\. Paste this in a new terminal tab:$/, /raw\.githubusercontent\.com\/udayanwalvekar\/ccd\/main\/ccd\.sh \| bash$/, /offers to add your other accounts/]) expect(!!(await ui.find({ type: 'Text', text }))).toBe(true)
    expect(await ui.find({ key: 'ccd-start' })).toBe(undefined)
    expect(!!(await ui.find({ key: 'ccd-later' })) && !!(await ui.find({ key: 'ccd-never' })) && !(await ui.find({ key: 'ccd-done' }))).toBe(true)
    await ui.unmount()
  })
}

test('the helper couldn’t do it: said, and nothing else', async ($, on) => {
  const s = standIn(on, OFFER, false)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 4; i++) await s.clock.advance(10)
  const ui = await $.ui.mount(BAND as never)
  const pressed = ui.press({ key: 'ccd-later', plugin: 'telepathy' })
  for (let i = 0; i < 6; i++) await s.clock.advance(10)
  await pressed
  expect(s.toasts).toEqual(['No.'])
  await ui.unmount()
})

test('with tidy, a reminder a week later and “ccd is there now” are said; what they pressed themselves isn’t', { plugins: [tidy] }, async ($, on) => {
  const s = standIn(on, OFFER)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 6; i++) await s.clock.advance(10)
  await (await $.ui.mount(BAND as never)).unmount() // drawn once: tidy has room, so the cards are behind its ✦
  await s.view([GOING])
  expect(s.toasts).toEqual([])
  await s.view([{ ...OFFER, ccd: { at: 'ready', head: 'ccd is set up.' } }])
  expect(s.toasts).toEqual(['ccd is set up. Your agent uses it now.'])
  await s.view([])
  await s.view([{ ...OFFER, sent_at: NOW + 7 * 86_400_000 }])
  expect(s.toasts.length).toBe(2)
  expect(s.toasts[1]).toContain('A way for your agent to keep answering.')
})
