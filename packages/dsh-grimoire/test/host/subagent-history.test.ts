import { createAssistantMessage, createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'

import { claimForkHistory } from '#dsh-grimoire/host/subagent-history'

import { asHostAgent } from '../support/plugin.js'
import { sessionFixture } from '../support/session.js'

import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import type { AgentAccess } from 'arcanist'

const UNRESTRICTED: AgentAccess = { permissions: {} }
const SIGNAL = new AbortController().signal
const REFUSED = { code: 'target_denied', data: { reason: 'fork_history_unproven' } }

function caller(
  session = sessionFixture(buildSessionHeader(SessionId('parent'), { agentPreset: 'grimoire' })),
) {
  let openTurnStartSeq: SessionSeq | null = null
  let lastStepBoundary: { kind: 'start' | 'end'; seq: SessionSeq } | null = null
  const listeners = new Set<(subject: Session, event: SessionEvent) => void>()
  const fixture = {
    session,
    ctx: {
      get(name: string) {
        if (name === 'agents')
          return { turnBoundaryOf: () => ({ openTurnStartSeq, lastStepBoundary }) }
        return undefined
      },
      on(_name: 'session/event', listener: (subject: Session, event: SessionEvent) => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
  }
  // The actual Session validates and persists events; this scope supplies the live cut.
  const agent = asHostAgent(fixture)
  return {
    session,
    agent,
    startTurn() {
      openTurnStartSeq = session.append('turn/start', { turn: 1 }).seq
    },
    startStep(step: number) {
      lastStepBoundary = { kind: 'start', seq: session.append('step/start', { turn: 1, step }).seq }
    },
    finishStep(step: number) {
      lastStepBoundary = { kind: 'end', seq: session.append('step/end', { turn: 1, step }).seq }
    },
    message(source: UserMessage['source'], text: string) {
      return session.append(
        'user/message',
        createUserMessage({
          source,
          content: [{ type: 'text', text }],
        }),
        { surfaceOp: 'append' },
      )
    },
    changePreset() {
      const event = session.append('agent-preset/selected', { agentPreset: 'standard' })
      for (const listener of listeners) listener(session, event)
    },
  }
}

it('accepts the last completed step without accepting private payload from the open step', async () => {
  const c = caller()
  const history = claimForkHistory(c.agent, UNRESTRICTED)
  if (typeof history === 'string') throw new Error('fixture started before any model request')
  c.startTurn()
  c.startStep(1)
  c.message({ kind: 'user' }, 'shareable earlier instruction')
  c.finishStep(1)
  c.startStep(2)
  c.message(
    { kind: 'grimoire-memory', form: 'recall' },
    'current private context is not at the fork point',
  )

  const assertCurrent = await history.prepare(UNRESTRICTED.permissions, SIGNAL)
  // Once that formerly private current step completes, it is at the native cut.
  assertCurrent()
  c.finishStep(2)
  expect(assertCurrent).toThrow(/not proven shareable/u)
  await expect(history.prepare(UNRESTRICTED.permissions, SIGNAL)).rejects.toMatchObject(REFUSED)
})

it.each(['proven', 'different directory', 'different approval', 'additional text'])(
  'requires native directory and approval provenance: %s',
  async (kind) => {
    const cwd = '/controller/session'
    const c = caller(sessionFixture(buildSessionHeader(SessionId('parent'), { cwd })))
    // The optional pinned approval plugin owns this SessionEventMap member.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- approval/policy is declared only by the optional approval plugin
    const appendApproval = c.session.append.bind(c.session) as unknown as (
      type: 'approval/policy',
      data: { policy: 'ask' | 'never' },
    ) => SessionEvent
    appendApproval('approval/policy', { policy: kind === 'different approval' ? 'never' : 'ask' })
    const history = claimForkHistory(c.agent, UNRESTRICTED)
    if (typeof history === 'string') throw new Error('fixture started before any model request')
    c.startTurn()
    c.startStep(1)
    const sections = [
      {
        name: 'working-directory:current',
        text: `Current working directory: ${JSON.stringify(kind === 'different directory' ? '/other' : cwd)}.`,
      },
      {
        name: 'approval:policy',
        text: 'Approval prompts are enabled in this session: operations that require approval may ask through the configured answerers; without an available answerer, the request fails closed.',
      },
    ]
    const body = sections.map(({ text }) => text).join('\n\n')
    const extra = kind === 'additional text' ? '\nA private extra line.' : ''
    const source = { kind: 'runtime-context', form: 'snapshot', sections }
    c.message(
      // The pinned agent-loop owns the runtime-context message kind.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the pinned agent-loop owns the runtime-context message kind
      source as unknown as UserMessage['source'],
      `<system-reminder>\nThe following information describes your current session:\n\n${body}${extra}\n</system-reminder>`,
    )
    c.finishStep(1)
    c.startStep(2)
    const prepared = history.prepare({}, SIGNAL)
    if (kind === 'proven') (await prepared)()
    else await expect(prepared).rejects.toMatchObject(REFUSED)
  },
)

it.each([false, true])(
  'only shares the documented native system guidance (modified: %s)',
  async (modified) => {
    const c = caller()
    const history = claimForkHistory(c.agent, UNRESTRICTED)
    if (typeof history === 'string') throw new Error('fixture started before any model request')
    c.startTurn()
    c.startStep(1)
    const text =
      'create_goal may infer goal intent from a direct human request in any language. ' +
      'After session resume or fork, an active goal is disarmed: when a human asks to continue or resume in any wording or language, ' +
      'use update_goal action resume to rearm it. Mark complete only when the objective is actually achieved. ' +
      'Mark blocked only after the same blocking condition persists for at least 3 consecutive goal rounds, ' +
      'and report that concrete condition in blocked_reason; difficulty, uncertainty, or useful remaining work is not blocked.'
    c.session.append(
      'system/message',
      {
        turn: 1,
        step: 1,
        message: createMessage({
          role: 'system',
          content: [{ type: 'text', text: modified ? `${text} A private controller note.` : text }],
          source: {
            kind: 'system-prompt',
            sections: [{ name: 'tool:goal', state: 'active', contentIndex: 0, order: 0 }],
          },
        }),
      },
      { surfaceOp: 'append' },
    )
    c.finishStep(1)
    c.startStep(2)
    const prepared = history.prepare({}, SIGNAL)
    if (!modified) (await prepared)()
    else await expect(prepared).rejects.toMatchObject(REFUSED)
  },
)

it.each(['delivered', 'pending', 'claimed', 'rewritten', 'private'])(
  'only shares ordinary human input already visible at the cut: %s',
  async (state) => {
    const c = caller()
    const history = claimForkHistory(c.agent, UNRESTRICTED)
    if (typeof history === 'string') throw new Error('fixture started before any model request')
    const message = createUserMessage({
      source: state === 'private' ? { kind: 'grimoire-memory', form: 'recall' } : { kind: 'user' },
      content: [{ type: 'text', text: 'Audited human input' }],
    })
    c.session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
    c.startTurn()
    if (state !== 'pending') {
      c.session.append('agent/inbox/spliced', {
        target: 'next-turn',
        start: 0,
        removedCount: 1,
        inserted: [],
      })
    }
    c.startStep(1)
    if (state !== 'claimed' && state !== 'pending') {
      c.session.append(
        'user/message',
        state === 'rewritten'
          ? { ...message, content: [{ type: 'text', text: 'Altered input' }] }
          : message,
        { surfaceOp: 'append' },
      )
    }
    c.finishStep(1)
    c.startStep(2)
    const prepared = history.prepare({}, SIGNAL)
    if (state === 'delivered') (await prepared)()
    else await expect(prepared).rejects.toMatchObject(REFUSED)
  },
)

it('rejects retained private recall even when the current effective target scope matches', async () => {
  const c = caller()
  const history = claimForkHistory(c.agent, UNRESTRICTED)
  if (typeof history === 'string') throw new Error('fixture started before any model request')
  c.startTurn()
  c.startStep(1)
  c.message({ kind: 'grimoire-memory', form: 'recall' }, 'private earlier context')
  c.finishStep(1)
  c.startStep(2)
  await expect(history.prepare({ deny: [] }, SIGNAL)).rejects.toHaveProperty('data', {
    reason: 'fork_history_unproven',
    history_check: 'unproven_event',
    event_type: 'user/message',
  })
})

it('invalidates a checked prefix when the host changes its composition before startup', async () => {
  const c = caller()
  const history = claimForkHistory(c.agent, UNRESTRICTED)
  if (typeof history === 'string') throw new Error('fixture started before any model request')
  c.startTurn()
  c.startStep(1)
  c.message({ kind: 'user' }, 'ordinary history')
  c.finishStep(1)
  c.startStep(2)
  const assertCurrent = await history.prepare({}, SIGNAL)
  c.changePreset()
  expect(assertCurrent).toThrow(/not proven shareable/u)
})

it.each([false, true])(
  'validates the raw Pi reply as well as its display text (opaque: %s)',
  async (opaque) => {
    const c = caller()
    const history = claimForkHistory(c.agent, UNRESTRICTED)
    if (typeof history === 'string') throw new Error('fixture started before any model request')
    c.startTurn()
    c.startStep(1)
    const replayState = {
      response: {
        kind: 'pi-ai',
        version: 2,
        api: 'openai-completions',
        provider: 'local',
        model: 'smoke',
        stopReason: 'stop',
      },
      blocks: [{ type: 'text' }],
    }
    c.session.append(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [{ type: 'text', text: 'Visible ordinary response.' }],
          source: { provider: 'local', model: 'smoke', replayState },
        }),
        stream: [
          {
            type: 'chunk',
            time: 1,
            chunk: {
              type: 'finish',
              reason: { kind: 'stop' },
              replayState: opaque
                ? { ...replayState, blocks: [{ type: 'text', textSignature: 'opaque' }] }
                : replayState,
            },
          },
        ],
      },
      { surfaceOp: 'append' },
    )
    c.finishStep(1)
    c.startStep(2)
    const prepared = history.prepare({}, SIGNAL)
    if (opaque) await expect(prepared).rejects.toMatchObject(REFUSED)
    else (await prepared)()
  },
)

it.each(['stock', 'manual', 'different title input'])(
  'shares only an auxiliary title derived from proven human history: %s',
  async (kind) => {
    const c = caller()
    const history = claimForkHistory(c.agent, UNRESTRICTED)
    if (typeof history === 'string') throw new Error('fixture started before any model request')
    c.startTurn()
    c.startStep(1)
    const text = 'An audited human request.'
    const prompt = c.message({ kind: 'user' }, text)
    // These two event types belong to optional, separately shipped dsh plugins.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- title events are declared only by their optional dsh plugins
    const appendTitle = c.session.append.bind(c.session) as unknown as (
      type: 'session/title' | 'session/title-llm-request',
      data: object,
    ) => SessionEvent
    appendTitle('session/title', {
      title: 'An audited human request',
      messageSeqs: [prompt.seq],
      source: { kind: 'fallback' },
    })
    const provider = 'session-title-first-prompt-llm'
    const route = { provider: 'local', model: 'child-model' }
    if (kind === 'manual') {
      appendTitle('session/title', {
        title: 'Outside conversation',
        messageSeqs: [],
        source: { kind: 'user' },
      })
    } else {
      const input = JSON.stringify([
        {
          seq: prompt.seq,
          text: kind === 'different title input' ? 'Private additional input' : text,
        },
      ])
      appendTitle('session/title-llm-request', {
        titleProvider: provider,
        messageSeqs: [prompt.seq],
        route,
        system: [
          'Create a concise title for an AI coding-assistant session from the supplied human messages.',
          'Return only the title on one line, **in plain text of natural language**, with no quotes, prefix, explanation, Markdown, XML, or terminal control codes. No code is allowed.',
          'Use the language of the messages.',
          'Aim for about 5 words in non-CJK languages or 10 CJK characters.',
          'If the messages give little to name, still return a short best-effort title, such as Greeting, instead of explaining.',
        ].join('\n'),
        messages: [
          {
            role: 'user',
            id: 'aux-title-input',
            source: { kind: 'dsh-session-title-llm' },
            content: [
              {
                type: 'text',
                text: `Generate the session title from this JSON array of human messages:\n${input}`,
              },
            ],
          },
        ],
        maxTokens: 4096,
      })
      appendTitle('session/title', {
        title: 'Audited request',
        messageSeqs: [prompt.seq],
        source: { kind: 'provider', provider, model: route },
      })
    }
    c.finishStep(1)
    c.startStep(2)
    const prepared = history.prepare({}, SIGNAL)
    if (kind === 'stock') (await prepared)()
    else await expect(prepared).rejects.toMatchObject(REFUSED)
  },
)

it('does not certify a restored log solely from the current access record', async () => {
  const c = caller()
  c.startTurn()
  c.startStep(1)
  c.message({ kind: 'user' }, 'unknown authority provenance')
  c.finishStep(1)
  c.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const restored = caller(
    sessionFixture(c.session.header, {
      mode: 'restore',
      seed: await c.session.readEvents(),
    }),
  )
  expect(claimForkHistory(restored.agent, UNRESTRICTED)).toBe('imported_prefix')
})
