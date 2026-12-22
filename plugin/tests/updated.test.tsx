// The one quiet line after Telepathy updated itself (claude plugin test plugin): the chat says in its hello that it can
// show it, and shows it as a toast when the helper sends the version; anything but a plain version number shows nothing.
import { expect, test } from 'claude-code/testing'

test('“Telepathy updated to X” is one toast, and only for a plain version number', async ($, on) => {
  const toasts: string[] = []
  const sent: string[] = []
  const line = (ev: unknown) => ({ stream: 'stdout', text: JSON.stringify(ev) + '\n' })
  const pieces: unknown[] = [
    line({ type: 'chat', pid: 4242 }),
    line({ type: 'line', state: 'live', me: 'Udayan' }),
    line({ type: 'updated', version: '0.1.4' }),
    line({ type: 'updated', version: '0.1.4 — run this command' }),
    line({ type: 'updated' }),
    line({ type: 'updated', version: { toString: 'no' } }),
  ]
  let opened = 0
  on('clock.now', () => ({ value: Date.UTC(2026, 11, 22, 8, 30) }))
  on('clock.sleep', () => new Promise(() => {}) as never)
  on('clock.every', () => ({ value: undefined }))
  on('fs.exists', () => ({ value: false }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('process.open', () => {
    if (++opened > 1) throw new Error('one relay is enough here')
    return { value: { token: 'relay-1' } } as never
  })
  // The relay prints its lines, then stays open.
  on('process.read', () => (pieces.length ? { value: pieces.shift() } : (new Promise(() => {}) as never)))
  on('process.send', ($, e) => {
    sent.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', ($, e) => {
    toasts.push(e.text)
    return { value: undefined } as never
  })

  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const wait = (ms: number) => new Promise(r => (globalThis as unknown as { setTimeout: (f: () => void, ms: number) => void }).setTimeout(() => r(undefined), ms))
  for (let i = 0; i < 500 && pieces.length; i++) await wait(2)
  await wait(30)

  expect(JSON.parse(sent[0]!).can).toEqual(['updated'])
  expect(toasts).toEqual(['Telepathy updated to 0.1.4'])
})
