/**
 * Program output stored by the trusted host layer.
 *
 * A small body stays inline with no file. A body past the 46 kB preview ceiling
 * becomes one closed result owned by the calling Agent, with the core's real
 * facts propagated; storage failures throw and never answer with an id.
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  PROGRAM_INLINE_BYTES,
  createHostResultProvider,
  storeProgramOutput,
} from '#dsh-grimoire/result/index'

import type { ResultLimitOverrides } from '#dsh-grimoire/result/core'
import type { HostResultProvider } from '#dsh-grimoire/result/index'

const temporary: string[] = []
const providers: HostResultProvider[] = []

const LIMITS: ResultLimitOverrides = {
  retain: 4_096,
  compactAt: 8_192,
  discard: 16_384,
  idleTtlMs: 60_000,
  maxLifetimeMs: 3_600_000,
  quota: 32_768,
  sweepIntervalMs: 250,
}

function fresh(): string {
  const dir = mkdtempSync(join(tmpdir(), 'grimoire-program-output-'))
  temporary.push(dir)
  return dir
}

function open(options: { limits?: ResultLimitOverrides; nowMs?: () => number } = {}) {
  const root = fresh()
  const provider = createHostResultProvider({
    path: root,
    log: { warn: () => {} },
    ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  })
  providers.push(provider)
  return { root, provider }
}

function lines(count: number, byte: string): string {
  return (
    Array.from({ length: count }, (_, index) => `line ${index} ${byte.repeat(40)}`).join('\n') +
    '\n'
  )
}

afterEach(() => {
  for (const provider of providers.splice(0)) provider.close()
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('storing program output', () => {
  it('leaves a body within the inline ceiling in memory with no stored id', async () => {
    const { root, provider } = open()
    const text = 'a'.repeat(PROGRAM_INLINE_BYTES)

    expect(storeProgramOutput(provider, 'agent-a', text)).toBeUndefined()
    expect(await provider.list('agent-a')).toMatchObject({ results: [], total: 0 })
    expect(readdirSync(root).toSorted()).toEqual(['catalog', 'epoch'])
  })

  it('stores one byte past the ceiling as a closed result owned by the calling Agent', async () => {
    const clock = { ms: Math.trunc(Date.now() / 1000) * 1000 }
    const { provider } = open({ nowMs: () => clock.ms })
    const text = 'a'.repeat(PROGRAM_INLINE_BYTES + 1)

    const stored = storeProgramOutput(provider, 'agent-a', text)
    if (stored === undefined) throw new Error('expected a stored program result')
    expect(stored).toMatchObject({
      lines: 1,
      closed: true,
      createdMs: clock.ms,
      source_complete: true,
      head_dropped: false,
      partial_first_line: false,
    })
    expect(stored.bytes).toBeGreaterThan(PROGRAM_INLINE_BYTES)
    expect(stored).not.toHaveProperty('incomplete_reason')

    const listed = await provider.list('agent-a')
    expect(listed.results).toMatchObject([{ id: stored.id, lines: stored.lines, closed: true }])
    expect(listed.results[0]?.bytes).toBeGreaterThan(PROGRAM_INLINE_BYTES)
    expect(await provider.list('agent-b')).toMatchObject({ results: [], total: 0 })
    const page = await provider.read('agent-a', stored.id, { selector: ['raw'] })
    expect(page.closed).toBe(true)
    expect(page.text.startsWith('aaaa')).toBe(true)
    await expect(provider.read('agent-b', stored.id, {})).rejects.toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable' },
    })
  })

  it('propagates dropped heads and incomplete ceilings from the result core', () => {
    const { provider } = open({ limits: LIMITS })

    const droppedText = lines(200, 'd')
    const dropped = storeProgramOutput(provider, 'agent-a', droppedText)
    expect(dropped).toMatchObject({
      closed: true,
      source_complete: true,
      head_dropped: true,
    })
    expect(dropped?.incomplete_reason).toBeUndefined()

    const ceilingText = lines(500, 'c')
    const ceiling = storeProgramOutput(provider, 'agent-a', ceilingText)
    expect(ceiling).toMatchObject({
      closed: true,
      source_complete: false,
      incomplete_reason: 'ceiling',
    })
    expect(ceiling?.head_dropped).toBe(true)
  })

  it('throws instead of answering with an id when the provider store is closed', () => {
    const { provider } = open()
    provider.close()
    expect(() => storeProgramOutput(provider, 'agent-a', 'hello')).toThrow(/closed/)
  })
})
