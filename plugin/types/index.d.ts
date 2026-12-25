// The add-on's values kept in the chat's own state (they outlive a reload of the add-on). No imports here: the
// hooks import these types from this file.

/** A note as a card shows it: what the chat's line keeps in this laptop's shared inbox. */
export type CardNote = {
  id: string
  from: string
  from_name: string
  kind: string
  text: string
  reply_to: string | null
  sent_at: number
  verified: boolean
  /** Signed by a laptop of theirs this laptop hasn't trusted yet (`telepathy trust`), and its pairing code. */
  new_device?: boolean
  device_code?: string
  /** This chat holds it (the person pressed something on it here). */
  mine: boolean
  /** Answer cards ('answered': sent for you; 'draft': waits for Send): the teammate's question and its id. */
  question?: string
  question_id?: string
  /** The files the answerer read (from the reader's log), and what it was refused. */
  files?: string[]
  refused?: { tool: string; path: string; why: string; pattern?: string }[]
  /** A question the answerer tried and couldn't answer: why. */
  answer_error?: string
  /** A task that could have run by itself: why it's a card although Code Red is on, or that this laptop tried it. A question
   * or a draft: why it waits for the person. */
  run_note?: string
  /** A line the board wrote itself ('joined': someone joined with an invite you made; 'permissions': someone changed what
   * they let the team do), not a message from anyone; or 'trace' and 'trace-day': Telepathy's own words on this laptop
   * about the traces it keeps, and the owner's day of them; or 'ccd': what ccd would do for them (src/ccd-offer.js). */
  board_line?: string
  /** On the 'ccd' card, where it stands: offered, being set up (what to paste, and what it does), or in use. */
  ccd?: { at: 'offer' | 'going' | 'ready'; head: string; line?: string; then?: string[] }
  /** An answer that went by itself because the person said yes to that for this teammate: the rule's id. */
  auto?: string
  /** Its sender's agent sent it by itself, as a heads-up. */
  heads_up?: boolean
  /** How something this person's agent was settling ended ('settled' cards; `question` is what they asked for): whether it was
   * settled, and the whole talk, oldest first. On the teammate's cards for it, `said` is what they were asked and answered. */
  settled?: boolean
  said?: { mine: boolean; text: string }[]
  /** The talk a question, an answer or a note is part of (src/talks.js). */
  talk?: string
  /** A task on a board that keeps task records (a reply ends it there; Ask Claude takes it for this chat). */
  task_records?: boolean
}

export type LineInfo = {
  state: 'starting' | 'connecting' | 'live' | 'offline' | 'cut-off' | 'not-joined' | 'stopped' | 'no-helper'
  me?: string
  /** Why the line is off: this laptop's clock is wrong (tried again every minute), or its key no longer matches. */
  why?: 'clock' | 'bad-key'
}

/** The tool lock (see core.js): on from Ask Claude until the person's own message starts a turn. */
export type Lock = {
  on: boolean
  entering: string[]
  person: string[]
  turn: 'person' | 'note' | 'other' | null
}

/** What the person still has to be asked about what they let the team do (hooks/permissions.js permissionsAsk). */
export type PermissionsAsk = {
  /** 'summary': the team's own email, one OK. 'checklist': anyone else, a yes or no to each. 'news': only what the team
   * asks for since. 'domain': the owner, for the team's email ending. */
  needed: 'summary' | 'checklist' | 'news' | 'domain'
  team: string | null
  owner: string
  email: string | null
  /** Which version of the team's ticks this is; the answer names it. */
  terms: number
  items: { id: string; label: string; detail: string; ticked: boolean }[]
}

/** Where the person is in answering it, in this chat. */
export type Choosing = {
  /** They started on it: it stays open when a teammate's note comes. */
  open: boolean
  /** The summary's Change, or Not my email: the whole list. */
  list: boolean
  notMine: boolean
  /** What they ticked or unticked, by id. Kept here until Save. */
  ticks: Record<string, boolean>
  /** The line in focus: its meaning is shown. */
  row: string | null
}

/** "For future questions from Kabir, answer automatically?", waiting for the person's yes or no. */
export type AutoAsk = { id: string; kind: 'answer' | 'task'; from_name: string; words: string; folders: string[] }

declare module 'claude-code' {
  interface PluginState {
    telepathy: {
      notes: Shaped<CardNote[]>
      line: LineInfo
      lock: Shaped<Lock>
      replying: string | null
      reading: string | null
      editing: string | null
      /** This chat has been locked at least once (Ask Claude, or teammates' words read in): a failed lock check refuses. */
      entered: boolean
      /** When Code Red last changed, as far as this chat has said or taken in: each change is said once, reloads included. */
      codeRedAt: number | null
      permissions: Shaped<PermissionsAsk | null>
      choosing: Shaped<Choosing>
      autoAsks: Shaped<AutoAsk[]>
      /** Rules switched off with Stop doing this in this chat: their cards stop offering it. */
      autoOff: string[]
    }
  }
  interface PluginComponents {
    /** Drawn by Telepathy, placed by tidy: how many things wait, on its ✦; and the cards, in its side panel. */
    telepathy: { badge: Record<string, never>; messages: { columns: number; isFocused?: boolean } }
    /** tidy's: it draws a word when it has a ✦ and a panel here to show the cards in. */
    tidy: { seat: Record<string, never> }
  }
}
