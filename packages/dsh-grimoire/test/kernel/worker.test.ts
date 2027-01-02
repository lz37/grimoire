import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { CoreError, PROGRAM_METHODS } from 'arcanist'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { resolveKernelSettings } from '#dsh-grimoire/kernel/config'
import { parseFrame } from '#dsh-grimoire/kernel/frames'
import {
  MAX_MESSAGE_BYTES,
  REQUIRE_GUEST_SECCOMP,
  supportsStdioIsolation,
} from '#dsh-grimoire/kernel/platform'
import { KernelWorker, probeKernel } from '#dsh-grimoire/kernel/worker'

import type { Json, ProgramRequest } from 'arcanist'

import type { WireMethods } from '#dsh-grimoire/kernel/frames'

const workers: KernelWorker[] = []
const linuxIt = it.skipIf(process.platform !== 'linux')

function makeWorker(
  memoryBytes = 64 * 1024 * 1024,
  concurrency = 4,
  onExit = vi.fn(),
  methods?: WireMethods,
) {
  const worker = new KernelWorker(memoryBytes, concurrency, onExit, undefined, methods)
  workers.push(worker)
  return { worker, onExit }
}

afterEach(() => {
  for (const worker of workers.splice(0)) worker.close()
})

function signal(): AbortSignal {
  return new AbortController().signal
}

/** Integration tests need real IPC/process time; fake clocks cannot drive bwrap or QuickJS. */
async function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, ms)
  await promise
}

function childrenOf(ppid: number): { pid: number; cmdline: string }[] {
  const rows: { pid: number; cmdline: string }[] = []
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/u.test(entry)) continue
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8')
      const close = stat.lastIndexOf(')')
      const fields = stat.slice(close + 2).split(' ')
      if (Number(fields[1]) !== ppid) continue
      const cmdline = readFileSync(`/proc/${entry}/cmdline`, 'utf8')
      rows.push({ pid: Number(entry), cmdline })
    } catch {
      // A process may disappear while /proc is being read.
    }
  }
  return rows
}

function kernelDescendant(ppid: number): number | undefined {
  for (const child of childrenOf(ppid)) {
    if (child.cmdline === '/kernel\0') return child.pid
    const nested = kernelDescendant(child.pid)
    if (nested !== undefined) return nested
  }
  return undefined
}

async function waitFor<T>(probe: () => T | undefined, timeout = 3000): Promise<T> {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = probe()
    if (value !== undefined) return value
    if (Date.now() >= deadline) throw new Error('timed out waiting for worker condition')
    // oxlint-disable-next-line no-await-in-loop -- polling requires a real delay between probes
    await delay(20)
  }
}

function withFakeBwrap(script: string, body: (launcher: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), 'kernel-probe-'))
  const launcher = path.join(dir, 'bwrap')
  const previous = process.env.PATH
  try {
    writeFileSync(launcher, script, { mode: 0o700 })
    process.env.PATH = `${dir}${path.delimiter}${previous ?? ''}`
    body(launcher)
  } finally {
    process.env.PATH = previous
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('KernelWorker', () => {
  it('runs code in the isolated process, forwards calls, and persists state across runs', async () => {
    const memory = 67_108_864 + 3141
    const { worker } = makeWorker(memory)
    const calls: ProgramRequest[] = []
    const reply = await worker.run(
      `const demo = target("ws:demo")
const text = await demo.fs.readFile({ path: "README.md" })
return { text, ok: true }`,
      5000,
      signal(),
      async (request) => {
        calls.push(request)
        return 'hello'
      },
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      target: 'ws:demo',
      method: 'fs.readFile',
      args: { path: 'README.md' },
    })
    const handle = calls[0]?.handle
    expect(typeof handle).toBe('number')
    expect(Number.isSafeInteger(handle)).toBe(true)
    expect(handle).toBeGreaterThan(0)
    expect(reply).toEqual({ value: { text: 'hello', ok: true }, pending: 0, failed: 0 })

    if (REQUIRE_GUEST_SECCOMP) {
      const launcher = childrenOf(process.pid).find(
        (row) => row.cmdline.includes('bwrap') && row.cmdline.includes(String(memory)),
      )
      if (launcher === undefined) throw new Error('missing live bubblewrap launcher')
      const executor = kernelDescendant(launcher.pid)
      if (executor === undefined) throw new Error('missing live confined executor')
      const launcherStatus = readFileSync(`/proc/${launcher.pid}/status`, 'utf8')
      const guestStatus = readFileSync(`/proc/${executor}/status`, 'utf8')
      const filters = /^Seccomp_filters:\s+(\d+)$/mu
      expect(guestStatus).toMatch(/^NoNewPrivs:\s+1$/mu)
      expect(guestStatus).toMatch(/^Seccomp:\s+2$/mu)
      expect(guestStatus).toMatch(/^CapEff:\s+0+$/mu)
      // OCI may already apply a filter to the launcher. The executor must add its own.
      expect(Number(filters.exec(guestStatus)?.[1])).toBeGreaterThan(
        Number(filters.exec(launcherStatus)?.[1]),
      )
    }

    const second = await worker.run('return { text }', 5000, signal(), async () => null)
    expect(second).toEqual({ value: { text: 'hello' }, pending: 0, failed: 0 })
    expect(calls).toHaveLength(1)
  })

  it('projects exact-target method overrides and updates them on each run', async () => {
    const { worker } = makeWorker(64 * 1024 * 1024, 4, vi.fn(), {
      ws: ['tools'],
      node: ['shell'],
      global: [],
      result: ['read'],
      targets: { 'ws:demo': ['tools', 'recall'] },
    })
    const first = await worker.run(
      `const demo = target('ws:demo')
       const other = target('ws:other')
       return [Object.keys(demo).sort(), typeof demo.recall, typeof other.recall, typeof globalThis.setMethods]`,
      5000,
      signal(),
      async () => null,
    )
    expect(first.value).toEqual([['recall', 'tools'], 'function', 'undefined', 'undefined'])

    const second = await worker.run(
      `const next = target('ws:demo')
       return [Object.keys(next).sort(), typeof demo.recall, typeof next.recall]`,
      5000,
      signal(),
      async () => null,
      undefined,
      undefined,
      {
        ws: ['tools'],
        node: [],
        global: [],
        result: ['read'],
        targets: { 'ws:demo': ['tools'] },
      },
    )
    expect(second.value).toEqual([['tools'], 'function', 'undefined'])
  })

  it('forwards host, transfer and memory calls from the real kernel without receivers', async () => {
    const { worker } = makeWorker(64 * 1024 * 1024, 4, vi.fn(), {
      ws: [],
      node: [],
      global: [],
      result: [],
      host: ['todo_write'],
      hostGeneration: 'host-gen-1',
      transfer: true,
      memory: ['recall'],
    })
    const calls: ProgramRequest[] = []
    const reply = await worker.run(
      `const saved = host.todo_write
       const listed = await host.tools()
       const help = await host.describe({ name: 'todo_write' })
       const todo = await host.todo_write({ todos: [{ id: 'one' }] })
       const copied = await transfer({
         from: { target: 'ws:linux', path: 'candidate' },
         to: { target: 'ws:windows', path: 'incoming' },
         overwrite: false,
       })
       const recalled = await recall({ targets: ['ws:linux', 'global'], match: 'all' })
       return [listed, help, todo, copied, recalled]`,
      5000,
      signal(),
      async (request): Promise<Json> => {
        calls.push(request)
        if (request.target === 'transfer') return { status: 'completed', files: 1 }
        if (request.target === 'memory') return { items: [{ text: 'Note' }] }
        if (request.method === 'tools')
          return { builtin: [{ name: 'todo_write', description: 'Update todos' }] }
        if (request.method === 'describe')
          return { name: 'todo_write', description: 'Update todos', parameters: { type: 'object' } }
        return { ok: true }
      },
    )
    expect(reply.error).toBeUndefined()
    expect(reply.value).toEqual([
      { builtin: [{ name: 'todo_write', description: 'Update todos' }] },
      { name: 'todo_write', description: 'Update todos', parameters: { type: 'object' } },
      { ok: true },
      { status: 'completed', files: 1 },
      { items: [{ text: 'Note' }] },
    ])
    expect(calls.map(({ target, method }) => [target, method])).toEqual([
      ['host', 'tools'],
      ['host', 'describe'],
      ['host', 'todo_write'],
      ['transfer', 'transfer'],
      ['memory', 'recall'],
    ])
    expect(calls[4]).toMatchObject({ args: { targets: ['ws:linux', 'global'], match: 'all' } })
    const hostHandle = calls[0]?.handle
    expect(typeof hostHandle).toBe('number')
    expect(hostHandle).toBeGreaterThan(0)
    expect(calls[0]).toMatchObject({ generation: 'host-gen-1', args: {} })
    expect(calls[1]).toMatchObject({ handle: hostHandle, generation: 'host-gen-1' })
    expect(calls[2]).toMatchObject({
      handle: hostHandle,
      generation: 'host-gen-1',
      args: { todos: [{ id: 'one' }] },
    })
    expect(calls[3]).toMatchObject({
      generation: '',
      args: {
        from: { target: 'ws:linux', path: 'candidate' },
        to: { target: 'ws:windows', path: 'incoming' },
        overwrite: false,
      },
    })
    expect(calls[3]?.args).not.toHaveProperty('target')

    const stale: ProgramRequest[] = []
    const next = await worker.run(
      `const current = await host.todo_write({ todos: [] })
       const old = await saved({ todos: [] })
       return [current, old]`,
      5000,
      signal(),
      async (request) => {
        stale.push(request)
        return request.args.todos !== undefined ? 'value' : null
      },
      undefined,
      undefined,
      {
        ws: [],
        node: [],
        global: [],
        result: [],
        host: ['todo_write'],
        hostGeneration: 'host-gen-2',
        transfer: true,
      },
    )
    expect(next.value).toEqual(['value', 'value'])
    expect(stale).toHaveLength(2)
    expect(stale[0]).toMatchObject({
      target: 'host',
      method: 'todo_write',
      generation: 'host-gen-2',
    })
    expect(stale[1]).toMatchObject({
      target: 'host',
      method: 'todo_write',
      generation: 'host-gen-1',
    })
    expect(stale[0]?.handle).not.toBe(stale[1]?.handle)
  })

  it('translates CoreError and unexpected invoke failures into typed reply errors', async () => {
    const { worker } = makeWorker()
    const denied = await worker.run(
      `try {
  await target("ws:demo").fs.readFile({ path: "secret" })
  return { caught: false }
} catch (error) {
  return { caught: true, code: error.code, message: error.message, data: error.data }
}`,
      5000,
      signal(),
      async () => {
        throw new CoreError('target_denied', 'denied by policy', { reason: 'no_policy' })
      },
    )
    expect(denied.value).toEqual({
      caught: true,
      code: 'target_denied',
      message: 'denied by policy',
      data: { reason: 'no_policy' },
    })
    expect(denied.error).toBeUndefined()
    expect(denied.pending).toBe(0)

    const generic = await worker.run(
      `try {
  await target("ws:demo").fs.readFile({ path: "secret" })
  return { caught: false }
} catch (error) {
  return { caught: true, code: error.code, message: error.message }
}`,
      5000,
      signal(),
      async () => {
        throw new Error('invoke exploded')
      },
    )
    expect(generic.value).toEqual({
      caught: true,
      code: 'upstream_error',
      message: 'invoke exploded',
    })
  })

  it('reports an uncaught guest exception without marking the worker fatal', async () => {
    const { worker } = makeWorker()
    const reply = await worker.run(
      'throw new Error("guest boom")',
      5000,
      signal(),
      async () => null,
    )
    expect(reply.error?.code).toBe('code_mode_exception')
    expect(reply.error?.message).toBe('guest boom')
    expect(reply.fatal).toBeUndefined()
    expect(reply.pending).toBe(0)
    expect(reply.failed).toBe(0)

    const next = await worker.run('return 1', 5000, signal(), async () => null)
    expect(next).toEqual({ value: 1, pending: 0, failed: 0 })
  })

  it('drains issued callbacks after outer settlement and reports pending and failed counts', async () => {
    const { worker } = makeWorker()
    const started = Promise.withResolvers<void>()
    const deferred = Promise.withResolvers<Json>()
    const running = worker.run(
      `const pending = target("ws:demo").fs.readFile({ path: "slow" })
throw new Error("outer failed")`,
      5000,
      signal(),
      () => {
        started.resolve()
        return deferred.promise
      },
    )
    await started.promise
    await delay(25)
    deferred.reject(new CoreError('timeout', 'slow call failed'))
    const failed = await running
    expect(failed.error?.code).toBe('code_mode_exception')
    expect(failed.error?.message).toBe('outer failed')
    expect(failed.pending).toBe(1)
    expect(failed.failed).toBe(1)
    expect(failed.fatal).toBeUndefined()

    const startedOk = Promise.withResolvers<void>()
    const deferredOk = Promise.withResolvers<Json>()
    const second = worker.run(
      `const pending = target("ws:demo").fs.readFile({ path: "slow" })
return 7`,
      5000,
      signal(),
      () => {
        startedOk.resolve()
        return deferredOk.promise
      },
    )
    await startedOk.promise
    await delay(25)
    deferredOk.resolve('late')
    const returned = await second
    expect(returned).toEqual({ value: 7, pending: 1, failed: 0 })
  })

  it('reports fast unawaited failures from guest settlement even after the callback settled', async () => {
    const { worker } = makeWorker()
    const reply = await worker.run(
      `const pending = target("ws:demo").fs.readFile({ path: "fast" })
throw new Error("outer failed")`,
      5000,
      signal(),
      async () => {
        throw new CoreError('target_denied', 'fast failure')
      },
    )
    expect(reply.error?.code).toBe('code_mode_exception')
    expect(reply.error?.message).toBe('outer failed')
    expect(reply.pending).toBe(1)
    expect(reply.failed).toBe(1)
    expect(reply.fatal).toBeUndefined()
  })

  it('reports queued unissued calls withdrawn from a settled round', async () => {
    const { worker } = makeWorker(64 * 1024 * 1024, 1)
    const started = Promise.withResolvers<void>()
    const deferred = Promise.withResolvers<Json>()
    let calls = 0
    const running = worker.run(
      `const first = target("ws:demo").fs.readFile({ path: "one" })
const second = target("ws:demo").fs.readFile({ path: "two" })
return 3`,
      5000,
      signal(),
      () => {
        calls++
        started.resolve()
        return deferred.promise
      },
    )
    await started.promise
    await delay(25)
    deferred.resolve('first result')
    const reply = await running
    expect(calls).toBe(1)
    expect(reply).toEqual({ value: 3, pending: 1, failed: 0, withdrawn: 1 })

    const next = await worker.run('return 4', 5000, signal(), async () => null)
    expect(next).toEqual({ value: 4, pending: 0, failed: 0 })
  })

  it('aborts a hung callback promptly and force-kills the worker', async () => {
    const { worker, onExit } = makeWorker()
    const controller = new AbortController()
    const started = Promise.withResolvers<void>()
    const running = worker.run(
      'return await target("ws:demo").fs.readFile({ path: "hang" })',
      10_000,
      controller.signal,
      () => {
        started.resolve()
        return new Promise<Json>(() => {})
      },
    )
    await started.promise
    const before = performance.now()
    controller.abort()
    const reply = await running
    expect(performance.now() - before).toBeLessThan(2000)
    expect(reply.fatal).toBe(true)
    expect(reply.error?.code).toBe('cancelled')
    expect(reply.pending).toBe(1)
    await delay(50)
    expect(onExit).not.toHaveBeenCalled()

    const dead = await worker.run('return 1', 1000, signal(), async () => null)
    expect(dead.fatal).toBe(true)
  })

  it('times out a hung callback without waiting for it to resolve', async () => {
    const { worker } = makeWorker()
    const started = Promise.withResolvers<void>()
    const before = performance.now()
    const reply = await worker.run(
      'return await target("ws:demo").fs.readFile({ path: "hang" })',
      250,
      signal(),
      () => {
        started.resolve()
        return new Promise<Json>(() => {})
      },
    )
    await started.promise
    expect(performance.now() - before).toBeLessThan(3000)
    expect(reply.fatal).toBe(true)
    expect(reply.error?.code).toBe('code_mode_timeout')
    expect(reply.pending).toBe(1)
  })

  it('force-kills a busy loop and restarts with a fresh kernel', async () => {
    const { worker } = makeWorker()
    const first = await worker.run(
      'const kept = 41; return kept + 1',
      2000,
      signal(),
      async () => null,
    )
    expect(first.value).toBe(42)

    const controller = new AbortController()
    const loop = worker.run('while (true) {}', 10_000, controller.signal, async () => null)
    await delay(100)
    const before = performance.now()
    controller.abort()
    const killed = await loop
    expect(performance.now() - before).toBeLessThan(2000)
    expect(killed.fatal).toBe(true)
    expect(killed.error?.code).toBe('cancelled')

    const dead = await worker.run('return kept', 1000, signal(), async () => null)
    expect(dead.fatal).toBe(true)

    const { worker: fresh } = makeWorker()
    const restarted = await fresh.run('return typeof kept', 2000, signal(), async () => null)
    expect(restarted.value).toBe('undefined')
  })

  it('runs with no Node host globals or module loaders', async () => {
    const { worker } = makeWorker()
    const reply = await worker.run(
      `return {
  process: typeof process,
  require: typeof require,
  module: typeof module,
  exports: typeof exports,
  fetch: typeof fetch,
  Deno: typeof Deno,
  Bun: typeof Bun,
  Buffer: typeof Buffer,
  std: typeof globalThis.std,
  os: typeof globalThis.os
}`,
      5000,
      signal(),
      async () => null,
    )
    expect(reply.value).toEqual({
      process: 'undefined',
      require: 'undefined',
      module: 'undefined',
      exports: 'undefined',
      fetch: 'undefined',
      Deno: 'undefined',
      Bun: 'undefined',
      Buffer: 'undefined',
      std: 'undefined',
      os: 'undefined',
    })
  }, 15_000)

  linuxIt('notifies onExit for an unexpected idle exit but never for explicit close', async () => {
    const memory = 67_108_864 + 4321
    const onExit = vi.fn()
    const { worker } = makeWorker(memory, 4, onExit)
    const marker = String(memory)
    const pid = await waitFor(
      () =>
        childrenOf(process.pid).find(
          (row) => row.cmdline.includes('bwrap') && row.cmdline.includes(marker),
        )?.pid,
    )
    process.kill(pid, 'SIGKILL')
    await waitFor(() => (onExit.mock.calls.length > 0 ? true : undefined))
    expect(onExit).toHaveBeenCalledTimes(1)
    expect(String(onExit.mock.calls[0]?.[0])).toMatch(/exited unexpectedly/u)

    worker.close()
    await delay(50)
    expect(onExit).toHaveBeenCalledTimes(1)
  })

  linuxIt('fails closed when bubblewrap is unavailable', async () => {
    const previous = process.env.PATH
    process.env.PATH = ''
    try {
      const { worker, onExit } = makeWorker()
      const reply = await worker.run('return 1', 1000, signal(), async () => null)
      expect(reply).toMatchObject({
        fatal: true,
        error: { code: 'code_mode_unavailable' },
        pending: 0,
        failed: 0,
      })
      expect(onExit).not.toHaveBeenCalled()
    } finally {
      process.env.PATH = previous
    }
  })

  it('probes real isolated kernel confinement for the configured limits', () => {
    expect(probeKernel(64 * 1024 * 1024, 4)).toBeUndefined()
  })

  linuxIt(
    'probes and runs the actual local stdio-isolated executor without bubblewrap',
    async () => {
      if (!supportsStdioIsolation()) throw new Error('stdio isolation tests require Linux x86_64')
      const resolved = resolveKernelSettings({ backend: 'local', isolation: 'stdio' })
      if (!resolved.ok) throw new Error(resolved.reason)
      expect(probeKernel(64 * 1024 * 1024, 4, resolved.settings)).toBeUndefined()
      const worker = new KernelWorker(64 * 1024 * 1024, 4, vi.fn(), undefined, undefined, {
        settings: resolved.settings,
      })
      workers.push(worker)
      const calls: ProgramRequest[] = []
      const first = await worker.run(
        `const kept = 41
const demo = target("ws:demo")
const value = await demo.fs.readFile({ path: "README.md" })
return { kept: kept + 1, value }`,
        5000,
        signal(),
        async (request) => {
          calls.push(request)
          return 'stdio-ok'
        },
      )
      expect(first).toEqual({
        value: { kept: 42, value: 'stdio-ok' },
        pending: 0,
        failed: 0,
      })
      expect(calls[0]).toMatchObject({
        target: 'ws:demo',
        method: 'fs.readFile',
        args: { path: 'README.md' },
      })
      const second = await worker.run('return kept', 5000, signal(), async () => null)
      expect(second.value).toBe(41)
      const children = childrenOf(process.pid)
      expect(
        children.some(
          (row) =>
            row.cmdline.includes('familiar-kernel') &&
            row.cmdline.includes('--stdio-isolated') &&
            row.cmdline.includes('--memory-bytes'),
        ),
      ).toBe(true)
      expect(children.some((row) => row.cmdline.includes('bwrap'))).toBe(false)
    },
  )

  it('rejects invalid kernel probe limits before launch', () => {
    expect(() => probeKernel(0, 4)).toThrow(RangeError)
    expect(() => probeKernel(1.5, 4)).toThrow(RangeError)
    expect(() => probeKernel(64 * 1024 * 1024, 0)).toThrow(RangeError)
    expect(() => probeKernel(64 * 1024 * 1024, 1.5)).toThrow(RangeError)
  })

  linuxIt('returns the isolation reason when bubblewrap is unavailable to the probe', () => {
    const previous = process.env.PATH
    process.env.PATH = ''
    try {
      const reason = probeKernel(64 * 1024 * 1024, 4)
      expect(reason).toMatch(/bubblewrap|bwrap/u)
    } finally {
      process.env.PATH = previous
    }
  })

  linuxIt('probes with only the shared init frame, an empty environment and EOF', () => {
    const proof = REQUIRE_GUEST_SECCOMP
      ? `printf '%s\\n' '{"kind":"confined","policy":"linux-x86_64-v1"}'\n`
      : ''
    withFakeBwrap(
      `#!/bin/bash
IFS= read -r init || exit 1
printf '%s' "$init" > "$0.init"
printf '%s' "\${PROBE_SECRET-}" > "$0.env"
if IFS= read -r extra; then printf '%s' "$extra" > "$0.extra"; fi
${proof}`,
      (launcher) => {
        const previous = process.env.PROBE_SECRET
        process.env.PROBE_SECRET = 'inherited'
        try {
          expect(probeKernel(64 * 1024 * 1024, 7)).toBeUndefined()
        } finally {
          if (previous === undefined) delete process.env.PROBE_SECRET
          else process.env.PROBE_SECRET = previous
        }
        expect(JSON.parse(readFileSync(`${launcher}.init`, 'utf8'))).toEqual({
          kind: REQUIRE_GUEST_SECCOMP ? 'confined_init' : 'init',
          methods: PROGRAM_METHODS,
          concurrency: 7,
        })
        expect(readFileSync(`${launcher}.env`, 'utf8')).toBe('')
        expect(existsSync(`${launcher}.extra`)).toBe(false)
      },
    )
  })

  if (REQUIRE_GUEST_SECCOMP) {
    it.each([
      { name: 'missing', output: '' },
      {
        name: 'wrong',
        output: `printf '%s\\n' '{"kind":"done","run":1,"value":1}'\n`,
      },
      {
        name: 'extra',
        output: `printf '%s\\n' '{"kind":"confined","policy":"linux-x86_64-v1"}'
printf '%s\\n' 'extra'
`,
      },
    ] as const)('rejects $name confinement confirmation from the probe', ({ output }) => {
      withFakeBwrap(
        `#!/bin/bash
IFS= read -r init || exit 1
${output}`,
        () => {
          const reason = probeKernel(64 * 1024 * 1024, 4)
          expect(reason).toMatch(/confinement/u)
        },
      )
    })
  }

  linuxIt('rejects an unsuccessful probe exit with its diagnostic', () => {
    withFakeBwrap(
      `#!/bin/bash
IFS= read -r init || exit 1
printf '%s\\n' 'familiar-kernel: address space limit failed' >&2
exit 1
`,
      () => {
        const reason = probeKernel(64 * 1024 * 1024, 4)
        expect(reason).toMatch(/exited with code 1/u)
        expect(reason).toContain('familiar-kernel: address space limit failed')
      },
    )
  })

  linuxIt('reports concise bwrap namespace failures from the probe', () => {
    withFakeBwrap(
      `#!/bin/bash
IFS= read -r init || exit 1
printf '%s\\n' 'bwrap: Creating new namespace failed: Operation not permitted' >&2
for ((i = 0; i < 100000; i++)); do printf x >&2; done
exit 1
`,
      () => {
        const reason = probeKernel(64 * 1024 * 1024, 4)
        expect(reason).toContain('bwrap: Creating new namespace failed: Operation not permitted')
        expect(reason).toMatch(/output limit/u)
        expect(reason?.length).toBeLessThan(600)
      },
    )
  })

  linuxIt(
    'bounds probe time and terminates a stalled kernel',
    () => {
      withFakeBwrap(
        `#!/bin/bash
IFS= read -r init || exit 1
kill -STOP $$
`,
        () => {
          expect(probeKernel(64 * 1024 * 1024, 4)).toMatch(/timed out/u)
        },
      )
    },
    10_000,
  )

  linuxIt('bounds probe stdout and rejects oversized output', () => {
    const proof = REQUIRE_GUEST_SECCOMP
      ? `printf '%s\\n' '{"kind":"confined","policy":"linux-x86_64-v1"}'\n`
      : ''
    withFakeBwrap(
      `#!/bin/bash
IFS= read -r init || exit 1
${proof}for ((i = 0; i < 100000; i++)); do printf x; done
`,
      () => {
        const reason = probeKernel(64 * 1024 * 1024, 4)
        expect(reason).toMatch(/output limit/u)
        expect(reason?.length).toBeLessThan(600)
      },
    )
  })

  if (REQUIRE_GUEST_SECCOMP) {
    it.each(['missing', 'unexpected'])(
      'refuses %s startup proof without sending source',
      async (proof) => {
        // This launcher fixture never runs an executor. Only the startup handshake is under test.
        const dir = mkdtempSync(path.join(tmpdir(), 'kernel-unconfirmed-'))
        const launcher = path.join(dir, 'bwrap')
        const previous = process.env.PATH
        try {
          writeFileSync(
            launcher,
            `#!/bin/bash
IFS= read -r init || exit 1
: > "$0.started"
if IFS= read -r -t 0.2 line; then printf '%s\\n' "$line" > "$0.input"; fi
${proof === 'unexpected' ? `printf '%s\\n' '{"kind":"done","run":1,"value":1}'` : 'exit 1'}
`,
            { mode: 0o700 },
          )
          process.env.PATH = `${dir}${path.delimiter}${previous ?? ''}`
          const { worker } = makeWorker()
          const invoke = vi.fn(async () => null)
          const reply = await worker.run('return 1', 2000, signal(), invoke)
          expect(reply).toMatchObject({ fatal: true, error: { code: 'code_mode_unavailable' } })
          expect(invoke).not.toHaveBeenCalled()
          await worker.terminated
          expect(existsSync(`${launcher}.started`)).toBe(true)
          expect(existsSync(`${launcher}.input`)).toBe(false)
        } finally {
          process.env.PATH = previous
          rmSync(dir, { recursive: true, force: true })
        }
      },
    )
  }

  it('accepts a large reply below 16 MiB and rejects one above the limit', async () => {
    const { worker } = makeWorker(256 * 1024 * 1024)
    const payload = 'x'.repeat(MAX_MESSAGE_BYTES - 1024)
    const accepted = await worker.run(
      `const text = await target("ws:demo").fs.readFile({ path: "large" })
return text.length`,
      10_000,
      signal(),
      async () => payload,
    )
    expect(accepted.value).toBe(payload.length)
    expect(accepted.error).toBeUndefined()

    const { worker: second } = makeWorker(64 * 1024 * 1024)
    const rejected = await second.run(
      'return await target("ws:demo").fs.readFile({ path: "huge" })',
      5000,
      signal(),
      async () => 'x'.repeat(MAX_MESSAGE_BYTES),
    )
    expect(rejected.fatal).toBe(true)
    expect(rejected.error?.code).toBe('code_mode_crash')
    expect(rejected.error?.message).toMatch(/16 MiB/u)
  }, 20_000)

  it('streams an oversized guest result through bounded chunks and stays usable', async () => {
    const { worker } = makeWorker(256 * 1024 * 1024)
    const chunks: string[] = []
    const payload = 'x'.repeat(MAX_MESSAGE_BYTES + 1024)
    let admitted = true
    const reply = await worker.run(
      `target('ws:demo').shell({ command: 'pending' }); return "x".repeat(${MAX_MESSAGE_BYTES + 1024})`,
      10_000,
      signal(),
      async () => null,
      () => {
        admitted = false
        return 0
      },
      (text) => {
        expect(admitted).toBe(false)
        chunks.push(text)
      },
    )
    expect(reply).toMatchObject({ streamed: true, pending: 1, failed: 0 })
    expect(reply.value).toBeUndefined()
    expect(reply.error).toBeUndefined()
    expect(reply.fatal).toBeUndefined()
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(65536)
    expect(chunks.join('')).toBe(payload)
    const next = await worker.run('return 1', 2000, signal(), async () => null)
    expect(next.value).toBe(1)
  }, 20_000)

  it('fails fatally when streamed output arrives without an onChunk callback', async () => {
    const { worker } = makeWorker(256 * 1024 * 1024)
    const reply = await worker.run(
      `return "x".repeat(${MAX_MESSAGE_BYTES + 1024})`,
      10_000,
      signal(),
      async () => null,
    )
    expect(reply.fatal).toBe(true)
    expect(reply.error?.message).toMatch(/onChunk/u)
    const dead = await worker.run('return 1', 1000, signal(), async () => null)
    expect(dead.fatal).toBe(true)
  }, 20_000)

  it('bounds chunk frames and guest pending lists in the frame parser', () => {
    expect(
      parseFrame(JSON.stringify({ kind: 'chunk', run: 1, text: 'é'.repeat(32768) }), 4),
    ).toMatchObject({ ok: true })
    expect(
      parseFrame(JSON.stringify({ kind: 'chunk', run: 1, text: `${'é'.repeat(32768)}x` }), 4),
    ).toMatchObject({ ok: false })
    expect(
      parseFrame(JSON.stringify({ kind: 'done', run: 1, pending: [1, 2, 3] }), 2),
    ).toMatchObject({ ok: false })
    expect(parseFrame(JSON.stringify({ kind: 'done', run: 1, pending: [1, 1] }), 4)).toMatchObject({
      ok: false,
    })
    expect(
      parseFrame(JSON.stringify({ kind: 'done', run: 1, pending: [2, 1], streamed: true }), 4),
    ).toEqual({ ok: true, message: { kind: 'done', run: 1, pending: [2, 1], streamed: true } })
  })
})
