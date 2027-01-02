import { Context } from '@deepseek-ai/cordis'
import { CommandRuntime } from '@deepseek-ai/dsh-commands'
import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, checkSessionLog, SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import { expect, it, onTestFinished } from 'vitest'

import { registerCommands } from '#modify-memory/commands'

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation } from '@deepseek-ai/dsh-commands'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import type { SessionDataCreateOptions } from '@deepseek-ai/dsh-session-data'

import type { ManualOutcome, ManualSelection } from '#modify-memory/commands'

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

function commandAgent(id: string): Agent {
  const header = buildSessionHeader(SessionId(id))
  const session = Session.fromData(new Data(new Context()).attached(header), { mode: 'create' })
  const receiver: Pick<Agent, 'session'> = { session }
  // oxlint-disable-next-line no-unsafe-type-assertion -- CommandRuntime uses only the session for command events.
  return receiver as Agent
}

async function host(
  run: Parameters<typeof registerCommands>[1],
  help: Parameters<typeof registerCommands>[2] = async () => 'Default method: shake.',
) {
  const ctx = new Context()
  const runtime = await ctx.plugin(CommandRuntime)
  const owner = await ctx.inject(['commands'], (scope) => registerCommands(scope, run, help))
  onTestFinished(async () => {
    await owner.dispose()
    await runtime.dispose()
  })
  function execute(agent: Agent, line: string, signal = new AbortController().signal) {
    return ctx.commands.execute(agent, line, [], signal)
  }
  return { commands: ctx.commands, owner, agent: commandAgent, execute }
}

it('dispatches methods and focus to the receiving agent, paired with its command id', async () => {
  const calls: { invocation: CommandInvocation; selection: ManualSelection }[] = []
  const fixture = await host(async (invocation, selection) => {
    calls.push({ invocation, selection })
    return { method: selection.method ?? 'shake', result: null }
  })
  const agent = fixture.agent('receiver')
  const cases: readonly (readonly [string, ManualSelection])[] = [
    ['/compact \t', {}],
    ['/compact auto', { method: 'auto' }],
    ['/compact native', { method: 'native' }],
    ['/compact NATIVE', { method: 'native' }],
    ['/compact shake', { method: 'shake' }],
    ['/compact snap', { method: 'snap' }],
    ['/compact summary', { method: 'summary' }],
    [
      '/compact summary  keep\n  key details  ',
      { method: 'summary', focus: 'keep\n  key details' },
    ],
    ['/compact  keep  the ports ', { method: 'summary', focus: 'keep  the ports' }],
    ['/shake', { method: 'shake' }],
  ]
  for (const [line, selection] of cases) {
    // oxlint-disable-next-line no-await-in-loop -- Pair each command with its own session event.
    const execution = await fixture.execute(agent, line)
    const call = calls.at(-1)
    expect(call?.invocation.agent).toBe(agent)
    expect(call?.invocation.commandId).toBe(execution?.commandId)
    expect(call?.selection).toEqual(selection)
  }
  expect(
    (await agent.session.readEvents()).filter((event) => event.type === 'command/done'),
  ).toEqual(
    calls.map(({ invocation: { commandId }, selection }) =>
      expect.objectContaining({
        data: { commandId, kind: 'success', text: `No gain (${selection.method ?? 'shake'}).` },
      }),
    ),
  )
})

it('rejects extra arguments on reserved methods and Shake instead of silently running', async () => {
  const fixture = await host(async () => {
    throw new Error('Invalid input entered compaction')
  })
  const agent = fixture.agent('invalid')
  for (const command of [
    '/compact auto',
    '/compact native',
    '/compact shake',
    '/compact snap',
    '/compact help',
    '/shake',
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- One command at a time on this session.
    expect((await fixture.execute(agent, `${command} keep the plan`))?.result).toEqual({
      kind: 'error',
      text: `Usage: ${command}`,
    })
  }
})

it('publishes its own discoverable commands and renders help for the exact receiving agent', async () => {
  const fixture = await host(
    async () => {
      throw new Error('Help must not compact')
    },
    async (agent) => `Default method for ${agent.session.id}: native.`,
  )
  const child = fixture.agent('child')
  const commands = fixture.commands.list(child)
  expect(commands.map(({ name }) => name)).toEqual(['compact', 'shake'])
  expect(commands[0]?.input?.hint).toContain('summary')
  const result = (await fixture.execute(child, '/compact help'))?.result
  expect(result?.kind).toBe('success')
  expect(result?.text).toContain('/compact auto|native|shake|snap')
  expect(result?.text).toContain('/compact summary [focus]')
  expect(result?.text).toContain('/compact [focus]')
  expect(result?.text).toContain('/shake')
  expect(result?.text).toContain('Default method for child: native.')
})

it('reports successful Shake replacements even without a checkpoint and separates no gain', async () => {
  let outcome: ManualOutcome = {
    method: 'shake',
    result: null,
    groups: 2,
    before: 1000,
    after: 800,
  }
  const fixture = await host(async () => outcome)
  const agent = fixture.agent('shake')
  expect((await fixture.execute(agent, '/compact auto'))?.result).toEqual({
    kind: 'success',
    text: 'Shake: 2 replacements. Estimated tokens: 1000 -> 800 (20.0% saved).',
  })
  outcome = { method: 'shake', result: null, groups: 0, reason: 'No safe replacements.' }
  expect((await fixture.execute(agent, '/shake'))?.result).toEqual({
    kind: 'success',
    text: 'No gain (shake): No safe replacements.',
  })
})

it('surfaces expected rejections without leaking provider details in command history', async () => {
  const secret = 'private-provider-response'
  const cases = [
    [
      new ManualCompactionError('busy', 'History maintenance requires an idle agent.', {
        cause: new Error(secret),
      }),
      'History maintenance requires an idle agent.',
    ],
    [new ManualCompactionError('summary', 'Snap is not enabled.'), 'Snap is not enabled.'],
    [
      LlmError.fromFailure({ code: 'NATIVE_UNSUPPORTED', message: secret }),
      'Native compaction is unavailable for the current model or route.',
    ],
    [new LlmError(secret, 'HTTP_500'), 'The model provider could not complete compaction.'],
  ] as const
  let failure: Error
  const fixture = await host(async () => {
    throw failure
  })
  const agent = fixture.agent('errors')
  for (const [error, text] of cases) {
    failure = error
    // oxlint-disable-next-line no-await-in-loop -- Finish this failure before changing the dispatch outcome.
    const execution = await fixture.execute(agent, '/compact')
    expect(execution?.result).toEqual({ kind: 'error', text })
  }
  expect(JSON.stringify(await agent.session.readEvents())).not.toContain(secret)
})

it('propagates request cancellation to manual work', async () => {
  const started = Promise.withResolvers<AbortSignal>()
  const fixture = await host(async ({ signal }) => {
    const cancelled = Promise.withResolvers<void>()
    signal.addEventListener('abort', () => cancelled.resolve(), { once: true })
    started.resolve(signal)
    await cancelled.promise
    return { method: 'shake', result: null, groups: 1 }
  })
  const agent = fixture.agent('cancel')
  const request = new AbortController()
  const pending = fixture.execute(agent, '/shake', request.signal)
  const signal = await started.promise
  request.abort()
  expect(signal.aborted).toBe(true)
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
})

it('unregisters both commands and refuses a late success from work pending during unload', async () => {
  const started = Promise.withResolvers<AbortSignal>()
  const work = Promise.withResolvers<ManualOutcome>()
  const fixture = await host(({ signal }) => {
    started.resolve(signal)
    return work.promise
  })
  const agent = fixture.agent('unload')
  const pending = fixture.execute(agent, '/shake')
  const signal = await started.promise
  await fixture.owner.dispose()
  expect(signal.aborted).toBe(true)
  expect(await fixture.execute(agent, '/compact')).toBeUndefined()
  expect(await fixture.execute(agent, '/shake')).toBeUndefined()
  work.resolve({ method: 'shake', result: null, groups: 1 })
  expect((await pending)?.result).toEqual({ kind: 'error', text: 'History compaction cancelled.' })
})
