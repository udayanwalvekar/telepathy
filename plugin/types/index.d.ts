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
  /** A task that could have run by itself: why it's a card although Code Red is on, or that this laptop tried it. */
  run_note?: string
  /** A line the board wrote itself ('joined': someone joined with an invite you made), not a message from anyone; or
   * 'trace' and 'trace-day': Telepathy's own words on this laptop about the traces it keeps, and the owner's day of them. */
  board_line?: string
  /** A task on a board that keeps task records (a reply ends it there; Ask Claude takes it for this chat). */
  task_records?: boolean
}

export type LineInfo = {
  state: 'starting' | 'connecting' | 'live' | 'offline' | 'cut-off' | 'not-joined' | 'stopped' | 'no-helper'
  me?: string
  /** Why the line stopped for good: this laptop's clock is off, or its key no longer matches. */
  why?: 'clock' | 'bad-key'
}

/** The tool lock (see core.js): on from Ask Claude until the person's own message starts a turn. */
export type Lock = {
  on: boolean
  entering: string[]
  person: string[]
  turn: 'person' | 'note' | 'other' | null
}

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
    }
  }
}
