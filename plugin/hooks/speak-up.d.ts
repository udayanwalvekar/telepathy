/** A teammate a change touches: why (area, branch, task, question or note), and the part of the changed path it's about. */
export type Touch = { id: string; name: string; why: string; match: string; project?: string }
export const SPEAK_UP_NOTICE: string
export function whyWords(t: Touch): string
export function nudgeWords(touches: Touch[] | null | undefined, opts?: { max?: number; command?: boolean }): string | null
export function foldersOf(cwd: string, command: string): string[]
export function saidWords(name: string, text: string): string
