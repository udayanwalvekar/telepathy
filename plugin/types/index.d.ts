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
  /** This chat holds it (the person pressed something on it here). */
  mine: boolean
}

export type LineInfo = {
  state: 'starting' | 'connecting' | 'live' | 'offline' | 'cut-off' | 'not-joined' | 'stopped' | 'no-helper'
  me?: string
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
    }
  }
}
