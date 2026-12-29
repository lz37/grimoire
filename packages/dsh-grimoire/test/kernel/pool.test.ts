import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createInstanceLease, reapInstances } from '#dsh-grimoire/kernel/instance'
import { KernelPool } from '#dsh-grimoire/kernel/pool'

import type { Arcanist, CallContext, MemoryPort } from 'arcanist'

const pools: KernelPool[] = []

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.dispose()))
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

  it('restores the durable controller-restart loss message for each tracked owner once', async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), 'grimoire-kernel-pool-'))
    const dead = createInstanceLease('local', stateDir, 'local')
    dead.track('agent-1')
    dead.track('closed-agent')
    dead.forget('closed-agent')
    dead.abandon()
    reapInstances('local', stateDir, 'local', () => {})
    const fixture: object = {}
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the pool reads no core port for notice delivery
    const core = fixture as Arcanist
    const pool = new KernelPool(
      core,
      { memoryMiB: 64, totalMiB: 128, timeoutMs: 5_000, concurrency: 4 },
      undefined,
      {
        backend: { kind: 'local', isolation: 'namespace' },
        isolation: 'namespace',
        startupTimeoutMs: 5_000,
        stateDir,
      },
    )
    pools.push(pool)
    try {
      expect(pool.takeNotice('agent-1')).toBe(
        'Code Mode kernel lost (controller restarted). Its variables, functions and file observations are gone. Registered jobs and stored results remain available. Inspect them before continuing; do not replay side effects.',
      )
      expect(pool.takeNotice('agent-1')).toBeUndefined()
      expect(pool.takeNotice('closed-agent')).toBeUndefined()
      expect(pool.takeNotice('unrelated-agent')).toBeUndefined()
    } finally {
      await pool.dispose()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
