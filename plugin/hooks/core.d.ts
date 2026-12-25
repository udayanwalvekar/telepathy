import type { CardNote, Lock } from '../types'

export function clean(input: unknown): { text: string; removed: number }
export function oneLine(text: unknown, max?: number): string
export function cleanName(name: unknown): string
export function noteMarker(id: string): string
export function frameNote(note: Pick<CardNote, 'id' | 'from_name' | 'kind' | 'text' | 'reply_to' | 'sent_at' | 'verified' | 'new_device' | 'heads_up'>): string
export const LOCK0: Lock
export const DENIED: string
export const WORDS_IN_SUBAGENT: string
export function readsWords(command: unknown): boolean
export function lockWords(s: Lock): Lock
export function lockOnError(entered: boolean): string | null
export function lockAsk(s: Lock, id: string, opts?: { busy?: boolean }): Lock
export function lockEntered(s: Lock, id: string): Lock
export function lockFailed(s: Lock, id: string): Lock
export function handedOver(r: unknown): boolean
export function lockPersonPrompt(s: Lock, text: string): Lock
export function lockTurnStart(s: Lock, e: { text?: string; agentId?: string }): Lock
export function lockClear(): Lock
export function lockDenies(s: Lock, call: { agentId?: string }): string | null
export function firstLine(text: string, max?: number): string
export function ago(then: number, now: number): string
export function localTime(ms: number): string
export function ownLine(what: string, owner: string): string
export function cardLine(note: { text: string; from_name?: string; verified?: boolean }, max?: number): string
export function kindWord(note: { kind?: string; reply_to?: string | null; heads_up?: boolean }): string
export function fromWord(note: { from_name?: string; heads_up?: boolean }): string
export const RELAY_SCRIPT: string
export function relayArgv(cli?: string, opts?: { node?: boolean }): string[]
export function helloFor(raw: string): string | null
export function updatedWords(version: unknown): string | null
export const RELAY_GIVE_UP: number
export function relayRetry(
  prev: { wait: number; quick: number; failures: number } | undefined,
  lastedMs: number,
  how?: { attached?: boolean; code?: number | null },
): { wait: number; quick: number; node: boolean; failures: number; giveUp: boolean }
export function firstWord(name: unknown): string
export function receiptWords(r: { to_name?: string; kind?: string; how?: string; heads_up?: boolean }): string
export function laterLine(putOff: { from_name?: string; until: number }[] | undefined, now: number): string | null
export const TOOLS_OFF: string
export const TOOLS_OFF_LINE: string
export const CUT_OFF: string
export const NO_HELPER: string
export const CLOCK_OFF: string
export const BAD_KEY: string
export function hasWords(tree: unknown): boolean
export function arrivedWords(
  came: readonly { from_name?: string; kind: string; verified: boolean; heads_up?: boolean; board_line?: string; settled?: boolean }[],
  folded?: boolean,
): string | null
