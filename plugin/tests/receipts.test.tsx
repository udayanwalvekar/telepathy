// What a chat hears from its helper about notes it sent and notes put off (claude plugin test plugin): a teammate
// dealing with a note this chat sent is said as "Kabir read your note", and a task it sent changing as "Your task to
// Kabir: done"; a note put off with Later puts a quiet line on
// the bar by the prompt saying when it's back, and the line goes once nothing is put off.
import { expect, test } from 'claude-code/testing'

test('a receipt is said in the chat; a note put off shows a quiet line by the prompt until it’s back', async ($, on) => {
  const now = Date.UTC(2026, 11, 22, 8, 30)
  const toasts: { text: string; place?: string; key?: string; isRemoval?: true }[] = []
  const pieces: unknown[] = [
    { stream: 'stdout', text: '{"type":"chat","pid":4242}\n' },
    { stream: 'stdout', text: '{"type":"line","state":"live","me":"Udayan"}\n' },
    { stream: 'stdout', text: JSON.stringify({ type: 'receipt', id: 'm_1', to: 'p_k', to_name: 'Kabir Shah', kind: 'note', how: 'read', at: now }) + '\n' },
    { stream: 'stdout', text: JSON.stringify({ type: 'receipt', id: 'm_2', to: 'p_k', to_name: 'Kabir Shah', kind: 'task', how: 'claude', at: now }) + '\n' },
    { stream: 'stdout', text: JSON.stringify({ type: 'task', id: 'm_3', state: 'done', text: 'Your task to Kabir: done' }) + '\n' },
    { stream: 'stdout', text: JSON.stringify({ type: 'view', notes: [], put_off: [{ from_name: 'Meera Iyer', until: now + 42 * 60_000 }] }) + '\n' },
    { stream: 'stdout', text: JSON.stringify({ type: 'view', notes: [], put_off: [] }) + '\n' },
  ]
  let opened = 0
  on('clock.now', () => ({ value: now }))
  on('clock.sleep', () => new Promise(() => {}) as never)
  on('clock.every', () => ({ value: undefined }))
  on('fs.exists', () => ({ value: false }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('process.open', () => {
    if (++opened > 1) throw new Error('one relay is enough here')
    return { value: { token: 'relay-1' } } as never
  })
  // The relay prints its lines, then stays open.
  on('process.read', () => (pieces.length ? ({ value: pieces.shift() } as never) : (new Promise(() => {}) as never)))
  on('process.send', () => ({ value: undefined }))
  on('ui.toast', ($, e) => {
    toasts.push({ text: e.text, place: e.place, key: e.key, isRemoval: e.isRemoval })
    return { value: undefined } as never
  })

  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const wait = (ms: number) => new Promise(r => (globalThis as unknown as { setTimeout: (f: () => void, ms: number) => void }).setTimeout(() => r(undefined), ms))
  for (let i = 0; i < 500 && pieces.length; i++) await wait(2)
  await wait(30)

  const said = toasts.filter(t => !t.place).map(t => t.text)
  expect(said).toEqual(['Kabir read your note', 'Kabir handed your task to Claude', 'Your task to Kabir: done'])
  const bar = toasts.filter(t => t.place === 'bar' && t.key === 'later')
  expect(bar[0]?.text).toBe('◷ Meera’s note is back in 42 min, sooner if they send another')
  // Nothing put off any more: the line goes.
  expect(bar.at(-1)?.text ?? '').toBe('')
})
