import { Context } from '@deepseek-ai/cordis'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  LlmRuntime,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, checkSessionLog, SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { it, expect } from 'vitest'

import { historyPage } from '#modify-memory/archive'
import { parsePolicy, pressure, methods } from '#modify-memory/policy'
import { shake } from '#modify-memory/shake'

import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import type { SessionDataCreateOptions } from '@deepseek-ai/dsh-session-data'

import type { Phase } from '#modify-memory/shake'

class Data extends SessionDataService {
  attached(header: SessionHeader, seed: readonly SessionEvent[] = []) {
    return new ArraySessionData(
      checkSessionLog(header.id, header, seed, undefined, 'snapshot'),
      this,
    )
  }
  protected override async createData(header: SessionHeader, options: SessionDataCreateOptions) {
    return this.attached(header, options.seed)
  }
  override async open(): Promise<never> {
    throw new Error('No external storage')
  }
}
const data = new Data(new Context())
const route = { provider: 'fixture', model: 'matching' }
const visible = 'first line\n' + 'unneeded long detail. '.repeat(740) + '\nlast line'
const link = 'read({"target":"result","path":"synthetic","selector":["9-16"]})'
const full = {
  resource: 'exact',
  version: 'v1',
  selector: 'section',
  complete: true,
  receipt: link,
}
function host() {
  const ctx = new Context()
  ctx.set('llm', new LlmRuntime(ctx))
  ctx.set('tokenMeter', new TokenMeter(ctx))
  const session = Session.fromData(data.attached(buildSessionHeader(SessionId('prune'))), {
    mode: 'create',
  })
  let turn = 0
  function exchange(
    history: Record<string, string | boolean>,
    name = 'read',
    failed = false,
    body = visible,
    args = '{}',
    answered = true,
    sibling?: typeof full,
  ) {
    turn++
    session.append('turn/start', { turn })
    session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Keep this exact.' }],
      }),
      { surfaceOp: 'append' },
    )
    session.append('step/start', { turn, step: 1 })
    if (turn === 1)
      session.append('request/header', { reason: 'initial', header: { config: route } })
    const id = ToolCallId('call-' + turn)
    const other = ToolCallId('sibling-' + turn)
    const message = createAssistantMessage({
      source: route,
      content: [
        { type: 'tool-call', id, name, arguments: args },
        ...(sibling ? [{ type: 'tool-call' as const, id: other, name, arguments: args }] : []),
      ],
    })
    const call = session.append(
      'assistant/message',
      { turn, step: 1, message, stream: [] },
      { surfaceOp: 'append' },
    )
    const result = session.append(
      'tool/result',
      {
        turn,
        step: 1,
        message: createToolResultMessage({
          callId: id,
          content: [{ type: 'text', text: body }],
          isError: failed,
        }),
        meta: { history },
      },
      { surfaceOp: 'append' },
    )
    if (sibling) {
      session.append(
        'tool/result',
        {
          turn,
          step: 1,
          message: createToolResultMessage({
            callId: other,
            isError: false,
            content: [{ type: 'text', text: visible }],
          }),
          meta: { history: sibling },
        },
        { surfaceOp: 'append' },
      )
    }
    session.append('step/end', { turn, step: 1 })
    if (answered) {
      session.append('step/start', { turn, step: 2 })
      session.append(
        'assistant/message',
        {
          turn,
          step: 2,
          message: createAssistantMessage({
            source: route,
            content: [
              { type: 'reasoning', text: 'not recoverable' },
              { type: 'text', text: 'ok' },
            ],
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      )
      session.append('step/end', { turn, step: 2 })
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    return { call, result }
  }
  async function run(
    phase: Phase,
    options: Record<string, unknown> = {},
    signal = new AbortController().signal,
  ) {
    const events = await session.readEvents()
    return shake(
      ctx,
      session,
      events,
      ctx.tokenMeter.measure(session),
      parsePolicy(options),
      phase,
      0,
      signal,
    )
  }
  return { ctx, session, exchange, run }
}

it('leaves a proposed Shake batch intact when an asynchronous history review refuses it', async () => {
  const { ctx, session, exchange, run } = host()
  exchange(full)
  exchange(full)
  const before = session.seq
  ctx.on('modify-memory/before-compact', async ({ method, trigger, messages }) => {
    await Promise.resolve()
    if (method === 'shake' && trigger === 'maintenance' && messages.some((m) => m.role === 'tool'))
      throw new Error('History changed')
  })
  await expect(run('maintenance')).rejects.toThrow()
  expect(session.seq).toBe(before)
  expect(
    session
      .deriveMessages()
      .filter((m) => m.role === 'tool')
      .map((m) => m.content[0]),
  ).toEqual([
    expect.objectContaining({ text: visible }),
    expect.objectContaining({ text: visible }),
  ])
})

it('retains the latest read, replaces only earlier exact copies and can reopen the append-only branch', async () => {
  const { session, exchange, run } = host()
  const { result } = exchange(full)
  exchange(full)
  exchange(full)
  const before = session.seq
  expect(await run('maintenance', { archive: false })).toBe(2)
  const events = await session.readEvents()
  expect(events.slice(before).map((e) => e.type)).toEqual([
    'compaction/prune',
    'tool/result',
    'compaction/prune',
    'tool/result',
  ])
  const restored = Session.fromData(data.attached(session.header, events), { mode: 'restore' })
  const projected = restored.deriveMessages().filter((message) => message.role === 'tool')
  expect(projected).toHaveLength(3)
  expect(JSON.stringify(projected[0])).toContain('Superseded')
  expect(JSON.stringify(projected[2])).toContain('last line')
  expect(await historyPage(restored, result.seq)).toContain('first line')
  expect(await run('maintenance')).toBe(0)
})

it('does not erase incomplete, independent, failed and protected targets or parse a fabricated receipt', async () => {
  const { session, exchange, run } = host()
  exchange(full)
  exchange({ ...full, version: 'v2' })
  exchange({ ...full, resource: 'other' })
  exchange({ ...full, selector: 'next' })
  exchange({ ...full, complete: false })
  exchange(full, 'read', true)
  for (const name of ['skill', 'ask', 'todo', 'read_history']) exchange(full, name)
  exchange({}, 'shell', false, visible + link)
  const before = session.seq
  expect(await run('maintenance')).toBe(0)
  expect(session.seq).toBe(before)
  expect(await run('emergency', { archive: false })).toBe(5)
  expect(
    session
      .deriveMessages()
      .filter((message) => JSON.stringify(message).includes('unneeded long detail. '.repeat(80))),
  ).toHaveLength(6)
})

it('can supersede a parallel sibling after the first result was already shortened', async () => {
  const { session, exchange, run } = host()
  const sibling = { ...full, resource: 'sibling' }
  exchange(full, 'read', false, visible, '{}', true, sibling)
  exchange(full)
  expect(await run('maintenance')).toBe(1)
  exchange(sibling)
  expect(await run('maintenance')).toBe(1)
  const results = session.deriveMessages().filter((message) => message.role === 'tool')
  expect(results.map((row) => JSON.stringify(row).includes('Superseded'))).toEqual([
    true,
    true,
    false,
    false,
  ])
})

it('preserves trusted nested receipts even if their outer output is disposable', async () => {
  const { session, exchange, run } = host()
  const { result } = exchange(
    { ...full, protect: true },
    'code_mode',
    false,
    visible + 'nested-receipt',
  )
  expect(await run('emergency', { classify: () => ({ disposable: true }) })).toBe(0)
  expect(session.surface.nodes).toContain(result.seq)
})

it('archives before first use, excludes reasoning, preserves result ids and fails closed for cancelled and stale plans', async () => {
  const { session, exchange, run } = host()
  const prior = exchange({}, 'example')
  const { result } = exchange({}, 'shell', false, visible, '{}', false)
  const answer = (await session.readEvents()).find(
    (e) => e.type === 'assistant/message' && e.data.step === 2,
  )
  expect(await historyPage(session, answer!.seq)).toBe('ok')
  expect(await historyPage(session, prior.call.seq)).toContain('example')
  await expect(historyPage(session, session.seq)).rejects.toThrow()
  const before = session.seq
  await expect(run('pressure', {}, AbortSignal.abort())).rejects.toThrow()
  await expect(
    run('manual', {
      classify: () => {
        throw new Error('trusted classification failed')
      },
    }),
  ).rejects.toThrow('classification')
  expect(session.seq).toBe(before)
  expect(await run('maintenance', { maxResultTokens: 500 })).toBe(1)
  expect(JSON.stringify(session.deriveMessages().at(-1))).toContain('read_history')
  expect((await historyPage(session, result.seq, 4096)).includes('Next:')).toBe(true)
  expect(await run('manual', { archive: false })).toBe(0)
})

it('folds a large complete tool argument and short result together, preserving recovery and exact prior intent', async () => {
  const { exchange, run, session } = host()
  const { call } = exchange(
    {},
    'shell',
    false,
    'short '.repeat(90),
    JSON.stringify({ args: visible }),
  )
  expect(await run('emergency', { maxResultTokens: 128 })).toBe(1)
  const events = await session.readEvents()
  const restored = Session.fromData(data.attached(session.header, events), { mode: 'restore' })
  const view = JSON.stringify(restored.deriveMessages())
  expect(view).toContain('Keep this exact.')
  expect(view).toContain('Arguments:')
  expect(view).not.toContain('unneeded long detail')
  expect(await historyPage(restored, call.seq)).toContain('first line')
})

it('reserves output and incoming cost including cold wake-up and capability-specific policy', () => {
  const policy = parsePolicy({
    headroomTokens: 100,
    routes: [{ ...route, method: 'snap' }],
    allowSummary: true,
  })
  const sample = {
    used: 3000,
    reserve: 2000,
    pending: 1000,
    window: 10000,
    cold: false,
    overflow: false,
  }
  expect(pressure(policy, sample).needed).toBe(false)
  expect(pressure(policy, { ...sample, cold: true })).toMatchObject({ needed: true, goal: 2840 })
  expect(pressure(policy, { ...sample, pending: 8000 })).toMatchObject({
    blocked: true,
    needed: false,
  })
  expect(pressure(policy, { ...sample, overflow: true }).needed).toBe(true)
  expect(methods(policy, route.provider, route.model, false)).toMatchObject({
    snap: false,
    summary: false,
  })
  expect(methods(policy, 'other', route.model, true)).toMatchObject({ snap: true, summary: true })
})
