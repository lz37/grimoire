import { unavailable } from './rpc.ts'

import type { Context } from '@deepseek-ai/cordis'
import type {
  ClientSessionContext,
  CommandClaim,
  InputTriggerCandidate,
  InputTriggerSource,
} from '@deepseek-ai/dsh-client-input-trigger/client'

import type { WebDefinitionEntry, WebReference, WebRequestOf } from '#dsh-grimoire/web/contract'

import type { WebCall } from './rpc.ts'

const SELECTION_TOKEN = '/picked:'
export const REFERENCES_TOKEN = '/refs '
const RESOURCE_LINE = /^\/(?:skill|cmd)(?::[^\s]*)?(?=\s|$)/u

type Submission = WebRequestOf<'submit'>
type ScopeFor = (sessionId: ClientSessionContext['sessionId']) => Context | undefined

export type DraftReader = (
  scope: Context,
  args: string,
  signal: AbortSignal,
) => Promise<{ readonly text: string; readonly references?: WebReference[] }>

export function isSelectionToken(token: string): boolean {
  return token.startsWith(SELECTION_TOKEN)
}

export function isResourceLine(line: string): boolean {
  return RESOURCE_LINE.test(line)
}

export function invocationName(entry: WebDefinitionEntry): string {
  return `${entry.kind === 'skill' ? 'skill' : 'cmd'}:${entry.name}`
}

interface ClaimOptions {
  readonly call: WebCall
  readonly sessionId: string
  readonly scope: Context
  readonly token: string
  readonly text: (args: string) => string
  readonly selection?: Submission['selection']
  readonly signal?: AbortSignal
  readonly draft?: DraftReader
  readonly requiresReferences?: boolean
}

export function makeClaim({
  call,
  sessionId,
  scope,
  token,
  text,
  selection,
  signal,
  draft,
  requiresReferences,
}: ClaimOptions): CommandClaim {
  return {
    name: token.trimEnd().slice(1),
    token,
    hint: 'Task or template arguments',
    async submit(args, actx, attachments) {
      if (actx !== scope) return { kind: 'error', text: 'This choice belongs to another session.' }
      if (attachments.length > 0) {
        return { kind: 'error', text: 'This Grimoire invocation does not accept file uploads.' }
      }
      const request = new AbortController()
      const release = scope.effect(() => () => request.abort(), 'Grimoire submission')
      const cancellation =
        signal === undefined ? request.signal : AbortSignal.any([signal, request.signal])
      try {
        const content =
          draft === undefined ? { text: args } : await draft(scope, args, cancellation)
        const line = text(content.text)
        if (requiresReferences === true && line.trim() === '' && !content.references?.length) {
          return { kind: 'error', text: 'Type a task or add a reference.' }
        }
        await call(
          {
            op: 'submit',
            sessionId,
            text: line,
            ...(selection === undefined ? {} : { selection }),
            ...(content.references === undefined ? {} : { references: content.references }),
          },
          cancellation,
        )
        return { kind: 'success' }
      } finally {
        await release()
      }
    },
  }
}

export function selectedClaim(
  call: WebCall,
  sessionId: string,
  scope: Context,
  entry: WebDefinitionEntry,
  openAndUse?: boolean,
  draft?: DraftReader,
): CommandClaim {
  const name = invocationName(entry)
  // The persisted native command chip preserves the spelling, not the binding.
  // Never resolve the same-looking definition again when a choice was lost.
  return makeClaim({
    call,
    sessionId,
    scope,
    draft,
    token: `${SELECTION_TOKEN}${name}@${entry.target} `,
    text: (args) => (args === '' ? `/${name}` : `/${name} ${args}`),
    selection: { binding: entry.binding, ...(openAndUse === true ? { openAndUse } : {}) },
  })
}

function candidateDescription(entry: WebDefinitionEntry): string {
  const root = entry.root?.replace(/\/$/u, '')
  const path =
    !root || entry.path === root || entry.path.startsWith(`${root}/`)
      ? entry.path
      : `${root}/${entry.path}`
  return `${entry.target} | ${path}${entry.description === '' ? '' : ` | ${entry.description}`}`
}

export function grimoireSlash(
  call: WebCall,
  scopeFor: ScopeFor,
  draft?: DraftReader,
): InputTriggerSource {
  const choices = new WeakMap<
    InputTriggerCandidate,
    { entry: WebDefinitionEntry; scope: Context }
  >()
  return {
    trigger: '/',
    name: 'Grimoire',
    order: 3,
    async candidates({ sessionId }, { query, position, signal }) {
      const scope = scopeFor(sessionId)
      if (scope === undefined || position !== 'leading') return []
      const prefixed = /^(skill|cmd):/u.exec(query)
      try {
        const found = await call(
          {
            op: 'discover',
            sessionId,
            query: prefixed === null ? query : query.slice(prefixed[0].length),
            ...(prefixed === null ? {} : { kind: prefixed[1] === 'skill' ? 'skill' : 'command' }),
          },
          signal,
        )
        return found.entries.map((entry) => {
          const candidate = {
            name: invocationName(entry),
            description: candidateDescription(entry),
            value: entry.binding,
          }
          choices.set(candidate, { entry, scope })
          return candidate
        })
      } catch (error) {
        if (unavailable(error)) return []
        throw error
      }
    },
    onPick({ candidate, session, position }) {
      const choice = choices.get(candidate)
      if (
        position !== 'leading' ||
        choice === undefined ||
        choice.scope !== scopeFor(session.sessionId)
      ) {
        return undefined
      }
      return {
        claim: selectedClaim(call, session.sessionId, choice.scope, choice.entry, undefined, draft),
      }
    },
    async matchClaim({ sessionId }, token, signal) {
      const scope = scopeFor(sessionId)
      if (token !== REFERENCES_TOKEN.trimEnd() || scope === undefined || draft === undefined)
        return undefined
      try {
        const snapshot = await call({ op: 'snapshot', sessionId }, signal)
        if (snapshot.builtinCommands?.includes('refs')) return undefined
      } catch (error) {
        if (unavailable(error)) return undefined
        throw error
      }
      return makeClaim({
        call,
        sessionId,
        scope,
        token: REFERENCES_TOKEN,
        text: (args) => args,
        draft,
        requiresReferences: true,
      })
    },
    async matchEnter({ sessionId }, line, signal, envelope) {
      const scope = scopeFor(sessionId)
      if (scope === undefined) return undefined
      if (isSelectionToken(line)) {
        throw new Error('Select this Grimoire resource again to restore its exact source.')
      }
      const token = RESOURCE_LINE.exec(line)?.[0]
      if (token === undefined) return undefined
      try {
        const snapshot = await call({ op: 'snapshot', sessionId }, signal)
        if (snapshot.builtinCommands?.includes(token.slice(1))) return undefined
      } catch (error) {
        if (unavailable(error)) return undefined
        throw error
      }
      if (envelope.attachments > 0) {
        throw new Error('This Grimoire invocation does not accept file uploads.')
      }
      return {
        claim: makeClaim({
          call,
          sessionId,
          scope,
          token,
          text: (args) => token + args,
          signal,
          draft,
        }),
      }
    },
  }
}
