/**
 * Presentation for remote mutations, in the shape a dsh UI already renders.
 *
 * The storage side of a write or edit answers with whole before/after texts —
 * never a diff — because the diff basis is a storage fact (the backend's
 * LF-normalized text) and the card is a presentation choice. This module makes
 * that choice exactly the way the native `write`/`edit` tools do: one
 * three-line-context hunk per applied change, the same confirmation envelope,
 * and the same opaque `meta` payload, so a remote mutation and a local one
 * produce the same card and replay from a session log the same way.
 *
 * Nothing here decides what changed. `structuredPatch` derives the hunks from
 * the two texts the node returned, so a create (no before-image) is a
 * whole-file hunk, an edit reports its own replacements, and an unchanged
 * overwrite produces no hunks at all.
 */
import type { FileDiff } from '@deepseek-ai/dsh-tools'
import { structuredPatch } from 'diff'

/** Context lines shown on each side of an applied hunk. */
export const DIFF_CONTEXT = 3

/**
 * Compute one {@link FileDiff} per hunk between two texts.
 *
 * Patch-only no-newline markers are dropped, a pure insertion keeps
 * `oldText: null`, and scattered replacements stay separate hunks — the exact
 * rules the native card uses, restated here because the tool owns its own
 * metadata shape.
 *
 * @param path - the path stamped on every produced diff.
 * @param before - the text before the change.
 * @param after - the text after the change.
 * @returns one diff per applied hunk, in file order; empty when identical.
 */
export function computeHunkDiffs(path: string, before: string, after: string): FileDiff[] {
  const patch = structuredPatch('', '', before, after, undefined, undefined, {
    context: DIFF_CONTEXT,
  })
  const diffs: FileDiff[] = []
  for (const hunk of patch.hunks) {
    const oldLines: string[] = []
    const newLines: string[] = []
    for (const line of hunk.lines) {
      if (line.startsWith('\\')) continue
      const text = line.slice(1)
      if (line.startsWith('-')) oldLines.push(text)
      else if (line.startsWith('+')) newLines.push(text)
      else {
        oldLines.push(text)
        newLines.push(text)
      }
    }
    diffs.push({
      path,
      oldText: oldLines.length > 0 ? oldLines.join('\n') : null,
      newText: newLines.join('\n'),
    })
  }
  return diffs
}

/** Whether a value is a complete {@link FileDiff}. */
function isFileDiff(value: unknown): value is FileDiff {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const { path, oldText, newText } = value as Record<string, unknown>
  return (
    typeof path === 'string' &&
    (oldText === null || typeof oldText === 'string') &&
    typeof newText === 'string'
  )
}

/**
 * Narrow opaque live or replayed metadata to non-empty file diffs.
 * @param meta - result metadata as the registry persisted it.
 * @returns validated hunks, or undefined for absent or malformed data.
 */
export function diffsFromMeta(meta: unknown): FileDiff[] | undefined {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined
  const diffs = (meta as Record<string, unknown>).diffs
  if (!Array.isArray(diffs) || diffs.length === 0) return undefined
  const entries: unknown[] = diffs
  if (!entries.every(isFileDiff)) return undefined
  return entries
}

/**
 * Read the recorded path even when the applied diff is empty.
 * @param meta - opaque persisted result metadata.
 * @returns the path, or undefined for old or malformed metadata.
 */
export function pathFromMeta(meta: unknown): string | undefined {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined
  const path = (meta as Record<string, unknown>).path
  return typeof path === 'string' && path.length > 0 ? path : undefined
}

/**
 * Format a write outcome as the native confirmation envelope.
 * @param displayPath - the node's canonical path, as the result reported it.
 * @param operation - the native spelling of what the write did.
 * @returns the model-facing text with the Created/Updated line.
 */
export function formatWriteOutput(displayPath: string, operation: 'create' | 'update'): string {
  return `<path>${displayPath}</path>\n<type>file</type>\n<content>\n${
    operation === 'create' ? 'Created' : 'Updated'
  } file\n</content>`
}

/**
 * Format an edit success as the native confirmation sentence.
 * @param displayPath - the node's canonical path, as the result reported it.
 * @param replaceAll - whether every occurrence was replaced.
 * @returns the model-facing sentence.
 */
export function formatEditOutput(displayPath: string, replaceAll: boolean): string {
  return replaceAll
    ? `The file ${displayPath} has been updated. All occurrences were successfully replaced.`
    : `The file ${displayPath} has been updated successfully.`
}

/**
 * Append the formatting pass's outcome to a mutation's confirmation text.
 *
 * Formatting is an observation about the bytes that were saved — including when it
 * failed and left them unformatted — so it follows the confirmation on its own
 * paragraph, exactly as diagnostics do, and nothing here can contradict it.
 *
 * @param text - the mutation's own confirmation text.
 * @param notice - the one-line formatting note, when a pass ran.
 * @returns the confirmation, with the note appended when there is one.
 */
export function withFormatting(text: string, notice: string | undefined): string {
  return notice === undefined ? text : `${text}\n\n${notice}`
}

/**
 * Append language-server findings to a mutation's confirmation text.
 *
 * The findings are an observation about the bytes, not part of what the mutation
 * did, so they follow the confirmation on their own paragraph: a reader who only
 * wants the file outcome stops at the first line, and nothing here can contradict
 * it.
 *
 * @param text - the mutation's own confirmation text.
 * @param diagnostics - the notices that arrived inside the inline budget.
 * @returns the confirmation, with the notices appended when there are any.
 */
export function withDiagnostics(text: string, diagnostics: string | undefined): string {
  return diagnostics === undefined ? text : `${text}\n\n${diagnostics}`
}
