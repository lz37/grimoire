import { webReference } from '#dsh-grimoire/web/contract'

import type { ReferenceInsert } from '@deepseek-ai/dsh-client-input-trigger/client'
import type { InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'

import type { WebReference } from '#dsh-grimoire/web/contract'

export const REFERENCE_SOURCE = 'grimoire-path'

export function referenceChip(reference: WebReference): ReferenceInsert {
  const { target, path, type, binding } = reference
  const label = `${target} ${path}`
  return {
    source: REFERENCE_SOURCE,
    ref: JSON.stringify({ target, path, type, binding }),
    label,
    appearance: type === 'file' ? 'file' : 'folder',
    clipboardText: `[${label}]`,
  }
}

function decodeReference(chip: string): WebReference {
  let value: unknown
  try {
    value = JSON.parse(chip)
  } catch {
    throw new Error('A Grimoire reference is no longer valid. Remove it and select the path again.')
  }
  const parsed = webReference.safeParse(value)
  if (parsed.success) return parsed.data
  throw new Error('A Grimoire reference is no longer valid. Remove it and select the path again.')
}

interface ClaimedDraft {
  readonly text: string
  readonly references?: WebReference[]
}

type SerializeReference = (
  source: string,
  reference: string,
  signal: AbortSignal,
) => Promise<string>

/** Separate actual reference chips from similarly spelled user-authored text. */
export async function claimedDraft(
  state: Pick<InputState, 'draft' | 'occurrences'>,
  args: string,
  serialize: SerializeReference,
  signal: AbortSignal,
): Promise<ClaimedDraft> {
  if (state.occurrences.length === 0) return { text: args }
  const references: WebReference[] = []
  let cursor = state.draft.length - args.length
  const text: string[] = []
  let foreign: { index: number; source: string; ref: string }[] | undefined
  for (const occurrence of state.occurrences) {
    if (occurrence.offset < cursor) continue
    text.push(state.draft.slice(cursor, occurrence.offset))
    if (occurrence.source === REFERENCE_SOURCE) {
      references.push(decodeReference(occurrence.ref))
    } else {
      foreign ??= []
      foreign.push({ index: text.length, source: occurrence.source, ref: occurrence.ref })
      text.push('')
    }
    cursor = occurrence.offset + occurrence.length
  }
  text.push(state.draft.slice(cursor))
  if (foreign !== undefined) {
    await Promise.all(
      foreign.map(async ({ index, source, ref }) => {
        text[index] = await serialize(source, ref, signal)
      }),
    )
  }
  const serialized = text.join('')
  return references.length === 0 ? { text: serialized } : { text: serialized, references }
}
