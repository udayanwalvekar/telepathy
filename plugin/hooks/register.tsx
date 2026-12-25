// Telepathy's Claude Code add-on. While a chat is open it is attached to this laptop's one Telepathy helper (which
// holds the live line for every open chat, src/daemon.js) through a tiny relay it starts, and shows each teammate's
// note as a card above the prompt. When the person's answerer has answered a teammate's question for them, the card
// says so ("Answered Kabir for you"); in approve mode the answer waits as a draft card with Send, Edit and Don't send.
// Nothing reaches Claude unless the person presses Ask Claude; then the note goes in as quoted data from a named
// teammate, and every tool call is refused until the person types their own next message. The same lock goes on when
// Claude runs a Telepathy command that reads teammates' words into the chat (--text): the command shows them only
// once this chat's tools are off.
// Several open chats show the same card; the first one the person acts in takes the note, and the others drop it.
// Two cards ask the person themselves something: what they let the team do with them, and "do this automatically next
// time?" (permissions.js). Only their own press answers one; nothing of either goes to Claude.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren, RenderElement } from 'claude-code'

import type { AutoAsk, CardNote, Choosing, LineInfo, Lock, PermissionsAsk } from '../types'
import {
  BAD_KEY,
  CLOCK_OFF,
  CUT_OFF,
  LOCK0,
  NO_HELPER,
  TOOLS_OFF,
  TOOLS_OFF_LINE,
  ago,
  arrivedWords,
  clean,
  cleanName,
  cardLine,
  firstLine,
  frameNote,
  fromWord,
  handedOver,
  hasWords,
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
  TOUCH_ID,
  TYPE_IT_YOURSELF,
  WHILE_ON,
  codeRedAnswer,
  codeRedArgv,
  codeRedSettled,
  codeRedWords,
  heardWords,
} from './code-red.js'
import {
  CHOOSING0,
  DOMAIN_WHY,
  NO_DOMAIN,
  PUT_OFF,
  askWhatTheyAllow,
  autoAsks,
  autoNoWords,
  autoOffWords,
  autoYesWords,
  cardOf,
  domainSavedWords,
  isTicked,
  accountLine,
  listHint,
  listLayout,
  permissionsAnswer,
  permissionsAsk,
  permissionsTitle,
  savedWords,
  saysYes,
} from './permissions.js'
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
const permissions = atom({ plugin: 'telepathy', key: 'permissions' } as const, null as PermissionsAsk | null, { shape: 'permissions-1' })
const choosing = atom({ plugin: 'telepathy', key: 'choosing' } as const, CHOOSING0 as Choosing, { shape: 'choosing-1' })
const autoAsking = atom({ plugin: 'telepathy', key: 'autoAsks' } as const, [] as AutoAsk[], { shape: 'auto-asks-1' })
const autoOff = atom({ plugin: 'telepathy', key: 'autoOff' } as const, [] as string[])

/** A task that's a card although Code Red is on, or that this laptop tried, or a question that waits because of what the
 * person or their team allows: which, in a few words. The whole of it is in the panel Read opens. */
const runNoteShort = (note: string, kind: string) =>
  kind !== 'task' ? 'waits for you' : /^It waits its turn/.test(note) ? 'waits its turn' : /^Your laptop (was doing|tried) this/.test(note) ? 'your laptop tried it' : 'didn’t run by itself'

const PANE = 'telepathy-note'
const SHOWN = 3 // cards drawn at once; the rest are counted

type Result = { ok: boolean; error?: string; to?: string; code?: string; code_red?: CodeRed; touches?: Touch[] }

// This chat's relay to the laptop's helper, and answers still on their way. A reload starts a fresh relay.
let child: Awaited<ReturnType<$['process']['open']>>['token'] | undefined
let seq = 0
const waiting = new Map<number, (r: Result) => void>()
// What may still land after the chat stopped waiting for it, to say how it ended: the person's words (whose card, and
// what), or what they saved (the words for when it's kept).
type Words = { n: CardNote; what: 'reply' | 'answer' }
type Kept = { saved: string }
const late = new Map<number, Words | Kept>()
const inFlight = new Set<string>()
// What's in the owner's work-email field so far, for its Save button.
let workEmail = ''
// The last button pressed above the prompt, and when (see the ui.press hook).
let pressed: { card: string; at: number } | undefined
// The band's own id, so a reply box can take the keys the moment it is drawn.
let band: string | undefined
const noticesShown = new Set<string>() // the cards about traces and heads-ups this chat drew, as the helper knows
// The notes put off with Later, as the helper last said: the quiet line by the prompt says when the first is back.
let putOff: { from_name?: string; until: number }[] = []
let laterShown = ''
// Every note this chat has heard of, so one that comes is said once; undefined until the helper's first list.
let heard: Set<string> | undefined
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

/** Asks the helper for something. No answer in time isn't a no: the helper goes on with it. With `what` it was, the chat
 * still says how that ended if the answer comes later. */
function helper($: $, cmd: Record<string, unknown>, ms = 20_000, what?: Words | Kept): Promise<Result> {
  const token = child
  if (!token) return Promise.resolve({ ok: false, error: 'Telepathy isn’t running in this chat' })
  const req = ++seq
  return new Promise(resolve => {
    waiting.set(req, resolve)
    const timer = $.clock.after(ms, () => {
      if (!waiting.delete(req)) return
      if (what) late.set(req, what)
      resolve({ ok: false, code: 'no-answer', error: 'Telepathy didn’t answer in time' })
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
    // With tidy a card isn't on screen until the ✦ is opened: each new one is said, once. The first list is what waited
    // when the chat opened, and the ✦ counts those.
    // The card about ccd is one card with news of its own: a reminder, and that ccd is there now.
    const news = (n: CardNote) => (n.ccd ? `${n.id} ${n.ccd.at} ${n.sent_at}` : n.id)
    const came = heard ? list.filter(n => !heard!.has(news(n)) && n.ccd?.at !== 'going') : []
    heard = new Set([...(heard ?? []), ...list.map(news)])
    panelDrawn = false
    await update($, notes, () => list)
    const said = withTidy ? arrivedWords(came, folded) : null
    if (said) void sayArrived($, said)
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
    await update($, line, () => ({ state: ev.state, me: ev.me, why: ev.why }))
  } else if (ev.type === 'result') {
    const done = waiting.get(ev.req)
    waiting.delete(ev.req)
    const r = { ok: !!ev.ok, error: ev.error, to: ev.to, code: ev.code, code_red: ev.code_red, touches: ev.touches }
    done?.(r)
    const what = late.get(ev.req)
    late.delete(ev.req)
    if (what && 'saved' in what) void sayKept($, what.saved, r).catch(() => {})
    else if (what) void sayEnded($, what, r).catch(() => {})
  } else if (ev.type === 'code-red') {
    await heardCodeRed($, ev)
  } else if (ev.type === 'permissions') {
    // What the person still has to be asked, or nothing any more (answered or put off, here or in another chat).
    const ask = permissionsAsk(ev)
    await update($, permissions, () => ask)
    if (!ask) {
      workEmail = ''
      await update($, choosing, () => CHOOSING0)
    }
  } else if (ev.type === 'auto') {
    const home = await $.env.get('HOME').catch(() => undefined)
    await update($, autoAsking, () => autoAsks(ev, home))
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
      done({ ok: false, code: 'no-answer', error: 'Telepathy is reconnecting; try again in a moment' })
    }
    late.clear()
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

function readNote($: $, n: CardNote, inPlace = false) {
  // In tidy's panel the note opens on its own card, and closes there.
  if (inPlace)
    return void (async () => {
      if ((await read($, reading)) === n.id) return void (await update($, reading, () => null))
      await update($, reading, () => n.id)
      if (!n.mine && !(await take($, n, 'read'))) await update($, reading, () => null)
    })()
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
  if (text.trim()) await sendWords($, n, { op: 'reply', id: n.id, text }, 'reply')
}

/** Sends the person's words, and says what came of it. */
async function sendWords($: $, n: CardNote, cmd: Record<string, unknown>, what: Words['what']) {
  if (inFlight.has(n.id)) return
  inFlight.add(n.id)
  try {
    await sayEnded($, { n, what }, await helper($, cmd, 20_000, { n, what }))
  } finally {
    inFlight.delete(n.id)
  }
}

/** What's known of the person's words, and no more: sent, not sent, or no word yet. A slow board can still take them after
 * the wait, or after this chat's relay ended, so neither is ever "Not sent". */
async function sayEnded($: $, { n, what }: Words, out: Result) {
  const to = cleanName(out.to ?? n.from_name)
  if (out.code === 'no-answer') return $.ui.toast(`No word yet on your ${what} to ${to}. It may still go. If it does, its card goes away.`)
  if (out.code === 'sending') return $.ui.toast(`Your first ${what} to ${to} is still on its way. Its card goes away once it’s sent.`)
  if (!out.ok) return $.ui.toast(`Not sent: ${out.error}`)
  await update($, replying, id => (id === n.id ? null : id))
  await update($, editing, id => (id === n.id ? null : id))
  await closeIfOpen($, n.id)
  $.ui.toast(`${what === 'reply' ? 'Reply' : 'Answer'} sent to ${to}.`)
}

async function later($: $, n: CardNote) {
  const out = await helper($, { op: 'later', id: n.id })
  if (!out.ok) return $.ui.toast(out.error ?? 'Another chat already has this note.')
  await update($, replying, id => (id === n.id ? null : id))
  await closeIfOpen($, n.id)
  $.ui.toast('Put off for an hour, in every chat.')
}

/** A button on the card about ccd: the laptop's helper keeps what they said, and every chat's card follows. */
async function pressCcd($: $, what: string) {
  const out = await helper($, { op: 'ccd', do: what })
  if (!out.ok) return $.ui.toast(out.error ?? 'That didn’t work. Try again in a moment.')
  if (what === 'later') $.ui.toast('It comes back in a week.')
  if (what === 'never') $.ui.toast('You won’t be asked about ccd again.')
}

async function finish($: $, n: CardNote, how: string) {
  if (!n.mine && !(await take($, n, how))) return
  await helper($, { op: 'done', id: n.id, how })
  await update($, replying, id => (id === n.id ? null : id))
  await closeIfOpen($, n.id)
}

// ---- Answers your answerer wrote ----------------------------------------------------------------------------

const sendDraft = ($: $, n: CardNote, text?: string) =>
  sendWords($, n, { op: 'send-draft', id: n.id, ...(text !== undefined ? { text } : {}) }, 'answer')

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

// ---- What the person lets the team do, and "do this automatically next time?" -----------------------------------

const reason = (r: Result) => clean(r.error ?? 'Telepathy didn’t answer').text

/** One answer at a time: a second press while one is on its way does nothing. */
async function once(key: string, go: () => Promise<unknown>) {
  if (inFlight.has(key)) return
  inFlight.add(key)
  try {
    await go()
  } finally {
    inFlight.delete(key)
  }
}

/** Opens the card, or its whole list, and puts the keys on its first line. The button that was pressed goes in the same
 * drawing, and the ring falls to its neighbour then: the keys are moved once that has happened. */
async function showList($: $, ask: PermissionsAsk, how: Partial<Choosing>) {
  const listed = how.list || ask.needed === 'checklist' || ask.needed === 'news'
  const first = listed ? (ask.items[0]?.id ?? null) : null
  await update($, choosing, c => ({ ...c, open: true, row: first, ...how }))
  await $.clock.sleep(60)
  const key = ask.needed === 'domain' ? 'perm-email' : first ? `perm-row-${first}` : 'perm-ok'
  if (band) await $.ui.focus({ requestId: band, key }).catch(() => {})
}

/** A line pressed: ticked, or unticked. It stays in this chat until Save. */
const toggle = ($: $, item: PermissionsAsk['items'][number]) =>
  update($, choosing, c => ({ ...c, open: true, row: item.id, ticks: { ...c.ticks, [item.id]: !isTicked(item, c) } }))

/** OK, or Save: `ask` is what was on screen, so the board can tell when the team has changed what it asks for since. */
const answerPermissions = ($: $, ask: PermissionsAsk) =>
  once('permissions', async () => {
    const sent = permissionsAnswer(ask, await read($, choosing))
    const saved = savedWords(ask, sent)
    await sayKept($, saved, await helper($, sent, 20_000, { saved }))
  })

/** What's known of what they saved, like sayEnded: a slow board can still keep it after the wait. */
async function sayKept($: $, saved: string, out: Result) {
  if (out.ok) return answered($, saved)
  // Their email isn't the team's own after all: the list is what they go through.
  if (out.code === 'checklist') await update($, choosing, c => ({ ...c, open: true, list: true }))
  $.ui.toast(notSaved(out), { timeoutMs: 10_000 })
}

const notSaved = (out: Result) =>
  out.code === 'no-answer' ? 'No word yet on whether that was saved. If it was, this card goes away.' : `Not saved: ${reason(out)}`

async function answered($: $, words: string) {
  workEmail = ''
  await update($, permissions, () => null)
  await update($, choosing, () => CHOOSING0)
  $.ui.toast(words, { timeoutMs: 10_000 })
}

const permissionsLater = ($: $) =>
  once('permissions', async () => {
    const out = await helper($, { op: 'permissions-later' })
    if (!out.ok) return $.ui.toast(reason(out))
    await answered($, PUT_OFF)
  })

/** The owner: the team's email ending is theirs, or the team doesn't share one (`null`). */
const saveDomain = ($: $, email: string | null) =>
  once('permissions', async () => {
    const typed = email?.trim()
    if (typed === '') return $.ui.toast('Type your work email first.')
    const saved = typed ? domainSavedWords(typed) : NO_DOMAIN
    await sayKept($, saved, await helper($, { op: 'team-domain', ...(typed ? { email: typed } : { none: true }) }, 20_000, { saved }))
  })

const answerAuto = ($: $, ask: AutoAsk, yes: boolean) =>
  once(ask.id, async () => {
    const out = await helper($, { op: yes ? 'auto-yes' : 'auto-no', id: ask.id })
    if (!out.ok) return $.ui.toast(notSaved(out))
    await update($, autoAsking, asks => asks.filter(a => a.id !== ask.id))
    if (yes) await update($, autoOff, off => off.filter(id => id !== ask.id))
    $.ui.toast(yes ? autoYesWords(ask) : autoNoWords(ask), { timeoutMs: 10_000 })
  })

/** Stop doing this, on an answer that went by itself. The answer's card stays. */
const stopAuto = ($: $, n: CardNote, rule: string) =>
  once(rule, async () => {
    const out = await helper($, { op: 'auto-off', id: rule })
    if (!out.ok) return $.ui.toast(reason(out))
    await update($, autoOff, off => [...off.filter(id => id !== rule), rule].slice(-50))
    $.ui.toast(autoOffWords(n.from_name), { timeoutMs: 10_000 })
  })

async function closeIfOpen($: $, id: string) {
  if ((await read($, reading)) !== id) return
  await $.ui.close({ id: PANE })
  await update($, reading, () => null)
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
  if (before === null ? s.on : s.changed_at > before) sayCodeRed($, `${codeRedWords(s, await $.clock.now())}${s.on ? ` ${WHILE_ON}` : ''}`)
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
    if (s.on) words.push(WHILE_ON)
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

// ---- Drawing ----------------------------------------------------------------------------------------------------

type Els = ReturnType<EngineInterface['ui']['resolve']>

const isLocked = (held: Lock) => held.on || held.entering.length > 0

/** What the person has to know whatever else is on screen: tools are off, or notes can't arrive. */
function troubles(status: LineInfo, locked: boolean): { glyph: string; words: string }[] {
  const off = status.state === 'offline' ? { clock: CLOCK_OFF, 'bad-key': BAD_KEY }[status.why ?? ''] : ''
  const line = status.state === 'cut-off' ? CUT_OFF : status.state === 'no-helper' ? NO_HELPER : off
  return [...(locked ? [{ glyph: '⏸', words: TOOLS_OFF }] : []), ...(line ? [{ glyph: '⚠', words: line }] : [])]
}

/**
 * Whether tidy (github.com/udayanwalvekar/tidy) is in this chat with a ✦ and a side panel to show the cards in. Asked of
 * tidy itself, live, from inside a drawing: Claude Code answers an empty box when tidy isn't there, is an older one, or
 * has no room (its `tidy.seat`).
 */
async function tidyHasRoom($: $): Promise<boolean> {
  try {
    return hasWords(await $.ui.render({ plugin: 'tidy', component: 'seat', props: {} }))
  } catch {
    return false
  }
}

// With tidy nothing of Telepathy's stands above the prompt (folding that would take tidy's ✦ away with it), so what the
// person has to know is a line under it, which nothing folds; and a note that comes is said once, as its card isn't there
// to be seen until they open the ✦.
let withTidy = false
let folded = false // what is above the prompt is folded away, tidy's ✦ with it
let panelDrawn = false // the cards were drawn in the panel since the list last changed: it's open
async function sayArrived($: $, words: string) {
  await $.clock.sleep(500)
  if (!panelDrawn) $.ui.toast(words, { timeoutMs: 8000 })
}
let troubleSaid = ''
function sayTrouble($: $, words: string) {
  if (words === troubleSaid) return
  troubleSaid = words
  $.ui.status(words || undefined)
}

/** The whole of a note and what's known about it: in the panel Read opens, or in place on its card in tidy's (`inCard`:
 * who it's from and its buttons are around it already, and its words come first). */
function noteBody({ Box, Text }: Els, n: CardNote, stopped: readonly string[], inCard = false): RenderElement {
  const title = (tone: string, text: string) => (inCard ? null : <Text color={tone} bold>{text}</Text>)
  const foot = (text: string) => (inCard ? null : <Text dimColor>{text}</Text>)
  const { text, removed } = clean(n.text)
  const sent = new Date(n.sent_at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })
  const lines = (t: string) => clean(t).text.split('\n').map(l => <Text wrap="wrap">{l || ' '}</Text>)
  const refusedLines = (n: CardNote) =>
    (n.refused?.length ?? 0) > 0 && (
      <Box flexDirection="column">
        <Text color="warning">Refused by your locks while answering:</Text>
        {n.refused!.map(r => (
          <Text color="warning" wrap="truncate-end">{`  ${r.path}  (${r.why === 'never-read' ? `never-read: ${r.pattern ?? ''}` : r.why === 'outside' ? 'outside your folders' : r.why === 'dot-dot' ? 'uses ..' : r.why})`}</Text>
        ))}
      </Box>
    )
  // What was said in a talk, oldest first: the two agents settling something.
  const talkLines = (n: CardNote) => {
    const theirs = n.kind === 'settled' ? `${cleanName(n.from_name)}’s side` : `${cleanName(n.from_name)}’s agent`
    return (n.said ?? []).map(m => (
      <Box flexDirection="column">
        <Text bold>{m.mine ? 'Your agent' : theirs}</Text>
        {lines(m.text)}
      </Box>
    ))
  }
  if (n.kind === 'settled') {
    const name = cleanName(n.from_name)
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          {title(n.settled ? 'success' : 'warning', n.settled ? `✦  Settled with ${name}` : `●  Not settled with ${name}`)}
          <Text dimColor>{`Your agent worked on it for you. Ended ${sent}.`}</Text>
        </Box>
        <Box flexDirection="column">{lines(n.text)}</Box>
        <Box flexDirection="column">
          <Text bold>You asked it to settle</Text>
          {lines(n.question ?? '')}
        </Box>
        {talkLines(n)}
        <Text dimColor>{`Your files used: ${n.files?.length ? n.files.join(', ') : 'none'}`}</Text>
        {foot(n.question_id ? 'Reply or Done on the card. Esc closes this.' : 'Done on the card. Esc closes this.')}
      </Box>
    )
  }
  if (n.kind === 'answered' || n.kind === 'draft') {
    const draft = n.kind === 'draft'
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          {title(
            draft ? 'warning' : 'success',
            draft ? `✎  Draft answer for ${cleanName(n.from_name)}` : `✦  Answered ${cleanName(n.from_name)} for you${n.auto ? ', automatically' : ''}`,
          )}
          <Text dimColor>
            {draft ? 'Your answerer wrote it; nothing is sent until you press Send.' : `Sent ${sent} by your answerer, marked as answered for you.`}
          </Text>
          {draft && n.run_note && <Text color="warning">{clean(n.run_note).text}</Text>}
        </Box>
        {n.said?.length ? (
          talkLines(n)
        ) : (
          <Box flexDirection="column" gap={1}>
            <Box flexDirection="column">
              <Text bold>{`${cleanName(n.from_name)} asked`}</Text>
              {lines(n.question ?? '')}
            </Box>
            <Box flexDirection="column">
              <Text bold>{draft ? 'Draft answer' : 'Answer as sent'}</Text>
              {lines(n.text)}
            </Box>
          </Box>
        )}
        <Text dimColor>{`Files used: ${n.files?.length ? n.files.join(', ') : 'none'}`}</Text>
        {refusedLines(n)}
        {foot(draft ? 'Send, Edit or Don’t send on the card. Esc closes this.' : n.auto && !stopped.includes(n.auto) ? 'Reply, Done or Stop doing this on the card. Esc closes this.' : 'Reply or Done on the card. Esc closes this.')}
      </Box>
    )
  }
  const message = (
    <Box flexDirection="column">
      {text.split('\n').map(l => (
        <Text wrap="wrap">{l || ' '}</Text>
      ))}
    </Box>
  )
  return (
    <Box flexDirection="column" gap={1}>
      {inCard && message}
      <Box flexDirection="column">
        {title(n.verified ? 'claude' : 'warning', `${n.verified ? '✦' : '⚠'}  ${fromWord(n)}`)}
        <Text dimColor>{inCard ? `Sent ${sent}` : `${kindWord(n)} · sent ${sent}`}</Text>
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
        {n.answer_error && <Text color="warning">{`Your agent didn’t answer it: ${n.answer_error}`}</Text>}
        {n.run_note && <Text color="warning">{clean(n.run_note).text}</Text>}
        {n.heads_up && (
          <Text dimColor wrap="wrap">
            {`Their agent sent this by itself: what it’s changing touches something you’re on. A reply goes to ${cleanName(n.from_name)}. To stop these, tell Claude to mute heads-ups from them.`}
          </Text>
        )}
        {n.kind === 'task' && n.verified && n.task_records && (
          <Text dimColor wrap="wrap">
            {`A task: ${cleanName(n.from_name)} asks for something to be done. Ask Claude hands it to Claude in this chat, and only this chat has it then; a reply is its result and ends it. It runs by itself only while Code Red is on, on a laptop you turned on for it.`}
          </Text>
        )}
      </Box>
      {!inCard && message}
      {(n.said?.length ?? 0) > 0 && (
        <Box flexDirection="column" gap={1}>
          <Text dimColor>{'What your agent answered for you in it:'}</Text>
          {talkLines(n)}
          <Text dimColor>{`Your files used: ${n.files?.length ? n.files.join(', ') : 'none'}`}</Text>
          {refusedLines(n)}
        </Box>
      )}
      {foot(n.verified ? 'Reply, Ask Claude, Later or Done on the card. Esc closes this.' : 'Dismiss it on the card. Esc closes this.')}
    </Box>
  )
}

/** What waits for the person now, as the cards and the count on tidy's ✦ both show it. */
async function waitingNow($: $) {
  const list = await read($, notes)
  const status = await read($, line)
  const locked = isLocked(await read($, lock))
  const replyId = await read($, replying)
  const editId = await read($, editing)
  // The two questions for the person keep out of the way: never while tools are off or a box is open, nor on a laptop
  // that was cut off.
  const canAsk = !locked && !replyId && !editId && status.state !== 'cut-off'
  const ask = canAsk ? await read($, permissions) : null
  const auto = canAsk ? (await read($, autoAsking))[0] : undefined
  return { list, status, locked, replyId, editId, ask, auto }
}

/**
 * The cards: teammates' notes, answers sent for you, drafts, and what Telepathy asks the person. Drawn above the prompt
 * ('band'), or in the side panel of tidy's ✦ ('panel'), with the same words and buttons. Null when there's nothing.
 */
async function drawCards($: $, els: Els, at: { in: 'band' | 'panel'; columns: number; isFocused?: boolean }): Promise<RenderElement | null> {
  const panel = at.in === 'panel'
  const { list, status, locked, replyId, editId, ask, auto } = await waitingNow($)
  const pick = await read($, choosing)
  const stopped = await read($, autoOff)
  const trouble = panel ? [] : troubles(status, locked) // with tidy it's a line under the prompt (sayTrouble)
  if (!list.length && !ask && !auto && !trouble.length) return null

  const { Box, Button, Input, Text } = els
  const now = await $.clock.now()
  // How much of a note its card says: a line of it above the prompt, a few in the panel.
  const room = panel ? at.columns * 3 : Math.max(20, at.columns - 60) + 40
  const open = panel ? await read($, reading) : null // the note read in place, in the panel

  // ---- The two layouts. Above the prompt a card is one wide line with its buttons at the end, its words under it, and
  // a bar down the left. The panel is narrow: the words come whole lines at a time, and the buttons last.
  const edge = panel ? '' : '▌ '
  const actions = panel
    ? ({ flexDirection: 'row', columnGap: 2, flexWrap: 'wrap' } as const)
    : ({ flexDirection: 'row', gap: 2, flexShrink: 0 } as const)
  const frame = (key: string, header: RenderChildren, buttons: RenderChildren, second?: RenderChildren) =>
    panel ? (
      <Box key={key} flexDirection="column">
        {header}
        {second}
        {key === replyId || key === editId ? null : buttons}
      </Box>
    ) : (
      <Box key={key} flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between" gap={2}>
          {header}
          {buttons}
        </Box>
        {second}
      </Box>
    )
  // Who, what and when never shrink (a narrow window, a panel open beside it); the warnings give way first.
  const head = (tone: string, glyph: string, title: string, rest: string, warn = '') =>
    panel ? (
      <Box flexDirection="column">
        <Text wrap="wrap">
          <Text color={tone}>{`${glyph} `}</Text>
          <Text bold>{title}</Text>
          <Text dimColor>{rest}</Text>
        </Text>
        {warn ? <Text color="warning" wrap="wrap">{warn}</Text> : null}
      </Box>
    ) : (
      <Box flexDirection="row" flexShrink={1} flexGrow={1}>
        <Box flexDirection="row" flexShrink={0}>
          <Text color={tone}>{`${edge}${glyph} `}</Text>
          <Text bold>{title}</Text>
          <Text dimColor>{rest}</Text>
        </Box>
        {warn ? (
          <Box flexShrink={1}>
            <Text color="warning" wrap="truncate-end">
              {` · ${warn}`}
            </Text>
          </Box>
        ) : null}
      </Box>
    )
  // Telepathy's own sentences: a dot or a star, then the words.
  const line1 = (glyph: string, words: RenderChildren) => (
    <Box flexDirection="row" flexShrink={1} flexGrow={1}>
      <Box flexShrink={0}>
        <Text color="claude">{`${edge}${glyph} `}</Text>
      </Box>
      <Box flexShrink={1}>{words}</Box>
    </Box>
  )
  // A note's words under its first line: the start of them, or in the panel, after Read, all of it.
  const words = (n: CardNote, tone: string, text: string, asked = '') =>
    panel ? (
      open === n.id ? (
        noteBody(els, n, stopped, true)
      ) : (
        <Box flexDirection="column">
          {asked ? <Text dimColor wrap="wrap">{`“${asked}”`}</Text> : null}
          <Text wrap="wrap">{text}</Text>
        </Box>
      )
    ) : (
      <Box flexDirection="row">
        <Text color={tone}>▌ </Text>
        <Text dimColor wrap="truncate-end">
          {asked ? `  Q: ${asked}  →  ${text}` : `  ${text}`}
        </Text>
      </Box>
    )
  // A box to type in. In the panel what it answers stays above it, and Cancel stands where the buttons were.
  const typeBox = (tone: string, said: RenderChildren, input: RenderChildren, cancel: RenderChildren) =>
    panel ? (
      <Box flexDirection="column">
        {said}
        {input}
        <Box flexDirection="row">{cancel}</Box>
      </Box>
    ) : (
      <Box flexDirection="row" gap={2}>
        <Text color={tone}>▌</Text>
        <Box flexGrow={1} flexShrink={1}>
          {input}
        </Box>
        {cancel}
      </Box>
    )
  const typeHere = at.isFocused === false ? 'press ctrl+x tab, then type' : 'type, then Enter'
  const replyBox = (n: CardNote, tone: string, said: RenderChildren) => {
    const name = cleanName(n.from_name)
    return typeBox(
      tone,
      said,
      <Input
        key={`reply-box-${n.id}`}
        // A reply to a task is its result: sending it ends the task (convex/tasks.ts), so the box says so first.
        label={n.kind === 'task' && n.task_records ? `Reply to ${name} (ends the task)` : `Reply to ${name}`}
        placeholder={typeHere}
        submitLabel="send"
        autoFocus
        onSubmit={text => sendReply($, n, text)}
      />,
      <Button key={`cancel-${n.id}`} plain label="Cancel" onPress={() => update($, replying, () => null)} />,
    )
  }
  const readButton = (n: CardNote, main = true) =>
    open !== n.id && main ? (
      <Button key={`read-${n.id}`} variant="primary" label="Read" onPress={() => readNote($, n, panel)} />
    ) : (
      <Button key={`read-${n.id}`} plain label={open === n.id ? 'Show less' : 'Read'} onPress={() => readNote($, n, panel)} />
    )

  // ---- The cards ----------------------------------------------------------------------------------------------

  // An answer your answerer wrote: sent for you, or a draft that waits for you.
  const answerCard = (n: CardNote) => {
    const name = cleanName(n.from_name)
    const draft = n.kind === 'draft'
    const refused = n.refused?.length ?? 0
    const tone = draft ? 'warning' : 'success'
    const header = head(
      tone,
      draft ? '✎' : '✦',
      draft ? `Draft answer for ${name}` : `Answered ${name} for you${n.auto ? ', automatically' : ''}`,
      draft ? ' · waits for you' : ` · ${ago(n.sent_at, now)}`,
      refused > 0 ? `${refused} read${refused === 1 ? '' : 's'} refused by your locks` : '',
    )
    const buttons = draft ? (
      <Box {...actions}>
        <Button key={`send-${n.id}`} variant="primary" label="Send" onPress={() => sendDraft($, n)} />
        <Button key={`edit-${n.id}`} plain label="Edit" onPress={() => startEdit($, n)} />
        <Button key={`drop-${n.id}`} plain label="Don’t send" onPress={() => dropDraft($, n)} />
        {readButton(n, false)}
      </Box>
    ) : (
      <Box {...actions}>
        {readButton(n)}
        <Button key={`reply-${n.id}`} plain label="Reply" onPress={() => startReply($, n)} />
        <Button key={`done-${n.id}`} plain label="Done" onPress={() => finish($, n, 'read')} />
        {n.auto && !stopped.includes(n.auto) && (
          <Button key={`auto-off-${n.id}`} plain label="Stop doing this" onPress={() => stopAuto($, n, n.auto!)} />
        )}
      </Box>
    )
    const said = words(n, tone, firstLine(n.text, panel ? room : room - 40), firstLine(n.question ?? '', panel ? at.columns * 2 : 60))
    const second =
      editId === n.id
        ? typeBox(
            tone,
            said,
            <Input
              key={`edit-box-${n.id}`}
              label={`Answer to ${name}`}
              value={n.text}
              rows={3}
              submitLabel="send"
              autoFocus
              onSubmit={text => sendDraft($, n, text)}
            />,
            <Button key={`cancel-edit-${n.id}`} plain label="Cancel" onPress={() => update($, editing, () => null)} />,
          )
        : replyId === n.id
          ? replyBox(n, tone, said)
          : said
    return frame(n.id, header, buttons, second)
  }

  // How something your agent was settling with a teammate's ended.
  const settledCard = (n: CardNote) => {
    const name = cleanName(n.from_name)
    const tone = n.settled ? 'success' : 'warning'
    const said = words(n, tone, firstLine(n.text, room))
    return frame(
      n.id,
      head(tone, n.settled ? '✦' : '●', n.settled ? `Settled with ${name}` : `Not settled with ${name}`, ` · ${ago(n.sent_at, now)}`),
      <Box {...actions}>
        {readButton(n)}
        {n.question_id && <Button key={`reply-${n.id}`} plain label="Reply" onPress={() => startReply($, n)} />}
        <Button key={`done-${n.id}`} plain label="Done" onPress={() => finish($, n, 'read')} />
      </Box>,
      replyId === n.id ? replyBox(n, tone, said) : said,
    )
  }

  const doneButton = (n: CardNote) => (
    <Box {...actions}>
      <Button key={`done-${n.id}`} plain label="Done" onPress={() => finish($, n, 'read')} />
    </Box>
  )

  // Telepathy's own words, whole: about traces, that they're kept (src/trace.js) or the owner's day (src/trace-day.js), or
  // about heads-ups (speak-up.js). Neither traces nor heads-ups start until their card was on screen, and this is where
  // that's known, so the helper is told (again at the next drawing, if it couldn't be).
  const traceCard = (n: CardNote) => {
    if (n.board_line !== 'trace-day' && !noticesShown.has(n.id)) {
      noticesShown.add(n.id)
      void helper($, { op: 'shown', id: n.id }).then(r => {
        if (!r.ok) noticesShown.delete(n.id)
      })
    }
    return frame(n.id, line1('●', <Text wrap="wrap">{clean(n.text).text.replace(/\s+/g, ' ').trim()}</Text>), doneButton(n))
  }

  // ccd, for someone whose one Claude account ran out. Set it up shows the line to paste: nothing is installed from here.
  const ccdCard = (n: CardNote) => {
    const press = (key: string, label: string, what: string, primary = false) => (
      <Button key={`ccd-${key}`} {...(primary ? { variant: 'primary' as const } : { plain: true })} label={label} onPress={() => pressCcd($, what)} />
    )
    const at = n.ccd!
    const under = [
      ...(at.line ? [<Text color="claude" wrap="wrap">{clean(at.line).text}</Text>] : []),
      ...(at.then ?? []).map(t => <Text dimColor wrap="wrap">{clean(t).text}</Text>),
    ]
    const buttons =
      at.at === 'offer' ? [press('start', 'Set it up', 'start', true), press('later', 'Remind me in a week', 'later'), press('never', 'Don’t ask again', 'never')]
      : at.at === 'going' ? [press('later', 'Remind me in a week', 'later'), press('never', 'Don’t ask again', 'never')]
      : [press('done', 'Done', 'done')]
    return frame(
      n.id,
      line1('✦', <Text bold wrap="wrap">{clean(at.head).text}</Text>),
      <Box {...actions}>{buttons}</Box>,
      under.length ? <Box flexDirection="column">{under.map(t => line1(' ', t))}</Box> : null,
    )
  }

  const card = (n: CardNote) => {
    if (n.board_line === 'ccd' && n.ccd) return ccdCard(n)
    if (n.kind === 'answered' || n.kind === 'draft') return answerCard(n)
    if (n.kind === 'settled') return settledCard(n)
    if (n.board_line === 'trace' || n.board_line === 'trace-day' || n.board_line === 'speak-up') return traceCard(n)
    if (n.board_line) {
      // The board's own line ("Riya Sen joined from Riya's MacBook Air"), or this laptop's about a task it sent that
      // ended with nobody's word ("Your task to Kabir ended: nobody took it within 3 days"): no one's message, nothing
      // to reply to. Its whole sentence, cut only by the window.
      const how = n.board_line === 'permissions' ? askWhatTheyAllow(n.from_name) : ''
      if (panel)
        return frame(
          n.id,
          line1(
            '●',
            <Text wrap="wrap">
              <Text dimColor>{'Board · '}</Text>
              {oneLine(n.text, room)}
              <Text dimColor>{` · ${ago(n.sent_at, now)}${how ? ` · ${how}` : ''}`}</Text>
            </Text>,
          ),
          doneButton(n),
        )
      return frame(
        n.id,
        <Box flexDirection="row" flexShrink={1} flexGrow={1}>
          <Text color="claude">{'▌ ● '}</Text>
          <Text dimColor>{'Board · '}</Text>
          <Box flexShrink={1}>
            <Text wrap="truncate-end">{oneLine(n.text, room)}</Text>
          </Box>
          <Text dimColor>{` · ${ago(n.sent_at, now)}`}</Text>
          {how ? (
            <Box flexShrink={2}>
              <Text dimColor wrap="truncate-end">{` · ${how}`}</Text>
            </Box>
          ) : null}
        </Box>,
        doneButton(n),
      )
    }
    const { removed } = clean(n.text)
    const tone = n.verified ? 'claude' : 'warning'
    const warn = [
      !n.verified && 'its proof didn’t check out: don’t trust it',
      n.verified && n.new_device && 'new laptop',
      n.answer_error &&
        (/telepathy locks login/.test(n.answer_error)
          ? 'not answered: your agent needs a Claude login'
          : /isn’t signed in on this laptop/.test(n.answer_error)
            ? 'not answered: Claude Code isn’t signed in here'
            : 'not answered for you'),
      n.run_note && runNoteShort(n.run_note, n.kind),
      n.refused?.length && `${n.refused.length} read${n.refused.length === 1 ? '' : 's'} refused by your locks`,
      removed > 0 && `${removed} hidden character${removed === 1 ? '' : 's'} taken out`,
    ].filter(Boolean)
    const buttons = !n.verified ? (
      <Box {...actions}>
        {readButton(n)}
        <Button key={`dismiss-${n.id}`} plain label="Dismiss" onPress={() => finish($, n, 'dismissed')} />
      </Box>
    ) : (
      <Box {...actions}>
        {readButton(n)}
        <Button key={`reply-${n.id}`} plain label="Reply" onPress={() => startReply($, n)} />
        <Button key={`ask-${n.id}`} plain label="Ask Claude" onPress={() => askClaude($, n)} />
        <Button key={`later-${n.id}`} plain label="Later" onPress={() => later($, n)} />
        {n.mine && <Button key={`done-${n.id}`} plain label="Done" onPress={() => finish($, n, 'read')} />}
      </Box>
    )
    const said = words(n, tone, cardLine(n, room))
    return frame(
      n.id,
      head(tone, n.verified ? '✦' : '⚠', fromWord(n), ` · ${kindWord(n)} · ${ago(n.sent_at, now)}`, warn.join(' · ')),
      buttons,
      replyId === n.id ? replyBox(n, tone, said) : said,
    )
  }

  // "For future questions from Kabir, answer automatically?" One at a time.
  const autoCard = (a: AutoAsk) =>
    frame(
      `auto-${a.id}`,
      line1('✦', <Text bold wrap="wrap">{a.words}</Text>),
      <Box {...actions}>
        <Button key={`auto-yes-${a.id}`} variant="primary" label="Yes, automatically" onPress={() => answerAuto($, a, true)} />
        <Button key={`auto-no-${a.id}`} plain label="No, keep asking" onPress={() => answerAuto($, a, false)} />
      </Box>,
      a.folders.length > 0 ? line1(' ', <Text dimColor wrap="wrap">{`Only from ${a.folders.join(', ')}`}</Text>) : null,
    )

  // What the person lets the team do. While teammates' notes wait it's one line under them, until they open it.
  const permissionsCard = (p: PermissionsAsk) => {
    const short = list.length > 0 && !pick.open
    const listed = p.needed !== 'summary' || pick.list
    const later = <Button key="perm-later" plain label="Later" onPress={() => permissionsLater($)} />
    const buttons = short ? (
      <Box {...actions}>
        <Button key="perm-open" variant="primary" label="Open" onPress={() => showList($, p, {})} />
        {later}
      </Box>
    ) : p.needed === 'domain' ? (
      <Box {...actions}>
        <Button key="perm-save" variant="primary" label="Save" onPress={() => saveDomain($, workEmail)} />
        <Button key="perm-none" plain label="We don’t share one" onPress={() => saveDomain($, null)} />
        {later}
      </Box>
    ) : listed ? (
      <Box {...actions}>
        <Button key="perm-save" variant="primary" label="Save" onPress={() => answerPermissions($, p)} />
        {later}
      </Box>
    ) : (
      <Box {...actions}>
        <Button key="perm-ok" variant="primary" label="OK" onPress={() => answerPermissions($, p)} />
        <Button key="perm-change" plain label="Change" onPress={() => showList($, p, { list: true })} />
        {later}
      </Box>
    )
    const sheet = (...rows: RenderChildren[]) =>
      frame(
        'permissions',
        line1('✦', <Text bold wrap={panel ? 'wrap' : 'truncate-end'}>{permissionsTitle(p, { listed, short })}</Text>),
        buttons,
        rows.length ? <Box flexDirection="column">{rows}</Box> : null,
      )
    if (short) return sheet()
    const bar = (rows: number) =>
      panel ? null : (
        <Box flexDirection="column" width={4} flexShrink={0}>
          {Array.from({ length: rows }, () => (
            <Text color="claude">▌</Text>
          ))}
        </Box>
      )
    if (p.needed === 'domain')
      return sheet(
        <Box flexDirection="row">
          {bar(1)}
          <Box flexShrink={1}>
            <Text dimColor wrap="wrap">{DOMAIN_WHY}</Text>
          </Box>
        </Box>,
        <Box flexDirection="row">
          {bar(1)}
          <Box flexGrow={1} flexShrink={1}>
            <Input
              key="perm-email"
              label="Work email"
              placeholder={typeHere}
              submitLabel="save"
              autoFocus
              onInput={text => {
                workEmail = text
              }}
              onSubmit={text => void saveDomain($, text)}
            />
          </Box>
        </Box>,
      )
    const invited = p.needed === 'summary' && p.email && (
      <Box flexDirection="row">
        {bar(1)}
        <Box flexDirection={panel ? 'column' : 'row'} columnGap={2} flexShrink={1}>
          <Box flexShrink={1}>
            <Text wrap="truncate-end">{pick.notMine ? `You said ${p.email} isn’t your email` : `You were invited as ${p.email}`}</Text>
          </Box>
          {pick.notMine ? (
            <Button key="perm-mine" plain label="It is mine" onPress={() => update($, choosing, c => ({ ...c, notMine: false }))} />
          ) : (
            <Button key="perm-not-mine" plain label="Not my email" onPress={() => showList($, p, { list: true, notMine: true })} />
          )}
        </Box>
      </Box>
    )
    if (!listed)
      return sheet(
        invited,
        p.items.map(i => (
          <Box flexDirection="row">
            {bar(1)}
            <Box flexShrink={1}>
              <Text wrap={panel ? 'wrap' : 'truncate-end'}>
                <Text color="success">✓</Text>
                {` ${i.label}`}
              </Text>
            </Box>
          </Box>
        )),
        p.items.some(i => i.id === 'owner-reads') && (
          <Box flexDirection="row">
            {bar(1)}
            <Box flexShrink={1}>
              <Text dimColor wrap="wrap">{accountLine(p)}</Text>
            </Box>
          </Box>
        ),
      )
    // The list, and what the line in focus means: beside it, or under it where the window is narrow. Neither moves a
    // line when it changes, so the next click lands where it was aimed.
    const hint = listHint(p)
    const fit = listLayout(p.items.map(i => i.label), [hint, ...p.items.map(i => i.detail)], at.columns)
    const detail = (p.items.length > 1 && at.isFocused !== false && p.items.find(i => i.id === pick.row)?.detail) || hint
    const rows = (
      <Box flexDirection="column" width={fit.left} flexShrink={0}>
        {p.items.map(i => {
          const ticked = isTicked(i, pick)
          return (
            <Button key={`perm-row-${i.id}`} plain onPress={() => toggle($, i)}>
              <Text color={ticked ? 'success' : undefined} dimColor={!ticked}>
                {ticked ? '[✓]' : '[ ]'}
              </Text>
              <Text dimColor={!ticked}>{` ${i.label}`}</Text>
            </Button>
          )
        })}
      </Box>
    )
    const meaning = (
      <Box width={fit.right} flexShrink={1} minHeight={fit.beside ? undefined : fit.rows}>
        <Text dimColor wrap="wrap">{detail}</Text>
      </Box>
    )
    return sheet(
      invited,
      <Box flexDirection="row">
        {bar(fit.beside ? fit.rows : p.items.length + fit.rows)}
        <Box flexDirection={fit.beside ? 'row' : 'column'}>
          {rows}
          {meaning}
        </Box>
      </Box>,
    )
  }

  return (
    <Box flexDirection="column" gap={panel ? 1 : 0}>
      {trouble.map(t => (
        <Text color="warning" wrap="truncate-end">
          {`▌ ${t.glyph} ${t.words}`}
        </Text>
      ))}
      {list.slice(0, SHOWN).map(card)}
      {list.length > SHOWN && (
        <Text dimColor>{`${panel ? '' : '  '}+ ${list.length - SHOWN} more note${list.length - SHOWN === 1 ? '' : 's'}`}</Text>
      )}
      {auto && autoCard(auto)}
      {ask && permissionsCard(ask)}
    </Box>
  )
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

  // When a card goes, the ring stays at its place in the row, so a second Enter meant for what was just there can land on
  // a question. A yes from the person counts only when no other card was pressed a moment before.
  on('ui.press', { component: ['AbovePrompt', 'Pane'] }, async ($, e, next) => {
    const at = await $.clock.now()
    const card = cardOf(e.element)
    if (pressed && pressed.card !== card && at - pressed.at < 1500 && saysYes(e.element)) {
      pressed.at = at
      return { element: e.element }
    }
    pressed = { card, at }
    return next(e)
  })

  // Which line of the permissions list is in focus: what it means shows beside it. Once the person is in the card, a
  // teammate's note coming in doesn't fold it.
  on('ui.focus', { component: ['AbovePrompt', 'Pane'] }, async ($, e, next) => {
    const moved = await next(e)
    if (moved.deny || !(await read($, permissions))) return moved
    const at = e.element ?? ''
    const row = at.startsWith('perm-row-') ? at.slice('perm-row-'.length) : null
    const inside = at.startsWith('perm-') && at !== 'perm-open' && at !== 'perm-later'
    const c = await read($, choosing)
    if (c.row !== row || (inside && !c.open)) await update($, choosing, x => ({ ...x, row, open: x.open || inside }))
    return moved
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const hosted = await tidyHasRoom($)
    // Another screen on the same chat (a phone, the desktop app) has no ✦ and draws the cards itself: what's said in
    // the terminal goes by the terminal's drawing alone.
    if (e.surface === 'terminal') {
      withTidy = hosted
      folded = e.props.isCollapsed
      const trouble = troubles(await read($, line), isLocked(await read($, lock)))
      sayTrouble($, hosted ? trouble.map(t => (t.words === TOOLS_OFF ? TOOLS_OFF_LINE : t.words.replace(/^Telepathy: /, ''))).join(' ') : '')
      band = undefined
    }
    if (e.props.hasSurvey || hosted) return next(e)
    band = e.requestId
    return (await drawCards($, $.ui.resolve(e), { in: 'band', columns: e.props.bodyColumns, isFocused: e.props.isFocused })) ?? next(e)
  })

  // tidy's ✦ and its panel ask for these (its hooks/register.tsx): how many things wait, and the cards themselves.
  on('ui.render', { plugin: 'telepathy', component: 'badge' }, async ($, e, next) => {
    const { list, ask, auto } = await waitingNow($)
    const waits = list.length + (ask ? 1 : 0) + (auto ? 1 : 0)
    const { Text } = $.ui.resolve(e)
    return waits ? <Text>{String(waits)}</Text> : next(e)
  })
  on('ui.render', { plugin: 'telepathy', component: 'messages' }, async ($, e, next) => {
    panelDrawn = true
    return (await drawCards($, $.ui.resolve(e), { in: 'panel', columns: e.props.columns, isFocused: e.props.isFocused })) ?? next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const id = await read($, reading)
    const n = (await read($, notes)).find(x => x.id === id)
    const els = $.ui.resolve(e)
    if (!n) return <els.Text dimColor>This note was dealt with, here or in another chat.</els.Text>
    return noteBody(els, n, await read($, autoOff))
  })
}
