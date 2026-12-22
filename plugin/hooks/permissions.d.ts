import type { AutoAsk, Choosing, PermissionsAsk } from '../types'

export type PermissionsAnswer = {
  op: 'permissions'
  how: 'summary' | 'checklist' | 'news'
  terms: number
  yes: string[]
  no: string[]
  emailOk?: boolean
}
export function permissionsAsk(ev: unknown): PermissionsAsk | null
export const CHOOSING0: Choosing
export function isTicked(item: PermissionsAsk['items'][number], c: Choosing): boolean
export function permissionsAnswer(ask: PermissionsAsk, c: Choosing): PermissionsAnswer
export function permissionsTitle(ask: PermissionsAsk, how?: { listed?: boolean; short?: boolean }): string
export function listHint(ask: PermissionsAsk): string
export function accountLine(ask: PermissionsAsk): string
export const DOMAIN_WHY: string
export const CHANGE_LATER: string
export const PUT_OFF: string
export function savedWords(ask: PermissionsAsk, sent: PermissionsAnswer): string
export function domainSavedWords(email: string): string
export const NO_DOMAIN: string
export function autoAsks(ev: unknown, home?: string): AutoAsk[]
export function autoYesWords(ask: AutoAsk): string
export function autoNoWords(ask: AutoAsk): string
export function autoOffWords(name: string): string
export function askWhatTheyAllow(name: string): string
export function saysYes(key: string): boolean
export function cardOf(key: string): string
export function rowsAt(text: string, width: number): number
export function listLayout(labels: string[], texts: string[], columns: number): { beside: boolean; left: number; right: number; rows: number }
