// Speaking up first, in Claude Code (claude plugin test plugin):
//   - Claude changes a file a teammate is on: right after the change it reads who and why, beside the tool's own result;
//     a change that touches nobody, that failed, or whose question got no answer reads as it always did
//   - a heads-up went: the person sees its exact words, a subagent's too; a refused one says nothing
//   - at the other end its card says the sender's agent sent it, and how to stop them; Ask Claude's frame says so too
//   - what the person is told before the first one shows whole, and the helper hears it was on screen
import { expect, mock, test } from 'claude-code/testing'
import type { Engine, TestBody } from 'claude-code/testing'

import { frameNote, receiptWords } from '../hooks/core.js'
import { SPEAK_UP_NOTICE, foldersOf, saidWords } from '../hooks/speak-up.js'

const NOW = Date.UTC(2026, 11, 22, 9, 30)
const MEERA = { id: 'p_meera', name: 'Meera Rao', why: 'area', match: 'src/checkout', project: 'github.com/acme/web' }
const UP = {
  id: 'm_0123456789abcdef01234567',
  from: 'p_kabir',
  from_name: 'Kabir Shah',
  kind: 'note',
  heads_up: true,
  text: 'I’m changing how coupons round in src/checkout, not merged yet.',
  reply_to: null as string | null,
  sent_at: NOW - 4 * 60_000,
  verified: true,
  mine: false,
}
const TOLD = { ...UP, id: 't_speak-up', from: '', from_name: 'Board', kind: 'speak-up', board_line: 'speak-up', heads_up: undefined, verified: false, text: SPEAK_UP_NOTICE }
const BAND = {
  plugin: 'telepathy',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isFocused: true, isWorking: false, maxRows: 20, bodyColumns: 160, scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const

type On = Parameters<TestBody>[1]
type Cmd = { op: string; id?: string; path?: string; req?: number }
type Out = { deny?: string; result?: unknown; context?: readonly string[] }

/** Stands in for the laptop's helper; `tool` is what the tool itself answers. */
function standIn(on: On, { cards = [], answer = () => ({ ok: true }), tool = () => ({ result: 'ran' }) }: { cards?: unknown[]; answer?: (c: Cmd) => Record<string, unknown> | null; tool?: () => unknown } = {}) {
  const clock = mock.clock(on, { now: NOW })
  const lines: string[] = []
  const say = (o: unknown) => void lines.push(JSON.stringify(o) + '\n')
  const s = { ops: [] as Cmd[], toasts: [] as string[], clock }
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
      const a = answer(cmd)
      if (a) say({ type: 'result', req: cmd.req, ...a })
    }
    return { value: undefined }
  })
  on('ui.toast', ($, e) => {
    if (e.text && !e.place) s.toasts.push(e.text)
    return { value: undefined } as never
  })
  on('tool.call', tool as never)
  say({ type: 'chat', pid: 4242 })
  say({ type: 'line', state: 'live', me: 'Udayan' })
  say({ type: 'view', notes: cards })
  return s
}
const start = async ($: Engine, s: { clock: ReturnType<typeof mock.clock> }) => {
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 4; i++) await s.clock.advance(10)
}
/** A tool call that settles only once the helper answered, which takes the clock moving on. */
async function call($: Engine, s: { clock: ReturnType<typeof mock.clock> }, input: Record<string, unknown>, ms = 10) {
  const going = $.tool.call(input as Parameters<typeof $.tool.call>[0])
  for (let i = 0; i < 10; i++) await s.clock.advance(ms)
  return (await going) as Out
}
const EDIT = { tool: 'Edit', file_path: '/work/src/checkout/pay.ts', old_string: 'a', new_string: 'b' }

test('a change that touches a teammate: Claude reads who and why right after it, and the change itself is as it was', async ($, on) => {
  const s = standIn(on, { answer: c => ({ ok: true, ...(c.op === 'touching' ? { touches: [MEERA] } : {}) }) })
  await start($, s)
  const r = await call($, s, EDIT)
  expect(r.result).toBe('ran')
  expect(r.context?.length).toBe(1)
  expect(r.context![0]).toContain('"Meera Rao": in github.com/acme/web, src/checkout is their area')
  expect(r.context![0]).toContain('First, whose project is it?')
  expect(r.context![0]).toContain('telepathy heads-up p_meera "<your words>" --json')
  expect(r.context![0]).toContain('not from a teammate')
  expect(s.ops.filter(o => o.op === 'touching').map(o => o.path)).toEqual(['/work/src/checkout/pay.ts'])
  // A new file counts, a read doesn't ask.
  await call($, s, { tool: 'Write', file_path: '/work/src/checkout/new.ts', content: 'x' })
  await call($, s, { tool: 'Read', file_path: '/work/src/checkout/pay.ts' })
  expect(s.ops.filter(o => o.op === 'touching').length).toBe(2)
})

test('a change made by a command counts too: the helper hears where it ran and since when; one that only reads isn’t asked about', async ($, on) => {
  let readOnly: true | undefined
  const s = standIn(on, { answer: c => ({ ok: true, ...(c.op === 'touching' ? { touches: [MEERA] } : {}) }), tool: () => ({ result: { stdout: '', stderr: '', interrupted: false }, isReadOnly: readOnly }) })
  on('session.cwd', () => ({ value: '/work' }) as never)
  await start($, s)
  const r = await call($, s, { tool: 'Bash', command: "cd /else && sed -i '' 's/floor/ceil/' src/checkout/pay.ts" })
  expect(r.context?.[0]).toContain('"Meera Rao": in github.com/acme/web, src/checkout is their area')
  expect(r.context?.[0]).toContain('a file that changed while your command ran')
  const asked = s.ops.filter(o => o.op === 'touching') as unknown as { dirs: string[]; since: number }[]
  expect(asked.map(o => [o.dirs, o.since])).toEqual([[['/else', '/work'], NOW + 40]])
  readOnly = true
  expect((await call($, s, { tool: 'Bash', command: 'git status' })).context).toBe(undefined)
  expect(s.ops.filter(o => o.op === 'touching').length).toBe(1)
})

test('the folders a command worked in', () => {
  expect(foldersOf('/w', 'ls')).toEqual(['/w'])
  expect(foldersOf('/w', 'cd api && git -C "/a b/c" pull; (cd ~/x)')).toEqual(['/w/api', '/a b/c', '~/x'])
  expect(foldersOf('/w', 'cd "$DIR" && cd $(pwd)')).toEqual(['/w'])
})

test('a change that touches nobody reads as it always did', async ($, on) => {
  const s = standIn(on, { answer: () => ({ ok: true, touches: [] }) })
  await start($, s)
  const r = await call($, s, EDIT)
  expect(r).toMatchObject({ result: 'ran' })
  expect(r.context).toBe(undefined)
  expect(s.ops.filter(o => o.op === 'touching').length).toBe(1) // it was asked
})

test('the helper says nothing: the change goes through all the same, and Claude reads nothing extra', async ($, on) => {
  const s = standIn(on, { answer: c => (c.op === 'touching' ? null : { ok: true }) })
  await start($, s)
  const r = await call($, s, EDIT, 500)
  expect(r.result).toBe('ran')
  expect(r.context).toBe(undefined)
  expect(s.ops.filter(o => o.op === 'touching').length).toBe(1)
})

test('a change that was refused says nothing about anyone and isn’t asked about, so the next try is', async ($, on) => {
  let ran = false
  const s = standIn(on, { answer: () => ({ ok: true, touches: [MEERA] }), tool: () => (ran ? { result: 'ran' } : { deny: 'Not here' }) })
  await start($, s)
  const r = await call($, s, EDIT)
  expect(r.deny ?? '').toContain('Not here')
  expect(r.context).toBe(undefined)
  expect(s.ops.filter(o => o.op === 'touching').length).toBe(0)
  ran = true
  expect((await call($, s, EDIT)).context?.[0]).toContain('Meera Rao')
})

test('a heads-up went: the person sees its exact words; a refused one, and other commands, say nothing', async ($, on) => {
  const said = saidWords('Meera Rao', 'I’m changing how coupons round in src/checkout.')
  let stdout = JSON.stringify({ ok: true, id: 'm_1', said })
  const s = standIn(on, { tool: () => ({ result: { stdout, stderr: '', interrupted: false } }) })
  await start($, s)
  const cmd = { tool: 'Bash', command: 'telepathy heads-up p_meera "I’m changing how coupons round in src/checkout." --json' }
  await call($, s, cmd)
  expect(s.toasts).toEqual([said])
  await call($, s, { ...cmd, agentId: 'a1' })
  expect(s.toasts.length).toBe(2)
  const long = saidWords('Meera Rao', 'I’m changing pay.ts. '.repeat(19).trim()) // the longest that can go
  stdout = long + '\n' // without --json
  await call($, s, cmd)
  expect(s.toasts[2]).toBe(long)
  stdout = JSON.stringify({ status: 'error', code: 'heads-up-muted', message: 'Not sent' })
  await call($, s, cmd)
  expect(s.toasts.length).toBe(3)
  // Two sent by one command: both are said.
  const other = saidWords('Kabir Shah', 'I’m moving lib/pricing.ts.')
  stdout = [JSON.stringify({ ok: true, said }), JSON.stringify({ ok: true, said: other })].join('\n') + '\n'
  await call($, s, cmd)
  expect(s.toasts.slice(3)).toEqual([said, other])
  stdout = said
  await call($, s, { tool: 'Bash', command: 'cat notes.txt' })
  expect(s.toasts.length).toBe(5)
})

test('at the other end: the card names their agent, and opened, says it came by itself and how to stop them', async ($, on) => {
  const s = standIn(on, { cards: [UP] })
  on('ui.open', () => ({ value: { isPlaced: true } }) as never)
  await start($, s)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^Kabir Shah’s agent$/ }))?.text).toBe('Kabir Shah’s agent')
  expect((await ui.find({ type: 'Text', text: /^ · heads-up · 4m$/ }))?.text).toBe(' · heads-up · 4m')
  expect((await ui.find({ key: `reply-${UP.id}` }))?.key).toBe(`reply-${UP.id}`)
  // Opened with Read: its pane says it came by itself, and what stops them.
  const pressed = ui.press({ key: `read-${UP.id}` })
  for (let i = 0; i < 10; i++) await s.clock.advance(10)
  await pressed
  const pane = await $.ui.mount({ plugin: 'telepathy', component: 'Pane', requestId: 'telepathy-note', props: {}, surface: 'terminal' } as never)
  expect((await pane.find({ type: 'Text', text: /sent this by itself/ }))?.text).toContain('To stop these, tell Claude to mute heads-ups from them.')
  await pane.unmount()
  await ui.unmount()
  const framed = frameNote(UP)
  expect(framed).toContain('heads-up, which their agent sent by itself: nobody typed it')
  expect(frameNote({ ...UP, heads_up: undefined })).toContain('kind: note')
  expect(receiptWords({ to_name: 'Meera Rao', kind: 'note', how: 'read', heads_up: true })).toBe('Meera read your heads-up')
})

test('the person is told before the first one: the whole sentence, with Done only, and the helper hears it was on screen', async ($, on) => {
  const s = standIn(on, { cards: [TOLD] })
  await start($, s)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^Your Claude now gives/ }))?.text).toBe(SPEAK_UP_NOTICE)
  expect((await ui.find({ key: 'done-t_speak-up' }))?.key).toBe('done-t_speak-up')
  expect(await ui.find({ key: 'reply-t_speak-up' })).toBe(undefined)
  for (let i = 0; i < 5; i++) await s.clock.advance(10)
  expect(s.ops.filter(o => o.op === 'shown').map(o => o.id)).toEqual(['t_speak-up'])
  await ui.unmount()
})
