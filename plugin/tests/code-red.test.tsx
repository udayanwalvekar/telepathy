// Code Red in a chat (claude plugin test plugin): `/code-red off` goes through the laptop's helper, and through the
// telepathy command when the helper can't; its answer is a toast. It works while the chat's tools are off and leaves
// that lock alone. On goes only through the command, which asks for Touch ID. A change made elsewhere is said once, as news.
import { expect, test } from 'claude-code/testing'

const NOW = Date.UTC(2026, 11, 22, 8, 30)
const STATE = { on: true, version: 3, activation: 'cr_aa', changed_at: NOW - 3_600_000, by: 'Udayan', by_me: false, key: null }
const OFF = { ...STATE, on: false, version: 4, changed_at: NOW - 1000, by: 'Kabir Shah', by_me: true }
type Cmd = { req: number; op: string; do?: string }
type Kit = Parameters<Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>>
const later = (ms: number) => new Promise(r => (globalThis as unknown as { setTimeout: (f: () => void, ms: number) => void }).setTimeout(() => r(undefined), ms))

/** A chat attached to a stand-in helper: `answer` says what it replies to each command (undefined: nothing). */
async function chat([$, on]: Kit, { answer, ran, attached = true }: { answer?: (c: Cmd) => object | undefined; ran?: () => string; attached?: boolean }) {
  const toasts: string[] = []
  const asked: Cmd[] = []
  const runs: string[][] = []
  const pieces: unknown[] = []
  let wake: (() => void) | undefined
  const say = (o: object) => {
    pieces.push({ stream: 'stdout', text: JSON.stringify(o) + '\n' })
    wake?.()
  }
  let registered: { name?: string; immediate?: boolean } = {}
  on('clock.now', () => ({ value: NOW }))
  on('clock.sleep', () => new Promise(() => {}) as never)
  on('clock.every', () => ({ value: undefined }))
  on('fs.exists', () => ({ value: false }))
  on('tool.call', () => ({ result: 'ran' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => {
    registered = e as never
    return { value: { command: 'code-red' } } as never
  })
  on('process.open', () => {
    if (!attached) throw new Error('no helper here')
    return { value: { token: 'relay-1' } } as never
  })
  on('process.read', async () => {
    while (!pieces.length) await new Promise<void>(r => (wake = () => r()))
    return { value: pieces.shift() } as never
  })
  on('process.send', (_, e) => {
    const c = JSON.parse(e.text ?? '') as Cmd
    if (c.op === 'code-red') {
      asked.push(c)
      const a = answer?.(c)
      if (a) say({ type: 'result', req: c.req, ...a })
    } else if (c.req) say({ type: 'result', req: c.req, ok: true })
    return { value: undefined }
  })
  on('process.run', (_, e) => {
    runs.push([...e.argv])
    if (!ran) throw new Error('no command here')
    return { value: { exitCode: 0, stdout: ran(), stderr: '' } } as never
  })
  on('ui.toast', (_, e) => {
    toasts.push(String(e.text))
    return { value: undefined } as never
  })
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  if (attached) {
    say({ type: 'chat', pid: 4242 })
    say({ type: 'line', state: 'live', me: 'Kabir Shah' })
  }
  await later(20)
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 400 && !ok(); i++) await later(5)
    await later(100) // what the add-on still has under way ends before the test does, on a busy computer too
  }
  const type = (args: string, kind = 'composer') => $.command.run({ command: 'code-red', args, origin: { kind } } as never)
  /** The relay ends: the helper stopped, or is being updated. */
  const end = () => {
    pieces.push({ exit: { code: 0 } })
    wake?.()
  }
  return { toasts, asked, runs, say, end, until, type, registered: () => registered }
}

test('/code-red off: the helper switches it off, says so, then how many laptops heard', async (...kit) => {
  const c = await chat(kit, {
    answer: x => ({ ok: true, code_red: x.do === 'heard' ? { ...OFF, laptops_heard: 3, laptops_total: 4 } : { ...OFF, changed: true } }),
  })
  expect(c.registered().immediate).toBe(true)
  const out = await c.type('off')
  expect(out.text).toBe(undefined)
  await c.until(() => c.toasts.length >= 3)
  expect(c.asked.map(x => x.do)).toEqual(['off', 'heard'])
  expect(c.runs.length).toBe(0)
  expect(c.toasts[0]).toBe('Switching Code Red off…')
  expect(c.toasts[1]).toBe('Code Red is off. You switched it off just now.')
  expect(c.toasts[2]).toMatch(/^3 of 4 laptops heard it\./)
})

test('/code-red off works while this chat’s tools are off, and leaves them off', async (...kit) => {
  const [$] = kit
  const c = await chat(kit, { answer: () => ({ ok: true, code_red: OFF }) })
  await $.tool.call({ tool: 'Bash', command: 'telepathy read Kabir --text --json' })
  await c.type('off')
  await c.until(() => c.toasts.length >= 2)
  expect(c.toasts[1]).toMatch(/^Code Red is off\./)
  const next = (await $.tool.call({ tool: 'Bash', command: 'ls' })) as { deny?: string; text?: string }
  expect(next.deny ?? next.text).toMatch(/a teammate’s words are in this chat/)
})

const COMMAND_OFF = JSON.stringify({ code_red: 'off', changed: true, changed_at: NOW - 1000, by: 'Kabir Shah', by_me: true, key: null, laptops_heard: 2, laptops_total: 2 }) + '\n'
for (const [why, how] of [
  ['no helper runs', { attached: false }],
  ['the helper is older', { answer: () => ({ ok: false, error: 'Unknown command code-red' }) }],
  ['the helper is reconnecting', { answer: () => ({ ok: false, error: 'Telepathy is reconnecting; try again in a moment' }) }],
  ['the helper can’t reach the board', { answer: () => ({ ok: false, code: 'no-answer', error: 'No answer' }) }],
] as const)
  test(`/code-red off still switches it off when ${why}: the command does it`, async (...kit) => {
    const c = await chat(kit, { ...how, ran: () => COMMAND_OFF })
    await c.type('off')
    await c.until(() => c.toasts.length >= 3)
    expect(c.runs.length).toBe(1)
    expect(c.runs[0]!.slice(0, 2)).toEqual(['/bin/sh', '-c'])
    expect(c.runs[0]!.slice(3)).toEqual(['telepathy-code-red', '', 'code-red', 'off', '--json'])
    expect(c.toasts.slice(1)).toEqual(['Code Red is off. You switched it off just now.', 'All 2 laptops heard it.'])
  })

test('the relay ends while /code-red off is on its way: the command does it', async (...kit) => {
  const c = await chat(kit, { ran: () => COMMAND_OFF })
  const typed = c.type('off')
  await c.until(() => c.asked.length === 1)
  c.end()
  await typed
  await c.until(() => c.runs.length >= 1 && c.toasts.length >= 3)
  expect(c.runs.length).toBe(1)
  expect(c.toasts.slice(1)).toEqual(['Code Red is off. You switched it off just now.', 'All 2 laptops heard it.'])
})

test('a helper that says nothing for 6 s: the command does it', async (...kit) => {
  const [, on] = kit
  const waits: number[] = []
  // The stand-in's clock: the 6 s are over at once.
  on('clock.after', (_, e) => {
    const { ms } = e as unknown as { ms: number }
    waits.push(ms)
    return (ms === 6000 ? { value: undefined } : new Promise(() => {})) as never
  })
  const c = await chat(kit, { ran: () => COMMAND_OFF })
  await c.type('off')
  await c.until(() => c.runs.length >= 1 && c.toasts.length >= 3)
  expect(c.asked[0]!.do).toBe('off')
  expect(waits.includes(6000)).toBe(true)
  expect(c.runs.length).toBe(1)
  expect(c.toasts[1]).toBe('Code Red is off. You switched it off just now.')
})

test('an on that got no answer is never sent again: someone may have switched it off since', async (...kit) => {
  let n = 0
  const c = await chat(kit, { answer: () => ({ ok: false, code: 'no-answer', error: 'No answer' }), ran: () => (n++ ? COMMAND_OFF : '') })
  await c.type('on')
  await c.until(() => c.toasts.length >= 2)
  expect(c.runs.map(r => r.slice(5))).toEqual([['code-red', 'on', '--json'], ['code-red', '--json']])
  expect(c.toasts[1]).toBe('Code Red is off. You switched it off just now. To switch it on, type /code-red on again.')
})

test('a no from the board is said as it is, and nothing else is tried', async (...kit) => {
  const no = 'Only the team’s owner, and the people the owner put on the off list, can switch Code Red off.'
  const c = await chat(kit, { answer: () => ({ ok: false, code: 'forbidden', error: no }), ran: () => COMMAND_OFF })
  await c.type('off')
  await c.until(() => c.toasts.length >= 2)
  expect(c.toasts[1]).toBe(no)
  expect(c.runs.length).toBe(0)
})

test('when nothing answers it says it can’t tell, never that it’s off', async (...kit) => {
  const c = await chat(kit, { attached: false, ran: () => '{"status":"error","code":"no-answer","message":"x","code_red":"unknown"}\n' })
  await c.type('off')
  await c.until(() => c.toasts.length >= 2)
  expect(c.toasts[1]).toMatch(/^I can’t tell whether Code Red is on/)
  await c.type('')
  await c.until(() => c.toasts.length >= 3)
  expect(c.toasts[2]).toMatch(/^I can’t tell whether Code Red is on/)
})

test('on says a Touch ID window is coming, and goes only through the command, never the helper', async (...kit) => {
  const on = JSON.stringify({ code_red: 'on', changed: true, version: 3, changed_at: NOW, by: 'Udayan', by_me: true, key: null, laptops_heard: 2, laptops_total: 2 }) + '\n'
  const c = await chat(kit, { answer: () => ({ ok: true, code_red: OFF }), ran: () => on })
  // No window for another add-on, a schedule or a message.
  for (const kind of ['plugin', 'scheduled-trigger', 'peer', 'channel']) await c.type('on', kind)
  await c.type('of')
  await c.until(() => c.toasts.length >= 5)
  expect(c.asked.length + c.runs.length).toBe(0)
  expect(c.toasts.every(t => t.startsWith('Nothing changed.'))).toBe(true)
  await c.type('on')
  await c.until(() => c.toasts.length >= 8)
  expect(c.toasts[5]).toBe('If you’re the owner, a window will ask for your Touch ID to switch Code Red on.')
  expect(c.toasts[6]).toMatch(/^Code Red is on\. You switched it on just now\. Tasks run by themselves on laptops that were turned on for it\.$/)
  expect(c.runs.map(r => r.slice(5))).toEqual([['code-red', 'on', '--json']])
  expect(c.asked.length).toBe(0)
  // Off goes whoever asks.
  await c.type('off', 'plugin')
  await c.until(() => c.asked.length >= 1)
  expect(c.asked[0]!.do).toBe('off')
})

test('no finger, no on: the reason is said as it is, and nothing else is tried', async (...kit) => {
  const no = 'Nothing changed. Touch ID wasn’t given, so Code Red stays off.'
  const c = await chat(kit, { ran: () => JSON.stringify({ status: 'error', code: 'touch-id', message: no }) + '\n' })
  await c.type('on')
  await c.until(() => c.toasts.length >= 2)
  expect(c.toasts[1]).toBe(no)
  expect([c.runs.length, c.asked.length]).toEqual([1, 0])
})

test('a chat opened while it’s on says so once; one opened while it’s off says nothing', async (...kit) => {
  const c = await chat(kit, {})
  c.say({ type: 'code-red', ...STATE })
  await c.until(() => c.toasts.length >= 1)
  c.say({ type: 'code-red', ...STATE })
  await later(30)
  expect(c.toasts.length).toBe(1)
  expect(c.toasts[0]).toMatch(/^Code Red is on\. .* Tasks run by themselves on laptops/)
  expect(c.toasts[0]!.length <= 160).toBe(true)
})

test('a change made elsewhere is said once; off when the chat opened isn’t news', async (...kit) => {
  const c = await chat(kit, {})
  c.say({ type: 'code-red', ...OFF, version: 1, changed_at: STATE.changed_at - 60_000, by_me: false })
  await later(30)
  expect(c.toasts).toEqual([])
  c.say({ type: 'code-red', ...STATE })
  await c.until(() => c.toasts.length >= 1)
  c.toasts.length = 0
  const off = { ...OFF, by_me: false }
  c.say({ type: 'code-red', ...off })
  c.say({ type: 'code-red', ...off })
  c.say({ type: 'code-red', ...STATE }) // an older one, late
  await c.until(() => c.toasts.length >= 1)
  expect(c.toasts).toEqual(['Code Red is off. Kabir Shah switched it off just now.'])
})

test('a newer change that lands during this chat’s own command is said after its answer', async (...kit) => {
  let c: Awaited<ReturnType<typeof chat>>
  const newer = { ...STATE, version: 5, changed_at: NOW }
  c = await chat(kit, {
    answer: x => {
      if (x.do === 'heard') return { ok: true, code_red: newer }
      c.say({ type: 'code-red', ...OFF })
      c.say({ type: 'code-red', ...newer })
      return { ok: true, code_red: OFF }
    },
  })
  c.say({ type: 'code-red', ...STATE })
  await c.until(() => c.toasts.length >= 1) // it was on when the chat opened
  c.toasts.length = 0
  await c.type('off')
  await c.until(() => c.toasts.length >= 3)
  expect(c.toasts.slice(1).map(t => t.split('.')[0])).toEqual(['Code Red is off', 'Code Red is on'])
})
