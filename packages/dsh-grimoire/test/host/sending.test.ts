import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { SessionId, buildSessionHeader } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { getGrimoireHost } from '#dsh-grimoire/contract'
import { deferredDelivery, openMemoryDelivery } from '#dsh-grimoire/host/sending'
import { Config, apply } from '#dsh-grimoire/index'
import * as mode from '#dsh-grimoire/mode'

import { sessionFixture } from '../support/session.js'

import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Sending, SendingBackend } from 'sending'

const HOST_SLOT = Symbol.for('dsh-grimoire.host')

interface OpenCall {
  readonly directory: string
  readonly deployment: string
  readonly backend: SendingBackend
}

const harness = vi.hoisted(() => {
  const calls: unknown[] = []
  let open: ((options: unknown) => Promise<unknown>) | undefined
  return {
    calls,
    configure(next: (options: unknown) => Promise<unknown>) {
      open = next
      calls.length = 0
    },
    openSending: async (options: unknown) => {
      calls.push(options)
      if (open === undefined) throw new Error('The test did not configure openSending')
      return open(options)
    },
  }
})

vi.mock('sending', () => ({ openSending: harness.openSending }))

function fakeSending(overrides: Partial<Sending> = {}): Sending {
  return {
    enqueue: async () => false,
    take: async () => undefined,
    inspect: async () => undefined,
    recoverUnsent: async () => false,
    cancel: async () => false,
    prepareSwitch: async () => {},
    stop: async () => {},
    ...overrides,
  }
}

async function settleMicrotasks(turns = 5): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each queued microtask must settle before the next
    await Promise.resolve()
  }
}

function provideService(ctx: Context, name: string, value: unknown): void {
  ctx.provide(name, value)
}

/** EntryTree.create types omit id, but ensureId preserves an explicit runtime id. */
async function mount(
  ctx: Context,
  id: string,
  name: string,
  options: Partial<EntryOptions> = {},
): Promise<string> {
  return ctx.loader.create({ ...options, id, name } as Omit<EntryOptions, 'id'>)
}

async function loaderContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Loader).await()
  return ctx
}

async function provideGrimoireServices(
  options: { presets?: unknown[]; agents?: unknown } = {},
): Promise<Context> {
  const { presets = [], agents } = options
  const ctx = await loaderContext()
  provideService(ctx, 'webServer', { registerUpgrade: () => () => {} })
  provideService(ctx, 'tools', {})
  provideService(
    ctx,
    'agents',
    agents ?? {
      list: () => [],
      get: () => undefined,
      withoutInitiator: (run: () => unknown) => run(),
      currentInitiator: () => undefined,
    },
  )
  provideService(ctx, 'agentPresets', {
    list: async () => [],
    register: async (preset: unknown) => {
      presets.push(preset)
      return async () => {}
    },
  })
  return ctx
}

function grimoireConfig(prepareSwitchOnClose: boolean) {
  return Config({
    trusted: [],
    codeMode: { enabled: false },
    memory: {
      provider: 'hindsight',
      delivery: 'durable',
      prepareSwitchOnClose,
    },
  })
}

function grimoireBuiltin() {
  return {
    name: 'dsh-grimoire',
    inject: ['webServer', 'tools', 'agents'],
    Config,
    apply,
  }
}

interface FakeScribe {
  readonly postgres: {
    readonly deployment: string
    readonly identity: string
    readonly signal: AbortSignal
    openPool(): never
  }
  revoke(): void
}

function fakeScribe(deployment: string, events: string[] = []): FakeScribe {
  const controller = new AbortController()
  const postgres = {
    deployment,
    identity: `identity-${deployment}`,
    signal: controller.signal,
    openPool(): never {
      throw new Error('The mocked sending backend must not call openPool')
    },
  }
  return {
    postgres,
    revoke() {
      events.push('scribe-revoke')
      controller.abort(new Error('scribe revoked'))
    },
  }
}

function scribeBuiltin(scribe: FakeScribe, events: string[] = []) {
  return {
    name: 'dsh-scribe',
    inject: ['storage'],
    apply(scope: Context) {
      provideService(scope, 'scribeReady', {
        cacheStats: () => undefined,
        postgres: scribe.postgres,
      })
      scope.effect(() => () => {
        events.push('scribe-effect-dispose')
        scribe.revoke()
      })
    },
  }
}

function lastOpen(): OpenCall {
  const raw = harness.calls.at(-1)
  if (raw === undefined) throw new Error('openSending was not called')
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Test harness records the exact OpenCall shape.
  return raw as OpenCall
}

afterEach(() => {
  vi.unstubAllEnvs()
  Reflect.set(globalThis, HOST_SLOT, undefined)
})

describe('memory delivery startup', () => {
  it('installs the host surface and preset while an enabled Scribe waits for storage', async () => {
    const home = await mkdtemp(join(tmpdir(), 'grimoire-sending-startup-'))
    vi.stubEnv('DSH_HOME', home)
    const presets: unknown[] = []
    const ctx = await provideGrimoireServices({ presets })
    const events: string[] = []
    const scribe = fakeScribe('test-deployment', events)
    const calls: string[] = []
    harness.configure(async () => {
      calls.push('open')
      return fakeSending({
        stop: async () => {
          calls.push('stop')
        },
      })
    })
    // Storage depends on the gate; Scribe depends on storage; the gate is not
    // provided yet, so Scribe's fiber remains pending during startup.
    ctx.loader.builtins['gate-storage'] = {
      name: 'gate-storage',
      inject: ['gate'],
      apply(scope: Context) {
        provideService(scope, 'storage', {})
      },
    }
    ctx.loader.builtins['fake-scribe'] = scribeBuiltin(scribe, events)
    ctx.loader.builtins['grimoire'] = grimoireBuiltin()
    try {
      await mount(ctx, 'gate-storage', 'cordis:gate-storage')
      await mount(ctx, 'dsh-scribe', 'cordis:fake-scribe')
      await mount(ctx, 'dsh-grimoire', 'cordis:grimoire', {
        config: grimoireConfig(false),
      })

      await vi.waitFor(() => {
        expect(getGrimoireHost()?.toolSpecs.some(({ name }) => name === 'ws_open')).toBe(true)
        expect(presets).toHaveLength(1)
      })
      expect(harness.calls).toHaveLength(0)
      expect(ctx.get('scribeReady')).toBeUndefined()

      provideService(ctx, 'gate', {})
      await vi.waitFor(() => {
        expect(harness.calls).toHaveLength(1)
      })
      expect(lastOpen().backend.kind).toBe('postgres')
      expect(lastOpen().deployment).toBe('test-deployment')
      await vi.waitFor(() => {
        expect(ctx.loader.store['dsh-grimoire']?.fiber?.state).toBe(2)
      })
    } finally {
      await ctx.fiber.dispose()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('registers the Grimoire tools for the first Agent while durable delivery is still opening', async () => {
    const home = await mkdtemp(join(tmpdir(), 'grimoire-sending-first-'))
    vi.stubEnv('DSH_HOME', home)
    let live: Agent | undefined
    const tools = new Map<string, ToolDefinition>()
    const denied = new Set<string>()
    const bash: ToolDefinition = {
      name: 'bash',
      description: 'local bash',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'null' }, render: () => [] },
      execute: async () => null,
    }
    const localTools = new Map<string, ToolDefinition>([['bash', bash]])
    const agents = {
      list: () => (live === undefined ? [] : [live]),
      get: () => live,
      withoutInitiator: (run: () => unknown) => run(),
      currentInitiator: () => undefined,
    }
    const ctx = await provideGrimoireServices({ agents })
    const events: string[] = []
    const scribe = fakeScribe('first-deployment', events)
    harness.configure(async () => fakeSending())
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the fixture supplies only the Agent surface the mode claim reads
    const agent = {
      id: SessionId('first'),
      status: 'idle',
      session: sessionFixture(buildSessionHeader(SessionId('first'))),
      model: { current: () => undefined, select: () => {} },
      ctx: {
        tools: {
          register(definition: ToolDefinition) {
            tools.set(definition.name, definition)
            return () => {
              tools.delete(definition.name)
            }
          },
          restrict(filter: { readonly deny: readonly string[] }) {
            for (const name of filter.deny) denied.add(name)
            return () => {
              for (const name of filter.deny) denied.delete(name)
            }
          },
          setRoot() {
            return () => {}
          },
          get(name: string) {
            return tools.get(name) ?? (denied.has(name) ? undefined : localTools.get(name))
          },
          getAll: () => [...tools.values(), ...localTools.values()],
        },
        get: () => undefined,
        inject: () => ({ dispose: () => {} }),
        on: () => () => {},
        effect: (callback: () => unknown) => callback(),
      },
      inject: () => () => {},
    } as unknown as Agent
    live = agent
    ctx.loader.builtins['storage-gate'] = {
      name: 'storage-gate',
      inject: ['gate'],
      apply(scope: Context) {
        provideService(scope, 'storage', {})
      },
    }
    ctx.loader.builtins['fake-scribe'] = scribeBuiltin(scribe, events)
    ctx.loader.builtins['grimoire'] = grimoireBuiltin()
    ctx.loader.builtins['mode'] = { name: mode.name, apply: mode.apply }
    try {
      await mount(ctx, 'storage-gate', 'cordis:storage-gate')
      await mount(ctx, 'dsh-scribe', 'cordis:fake-scribe')
      await mount(ctx, 'dsh-grimoire', 'cordis:grimoire', {
        config: grimoireConfig(false),
      })
      await mount(ctx, 'dsh-grimoire-mode', 'cordis:mode', { config: { preset: '*' } })
      await vi.waitFor(() => {
        expect(getGrimoireHost()).toBeDefined()
        expect(ctx.loader.store['dsh-grimoire-mode']?.fiber?.state).toBe(2)
      })
      expect(harness.calls).toHaveLength(0)
      expect(tools.has('ws_open')).toBe(true)
      expect(tools.has('retain')).toBe(true)
      expect(tools.has('shell')).toBe(true)
      expect(denied.has('bash')).toBe(true)
      expect(tools.has('bash')).toBe(false)

      // Drain the pending dependency chain before unloading the tree.
      provideService(ctx, 'gate', {})
      await vi.waitFor(() => {
        expect(harness.calls).toHaveLength(1)
        expect(ctx.loader.store['dsh-grimoire']?.fiber?.state).toBe(2)
      })
    } finally {
      await ctx.fiber.dispose()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('uses PGlite when Scribe is absent, disabled, or healthy without exposure', async () => {
    const home = await mkdtemp(join(tmpdir(), 'grimoire-sending-optional-'))
    vi.stubEnv('DSH_HOME', home)
    harness.configure(async () => fakeSending())
    const ctx = await provideGrimoireServices()
    let disabledApplied = false
    ctx.loader.builtins['disabled-scribe'] = {
      name: 'disabled-scribe',
      apply() {
        disabledApplied = true
      },
    }
    ctx.loader.builtins['plain-scribe'] = {
      name: 'plain-scribe',
      apply(scope: Context) {
        provideService(scope, 'scribeReady', {
          cacheStats: () => undefined,
          postgres: undefined,
        })
      },
    }
    ctx.loader.builtins['consumer'] = {
      name: 'consumer',
      async apply(scope: Context) {
        await openMemoryDelivery(scope, join(home, 'sending'))
      },
    }
    try {
      await mount(ctx, 'consumer-absent', 'cordis:consumer')
      await vi.waitFor(() => {
        expect(harness.calls).toHaveLength(1)
      })
      expect(lastOpen().backend.kind).toBe('pglite')

      await mount(ctx, 'dsh-scribe', 'cordis:disabled-scribe', { disabled: true })
      await mount(ctx, 'consumer-disabled', 'cordis:consumer')
      await vi.waitFor(() => {
        expect(harness.calls).toHaveLength(2)
      })
      expect(lastOpen().backend.kind).toBe('pglite')
      expect(disabledApplied).toBe(false)

      // Replace the disabled row with a healthy Scribe that does not expose PostgreSQL.
      ctx.loader.remove('dsh-scribe')
      await mount(ctx, 'dsh-scribe', 'cordis:plain-scribe')
      await mount(ctx, 'consumer-healthy', 'cordis:consumer')
      await vi.waitFor(() => {
        expect(harness.calls).toHaveLength(3)
      })
      expect(lastOpen().backend.kind).toBe('pglite')
    } finally {
      await ctx.fiber.dispose()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('refuses a declared Scribe that fails after pending storage activates', async () => {
    const home = await mkdtemp(join(tmpdir(), 'grimoire-sending-broken-'))
    vi.stubEnv('DSH_HOME', home)
    const ctx = await provideGrimoireServices()
    let failure: unknown
    let openCalled = false
    harness.configure(async () => {
      openCalled = true
      return fakeSending()
    })
    ctx.loader.builtins['gate-storage'] = {
      name: 'gate-storage',
      inject: ['gate'],
      apply(scope: Context) {
        provideService(scope, 'storage', {})
      },
    }
    ctx.loader.builtins['broken-scribe'] = {
      name: 'broken-scribe',
      inject: ['storage'],
      apply() {
        throw new Error('scribe startup failed')
      },
    }
    ctx.loader.builtins['consumer'] = {
      name: 'consumer',
      apply(scope: Context) {
        return openMemoryDelivery(scope, join(home, 'sending')).catch((error: unknown) => {
          failure = error
        })
      },
    }
    try {
      await mount(ctx, 'gate-storage', 'cordis:gate-storage')
      await mount(ctx, 'dsh-scribe', 'cordis:broken-scribe')
      await mount(ctx, 'consumer', 'cordis:consumer')
      await settleMicrotasks()
      expect(failure).toBeUndefined()
      provideService(ctx, 'gate', {})
      await vi.waitFor(() => {
        expect(failure).toBeDefined()
      })
      expect(String(failure)).toContain('scribe startup failed')
      expect(openCalled).toBe(false)
    } finally {
      await ctx.fiber.dispose()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('cancels a pending Scribe wait when the consumer unloads', async () => {
    const home = await mkdtemp(join(tmpdir(), 'grimoire-sending-cancelled-'))
    vi.stubEnv('DSH_HOME', home)
    const ctx = await provideGrimoireServices()
    let failure: unknown
    let openCalled = false
    harness.configure(async () => {
      openCalled = true
      return fakeSending()
    })
    ctx.loader.builtins['gate-storage'] = {
      name: 'gate-storage',
      inject: ['gate'],
      apply(scope: Context) {
        provideService(scope, 'storage', {})
      },
    }
    ctx.loader.builtins['pending-scribe'] = {
      name: 'pending-scribe',
      inject: ['storage'],
      apply(scope: Context) {
        provideService(scope, 'scribeReady', { cacheStats: () => undefined })
      },
    }
    ctx.loader.builtins['consumer'] = {
      name: 'consumer',
      apply(scope: Context) {
        return openMemoryDelivery(scope, join(home, 'sending')).catch((error: unknown) => {
          failure = error
        })
      },
    }
    try {
      await mount(ctx, 'gate-storage', 'cordis:gate-storage')
      await mount(ctx, 'dsh-scribe', 'cordis:pending-scribe')
      await mount(ctx, 'consumer', 'cordis:consumer')
      await settleMicrotasks()
      expect(failure).toBeUndefined()
      const fiber = ctx.loader.store['consumer']?.fiber
      if (fiber === undefined) throw new Error('Consumer entry did not start')
      await fiber.dispose()
      await vi.waitFor(() => {
        expect(failure).toBeDefined()
      })
      expect(String(failure)).toContain('cancelled')
      expect(openCalled).toBe(false)
    } finally {
      provideService(ctx, 'gate', {})
      await ctx.fiber.dispose()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('orders Scribe-dependent prepareSwitchOnClose cleanup before PostgreSQL revocation', async () => {
    const home = await mkdtemp(join(tmpdir(), 'grimoire-sending-handoff-'))
    vi.stubEnv('DSH_HOME', home)
    const events: string[] = []
    const ctx = await provideGrimoireServices()
    const scribe = fakeScribe('handoff-deployment', events)
    let prepareSawAborted = true
    harness.configure(async () => {
      const open = lastOpen()
      const signal = open.backend.kind === 'postgres' ? open.backend.signal : undefined
      return fakeSending({
        async prepareSwitch(check) {
          prepareSawAborted = signal?.aborted ?? true
          events.push(`prepare:${String(prepareSawAborted)}`)
          if (signal?.aborted) throw new Error('The delivery queue is unavailable')
          if (!(await check())) throw new Error('switch blocked')
          events.push('drained')
        },
        async stop() {
          events.push(`stop:${String(signal?.aborted ?? true)}`)
        },
      })
    })
    provideService(ctx, 'storage', {})
    ctx.loader.builtins['fake-scribe'] = scribeBuiltin(scribe, events)
    ctx.loader.builtins['grimoire'] = grimoireBuiltin()
    try {
      await mount(ctx, 'dsh-scribe', 'cordis:fake-scribe')
      await mount(ctx, 'dsh-grimoire', 'cordis:grimoire', {
        config: grimoireConfig(true),
      })
      await vi.waitFor(() => {
        expect(ctx.loader.store['dsh-grimoire']?.fiber?.state).toBe(2)
      })
      const entries = ctx.loader.store
      const scribeFiber = entries['dsh-scribe']?.fiber
      const grimoireFiber = entries['dsh-grimoire']?.fiber
      if (scribeFiber === undefined || grimoireFiber === undefined)
        throw new Error('Loader entries did not start')
      // Sibling teardown: start both disposals in the same turn.
      await Promise.all([scribeFiber.dispose(), grimoireFiber.dispose()])
      expect(prepareSawAborted).toBe(false)
      expect(events).toEqual([
        'prepare:false',
        'drained',
        'stop:false',
        'scribe-effect-dispose',
        'scribe-revoke',
      ])
    } finally {
      await ctx.fiber.dispose()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('does not tie PGlite cleanup to Scribe when Scribe exposes no PostgreSQL', async () => {
    const home = await mkdtemp(join(tmpdir(), 'grimoire-sending-pglite-independent-'))
    vi.stubEnv('DSH_HOME', home)
    let stopped = false
    const ctx = await provideGrimoireServices()
    harness.configure(async () =>
      fakeSending({
        stop: async () => {
          stopped = true
        },
      }),
    )
    provideService(ctx, 'storage', {})
    ctx.loader.builtins['plain-scribe'] = {
      name: 'plain-scribe',
      apply(scope: Context) {
        provideService(scope, 'scribeReady', { cacheStats: () => undefined })
      },
    }
    ctx.loader.builtins['grimoire'] = grimoireBuiltin()
    try {
      await mount(ctx, 'dsh-scribe', 'cordis:plain-scribe')
      await mount(ctx, 'dsh-grimoire', 'cordis:grimoire', {
        config: grimoireConfig(false),
      })
      await vi.waitFor(() => {
        expect(ctx.loader.store['dsh-grimoire']?.fiber?.state).toBe(2)
      })
      const scribeFiber = ctx.loader.store['dsh-scribe']?.fiber
      if (scribeFiber === undefined) throw new Error('Scribe entry did not start')
      await scribeFiber.dispose()
      expect(stopped).toBe(false)
      expect(ctx.loader.store['dsh-grimoire']?.fiber?.state).toBe(2)
    } finally {
      await ctx.fiber.dispose()
      await rm(home, { recursive: true, force: true })
    }
  })
})

describe('deferred delivery', () => {
  it('waits for opening and refuses operations after stop', async () => {
    const opening = Promise.withResolvers<Sending>()
    const calls: string[] = []
    const delivery = deferredDelivery(opening.promise)
    const queued = delivery.enqueue({ id: 'id', partition: 'partition', text: 'body' })
    let settled = false
    void queued.then(() => {
      settled = true
    })
    await settleMicrotasks()
    expect(settled).toBe(false)
    opening.resolve(
      fakeSending({
        async enqueue() {
          calls.push('enqueue')
          return true
        },
        async stop() {
          calls.push('stop')
        },
      }),
    )
    await expect(queued).resolves.toBe(true)
    expect(calls).toEqual(['enqueue'])

    const pending = Promise.withResolvers<Sending>()
    const second = deferredDelivery(pending.promise)
    const inspect = second.inspect('partition', 'id')
    const stopping = second.stop()
    pending.resolve(
      fakeSending({
        async inspect() {
          calls.push('inspect')
          return undefined
        },
        async stop() {
          calls.push('stop-second')
        },
      }),
    )
    await stopping
    await inspect
    expect(calls).toEqual(['enqueue', 'stop-second', 'inspect'])
  })
})
