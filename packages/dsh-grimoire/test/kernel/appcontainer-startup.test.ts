import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { expect, it, vi } from 'vitest'

import { resolveKernelLaunch } from '#dsh-grimoire/kernel/platform'
import { KernelWorker, probeKernel } from '#dsh-grimoire/kernel/worker'

import type * as Platform from '#dsh-grimoire/kernel/platform'

vi.mock('#dsh-grimoire/kernel/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof Platform>()
  return { ...actual, resolveKernelLaunch: vi.fn(actual.resolveKernelLaunch) }
})

const MEMORY_BYTES = 64 * 1024 * 1024
const WINDOWS_PROOF = '{"kind":"confined","policy":"windows-x86_64-appcontainer-v1"}'

// Protocol test peer only: recognize namespace Init and respond to Run, never evaluate code.
const EXECUTOR = String.raw`
const { createInterface } = require('node:readline')
const [, proof, retired] = process.argv
const input = createInterface({ input: process.stdin })
let initialized = false
input.on('line', (line) => {
  const { kind, run } = JSON.parse(line)
  if (!initialized) {
    if (kind !== 'confined_init') throw new Error('expected namespace Init')
    initialized = true
    process.stdout.write(proof + '\n')
    return
  }
  if (kind !== 'run') throw new Error('expected Run')
  process.stdout.write(JSON.stringify({ kind: 'done', run, value: 42 }) + '\n')
  process.stdout.write(JSON.stringify({ kind: 'ready', run }) + '\n')
})
if (retired !== undefined) {
  input.on('close', () => require('node:fs').writeFileSync(retired, 'EOF'))
}
`

const EXIT_TWO_ON_EOF = String.raw`
const { createInterface } = require('node:readline')
const [, proof] = process.argv
const input = createInterface({ input: process.stdin })
let initialized = false
input.on('line', (line) => {
  const { kind, run } = JSON.parse(line)
  if (!initialized) {
    if (kind !== 'confined_init') throw new Error('expected namespace Init')
    initialized = true
    process.stdout.write(proof + '\n')
    return
  }
  if (kind !== 'run') throw new Error('expected Run')
  process.stdout.write(JSON.stringify({ kind: 'done', run, value: 42 }) + '\n')
  process.stdout.write(JSON.stringify({ kind: 'ready', run }) + '\n')
})
input.on('close', () => {
  process.exitCode = 2
})
`

const STALLED_PROBE = String.raw`
require('node:net').createServer().listen(0, '127.0.0.1')
require('node:readline').createInterface({ input: process.stdin })
`

function cleanupFixture(outcome: () => Platform.KernelCleanupOutcome) {
  const confirm = vi.fn(async () => outcome())
  const confirmSync = vi.fn(() => outcome())
  return { handle: { confirm, confirmSync }, confirm, confirmSync }
}

function mockLaunch(
  script: string,
  proof: string,
  options: { retired?: string; cleanup?: Platform.KernelCleanupHandle } = {},
): void {
  const args = ['-e', script, '--', proof]
  if (options.retired !== undefined) args.push(options.retired)
  vi.mocked(resolveKernelLaunch).mockReturnValueOnce({
    ok: true,
    launch: {
      command: process.execPath,
      args,
      cwd: path.dirname(process.execPath),
      env: {},
      isolation: 'appcontainer',
      ...(options.cleanup === undefined ? {} : { cleanup: options.cleanup }),
    },
  })
}

function nextExecutor(
  proof: string,
  retired?: string,
  cleanup?: Platform.KernelCleanupHandle,
): void {
  mockLaunch(EXECUTOR, proof, {
    ...(retired === undefined ? {} : { retired }),
    ...(cleanup === undefined ? {} : { cleanup }),
  })
}

it('admits a run after AppContainer proof and retires the launcher on EOF', async () => {
  nextExecutor(WINDOWS_PROOF)
  expect(probeKernel(MEMORY_BYTES, 4)).toBeUndefined()

  const directory = mkdtempSync(path.join(tmpdir(), 'grimoire-appcontainer-'))
  try {
    const retired = path.join(directory, 'retired')
    nextExecutor(WINDOWS_PROOF, retired)
    const worker = new KernelWorker(MEMORY_BYTES, 4, () => {})
    try {
      const reply = await worker.run(
        'return 42',
        2_000,
        new AbortController().signal,
        async () => null,
      )
      expect(reply).toEqual({ value: 42, pending: 0, failed: 0 })
    } finally {
      worker.close()
      await worker.terminated
    }
    expect(existsSync(retired)).toBe(true)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it('keeps a native supervisor exit code 2 unconfirmed until reaping succeeds', async () => {
  let outcome: Platform.KernelCleanupOutcome = { confirmed: false, reason: 'sharing violation' }
  const cleanup = cleanupFixture(() => outcome)
  mockLaunch(EXIT_TWO_ON_EOF, WINDOWS_PROOF, { cleanup: cleanup.handle })
  const worker = new KernelWorker(MEMORY_BYTES, 4, () => {})
  try {
    const reply = await worker.run(
      'return 42',
      2_000,
      new AbortController().signal,
      async () => null,
    )
    expect(reply).toEqual({ value: 42, pending: 0, failed: 0 })
    worker.close()
    await expect(worker.terminated).resolves.toBe(false)
    expect(cleanup.confirm).toHaveBeenCalledTimes(1)
    outcome = { confirmed: true }
    await expect(worker.reconcile()).resolves.toBe(true)
    expect(cleanup.confirm).toHaveBeenCalledTimes(2)
  } finally {
    worker.close()
  }
})

it('runs the AppContainer reaper after a timed-out probe and keeps cleanup failures distinct', () => {
  const settings = {
    backend: { kind: 'local' as const, isolation: 'namespace' as const },
    isolation: 'namespace' as const,
    startupTimeoutMs: 100,
  }
  const failed = cleanupFixture(() => ({ confirmed: false, reason: 'sharing violation' }))
  mockLaunch(STALLED_PROBE, WINDOWS_PROOF, { cleanup: failed.handle })
  expect(probeKernel(MEMORY_BYTES, 4, settings)).toMatch(
    /unable to clean up kernel probe: sharing violation/u,
  )
  expect(failed.confirmSync).toHaveBeenCalledTimes(1)

  const recovered = cleanupFixture(() => ({ confirmed: true }))
  mockLaunch(STALLED_PROBE, WINDOWS_PROOF, { cleanup: recovered.handle })
  expect(probeKernel(MEMORY_BYTES, 4, settings)).toMatch(/timed out/u)
  expect(recovered.confirmSync).toHaveBeenCalledTimes(1)
})

it.each([
  ['Linux namespace', '{"kind":"confined","policy":"linux-x86_64-v1"}'],
  [
    'Linux stdio',
    '{"kind":"confined","policy":"linux-x86_64-stdio-v1","protocol":1,"executor":"0.0.0"}',
  ],
])('rejects %s proof from an AppContainer probe and worker', async (_policy, proof) => {
  nextExecutor(proof)
  expect(probeKernel(MEMORY_BYTES, 4)).toMatch(/did not confirm required guest confinement/u)

  nextExecutor(proof)
  const worker = new KernelWorker(MEMORY_BYTES, 4, () => {})
  try {
    const sent = vi.fn()
    const reply = await worker.run(
      'return 42',
      2_000,
      new AbortController().signal,
      async () => null,
      undefined,
      undefined,
      undefined,
      sent,
    )
    expect(reply).toMatchObject({
      fatal: true,
      error: {
        code: 'code_mode_unavailable',
        message: expect.stringContaining('did not confirm required guest confinement'),
      },
    })
    expect(sent).not.toHaveBeenCalled()
  } finally {
    worker.close()
    await worker.terminated
  }
})
