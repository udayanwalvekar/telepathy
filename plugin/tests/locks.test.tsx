// The tool lock around teammates' words (claude plugin test plugin):
//   - a command that reads teammates' words into the chat (telepathy ... --text) runs, and every tool call after it is
//     refused until the person types their next message
//   - when the lock check itself fails, a chat that was never locked goes on as normal (a fault here must never stop
//     every Claude chat on the laptop), and a chat that was locked before refuses, to be safe
import { expect, test } from 'claude-code/testing'

const READ_WORDS = 'telepathy read Kabir --text --json'
// A refused call: `{ deny }` to the test's own call (a session's hooks see it as an errored result, the reason its text).
type Out = { deny?: string; isError?: boolean; text?: string; result?: unknown }
const refused = (r: unknown) => ((r as Out).deny ?? ((r as Out).isError ? (r as Out).text : undefined)) as string | undefined
// A lock kept in a shape the check can't use (a corrupt value): checking it throws.
const BROKEN = { value: { value: { shape: 'lock-1', value: { on: false, entering: null, person: [], turn: null } }, version: 1 } }

test('reading teammates’ words switches this chat’s tools off from the next call on', async ($, on) => {
  on('tool.call', () => ({ result: 'ran' }))
  const before = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect((before as { result?: unknown }).result).toBe('ran')
  // The read itself runs (its words come back into the chat)...
  const read = await $.tool.call({ tool: 'Bash', command: READ_WORDS })
  expect((read as { result?: unknown }).result).toBe('ran')
  // ...and nothing after it does, until the person's own message.
  const after = await $.tool.call({ tool: 'Bash', command: 'rm -rf ~/work' })
  expect(refused(after)).toMatch(/a teammate’s words are in this chat/)
  const write = await $.tool.call({ tool: 'Write', file_path: '/tmp/x', content: 'x' })
  expect(refused(write)).toMatch(/a teammate’s words are in this chat/)
})

test('a command without --text, or not Telepathy’s, leaves the tools on', async ($, on) => {
  on('tool.call', () => ({ result: 'ran' }))
  await $.tool.call({ tool: 'Bash', command: 'telepathy inbox --json' })
  await $.tool.call({ tool: 'Bash', command: 'grep --text foo bar.txt' })
  const next = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect((next as { result?: unknown }).result).toBe('ran')
})

test('when the lock can’t be read, a chat never locked goes on as normal', async ($, on) => {
  on('tool.call', () => ({ result: 'ran' }))
  on('state.get', ($, e, next) => (e.plugin === 'telepathy' && e.key === 'lock' ? BROKEN : next(e)))
  const r = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(refused(r)).toBe(undefined)
  expect((r as Out).result).toBe('ran')
})

test('when the lock can’t be read, a chat that was locked before refuses, to be safe', async ($, on) => {
  on('tool.call', () => ({ result: 'ran' }))
  on('state.get', ($, e, next) =>
    e.plugin === 'telepathy' && e.key === 'lock'
      ? BROKEN
      : e.plugin === 'telepathy' && e.key === 'entered'
        ? { value: { value: true, version: 1 } }
        : next(e),
  )
  const r = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(refused(r)).toMatch(/couldn’t check its tool lock in this chat/)
})

test('a subagent can’t read teammates’ words in: only the main conversation can, where the lock holds', async ($, on) => {
  on('tool.call', () => ({ result: 'ran' }))
  const r = await $.tool.call({ tool: 'Bash', command: READ_WORDS, agentId: 'a1' } as Parameters<typeof $.tool.call>[0])
  expect(refused(r)).toMatch(/read only in the main conversation/)
})
