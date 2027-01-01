/**
 * Closure of a foreground result over the real WASM core.
 *
 * A storage failure after the inline budget is crossed is not thrown by the
 * core: it poisons the stream, reports `disconnect` in the facts, and leaves the
 * stream open. The provider must read that state before releasing the handle
 * and refuse to publish either an id or an inline answer.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ProgramRunReceipts } from 'arcanist'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { RunOutput } from '#dsh-grimoire/kernel/receipts'
import {
  PROGRAM_INLINE_BYTES,
  createHostResultProvider,
  storeProgramOutput,
} from '#dsh-grimoire/result/provider'

import type * as NodeFs from 'node:fs'

const fsControl = vi.hoisted(() => ({ failWrites: false, failOpens: false }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>()
  function openSync(
    path: NodeFs.PathLike,
    flags: NodeFs.OpenMode,
    mode?: NodeFs.Mode | null,
  ): number {
    if (fsControl.failOpens) {
      const error = new Error('simulated open refusal') as NodeJS.ErrnoException
      error.code = 'EACCES'
      throw error
    }
    return actual.openSync(path, flags, mode)
  }
  function writeSync(
    fd: number,
    buffer: NodeJS.ArrayBufferView,
    offset?: number | null,
    length?: number | null,
    position?: number | null,
  ): number
  function writeSync(
    fd: number,
    string: string,
    position?: number | null,
    encoding?: BufferEncoding | null,
  ): number
  function writeSync(
    fd: number,
    data: NodeJS.ArrayBufferView | string,
    offsetOrPosition?: number | null,
    lengthOrEncoding?: number | null | BufferEncoding,
    position?: number | null,
  ): number {
    if (fsControl.failWrites) {
      const error = new Error('simulated disk full') as NodeJS.ErrnoException
      error.code = 'ENOSPC'
      throw error
    }
    if (typeof data === 'string') {
      return actual.writeSync(
        fd,
        data,
        offsetOrPosition ?? null,
        typeof lengthOrEncoding === 'string' ? lengthOrEncoding : null,
      )
    }
    return actual.writeSync(
      fd,
      data,
      offsetOrPosition ?? null,
      typeof lengthOrEncoding === 'number' ? lengthOrEncoding : null,
      position ?? null,
    )
  }
  return { ...actual, openSync, writeSync }
})

const roots: string[] = []

afterEach(() => {
  fsControl.failWrites = false
  fsControl.failOpens = false
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'grimoire-closure-'))
  roots.push(root)
  return root
}

describe('foreground stream closure', () => {
  it.each(['append', 'seal'])('refuses a nonthrowing disconnect during %s', async (phase) => {
    const warnings: string[] = []
    const provider = createHostResultProvider({
      path: freshRoot(),
      log: { warn: (message) => warnings.push(message) },
    })
    try {
      const stream = provider.foreground('agent-a', 1_024)
      // Only a line break flushes the completed line before finish().
      stream.write(new TextEncoder().encode('y'.repeat(2_000) + '\n'))
      fsControl.failWrites = true
      if (phase === 'append') {
        stream.write(new TextEncoder().encode('z\n'))
        fsControl.failWrites = false
      }

      let failure: unknown
      try {
        stream.finish()
      } catch (thrown) {
        failure = thrown
      }
      expect(failure).toMatchObject({ code: 'gone', data: { reason: 'result_unavailable' } })
      expect(warnings.some((warning) => warning.includes('stream write failed'))).toBe(true)
      expect(() => stream.release()).not.toThrow()

      fsControl.failWrites = false
      const listed = await provider.list('agent-a')
      expect(listed.results).toHaveLength(1)
      expect(listed.results[0]?.closed).toBe(false)
    } finally {
      provider.close()
    }
  })

  it.each(['spill', 'append', 'seal'])(
    'never publishes a usable Code Mode address when %s fails',
    async (phase) => {
      const provider = createHostResultProvider({ path: freshRoot(), log: { warn: () => {} } })
      const registerProgramResult = vi.fn(() => 'c'.repeat(32))
      const call = { agentId: 'agent-a', signal: new AbortController().signal, log: () => {} }
      const output = new RunOutput({ registerProgramResult }, call, provider)
      const receipts = new ProgramRunReceipts(PROGRAM_INLINE_BYTES, () => false)
      try {
        fsControl.failOpens = phase === 'spill'
        output.append('first line\n' + 'y'.repeat(PROGRAM_INLINE_BYTES + 1) + '\n')
        fsControl.failOpens = false
        fsControl.failWrites = phase !== 'spill'
        if (phase === 'append') {
          output.append('another complete line\n')
          fsControl.failWrites = false
        }

        const result = receipts.finish({ streamed: true }, output.received, (text, complete) =>
          output.publish(text, complete),
        )
        expect(result.value).toEqual({ stored: false })
        expect(result.execution).toEqual({
          target: 'code_mode',
          storageError: 'result_unavailable',
          recovery: 'read_only',
        })
        expect(result.text).toContain('Do not repeat the operation.')
        expect(result.text).not.toContain('read { target: "result"')
        expect(registerProgramResult).not.toHaveBeenCalled()
        fsControl.failWrites = false
        expect((await provider.list('agent-a')).results.some((row) => row.closed)).toBe(false)
      } finally {
        provider.close()
      }
    },
  )

  it('throws from storeProgramOutput when the spill cannot be created', async () => {
    const warnings: string[] = []
    const provider = createHostResultProvider({
      path: freshRoot(),
      log: { warn: (message) => warnings.push(message) },
    })
    try {
      fsControl.failOpens = true
      let failure: unknown
      try {
        storeProgramOutput(provider, 'agent-a', 'y'.repeat(PROGRAM_INLINE_BYTES + 1))
      } catch (thrown) {
        failure = thrown
      }
      fsControl.failOpens = false
      expect(failure).toMatchObject({ code: 'gone', data: { reason: 'result_unavailable' } })
      expect(warnings.some((warning) => warning.includes('stream write failed'))).toBe(true)
      expect((await provider.list('agent-a')).results).toEqual([])
    } finally {
      provider.close()
    }
  })

  it('refuses a failed spill that has no file, no id and no closed stream', async () => {
    const warnings: string[] = []
    const provider = createHostResultProvider({
      path: freshRoot(),
      log: { warn: (message) => warnings.push(message) },
    })
    try {
      const stream = provider.foreground('agent-a', 1_024)
      fsControl.failOpens = true
      stream.write(new TextEncoder().encode('y'.repeat(2_000)))
      fsControl.failOpens = false

      let failure: unknown
      try {
        stream.finish()
      } catch (thrown) {
        failure = thrown
      }
      expect(failure).toMatchObject({ code: 'gone', data: { reason: 'result_unavailable' } })
      expect(warnings.some((warning) => warning.includes('stream write failed'))).toBe(true)
      expect(() => stream.release()).not.toThrow()

      const listed = await provider.list('agent-a')
      expect(listed.results).toEqual([])
    } finally {
      provider.close()
    }
  })
})
