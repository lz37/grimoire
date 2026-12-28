import { claimedDraft, REFERENCE_SOURCE, referenceChip } from './reference-draft.ts'
import {
  makeClaim,
  selectedClaim,
  isResourceLine,
  isSelectionToken,
  REFERENCES_TOKEN,
} from './slash.ts'

import type { Context } from '@deepseek-ai/cordis'
import type { InputTriggerServiceContract } from '@deepseek-ai/dsh-client-input-trigger/client'
import type { SessionInput } from '@deepseek-ai/dsh-client-ui-conversation/client'

import type { WebDefinitionEntry, WebReference } from '#dsh-grimoire/web/contract'

import type { WebCall } from './rpc.ts'
import type { DraftReader } from './slash.ts'

export function composerDraft(
  triggers: InputTriggerServiceContract,
  inputFor: (scope: Context) => SessionInput | undefined,
): DraftReader {
  return (scope, args, signal) => {
    const input = inputFor(scope)
    if (input === undefined) throw new Error('The session composer has closed.')
    const controller = triggers.sessionOf(scope)
    return claimedDraft(
      input.state.getSnapshot(),
      args,
      (source, ref, cancellation) => controller.serializeReference(source, ref, cancellation),
      signal,
    )
  }
}

function installed(token: string): boolean {
  return token === REFERENCES_TOKEN || isSelectionToken(token)
}

export function addPaths(
  call: WebCall,
  scope: Context,
  sessionId: string,
  input: SessionInput,
  references: readonly WebReference[],
  readDraft: DraftReader,
): boolean {
  if (!input.canInsertReferences() || references.length === 0) return false
  const state = input.state.getSnapshot()
  if (
    state.attachmentIds.length > 0 ||
    (state.claim !== undefined && !installed(state.claim.token))
  )
    return false
  if (state.claim === undefined) {
    const line = state.draft.trimStart()
    if (line.startsWith('/') && !isResourceLine(line)) return false
    // A native slash handler must not consume the text while dropping the new chips.
    // Retain the entire typed line under the same guarded submit used for ordinary text.
    const claim = makeClaim({
      call,
      sessionId,
      scope,
      token: REFERENCES_TOKEN,
      text: (args) => args,
      draft: readDraft,
      requiresReferences: true,
    })
    if (!input.beginCommand(claim, { start: 0, end: 0, draftRev: state.draftRev })) return false
  }
  if (!input.addReferences(references.map(referenceChip))) return false
  input.focus()
  return true
}

export function chooseDefinition(
  call: WebCall,
  scope: Context,
  sessionId: string,
  input: SessionInput,
  entry: WebDefinitionEntry,
  openAndUse: boolean | undefined,
  readDraft: DraftReader,
): boolean {
  if (!input.canInsertReferences()) return false
  const state = input.state.getSnapshot()
  if (
    state.attachmentIds.length > 0 ||
    (state.claim !== undefined && !installed(state.claim.token))
  )
    return false
  // A native command chip occupies exactly one editor-coordinate position.
  // Leave the entire existing user task and reference chips after that seat.
  const end = state.claim === undefined ? 0 : 1
  if (end === 0 && state.draft.trimStart().startsWith('/')) return false
  const claim = selectedClaim(call, sessionId, scope, entry, openAndUse, readDraft)
  if (!input.beginCommand(claim, { start: 0, end, draftRev: state.draftRev })) return false
  input.focus()
  return true
}

/** Ordinary sends cannot silently downgrade a detached structured chip to clipboard text. */
export function registerPathSource(triggers: InputTriggerServiceContract): () => void {
  return triggers.registerSource({
    trigger: '@',
    name: REFERENCE_SOURCE,
    showGroupTitle: false,
    candidates: async () => [],
    onPick: () => undefined,
    codec: {
      clipboardText(ref) {
        return ref
      },
      async serialize() {
        throw new Error(
          'Grimoire references need their /refs or resource command chip. Remove them or add them again from Resources.',
        )
      },
    },
  })
}
