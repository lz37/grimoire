import { afterEach, describe, expect, it } from 'vitest'

import { KernelPool } from '#dsh-grimoire/kernel/pool'

import type { Arcanist, CallContext, MemoryPort } from 'arcanist'

const pools: KernelPool[] = []

afterEach(() => {
  for (const pool of pools.splice(0)) pool.dispose()
})

describe('KernelPool memory submission fence', () => {
  it('captures the original memory grant at queue entry and keeps non-memory work alive', async () => {
    let generation = 0
    let scans = 0
    const started = Promise.withResolvers<void>()
    const port: MemoryPort = {
      canWrite: () => true,
      capture() {
        const current = generation
        return () => {
          if (current !== generation) throw new Error('stale memory grant')
        }
      },
      available: () => true,
      async execute() {
        return { source: 'local' }
      },
    }
    const fixture: object = {
      toolSpecs: [],
      contextFor: () => ({ memory: port }),
      memoryTargets: () => {
        scans += 1
        if (scans === 1) started.resolve()
        return []
      },
      checkMemory: () => {},
      registerProgramResult: () => undefined,
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the test exercises only the memory submission fence on a partial core
    const core = fixture as Arcanist
    const pool = new KernelPool(core, {
      memoryMiB: 64,
      totalMiB: 128,
      timeoutMs: 5_000,
      concurrency: 4,
    })
    pools.push(pool)
    const call: CallContext = {
      agentId: 'agent',
      signal: new AbortController().signal,
      log: () => {},
    }
    const first = pool.run(call, {
      code: 'const until = Date.now() + 100; while (Date.now() < until) {}; return 1',
    })
    await started.promise
    const second = pool.run(call, {
      code: "return [2, typeof target('global').retain, typeof target('global').fs.readFile]",
    })
    generation += 1
    expect((await first).value).toBe(1)
    expect((await second).value).toEqual([2, 'undefined', 'function'])
    expect(scans).toBe(1)
  }, 15_000)
})
