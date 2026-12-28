import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it } from 'vitest'

import { webRequest } from '#dsh-grimoire/web/contract'

import { webClient } from './rpc.ts'
import { grimoireSlash } from './slash.ts'

import type {
  ClientSessionContext,
  InputTriggerCandidate,
  PickOutcome,
} from '@deepseek-ai/dsh-client-input-trigger/client'

import type {
  WebDefinitionEntry,
  WebDiscovery,
  WebRequestOf,
  WebSnapshot,
} from '#dsh-grimoire/web/contract'

const session: ClientSessionContext = { sessionId: SessionId('synthetic-session') }
const signal = new AbortController().signal
const review = {
  kind: 'skill',
  name: 'review',
  target: 'global',
  path: 'skills/review/SKILL.md',
  description: 'Review the change.',
  binding: 'global-choice',
} satisfies WebDefinitionEntry
const projectReview = {
  ...review,
  target: 'ws:ui',
  binding: 'ui-choice',
} satisfies WebDefinitionEntry

function fixture(builtinCommands?: readonly string[]) {
  const submits: WebRequestOf<'submit'>[] = []
  const snapshot: WebSnapshot = {
    revision: 'one',
    global: { target: 'global', path: '.', type: 'directory', binding: 'global-root' },
    nodes: [],
    workspaces: [],
    favorites: [],
    recent: [],
    builtinCommands,
  }
  const discovery: WebDiscovery = {
    entries: [review, projectReview],
    unavailable: [],
    incomplete: false,
  }
  const call = webClient(
    {
      rpc: {
        async call(_channel, _endpoint, payload) {
          const request = webRequest.parse(payload)
          switch (request.op) {
            case 'discover':
              return { ok: true, value: discovery }
            case 'snapshot':
              return { ok: true, value: snapshot }
            case 'submit':
              submits.push(request)
              return { ok: true, value: null }
            default:
              throw new Error(`Unexpected request: ${request.op}`)
          }
        },
      },
    },
    signal,
  )
  const scope = new Context()
  let current = scope
  const source = grimoireSlash(call, () => current)
  return {
    source,
    submits,
    scope,
    rebind: () => {
      current = new Context()
    },
  }
}

function claimOf(outcome: PickOutcome) {
  if (outcome === undefined || outcome === 'handled' || !('claim' in outcome)) {
    throw new Error('Expected a Grimoire submit claim')
  }
  return outcome.claim
}

function pick(candidate: InputTriggerCandidate) {
  return {
    candidate,
    session,
    position: 'leading',
    via: 'menu',
    action: 'pick',
    span: { start: 0, end: 1, draftRev: 2 },
  } as const
}

const query = { query: 'skill:review', position: 'leading', drilled: false, signal } as const

describe('Grimoire slash source', () => {
  it('submits the clicked same-name definition, not the first result', async () => {
    const { source, scope, submits } = fixture()
    const candidates = await source.candidates(session, query)
    const selected = candidates.find((item) => item.description?.includes('ws:ui'))
    if (selected === undefined) throw new Error('Workspace choice is missing from the menu')
    const claim = claimOf(source.onPick(pick(selected)))
    expect(await claim.submit('"the diff"   --strict', scope, [])).toEqual({ kind: 'success' })
    expect(submits).toEqual([
      {
        op: 'submit',
        sessionId: session.sessionId,
        text: '/skill:review "the diff"   --strict',
        selection: { binding: 'ui-choice' },
      },
    ])
  })

  it('does not let a stale menu pick cross a session rebind', async () => {
    const { source, rebind } = fixture()
    const [candidate] = await source.candidates(session, query)
    rebind()
    expect(source.onPick(pick(candidate))).toBeUndefined()
  })

  it('keeps native commands first without consuming an explicitly qualified resource invocation', async () => {
    const { source, scope, submits } = fixture(['skill'])
    if (source.matchEnter === undefined) throw new Error('Missing hand-typed submission path')
    const envelope = { attachments: 0 }
    expect(await source.matchEnter(session, '/skill review', signal, envelope)).toBeUndefined()
    const suffix = '\t"the diff"  a b  '
    const claim = claimOf(
      await source.matchEnter(session, `/skill:review${suffix}`, signal, envelope),
    )
    await claim.submit(suffix, scope, [])
    expect(submits).toEqual([
      {
        op: 'submit',
        sessionId: session.sessionId,
        text: `/skill:review${suffix}`,
      },
    ])
  })

  it('refuses a restored choice without its private binding', async () => {
    const { source, submits } = fixture()
    const [candidate] = await source.candidates(session, query)
    const claim = claimOf(source.onPick(pick(candidate)))
    await expect(
      source.matchEnter?.(session, `${claim.token}please review`, signal, { attachments: 0 }),
    ).rejects.toThrow('Select this Grimoire resource again')
    expect(submits).toEqual([])
  })
})
