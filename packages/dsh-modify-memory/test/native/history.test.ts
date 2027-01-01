import { Context } from '@deepseek-ai/cordis'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import {
  createAssistantMessage,
  createSystemMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import {
  buildForkSeed,
  buildSessionHeader,
  checkSessionLog,
  SessionId,
  SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import { describe, expect, it } from 'vitest'

import { inspectBudget } from '#modify-memory/native/budget'
import {
  appendWindow,
  commitWindow,
  coverageSpan,
  History,
  messageIds,
} from '#modify-memory/native/history'
import { buildInput } from '#modify-memory/native/input'

import type {
  SessionEvent,
  SessionHeader,
  SessionMessageProjection,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import type { SessionDataCreateOptions } from '@deepseek-ai/dsh-session-data'

import type { Route } from '#modify-memory/native/config'
import type { Item } from '#modify-memory/native/wire'

class FixtureData extends SessionDataService {
  detached(
    header: SessionHeader,
    seed?: readonly SessionEvent[],
    inherited?: SessionLogOffset,
  ): ArraySessionData {
    return new ArraySessionData(
      checkSessionLog(header.id, header, seed, inherited, 'snapshot'),
      this,
    )
  }

  protected override async createData(
    header: SessionHeader,
    options: SessionDataCreateOptions,
  ): Promise<ArraySessionData> {
    return this.detached(header, options.seed, options.inheritedEventCount)
  }

  override async open(): Promise<never> {
    throw new Error('Fixture Session has no external storage.')
  }
}

const data = new FixtureData(new Context())

async function noGrantNeeded(): Promise<never> {
  throw new Error('No native window needed authorization')
}
const route: Route = {
  protocol: 'codex',
  provider: 'fixture',
  model: 'fixture-model',
  responseModel: 'fixture-model',
  endpoint: 'http://127.0.0.1:1/backend-api/codex/responses',
  authorizationDomain: 'fixture',
  credential: 'FIXTURE_CODEX_AUTH',
  accountId: 'first-account',
}
const opaque: Item = { type: 'compaction', encrypted_content: 'fixture-only' }
const reasoning: Item = {
  type: 'reasoning',
  summary: [],
  encrypted_content: 'reasoning-after-checkpoint',
}

function user(text: string) {
  return createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
}

function appendTurn(
  session: Session,
  turn: number,
  prompt: string,
  reply: string,
  selected: Route = route,
) {
  session.append('turn/start', { turn })
  session.append('user/message', user(prompt), { surfaceOp: 'append' })
  session.append('step/start', { turn, step: 1 })
  const message = createAssistantMessage({
    source: { provider: selected.provider, model: selected.model },
    content: [{ type: 'text', text: reply }],
  })
  session.append(
    'assistant/message',
    { turn, step: 1, message, stream: [] },
    { surfaceOp: 'append' },
  )
  session.append('step/end', { turn, step: 1 })
  const event = session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return { event, message }
}

function checkpoint(session: Session, items: readonly Item[] = [opaque]) {
  const compactionId = CompactionId('fixture-compaction')
  const owner = { compactionId, turn: null }
  session.append('compaction/start', owner)
  const seq = appendWindow(session, {
    version: 1,
    route,
    items,
    coverage: { compactionId, covered: messageIds(session.deriveMessages()) },
  })
  return { seq, owner }
}

async function fork(parent: Session, at: SessionSeq, id: string): Promise<Session> {
  const seed = buildForkSeed(await parent.readEvents(), at)
  const header = buildSessionHeader(SessionId(id), { isSeeded: true })
  return Session.fromData(data.detached(header, seed, SessionLogOffset(at + 1)), { mode: 'create' })
}

async function nextInput(
  history: History,
  session: Session,
  selected: Route,
): Promise<readonly Item[]> {
  const messages = session.deriveMessages()
  const plan = await history.plan(session, messages, selected)
  return (
    await buildInput(
      new Context(),
      messages,
      {
        route: selected,
        signal: new AbortController().signal,
        images: false,
      },
      plan,
      messages,
    )
  ).input
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    'test/native-content-change': { seq: SessionSeq }
  }
}

const contentChange: SessionMessageProjection<'test/native-content-change'> = {
  type: 'test/native-content-change',
  project(event, { events, baseSeq }) {
    const source = events[event.data.seq - baseSeq]
    if (source?.type !== 'user/message') throw new Error('Expected a user node to project')
    return new Map([
      [source.seq, { ...source.data, content: [{ type: 'text', text: '[image was offloaded]' }] }],
    ])
  },
}

describe('native checkpoint branch ownership', () => {
  it('continues the opaque conversation while separately sending refreshed host instructions', async () => {
    const session = Session.fromData(
      data.detached(buildSessionHeader(SessionId('refreshed-head'))),
      { mode: 'create' },
    )
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    const oldHead = session.append(
      'system/message',
      { turn: 1, step: 1, message: createSystemMessage('retired instructions') },
      { surfaceOp: 'append' },
    )
    session.append('user/message', user('old conversational prefix'), { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const { owner } = checkpoint(session)
    const span = coverageSpan(session)
    if (span === undefined) throw new Error('Expected a compacted span')
    commitWindow(session, owner, span, route, 0)
    session.append('turn/start', { turn: 2 })
    session.append('step/start', { turn: 2, step: 1 })
    session.append(
      'system/message',
      { turn: 2, step: 1, message: createSystemMessage('current instructions') },
      {
        surfaceOp: { op: 'replace', startSeq: oldHead.seq, endSeq: oldHead.seq },
        sourceEventSeqs: [oldHead.seq],
      },
    )
    session.append('user/message', user('new input'), { surfaceOp: 'append' })
    const messages = session.deriveMessages()
    const plan = await new History().plan(session, messages, route)
    const next = await buildInput(
      new Context(),
      messages,
      { route, signal: new AbortController().signal, images: false },
      plan,
      messages,
    )
    expect(next.input).toEqual([
      opaque,
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'new input' }] },
    ])
    expect(next.instructions).toBe('current instructions')
  })
  it('inherits only committed windows and replays each descendant suffix independently', async () => {
    const parent = Session.fromData(data.detached(buildSessionHeader(SessionId('native-parent'))), {
      mode: 'create',
    })
    const before = appendTurn(parent, 1, 'old original', 'old visible').event.seq
    const { seq, owner } = checkpoint(parent)
    // A fork marker between the staged record and its closer is a different lifecycle.
    const partial = await fork(parent, seq, 'native-partial')
    const span = coverageSpan(parent)
    if (span === undefined) throw new Error('Expected a compacted span')
    const end = commitWindow(parent, owner, span, route, 0).endSeq
    const early = await fork(parent, before, 'native-early')
    const late = await fork(parent, end, 'native-late')
    appendTurn(parent, 2, 'parent new', 'parent tail')
    appendTurn(late, 2, 'child new', 'child tail')
    const history = new History()
    const parentWindow = await nextInput(history, parent, route)
    const childWindow = await nextInput(history, late, route)
    expect(parentWindow[0]).toEqual(opaque)
    expect(parentWindow).toContainEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'parent new' }],
    })
    expect(childWindow).toEqual([
      opaque,
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'child new' }] },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'child tail' }],
      },
    ])
    const plain = [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'old original' }] },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'old visible' }],
      },
    ]
    expect(await nextInput(history, early, route)).toEqual(plain)
    expect(await nextInput(history, partial, route)).toEqual(plain)
    const restored = Session.fromData(data.detached(parent.header, await parent.readEvents()), {
      mode: 'restore',
    })
    expect(await nextInput(new History(), restored, route)).toEqual(parentWindow)
  })

  it('does not pin restored plaintext or a pre-compaction fork; prices the restored compact replay instead of the old prefix', async () => {
    const session = Session.fromData(data.detached(buildSessionHeader(SessionId('cold-budget'))), {
      mode: 'create',
    })
    const before = appendTurn(session, 1, 'portable-prefix '.repeat(8_000), 'first').event.seq
    const { owner } = checkpoint(session)
    const span = coverageSpan(session)
    if (span === undefined) throw new Error('Expected a compacted span')
    commitWindow(session, owner, span, route, 0)
    const unknown = await new History().plan(session, session.deriveMessages(), route)
    expect(inspectBudget(unknown, session.deriveMessages(), route, undefined)).toEqual({
      pinned: true,
    })
    const { message } = appendTurn(session, 2, 'small suffix', 'second')
    appendWindow(session, {
      version: 1,
      route,
      messageId: message.id,
      replayTokens: 821,
      items: [{ type: 'message', role: 'assistant', content: 'second' }],
    })
    const restored = Session.fromData(data.detached(session.header, await session.readEvents()), {
      mode: 'restore',
    })
    const uncompressed = await fork(session, before, 'cold-uncompacted')
    const history = new History()
    expect(
      await history.inspectPlan(uncompressed, uncompressed.deriveMessages(), route, noGrantNeeded),
    ).toBeUndefined()
    expect(
      await history.inspectPlan(restored, restored.deriveMessages(), route, () =>
        Promise.resolve('foreign-account'),
      ),
    ).toBeUndefined()
    const messages = restored.deriveMessages()
    const compatible = await history.inspectPlan(restored, messages, route, () =>
      Promise.resolve('first-account'),
    )
    if (compatible === undefined) throw new Error('Restored native window was not admitted')
    expect(inspectBudget(compatible.plan, messages, compatible.route, undefined)).toEqual({
      pinned: true,
      tokens: 821,
    })
  })

  it('invalidates an opaque window and its native replies when a same-ID covered node changes', async () => {
    const session = Session.fromData(
      data.detached(buildSessionHeader(SessionId('projection-cut'))),
      {
        mode: 'create',
        projections: [contentChange],
      },
    )
    const source = session.append('user/message', user('original image bearing content'), {
      surfaceOp: 'append',
    })
    const retained: Item = {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_image', image_url: 'data:image/png;base64,Zml4dHVyZQ==' }],
    }
    const { owner } = checkpoint(session, [retained, opaque])
    const span = coverageSpan(session)
    if (span === undefined) throw new Error('Expected a compacted span')
    commitWindow(session, owner, span, route, 0)
    const later = appendTurn(session, 1, 'suffix', 'visible response')
    appendWindow(session, { version: 1, route, messageId: later.message.id, items: [reasoning] })
    const history = new History()
    expect(await nextInput(history, session, route)).toContainEqual(retained)
    session.append('test/native-content-change', { seq: source.seq })
    expect(session.deriveMessages()[0]?.id).toBe(source.data.id)
    const after = await nextInput(history, session, route)
    expect(after).not.toContainEqual(opaque)
    expect(after).not.toContainEqual(reasoning)
    expect(after[0]).toEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: '[image was offloaded]' }],
    })
  })

  it.each(['missing-listener', 'write-error'] as const)(
    'never publishes successful compaction when staging fails: %s',
    async (failure) => {
      const session = Session.fromData(
        data.detached(buildSessionHeader(SessionId('write-staging'))),
        { mode: 'create' },
      )
      appendTurn(session, 1, 'old prefix', 'visible output')
      const { owner } = checkpoint(session)
      const span = coverageSpan(session)
      if (span === undefined) throw new Error('Expected a compacted span')
      const history = new History()
      const flush = async (): Promise<boolean> => {
        if (failure === 'write-error') throw new Error('fixture rejected stage')
        return false
      }
      await expect(
        history.publish({ flush }, session, () => commitWindow(session, owner, span, route, 0)),
      ).rejects.toMatchObject({ code: 'persistence' })
      expect(
        (await session.readEvents()).find((event) => event.type === 'compaction/end'),
      ).toBeUndefined()
      expect(await nextInput(history, session, route)).not.toContainEqual(opaque)
    },
  )

  it('fails closed on a missing closing flush acknowledgement and ignores a staged-only durable prefix', async () => {
    const session = Session.fromData(data.detached(buildSessionHeader(SessionId('write-close'))), {
      mode: 'create',
    })
    appendTurn(session, 1, 'old prefix', 'visible output')
    const { owner } = checkpoint(session)
    const span = coverageSpan(session)
    if (span === undefined) throw new Error('Expected a compacted span')
    const persisted = await session.readEvents()
    const history = new History()
    let flushes = 0
    await expect(
      history.publish({ flush: async () => ++flushes === 1 }, session, () =>
        commitWindow(session, owner, span, route, 0),
      ),
    ).rejects.toMatchObject({ code: 'persistence' })
    await expect(nextInput(history, session, route)).rejects.toThrow('Reopen the session')
    const restored = Session.fromData(data.detached(session.header, persisted), { mode: 'restore' })
    expect(await nextInput(new History(), restored, route)).not.toContainEqual(opaque)
  })

  it('rebuilds portable history without leaking opaque state after a model, endpoint, or Codex account change', async () => {
    const session = Session.fromData(
      data.detached(buildSessionHeader(SessionId('native-routes'))),
      { mode: 'create' },
    )
    appendTurn(session, 1, 'original prompt', 'original portable reply')
    const { owner } = checkpoint(session)
    const span = coverageSpan(session)
    if (span === undefined) throw new Error('Expected a compacted span')
    commitWindow(session, owner, span, route, 0)
    const { message } = appendTurn(session, 2, 'follow-up', 'later portable reply')
    appendWindow(session, {
      version: 1,
      route,
      messageId: message.id,
      items: [reasoning, { type: 'message', role: 'assistant', content: 'later portable reply' }],
    })
    const history = new History()
    expect(await nextInput(history, session, route)).toContainEqual(reasoning)
    for (const changed of [
      { ...route, accountId: 'replacement-account' },
      { ...route, model: 'another-model' },
      { ...route, endpoint: 'http://127.0.0.1:2/backend-api/codex/responses' },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- Exercise successive routes against the same mutable History cache.
      const replay = await nextInput(history, session, changed)
      expect(replay).not.toContainEqual(opaque)
      expect(replay).not.toContainEqual(reasoning)
      expect(replay).toContainEqual({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'original portable reply' }],
      })
      expect(replay).toContainEqual({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'later portable reply' }],
      })
    }
    const switched = { ...route, accountId: 'replacement-account' }
    const underSecondIdentity = appendTurn(
      session,
      3,
      'after switch',
      'second identity reply',
      switched,
    )
    appendWindow(session, {
      version: 1,
      route: switched,
      messageId: underSecondIdentity.message.id,
      items: [],
    })
    // Even switching back must not resurrect an opaque prefix across the foreign reply.
    const rejoined = await nextInput(history, session, route)
    expect(rejoined).not.toContainEqual(opaque)
    expect(rejoined).not.toContainEqual(reasoning)
    expect(rejoined).toContainEqual({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'second identity reply' }],
    })
  })
})
