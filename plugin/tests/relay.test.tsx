// How a chat reaches the laptop's one Telepathy helper (claude plugin test plugin): the add-on starts its relay, says
// hello for the chat the relay names before anything else goes to the helper, starts the relay again when it ends
// (the helper stopped, crashed or was updated), turns to the node relay after three that ended at once, and stops
// trying once a relay can't be started at all.
import { expect, test } from 'claude-code/testing'

test('hello first, the relay started again when it ends, the node relay after three quick ends', async ($, on) => {
  const opens: string[][] = []
  const sent: string[] = []
  const pieces: unknown[] = [] // what the running relay prints next (one relay runs at a time)
  let now = Date.UTC(2026, 11, 22, 4, 0)
  on('clock.now', () => ({ value: (now += 50) }))
  on('clock.sleep', () => ({ value: undefined }))
  on('clock.every', () => ({ value: undefined }))
  on('fs.exists', () => ({ value: false }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('process.open', ($, e) => {
    opens.push([...e.argv])
    if (opens.length > 4) throw new Error('no shell here')
    pieces.push(
      ...(opens.length === 1
        ? [
            { stream: 'stdout', text: '{"type":"chat","pid":4242}\n' },
            { stream: 'stdout', text: '{"type":"line","state":"live","me":"Udayan"}\n' },
          ]
        : []),
      { exit: { code: 0, signal: null } },
    )
    return { value: { token: `relay-${opens.length}` } } as never
  })
  on('process.read', () => ({ value: pieces.shift() }) as never)
  on('process.send', ($, e) => {
    sent.push(e.text)
    return { value: undefined }
  })

  // The relay's loop runs on after the chat's start: wait for it to give up (the fifth start fails).
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  // (The kit's own `$` has no clock.sleep to wait with; the runner's timers do.)
  const wait = (ms: number) => new Promise(r => (globalThis as unknown as { setTimeout: (f: () => void, ms: number) => void }).setTimeout(() => r(undefined), ms))
  for (let i = 0; i < 500 && opens.length < 5; i++) await wait(2)
  await wait(20)

  expect(opens.length).toBe(5)
  // The relay: sh running the add-on's script with the installed command ($1 empty) and nc ($2 empty)...
  expect(opens[0]!.slice(0, 2)).toEqual(['/bin/sh', '-c'])
  expect(opens[0]!.slice(3)).toEqual(['telepathy-relay', '', ''])
  // ...and the hello for the chat it named, before anything else went to the helper.
  expect(sent[0]).toBe('{"op":"hello","chat":4242,"can":["updated"]}\n')
  expect(sent.length).toBe(1)
  // Started again after each end; from the third quick end on, the node relay.
  expect(opens.map(a => a[5])).toEqual(['', '', '', 'node', 'node'])
})

test('a helper that can’t start: after five relays in a row that never reached it, the chat says so and stops trying', async ($, on) => {
  const opens: string[][] = []
  const queue: unknown[] = []
  let now = Date.UTC(2026, 11, 22, 4, 0)
  on('clock.now', () => ({ value: (now += 50) }))
  on('clock.sleep', () => ({ value: undefined }))
  on('clock.every', () => ({ value: undefined }))
  on('fs.exists', () => ({ value: false }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('process.open', ($, e) => {
    opens.push([...e.argv])
    // The second relay reaches a helper (which then stops); every other one ends at once: the helper can't start.
    if (opens.length === 2) queue.push({ stream: 'stdout', text: '{"type":"line","state":"live"}\n' })
    queue.push({ exit: { code: opens.length === 2 ? 0 : 3, signal: null } })
    return { value: { token: `relay-${opens.length}` } } as never
  })
  on('process.read', () => ({ value: queue.shift() }) as never)
  on('process.send', () => ({ value: undefined }))

  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const wait = (ms: number) => new Promise(r => (globalThis as unknown as { setTimeout: (f: () => void, ms: number) => void }).setTimeout(() => r(undefined), ms))
  for (let i = 0; i < 500 && opens.length < 7; i++) await wait(2)
  await wait(50)
  // One failure, one that reached the helper (the count starts over), then five failures: seven relays, no eighth.
  expect(opens.length).toBe(7)
  const ui = await $.ui.mount({
    plugin: 'telepathy',
    surface: 'terminal',
    component: 'AbovePrompt',
    props: { hasSurvey: false, isCollapsed: false, isFocused: true, isWorking: false, maxRows: 20, bodyColumns: 160, scroll: { offset: 0, bodyRows: 20 }, view: {} },
  })
  expect((await ui.find({ type: 'Text', text: /its helper couldn’t start/ }))?.text).toMatch(/helper\.log/)
  await ui.unmount()
})
