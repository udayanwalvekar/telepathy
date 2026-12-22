/** The switch as this laptop knows it (src/code-red.js). */
export type CodeRed = {
  on: boolean
  version: number
  activation?: string | null
  changed_at: number
  by: string | null
  by_me: boolean
  key: string | null
  laptops_heard?: number
  laptops_total?: number
  not_yet?: string[]
}
/** What the helper, or the command, answers about the switch. */
export type CodeRedAnswer = { ok: boolean; error?: string; code?: string; code_red?: CodeRed }
export const NOTHING_RUNS: string
export const CANT_TELL: string
export function codeRedWords(s: CodeRed, now: number): string
export function heardWords(s: CodeRed, short?: boolean): string | null
export const CODE_RED_USAGE: string
export const TYPE_IT_YOURSELF: string
export const TOUCH_ID: string
export function codeRedArgv(cli?: string, what?: 'status' | 'on' | 'off'): string[]
export function codeRedAnswer(stdout: string): CodeRedAnswer
export function codeRedSettled(r: CodeRedAnswer | undefined): boolean
