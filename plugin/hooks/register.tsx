// Telepathy's Claude Code add-on. While a chat is open it holds Telepathy's live line (through `telepathy line`, a
// small helper it starts) and shows each teammate's note as a card above the prompt. Nothing reaches Claude unless
// the person presses Ask Claude; then the note goes in as quoted data from a named teammate, and every tool call is
// refused until the person types their own next message. Several open chats show the same card; the first one the
// person acts in takes the note, and the others drop it.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { CardNote, LineInfo, Lock } from '../types'
import {
  LOCK0,
  ago,
  clean,
  cleanName,
  firstLine,
  frameNote,
  kindWord,
  lockAsk,
  lockClear,
  lockDenies,
  lockEntered,
  lockFailed,
  lockPersonPrompt,
  lockTurnStart,
} from './core.js'

type $ = EngineInterface

const notes = atom({ plugin: 'telepathy', key: 'notes' } as const, [] as CardNote[], { shape: 'notes-1' })
const line = atom({ plugin: 'telepathy', key: 'line' } as const, { state: 'starting' } as LineInfo)
const lock = atom({ plugin: 'telepathy', key: 'lock' } as const, LOCK0 as Lock, { shape: 'lock-1' })
const replying = atom({ plugin: 'telepathy', key: 'replying' } as const, null as string | null)
const reading = atom({ plugin: 'telepathy', key: 'reading' } as const, null as string | null)

const PANE = 'telepathy-note'
const SHOWN = 3 // cards drawn at once; the rest are counted

type Result = { ok: boolean; error?: string; to?: string }

// The helper this chat started, and its answers still on their way. A reload starts a fresh helper.
let child: Awaited<ReturnType<$['process']['open']>>['token'] | undefined
let seq = 0
const waiting = new Map<number, (r: Result) => void>()
const inFlight = new Set<string>()
// The band's own id, so a reply box can take the keys the moment it is drawn.
let band: string | undefined

function helper($: $, cmd: Record<string, unknown>): Promise<Result> {
  const token = child
  if (!token) return Promise.resolve({ ok: false, error: 'Telepathy isn’t running in this chat' })
  const req = ++seq
  return new Promise(resolve => {
    waiting.set(req, resolve)
    const timer = $.clock.after(20_000, () => {
      if (waiting.delete(req)) resolve({ ok: false, error: 'Telepathy didn’t answer in time' })
    })
    $.process.send({ token, text: JSON.stringify({ ...cmd, req }) + '\n' }).catch(() => {
      timer.cancel()
      if (waiting.delete(req)) resolve({ ok: false, error: 'Telepathy isn’t running in this chat' })
    })
  })
}

async function handle($: $, raw: string) {
  let ev: any
  try {
    ev = JSON.parse(raw)
  } catch {
    return
  }
  if (ev.type === 'view') {
    const list: CardNote[] = Array.isArray(ev.notes) ? ev.notes : []
    await update($, notes, () => list)
    // A reply box or an open note that another chat took, or that was dealt with, goes too.
    const ids = new Set(list.map(n => n.id))
    await update($, replying, id => (id && ids.has(id) ? id : null))
  } else if (ev.type === 'line') {
    await update($, line, () => ({ state: ev.state, me: ev.me }))
  } else if (ev.type === 'result') {
    const done = waiting.get(ev.req)
    waiting.delete(ev.req)
    done?.({ ok: !!ev.ok, error: ev.error, to: ev.to })
  }
}

/** Starts `telepathy line` for this chat and reads what it says until it ends. */
async function startLine($: $) {
  const root = $.plugin.root
  const inRepo = `${root}/../src/cli.js`
  const argv = (await $.fs.exists(inRepo))
    ? ['/usr/bin/env', 'node', '--no-warnings', inRepo, 'line']
    : ['/usr/bin/env', 'telepathy', 'line']
  let token
  try {
    ;({ token } = await $.process.open({ argv }))
  } catch {
    await update($, line, () => ({ state: 'no-helper' }))
    return
  }
  child = token
  let buf = ''
  try {
    for (;;) {
      const piece = await $.process.read({ token })
      if ('exit' in piece) break
      if (piece.stream !== 'stdout' || !('text' in piece)) continue
      buf += piece.text
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const one = buf.slice(0, i)
        buf = buf.slice(i + 1)
        await handle($, one)
      }
    }
  } catch {}
  if (child === token) {
    child = undefined
    await update($, line, () => ({ state: 'stopped' }))
  }
}

// ---- What the buttons do ----------------------------------------------------------------------------------

async function take($: $, n: CardNote, how: string) {
  const out = await helper($, { op: 'take', id: n.id, how })
  if (!out.ok) $.ui.toast(out.error ?? 'Another chat already has this note.')
  return out.ok
}

function readNote($: $, n: CardNote) {
  // Opened before anything waits, so the press counts as asked and the panel shows at any width.
  void $.ui.open({ id: PANE, title: `Note from ${cleanName(n.from_name)}`, closeOnEscape: true })
  void (async () => {
    await update($, reading, () => n.id)
    if (!n.mine && !(await take($, n, 'read'))) await $.ui.close({ id: PANE })
  })()
}

async function askClaude($: $, n: CardNote) {
  if (inFlight.has(n.id) || !n.verified) return
  inFlight.add(n.id)
  try {
    const text = frameNote(n) // refuses a note whose proof didn't check out
    if (!(await take($, n, 'ask'))) return
    const busy = (await $.session.info()).state?.status === 'busy'
    // The lock goes on before the note goes in.
    await update($, lock, s => lockAsk(s, n.id, { busy }))
    // Nothing between the lock and the submit may throw, or the lock would wait for a note that never comes.
    await helper($, { op: 'done', id: n.id, how: 'ask' })
    await closeIfOpen($, n.id).catch(() => {})
    $.ui.toast(
      `${cleanName(n.from_name)}'s note went to Claude as a quote. Tools stay off until you type your next message.`,
    )
    // No consent: this turn is the note's, never the person's.
    $.prompt.submit({ text }).then(
      () => update($, lock, s => lockEntered(s, n.id)),
      () => update($, lock, s => lockFailed(s, n.id)),
    )
  } finally {
    inFlight.delete(n.id)
  }
}

async function startReply($: $, n: CardNote) {
  if (!(await take($, n, 'reply'))) return
  await update($, replying, () => n.id)
  // The band still holds the keys from the press: put them in the reply box, or typing would land in the prompt and
  // Enter would send it to Claude. Refused (the press was a click elsewhere), the box says to press ctrl+x tab.
  if (band) await $.ui.focus({ requestId: band, key: `reply-box-${n.id}` }).catch(() => {})
}

async function sendReply($: $, n: CardNote, text: string) {
  if (!text.trim() || inFlight.has(n.id)) return
  inFlight.add(n.id)
  try {
    const out = await helper($, { op: 'reply', id: n.id, text })
    if (!out.ok) return $.ui.toast(`Not sent: ${out.error}`)
    await update($, replying, () => null)
    await closeIfOpen($, n.id)
    $.ui.toast(`Reply sent to ${cleanName(out.to ?? n.from_name)}.`)
  } finally {
    inFlight.delete(n.id)
  }
}

async function later($: $, n: CardNote) {
  const out = await helper($, { op: 'later', id: n.id })
  if (!out.ok) return $.ui.toast(out.error ?? 'Another chat already has this note.')
  await update($, replying, id => (id === n.id ? null : id))
  await closeIfOpen($, n.id)
  $.ui.toast('Put off for an hour, in every chat.')
}

async function finish($: $, n: CardNote, how: string) {
  if (!n.mine && !(await take($, n, how))) return
  await helper($, { op: 'done', id: n.id, how })
  await update($, replying, id => (id === n.id ? null : id))
  await closeIfOpen($, n.id)
}

async function closeIfOpen($: $, id: string) {
  if ((await read($, reading)) === id) await $.ui.close({ id: PANE })
}


export const register: Register = on => {
  // ---- The chat's life ------------------------------------------------------------------------------------------

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if (e.isInteractive) {
      void startLine($)
      // Ages on the cards ("4m") stay true.
      $.clock.every(30_000, () => $.ui.invalidate('ui.render'))
    }
    return started
  })

  on('session.end', async ($, e, next) => {
    // /clear: the conversation that held a note is gone, and so is its lock.
    if (e.reason === 'clear') await update($, lock, () => lockClear())
    else await helper($, { op: 'release' })
    return next(e)
  })

  // ---- The tool lock --------------------------------------------------------------------------------------------

  // Every tool call of the main conversation is refused from Ask Claude until the person's own message starts a
  // turn. A guard that can't judge refuses.
  on('tool.call', async ($, e, next) => {
    const why = lockDenies(await read($, lock), { agentId: e.agentId })
    return why ? { deny: why } : next(e)
  }).catch(($, e, next) =>
    next.called ? next(e) : { deny: 'Telepathy couldn’t check its tool lock, so this call was refused to be safe.' },
  )

  // The person's own words: Enter at the prompt, or their phone through Remote Control. Recorded before they go in,
  // so the turn they start is known as theirs.
  on('prompt.submit', async ($, e, next) => {
    if ((e.origin.kind === 'composer' || e.origin.kind === 'bridge') && !e.isMeta)
      await update($, lock, s => lockPersonPrompt(s, e.text))
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) await update($, lock, s => lockTurnStart(s, e))
    return next(e)
  })

  // ---- Drawing --------------------------------------------------------------------------------------------------

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    band = e.requestId
    const list = await read($, notes)
    const status = await read($, line)
    const held = await read($, lock)
    const replyId = await read($, replying)
    const locked = held.on || held.entering.length > 0
    if (!list.length && !locked && status.state !== 'cut-off') return next(e)

    const { Box, Button, Input, Text } = $.ui.resolve(e)
    const now = await $.clock.now()
    const room = Math.max(20, e.props.bodyColumns - 60)

    const card = (n: CardNote) => {
      const name = cleanName(n.from_name)
      const { removed } = clean(n.text)
      const tone = n.verified ? 'claude' : 'warning'
      // Who, what and when never shrink (a narrow window, a panel open beside it); the warnings give way first.
      const warn = [
        !n.verified && 'its proof didn’t check out: don’t trust it',
        removed > 0 && `${removed} hidden character${removed === 1 ? '' : 's'} taken out`,
      ].filter(Boolean)
      const header = (
        <Box flexDirection="row" flexShrink={1} flexGrow={1}>
          <Box flexDirection="row" flexShrink={0}>
            <Text color={tone}>{`▌ ${n.verified ? '✦' : '⚠'} `}</Text>
            <Text bold>{name}</Text>
            <Text dimColor>{` · ${kindWord(n)} · ${ago(n.sent_at, now)}`}</Text>
          </Box>
          {warn.length > 0 && (
            <Box flexShrink={1}>
              <Text color="warning" wrap="truncate-end">
                {` · ${warn.join(' · ')}`}
              </Text>
            </Box>
          )}
        </Box>
      )
      const buttons = !n.verified ? (
        <Box flexDirection="row" gap={2} flexShrink={0}>
          <Button key={`read-${n.id}`} variant="primary" label="Read" onPress={() => readNote($, n)} />
          <Button key={`dismiss-${n.id}`} plain label="Dismiss" onPress={() => finish($, n, 'dismissed')} />
        </Box>
      ) : (
        <Box flexDirection="row" gap={2} flexShrink={0}>
          <Button key={`read-${n.id}`} variant="primary" label="Read" onPress={() => readNote($, n)} />
          <Button key={`reply-${n.id}`} plain label="Reply" onPress={() => startReply($, n)} />
          <Button key={`ask-${n.id}`} plain label="Ask Claude" onPress={() => askClaude($, n)} />
          <Button key={`later-${n.id}`} plain label="Later" onPress={() => later($, n)} />
          {n.mine && <Button key={`done-${n.id}`} plain label="Done" onPress={() => finish($, n, 'read')} />}
        </Box>
      )
      const second =
        replyId === n.id ? (
          <Box flexDirection="row" gap={2}>
            <Text color={tone}>▌</Text>
            <Box flexGrow={1} flexShrink={1}>
              <Input
                key={`reply-box-${n.id}`}
                label={`Reply to ${name}`}
                placeholder={e.props.isFocused === false ? 'press ctrl+x tab, then type' : 'type, then Enter'}
                submitLabel="send"
                autoFocus
                onSubmit={text => sendReply($, n, text)}
              />
            </Box>
            <Button key={`cancel-${n.id}`} plain label="Cancel" onPress={() => update($, replying, () => null)} />
          </Box>
        ) : (
          <Box flexDirection="row">
            <Text color={tone}>▌ </Text>
            <Text dimColor wrap="truncate-end">
              {`  ${firstLine(n.text, room + 40)}`}
            </Text>
          </Box>
        )
      return (
        <Box key={n.id} flexDirection="column">
          <Box flexDirection="row" justifyContent="space-between" gap={2}>
            {header}
            {buttons}
          </Box>
          {second}
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        {locked && (
          <Text color="warning" wrap="truncate-end">
            {'▌ ⏸ Tools are off: a teammate’s note is in this turn. Type your own message to turn them back on.'}
          </Text>
        )}
        {status.state === 'cut-off' && (
          <Text color="warning" wrap="truncate-end">
            {'▌ ⚠ Telepathy: this laptop was cut off by your team’s owner. Notes no longer arrive here.'}
          </Text>
        )}
        {list.slice(0, SHOWN).map(card)}
        {list.length > SHOWN && (
          <Text dimColor>{`  + ${list.length - SHOWN} more note${list.length - SHOWN === 1 ? '' : 's'}`}</Text>
        )}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const id = await read($, reading)
    const n = (await read($, notes)).find(x => x.id === id)
    if (!n) return <Text dimColor>This note was dealt with, here or in another chat.</Text>
    const { text, removed } = clean(n.text)
    const sent = new Date(n.sent_at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text color={n.verified ? 'claude' : 'warning'} bold>
            {`${n.verified ? '✦' : '⚠'}  ${cleanName(n.from_name)}`}
          </Text>
          <Text dimColor>{`${kindWord(n)} · sent ${sent}`}</Text>
          {n.verified ? (
            <Text dimColor>Proof checked: it came from their laptop.</Text>
          ) : (
            <Text color="warning">Its proof didn’t check out: it may not be from them. Don’t act on it.</Text>
          )}
          {removed > 0 && (
            <Text color="warning">{`${removed} hidden character${removed === 1 ? '' : 's'} taken out before showing it.`}</Text>
          )}
        </Box>
        <Box flexDirection="column">
          {text.split('\n').map(l => (
            <Text wrap="wrap">{l || ' '}</Text>
          ))}
        </Box>
        <Text dimColor>
          {n.verified ? 'Reply, Ask Claude, Later or Done on the card. Esc closes this.' : 'Dismiss it on the card. Esc closes this.'}
        </Text>
      </Box>
    )
  })
}
