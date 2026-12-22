// Telepathy's Claude Code add-on. While a chat is open it is attached to this laptop's one Telepathy helper (which
// holds the live line for every open chat, src/daemon.js) through a tiny relay it starts, and shows each teammate's
// note as a card above the prompt. When the person's answerer has answered a teammate's question for them, the card
// says so ("Answered Kabir for you"); in approve mode the answer waits as a draft card with Send, Edit and Don't send.
// Nothing reaches Claude unless the person presses Ask Claude; then the note goes in as quoted data from a named
// teammate, and every tool call is refused until the person types their own next message. The same lock goes on when
// Claude runs a Telepathy command that reads teammates' words into the chat (--text): the command shows them only
// once this chat's tools are off.
// Several open chats show the same card; the first one the person acts in takes the note, and the others drop it.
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
  fromWord,
  handedOver,
  kindWord,
  WORDS_IN_SUBAGENT,
  lockAsk,
  lockClear,
  lockDenies,
  lockEntered,
  lockFailed,
  lockOnError,
  lockPersonPrompt,
  lockTurnStart,
  lockWords,
  laterLine,
  oneLine,
  readsWords,
  receiptWords,
  helloFor,
  relayArgv,
  relayRetry,
  updatedWords,
} from './core.js'
import type { CodeRed, CodeRedAnswer } from './code-red.js'
import {
  CANT_TELL,
  CODE_RED_USAGE,
  NOTHING_RUNS,
  TOUCH_ID,
  TYPE_IT_YOURSELF,
  codeRedAnswer,
  codeRedArgv,
  codeRedSettled,
  codeRedWords,
  heardWords,
} from './code-red.js'
import type { Touch } from './speak-up.js'
import { foldersOf, nudgeWords } from './speak-up.js'

type $ = EngineInterface

const notes = atom({ plugin: 'telepathy', key: 'notes' } as const, [] as CardNote[], { shape: 'notes-2' })
const line = atom({ plugin: 'telepathy', key: 'line' } as const, { state: 'starting' } as LineInfo)
const lock = atom({ plugin: 'telepathy', key: 'lock' } as const, LOCK0 as Lock, { shape: 'lock-1' })
const replying = atom({ plugin: 'telepathy', key: 'replying' } as const, null as string | null)
const reading = atom({ plugin: 'telepathy', key: 'reading' } as const, null as string | null)
const editing = atom({ plugin: 'telepathy', key: 'editing' } as const, null as string | null)
const entered = atom({ plugin: 'telepathy', key: 'entered' } as const, false)
const codeRedSaid = atom({ plugin: 'telepathy', key: 'codeRedAt' } as const, null as number | null)

const PANE = 'telepathy-note'
const SHOWN = 3 // cards drawn at once; the rest are counted

type Result = { ok: boolean; error?: string; to?: string; code?: string; code_red?: CodeRed; touches?: Touch[] }

// This chat's relay to the laptop's helper, and answers still on their way. A reload starts a fresh relay.
let child: Awaited<ReturnType<$['process']['open']>>['token'] | undefined
let seq = 0
const waiting = new Map<number, (r: Result) => void>()
const inFlight = new Set<string>()
// The band's own id, so a reply box can take the keys the moment it is drawn.
let band: string | undefined
const noticesShown = new Set<string>() // the cards about traces and heads-ups this chat drew, as the helper knows
// The notes put off with Later, as the helper last said: the quiet line by the prompt says when the first is back.
let putOff: { from_name?: string; until: number }[] = []
let laterShown = ''
// This chat has been locked at least once (also kept in the chat's state, for after a reload): if the lock check ever
// fails here, calls are refused; in a chat that never was, a failed check lets the call through.
let lockedOnce = false

async function markLocked($: $) {
  lockedOnce = true
  await update($, entered, () => true)
}

/** Whether this chat has ever been locked, for when the lock itself can't be read. */
async function wasLocked($: $) {
  if (lockedOnce) return true
  try {
    return (await read($, entered)) === true
  } catch {
    return false
  }
}

function helper($: $, cmd: Record<string, unknown>, ms = 20_000): Promise<Result> {
  const token = child
  if (!token) return Promise.resolve({ ok: false, error: 'Telepathy isn’t running in this chat' })
  const req = ++seq
  return new Promise(resolve => {
    waiting.set(req, resolve)
    const timer = $.clock.after(ms, () => {
      if (waiting.delete(req)) resolve({ ok: false, code: 'no-answer', error: 'Telepathy didn’t answer in time' })
    })
    $.process.send({ token, text: JSON.stringify({ ...cmd, req }) + '\n' }).catch(() => {
      timer.cancel()
      if (waiting.delete(req)) resolve({ ok: false, error: 'Telepathy isn’t running in this chat' })
    })
  })
}

/**
 * A quiet line on the bar by the prompt while notes are put off with Later: when the first is back. A bar line lasts a
 * minute at most, so while one is up it's put up again every half minute (`again`).
 */
async function showLater($: $, again = false) {
  const line = laterLine(putOff, await $.clock.now()) ?? ''
  if (line === laterShown && !(again && line)) return
  laterShown = line
  try {
    $.ui.toast(line || undefined, { place: 'bar', key: 'later', priority: 'low', timeoutMs: 60_000 })
  } catch {}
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
    await update($, editing, id => (id && ids.has(id) ? id : null))
    putOff = Array.isArray(ev.put_off) ? ev.put_off : []
    await showLater($)
  } else if (ev.type === 'receipt') {
    // Someone dealt with a note this chat sent: "Kabir read your note". Never which of their chats.
    $.ui.toast(receiptWords(ev))
  } else if (ev.type === 'task' && typeof ev.text === 'string') {
    // A task this chat sent changed: "Your task to Kabir: done". Its words are the helper's fixed ones.
    $.ui.toast(clean(ev.text).text.split('\n')[0])
  } else if (ev.type === 'line') {
    await update($, line, () => ({ state: ev.state, me: ev.me }))
  } else if (ev.type === 'result') {
    const done = waiting.get(ev.req)
    waiting.delete(ev.req)
    done?.({ ok: !!ev.ok, error: ev.error, to: ev.to, code: ev.code, code_red: ev.code_red, touches: ev.touches })
  } else if (ev.type === 'code-red') {
    await heardCodeRed($, ev)
  } else if (ev.type === 'updated') {
    // Telepathy updated itself: said once, in the first chat the new helper hears from.
    const words = updatedWords(ev.version)
    if (words) $.ui.toast(words)
  }
}

/** The lines heads-ups that went leave in a command's output, one each: `said` in its JSON, or the line itself. Whole:
 * 400 characters at most, and a name. */
function saidIn(printed: string | undefined) {
  return (printed ?? '').split('\n').flatMap(l => {
    if (/^Told .+: “/.test(l)) return [oneLine(l, 500)]
    try {
      const said = JSON.parse(l.slice(l.indexOf('{'))).said
      return typeof said === 'string' ? [oneLine(said, 500)] : []
    } catch {
      return []
    }
  })
}

/** In a copy of the repo (or the copy setup installed), its own command; otherwise empty: the one setup put in
 * ~/.telepathy/bin (it pins the node that ran setup), then whatever `telepathy` is on the PATH. */
async function ownCli($: $) {
  const inRepo = `${$.plugin.root}/../src/cli.js`
  return (await $.fs.exists(inRepo)) ? inRepo : ''
}

/**
 * Keeps this chat attached to the laptop's helper: starts its relay and reads what it says until it ends, then starts
 * it again (the helper stopped, crashed or was updated: the first relay back starts a new one). Ends when a relay can't
 * be started at all (the add-on was unloaded, or there's no shell), and after five relays in a row that never reached
 * a helper (it can't start): the chat then says so, and tries again only when it's opened again.
 */
async function startLine($: $) {
  const cli = await ownCli($)
  let retry = relayRetry(undefined, Infinity)
  for (;;) {
    try {
      const began = await $.clock.now()
      const ran = await runRelay($, relayArgv(cli, { node: retry.node }))
      if (ran === 'gone') return
      retry = relayRetry(retry, (await $.clock.now()) - began, ran)
      if (retry.giveUp) return void (await update($, line, (): LineInfo => ({ state: 'no-helper' })))
      await update($, line, (): LineInfo => ({ state: 'connecting' }))
      await $.clock.sleep(retry.wait)
    } catch {
      // The chat ended, or the add-on is loading again: nothing is left to follow.
      return
    }
  }
}

/** One relay, from its start to its end: whether it reached the helper, and how it exited. 'gone' when it couldn't
 * start. */
async function runRelay($: $, argv: string[]): Promise<{ attached: boolean; code: number | null } | 'gone'> {
  let token
  try {
    ;({ token } = await $.process.open({ argv }))
  } catch {
    await update($, line, () => ({ state: 'no-helper' })).catch(() => {})
    return 'gone'
  }
  let buf = ''
  let attached = false
  let code: number | null = null
  try {
    for (;;) {
      const piece = await $.process.read({ token })
      if ('exit' in piece) {
        code = piece.exit.code
        break
      }
      if (piece.stream !== 'stdout' || !('text' in piece)) continue
      buf += piece.text
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const one = buf.slice(0, i)
        buf = buf.slice(i + 1)
        // The relay says which chat this is: hello to the helper, before anything else goes to it.
        const hello = helloFor(one)
        if (hello) await $.process.send({ token, text: hello })
        child = token
        if (!hello) {
          attached = true
          await handle($, one)
        }
      }
    }
  } catch {}
  if (child === token) {
    child = undefined
    // Answers that were on their way through this relay won't come: say so now rather than after the wait.
    for (const [req, done] of [...waiting]) {
      waiting.delete(req)
      done({ ok: false, error: 'Telepathy is reconnecting; try again in a moment' })
    }
    await update($, line, () => ({ state: 'stopped' })).catch(() => {})
  }
  return { attached, code }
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
  const what = n.kind === 'task' ? 'task' : 'note'
  try {
    const text = frameNote(n) // refuses a note whose proof didn't check out
    // A task: the board's one taker decides first (this chat, or another chat or laptop of the person's, which the
    // refusal names). Nothing reaches Claude when it says no.
    if (!(await take($, n, 'ask'))) return
    // From here on, a note that doesn't reach Claude stays on its card (held by this chat), and a task this chat took
    // on the board goes back, for another chat or laptop: whether the submit was refused, failed, or never happened.
    const notIn = async () => {
      await update($, lock, s => lockFailed(s, n.id)).catch(() => {})
      if (n.kind === 'task') await helper($, { op: 'untake', id: n.id })
      $.ui.toast(`${cleanName(n.from_name)}'s ${what} didn't reach Claude; it's still on its card.`)
    }
    try {
      const busy = (await $.session.info()).state?.status === 'busy'
      // The lock goes on before the note goes in.
      await update($, lock, s => lockAsk(s, n.id, { busy }))
    } catch {
      return void (await notIn())
    }
    await markLocked($).catch(() => {})
    // Nothing between the lock and the submit may throw, or the lock would wait for a note that never comes.
    // No consent: this turn is the note's, never the person's. The card goes only once Claude has taken the note.
    $.prompt.submit({ text }).then(async r => {
      // Resolved with a drop (a hook refused it, a Stop stands): it never got in.
      if (!handedOver(r)) return notIn()
      await update($, lock, s => lockEntered(s, n.id))
      await helper($, { op: 'done', id: n.id, how: 'ask' })
      await closeIfOpen($, n.id).catch(() => {})
      $.ui.toast(
        `${cleanName(n.from_name)}'s ${what} went to Claude as a quote. Tools stay off until you type your next message.`,
      )
    }, notIn)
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

// ---- Answers your answerer wrote ----------------------------------------------------------------------------

async function sendDraft($: $, n: CardNote, text?: string) {
  if (inFlight.has(n.id)) return
  inFlight.add(n.id)
  try {
    const out = await helper($, { op: 'send-draft', id: n.id, ...(text !== undefined ? { text } : {}) })
    if (!out.ok) return $.ui.toast(`Not sent: ${out.error}`)
    await update($, editing, () => null)
    await closeIfOpen($, n.id)
    $.ui.toast(`Answer sent to ${cleanName(out.to ?? n.from_name)}.`)
  } finally {
    inFlight.delete(n.id)
  }
}

async function dropDraft($: $, n: CardNote) {
  const out = await helper($, { op: 'drop-draft', id: n.id })
  if (!out.ok) return $.ui.toast(out.error ?? 'Another chat already has this draft.')
  await update($, editing, id => (id === n.id ? null : id))
  await closeIfOpen($, n.id)
  $.ui.toast(`Not sent. ${cleanName(n.from_name)} gets no answer from your answerer.`)
}

async function startEdit($: $, n: CardNote) {
  await update($, editing, () => n.id)
  if (band) await $.ui.focus({ requestId: band, key: `edit-box-${n.id}` }).catch(() => {})
}

async function closeIfOpen($: $, id: string) {
  if ((await read($, reading)) === id) await $.ui.close({ id: PANE })
}

// ---- Code Red -------------------------------------------------------------------------------------------------

// When the switch last changed, as far as this chat has heard or said (`codeRedSaid` keeps it over a reload); undefined
// until it knows. A change that comes while this chat's own /code-red is on its way waits in `codeRedHeld`: the
// command's answer is what's said.
let codeRedAt: number | undefined
let codeRedHeld: CodeRed | undefined
let codeReds = 0

// A toast holds three short lines, so each says one thing.
const sayCodeRed = ($: $, text: string, timeoutMs = 10_000) => $.ui.toast(text, { timeoutMs })

async function tookCodeRed($: $, at: number) {
  codeRedAt = Math.max(codeRedAt ?? 0, at)
  await update($, codeRedSaid, () => codeRedAt ?? null).catch(() => undefined)
}

/** The switch, as this chat hears it: a change is said, and so is finding it on when the chat opens. Each once. */
async function heardCodeRed($: $, s: CodeRed) {
  if (codeRedAt !== undefined && s.changed_at <= codeRedAt) return
  if (codeReds > 0) {
    if (!codeRedHeld || s.changed_at > codeRedHeld.changed_at) codeRedHeld = s
    return
  }
  const before = codeRedAt ?? (await read($, codeRedSaid).catch(() => null))
  if (codeRedAt !== undefined && s.changed_at <= codeRedAt) return // a newer one came meanwhile
  await tookCodeRed($, s.changed_at)
  if (before === null ? s.on : s.changed_at > before) sayCodeRed($, `${codeRedWords(s, await $.clock.now())}${s.on ? ` ${NOTHING_RUNS}` : ''}`)
}

/**
 * Asks the laptop's helper; when it can't say (it isn't running, it's older, it didn't answer), the command itself. On
 * goes only through the command, which shows the Touch ID window. It's asked once: an on that got no answer may have gone
 * through and been switched off by someone since, so this then only looks.
 */
async function askCodeRed($: $, what: 'status' | 'on' | 'off'): Promise<CodeRedAnswer> {
  if (what === 'on') {
    const r = await runCodeRed($, 'on', 180_000)
    return codeRedSettled(r) ? r : askCodeRed($, 'status')
  }
  const r = await helper($, { op: 'code-red', do: what }, 6000)
  return codeRedSettled(r) ? r : runCodeRed($, what, 30_000)
}

async function runCodeRed($: $, what: 'status' | 'on' | 'off', timeoutMs: number): Promise<CodeRedAnswer> {
  try {
    return codeRedAnswer((await $.process.run(codeRedArgv(await ownCli($), what), { timeoutMs })).stdout)
  } catch {
    return { ok: false, code: 'no-answer' }
  }
}

/** `/code-red [on|off]`. It speaks in toasts, never in a line Claude reads, and never touches this chat's tool lock. */
async function codeRedCommand($: $, what: 'status' | 'on' | 'off') {
  codeReds++
  try {
    if (what === 'on') sayCodeRed($, TOUCH_ID)
    else if (what === 'off') sayCodeRed($, 'Switching Code Red off…', 2500)
    const r = await askCodeRed($, what)
    const s = r.ok ? r.code_red : undefined
    if (!s) return sayCodeRed($, codeRedSettled(r) && r.error ? clean(r.error).text : CANT_TELL)
    await tookCodeRed($, s.changed_at)
    const words = [codeRedWords(s, await $.clock.now())]
    if (s.on) words.push(NOTHING_RUNS)
    else if (what === 'on') words.push('To switch it on, type /code-red on again.')
    sayCodeRed($, words.join(' '))
    // How many laptops heard it: after a change, once they've had a moment. (The command waited for that itself.)
    const told = what === 'status' || heardWords(s) ? s : (await helper($, { op: 'code-red', do: 'heard' }, 6000)).code_red
    const heard = told && told.changed_at === s.changed_at ? heardWords(told, true) : null
    if (heard) sayCodeRed($, heard)
  } finally {
    codeReds--
    const held = codeRedHeld
    if (!codeReds && held) {
      codeRedHeld = undefined
      await heardCodeRed($, held)
    }
  }
}

export const register: Register = on => {
  // ---- The chat's life ------------------------------------------------------------------------------------------

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if (e.isInteractive) {
      void startLine($)
      // Ages on the cards ("4m") stay true, and so does the line saying when a note put off is back.
      $.clock.every(30_000, () => {
        $.ui.invalidate('ui.render')
        void showLater($, true)
      })
    }
    await $.command
      .register({
        name: 'code-red',
        description: 'Code Red, your team’s one switch: is it on? /code-red off switches it off on every laptop',
        argumentHint: '[on|off]',
        immediate: true,
      })
      .catch(() => undefined)
    return started
  })

  // Typed in any chat, at any time, tools off or Claude in the middle of something. Off always goes. On takes the
  // owner's Touch ID whoever asks; asked by another add-on, a schedule or a message, not even the window shows.
  on('command.run', { command: 'code-red' }, ($, e) => {
    const what = e.args.trim().toLowerCase().replace(/[.!]+$/, '') || 'status'
    if (what !== 'status' && what !== 'on' && what !== 'off') sayCodeRed($, CODE_RED_USAGE)
    else if (what === 'on' && !['composer', 'bridge', 'sdk'].includes(e.origin.kind)) sayCodeRed($, TYPE_IT_YOURSELF)
    else void codeRedCommand($, what).catch(() => sayCodeRed($, CANT_TELL))
    return {}
  })

  on('session.end', async ($, e, next) => {
    // /clear: the conversation that held a note is gone, and so is its lock.
    if (e.reason === 'clear') await update($, lock, () => lockClear())
    else await helper($, { op: 'release' })
    return next(e)
  })

  // ---- The tool lock --------------------------------------------------------------------------------------------

  // Every tool call of the main conversation is refused from Ask Claude, or from a command that reads teammates' words
  // in, until the person's own message starts a turn. Such a command itself runs, with this chat's tools already off:
  // the helper then grants it one read (src/grants.js). A subagent can't read words in (the lock holds the main
  // conversation). When the check itself fails: refused in a chat that has ever been locked, let through anywhere
  // else, so a fault here never stops every Claude chat on the laptop.
  on('tool.call', async ($, e, next) => {
    const why = lockDenies(await read($, lock), { agentId: e.agentId })
    if (why) return { deny: why }
    if (e.tool === 'Bash' && readsWords(e.command)) {
      if (e.agentId !== undefined) return { deny: WORDS_IN_SUBAGENT }
      await update($, lock, s => lockWords(s))
      await markLocked($)
      await helper($, { op: 'grant-text' })
    }
    return next(e)
  }).catch(async ($, e, next) => {
    if (next.called) return next(e)
    const why = lockOnError(await wasLocked($))
    return why ? { deny: why } : next(e)
  })

  // ---- Speaking up first ----------------------------------------------------------------------------------------

  // Claude changed a file: if it touches something a teammate is on, Claude hears who, right after the change, and
  // decides whether to give them a heads-up (speak-up.js). Asked only once the change is made: one that failed touches
  // nobody, and the next try is asked about.
  on('tool.call', { tool: ['Edit', 'Write', 'NotebookEdit'] }, async ($, e, next) => {
    const path = e.tool === 'NotebookEdit' ? e.notebook_path : e.file_path
    const r = await next(e)
    if (r.deny !== undefined || r.isError || !child) return r
    const nudge = nudgeWords((await helper($, { op: 'touching', path }, 2500).catch(() => undefined))?.touches)
    return nudge ? { ...r, context: [...(r.context ?? []), nudge] } : r
  }).catch(($, e, next) => next(e))

  // Commands. A heads-up went: the person sees it said so, whatever Claude says about it, a subagent's too (Claude Code
  // cuts a long toast short: the whole of it is in Claude's own line, and on their board). Any other command that may
  // have changed files (sed, a script) is asked about like a change is: the helper looks at which files changed since.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const since = await $.clock.now().catch(() => undefined)
    const cwd = await $.session.cwd().catch(() => undefined)
    const r = await next(e)
    if (r.deny !== undefined) return r
    if (/\bheads-up\b/.test(e.command) && /telepathy|cli\.js/i.test(e.command)) {
      // One of several may have gone before another was refused.
      for (const said of saidIn(r.isError ? r.text : r.result?.stdout)) $.ui.toast(said)
      return r
    }
    // One that failed may have changed files before it did.
    if (!child || r.isReadOnly || since === undefined || cwd === undefined) return r
    const dirs = foldersOf(cwd, e.command)
    const nudge = nudgeWords((await helper($, { op: 'touching', dirs, since }, 2500).catch(() => undefined))?.touches, { command: true })
    return nudge ? { ...r, context: [...(r.context ?? []), nudge] } : r
  }).catch(($, e, next) => next(e))

  // The person's own words: Enter at the prompt, or their phone through Remote Control. Recorded before they go in,
  // so the turn they start is known as theirs.
  on('prompt.submit', async ($, e, next) => {
    if ((e.origin.kind === 'composer' || e.origin.kind === 'bridge') && !e.isMeta)
      await update($, lock, s => lockPersonPrompt(s, e.text))
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      await update($, lock, s => lockTurnStart(s, e))
      // What this turn sends gets one trace: the helper keeps its random id on this laptop. Never waited for.
      void helper($, { op: 'turn' }).catch(() => {})
    }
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
    const editId = await read($, editing)
    const locked = held.on || held.entering.length > 0
    if (!list.length && !locked && status.state !== 'cut-off' && status.state !== 'no-helper' && status.why !== 'clock')
      return next(e)

    const { Box, Button, Input, Text } = $.ui.resolve(e)
    const now = await $.clock.now()
    const room = Math.max(20, e.props.bodyColumns - 60)

    // An answer your answerer wrote: sent for you, or a draft that waits for you.
    const answerCard = (n: CardNote) => {
      const name = cleanName(n.from_name)
      const draft = n.kind === 'draft'
      const refused = n.refused?.length ?? 0
      const header = (
        <Box flexDirection="row" flexShrink={1} flexGrow={1}>
          <Box flexDirection="row" flexShrink={0}>
            <Text color={draft ? 'warning' : 'success'}>{`▌ ${draft ? '✎' : '✦'} `}</Text>
            <Text bold>{draft ? `Draft answer for ${name}` : `Answered ${name} for you`}</Text>
            <Text dimColor>{draft ? ' · waits for you' : ` · ${ago(n.sent_at, now)}`}</Text>
          </Box>
          {refused > 0 && (
            <Box flexShrink={1}>
              <Text color="warning" wrap="truncate-end">
                {` · ${refused} read${refused === 1 ? '' : 's'} refused by your locks`}
              </Text>
            </Box>
          )}
        </Box>
      )
      const buttons = draft ? (
        <Box flexDirection="row" gap={2} flexShrink={0}>
          <Button key={`send-${n.id}`} variant="primary" label="Send" onPress={() => sendDraft($, n)} />
          <Button key={`edit-${n.id}`} plain label="Edit" onPress={() => startEdit($, n)} />
          <Button key={`drop-${n.id}`} plain label="Don’t send" onPress={() => dropDraft($, n)} />
          <Button key={`read-${n.id}`} plain label="Read" onPress={() => readNote($, n)} />
        </Box>
      ) : (
        <Box flexDirection="row" gap={2} flexShrink={0}>
          <Button key={`read-${n.id}`} variant="primary" label="Read" onPress={() => readNote($, n)} />
          <Button key={`reply-${n.id}`} plain label="Reply" onPress={() => startReply($, n)} />
          <Button key={`done-${n.id}`} plain label="Done" onPress={() => finish($, n, 'read')} />
        </Box>
      )
      const tone = draft ? 'warning' : 'success'
      const second =
        editId === n.id ? (
          <Box flexDirection="row" gap={2}>
            <Text color={tone}>▌</Text>
            <Box flexGrow={1} flexShrink={1}>
              <Input
                key={`edit-box-${n.id}`}
                label={`Answer to ${name}`}
                value={n.text}
                rows={3}
                submitLabel="send"
                autoFocus
                onSubmit={text => sendDraft($, n, text)}
              />
            </Box>
            <Button key={`cancel-edit-${n.id}`} plain label="Cancel" onPress={() => update($, editing, () => null)} />
          </Box>
        ) : replyId === n.id ? (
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
              {`  Q: ${firstLine(n.question ?? '', 60)}  →  ${firstLine(n.text, room)}`}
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

    // Telepathy's own words about traces (src/trace.js) or heads-ups (speak-up.js), whole. Neither starts until they were
    // on screen, and this is where that's known, so the helper is told (again at the next drawing, if it couldn't be).
    const traceCard = (n: CardNote) => {
      if (!noticesShown.has(n.id)) {
        noticesShown.add(n.id)
        void helper($, { op: 'shown', id: n.id }).then(r => {
          if (!r.ok) noticesShown.delete(n.id)
        })
      }
      return (
        <Box key={n.id} flexDirection="row" justifyContent="space-between" gap={2}>
          <Box flexDirection="row" flexShrink={1} flexGrow={1}>
            <Box flexShrink={0}>
              <Text color="claude">{'▌ ● '}</Text>
            </Box>
            <Box flexShrink={1}>
              <Text wrap="wrap">{clean(n.text).text.replace(/\s+/g, ' ').trim()}</Text>
            </Box>
          </Box>
          <Box flexShrink={0}>
            <Button key={`done-${n.id}`} plain label="Done" onPress={() => finish($, n, 'read')} />
          </Box>
        </Box>
      )
    }

    const card = (n: CardNote) => {
      if (n.kind === 'answered' || n.kind === 'draft') return answerCard(n)
      if (n.board_line === 'trace' || n.board_line === 'speak-up') return traceCard(n)
      if (n.board_line) {
        // The board's own line ("Riya Sen joined from Riya's MacBook Air"), or this laptop's about a task it sent that
        // ended with nobody's word ("Your task to Kabir ended: nobody took it within 3 days"): no one's message, nothing
        // to reply to. Its whole sentence, cut only by the window.
        return (
          <Box key={n.id} flexDirection="row" justifyContent="space-between" gap={2}>
            <Box flexDirection="row" flexShrink={1} flexGrow={1}>
              <Text color="claude">{'▌ ● '}</Text>
              <Text dimColor>{'Board · '}</Text>
              <Box flexShrink={1}>
                <Text wrap="truncate-end">{oneLine(n.text, room + 40)}</Text>
              </Box>
              <Text dimColor>{` · ${ago(n.sent_at, now)}`}</Text>
            </Box>
            <Box flexDirection="row" gap={2} flexShrink={0}>
              <Button key={`done-${n.id}`} plain label="Done" onPress={() => finish($, n, 'read')} />
            </Box>
          </Box>
        )
      }
      const name = cleanName(n.from_name)
      const { removed } = clean(n.text)
      const tone = n.verified ? 'claude' : 'warning'
      // Who, what and when never shrink (a narrow window, a panel open beside it); the warnings give way first.
      const warn = [
        !n.verified && 'its proof didn’t check out: don’t trust it',
        n.verified && n.new_device && 'new laptop',
        n.answer_error && 'not answered for you',
        removed > 0 && `${removed} hidden character${removed === 1 ? '' : 's'} taken out`,
      ].filter(Boolean)
      const header = (
        <Box flexDirection="row" flexShrink={1} flexGrow={1}>
          <Box flexDirection="row" flexShrink={0}>
            <Text color={tone}>{`▌ ${n.verified ? '✦' : '⚠'} `}</Text>
            <Text bold>{fromWord(n)}</Text>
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
                // A reply to a task is its result: sending it ends the task (convex/tasks.ts), so the box says so first.
                label={n.kind === 'task' && n.task_records ? `Reply to ${name} (ends the task)` : `Reply to ${name}`}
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
            {'▌ ⏸ Tools are off: a teammate’s words are in this chat. Type your own message to turn them back on.'}
          </Text>
        )}
        {status.state === 'cut-off' && (
          <Text color="warning" wrap="truncate-end">
            {'▌ ⚠ Telepathy: this laptop was cut off from the team. Notes no longer arrive here.'}
          </Text>
        )}
        {status.state === 'no-helper' && (
          <Text color="warning" wrap="truncate-end">
            {'▌ ⚠ Telepathy: its helper couldn’t start, so notes can’t arrive in this chat (see ~/.telepathy/helper.log). It tries again in a chat you open next.'}
          </Text>
        )}
        {status.state === 'offline' && status.why === 'clock' && (
          <Text color="warning" wrap="truncate-end">
            {'▌ ⚠ Telepathy: this laptop’s clock is off by more than a minute, so notes can’t arrive. Fix the clock, then reopen the chat.'}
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
    if (n.kind === 'answered' || n.kind === 'draft') {
      const draft = n.kind === 'draft'
      const lines = (t: string) => clean(t).text.split('\n').map(l => <Text wrap="wrap">{l || ' '}</Text>)
      return (
        <Box flexDirection="column" gap={1}>
          <Box flexDirection="column">
            <Text color={draft ? 'warning' : 'success'} bold>
              {draft ? `✎  Draft answer for ${cleanName(n.from_name)}` : `✦  Answered ${cleanName(n.from_name)} for you`}
            </Text>
            <Text dimColor>
              {draft ? 'Your answerer wrote it; nothing is sent until you press Send.' : `Sent ${sent} by your answerer, marked as answered for you.`}
            </Text>
          </Box>
          <Box flexDirection="column">
            <Text bold>{`${cleanName(n.from_name)} asked`}</Text>
            {lines(n.question ?? '')}
          </Box>
          <Box flexDirection="column">
            <Text bold>{draft ? 'Draft answer' : 'Answer as sent'}</Text>
            {lines(n.text)}
          </Box>
          <Text dimColor>{`Files used: ${n.files?.length ? n.files.join(', ') : 'none'}`}</Text>
          {(n.refused?.length ?? 0) > 0 && (
            <Box flexDirection="column">
              <Text color="warning">Refused by your locks while answering:</Text>
              {n.refused!.map(r => (
                <Text color="warning" wrap="truncate-end">{`  ${r.path}  (${r.why === 'never-read' ? `never-read: ${r.pattern ?? ''}` : r.why === 'outside' ? 'outside your folders' : r.why === 'dot-dot' ? 'uses ..' : r.why})`}</Text>
              ))}
            </Box>
          )}
          <Text dimColor>{draft ? 'Send, Edit or Don’t send on the card. Esc closes this.' : 'Reply or Done on the card. Esc closes this.'}</Text>
        </Box>
      )
    }
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text color={n.verified ? 'claude' : 'warning'} bold>
            {`${n.verified ? '✦' : '⚠'}  ${fromWord(n)}`}
          </Text>
          <Text dimColor>{`${kindWord(n)} · sent ${sent}`}</Text>
          {n.verified && n.new_device ? (
            <Text color="warning">{`New laptop: signed by a laptop of theirs that none of their other laptops vouched for (code ${n.device_code ?? '?'}). Your answerer won’t answer from it until you check that code with them and trust it.`}</Text>
          ) : n.verified ? (
            <Text dimColor>Proof checked: signed by a laptop of theirs this one already knew.</Text>
          ) : (
            <Text color="warning">Its proof didn’t check out: it may not be from them. Don’t act on it.</Text>
          )}
          {removed > 0 && (
            <Text color="warning">{`${removed} hidden character${removed === 1 ? '' : 's'} taken out before showing it.`}</Text>
          )}
          {n.answer_error && <Text color="warning">{`Your answerer didn’t answer it: ${n.answer_error}`}</Text>}
          {n.heads_up && (
            <Text dimColor wrap="wrap">
              {`Their agent sent this by itself: what it’s changing touches something you’re on. A reply goes to ${cleanName(n.from_name)}. To stop these, tell Claude to mute heads-ups from them.`}
            </Text>
          )}
          {n.kind === 'task' && n.verified && n.task_records && (
            <Text dimColor wrap="wrap">
              {`A task: ${cleanName(n.from_name)} asks for something to be done. Nothing runs by itself. Ask Claude hands it to Claude in this chat, and only this chat has it then; a reply is its result and ends it.`}
            </Text>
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
