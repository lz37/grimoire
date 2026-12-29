import { SigilError } from 'sigil'
import { describe, expect, it } from 'vitest'

import { CONTRACTS } from '#arcanist/contracts/catalog'
import { shellRun } from '#arcanist/operations/shell'
import { shellSource } from '#arcanist/sources/shell'
import { executeContract } from '#arcanist/tools/pipeline'

import { makeContext } from '../support/context.js'

import type { Facts, ShellState } from 'sigil'

import type { RpcPort } from '#arcanist/ports/types'
import type { RegisterResult } from '#arcanist/sources/result'
import type { ContractStages } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'

const contract = CONTRACTS.find((entry) => entry.adapter === 'shell.run')
if (contract === undefined) throw new Error('missing shell contract')
const shellContract = contract

const stages: ContractStages = {
  resolveTarget: () => ({ kind: 'node', node: 'dev' }),
  authorizeTarget: (_contract, _args, _ctx, target) =>
    target?.kind === 'node' ? target : undefined,
}

const facts: Facts = {
  bytes_seen: 30,
  bytes_kept: 24,
  total_lines: 2,
  head_dropped: false,
  partial_first_line: false,
  source_complete: false,
  incomplete_reason: 'disconnect',
}

const message = 'dev: timeout: command exceeded its 5000 ms budget'

function failure(
  options: {
    readonly code?: 'timeout' | 'upstream_error'
    readonly reason?: string
    readonly id?: string | null
    readonly session?: ShellState
    readonly delivery?: 'answered' | 'sent' | 'unsent'
  } = {},
): SigilError {
  const reason = options.reason ?? 'command_timeout'
  const code =
    options.code ??
    (reason === 'command_timeout' || reason === 'deadline' ? 'timeout' : 'upstream_error')
  return new SigilError(code, code === 'timeout' ? message : `dev: ${code}: ${reason}`, {
    delivery: options.delivery ?? 'answered',
    data: {
      reason,
      ...(reason === 'command_timeout' ? { timeout_ms: 5000 } : {}),
      stdout: 'partial out\n',
      stderr: 'partial err\n',
      id: options.id === undefined ? 'local-7' : options.id,
      ...(options.session === undefined ? {} : { session: options.session }),
      facts,
    },
  })
}

async function callShell(
  error: SigilError,
  register?: RegisterResult,
): Promise<{ produced: Produced; upstream: () => number }> {
  let calls = 0
  const port: RpcPort = {
    async request() {
      calls += 1
      throw error
    },
  }
  const produced = await executeContract(
    shellContract,
    shellRun,
    { target: 'node:dev', command: 'sleep 10', timeout_ms: 5000 },
    makeContext({ shell: shellSource(port, register) }),
    stages,
  )
  return { produced, upstream: () => calls }
}

describe('foreground shell failure recovery', () => {
  it('registers an answered failure result, strips its physical id and labels read_only', async () => {
    const registrations: { id: string; facts: unknown; place: unknown }[] = []
    const register: RegisterResult = (place, id, recorded) => {
      registrations.push({ id, facts: recorded, place })
      return 'logical-result-1'
    }

    const session = { workdir: '/work', reset: 'the command timed out' }
    const { produced, upstream } = await callShell(failure({ session }), register)

    expect(upstream()).toBe(1)
    expect(registrations).toEqual([
      {
        id: 'local-7',
        facts: { bytes: 24, lines: 2, closed: true },
        place: { node: 'dev' },
      },
    ])
    expect(produced.isError).toBe(true)
    expect(produced.value).toEqual({
      code: 'timeout',
      message,
      data: {
        reason: 'command_timeout',
        timeout_ms: 5000,
        stdout: 'partial out\n',
        stderr: 'partial err\n',
        session,
        facts,
      },
    })
    expect(produced.execution).toEqual({
      target: 'node:dev',
      stored: { target: 'result', path: 'logical-result-1', selector: ['1-2'] },
      recovery: 'read_only',
    })
    expect(produced.text).toContain(`timeout: ${message}`)
    expect(produced.text).toContain('{"reason":"command_timeout","timeout_ms":5000}')
    expect(produced.text?.split('partial out')).toHaveLength(2)
    expect(produced.text).toContain('partial out')
    expect(produced.text).toContain('partial err')
    expect(produced.text).toContain('incomplete (disconnect)')
    expect(produced.text).toContain('Shell state lost (the command timed out)')
    expect(produced.text).toContain('Shell cwd: "/work"')
    expect(produced.text).toContain(
      'read with read { target: "result", path: "logical-result-1", selector: ["1-2"] }',
    )
    expect(produced.text).toContain('do not repeat the operation')
    expect(produced.text).not.toContain('local-7')
    expect(JSON.stringify(produced.value)).not.toContain('local-7')
    expect(produced.text).not.toMatch(/rerun/i)
  })

  it('preserves the output and code when registration fails, without exposing the id', async () => {
    const registrations: string[] = []
    const register: RegisterResult = (_place, id) => {
      registrations.push(id)
      return undefined
    }

    const { produced, upstream } = await callShell(
      failure({ reason: 'output_too_large' }),
      register,
    )

    expect(upstream()).toBe(1)
    expect(registrations).toEqual(['local-7'])
    expect(produced.isError).toBe(true)
    expect(produced.value).toEqual({
      code: 'upstream_error',
      message: 'dev: upstream_error: output_too_large',
      data: {
        reason: 'output_too_large',
        stdout: 'partial out\n',
        stderr: 'partial err\n',
        facts,
      },
    })
    expect(produced.execution).toEqual({
      target: 'node:dev',
      storageError: 'result_unavailable',
    })
    expect(produced.execution?.stored).toBeUndefined()
    expect(produced.text).toContain('partial out')
    expect(produced.text).toContain('partial err')
    expect(produced.text).toContain('registration unavailable')
    expect(produced.text).toContain('Do not repeat the operation.')
    expect(produced.text).not.toContain('local-7')
    expect(produced.text).not.toContain('read { target: "result"')
    expect(JSON.stringify(produced.value)).not.toContain('local-7')
    expect(produced.text).not.toMatch(/rerun/i)
  })

  it('reports failed storage after execution without publishing a result or implying replay', async () => {
    const { produced, upstream } = await callShell(
      new SigilError('gone', 'the shell command ran but its result could not be stored', {
        delivery: 'answered',
        data: { reason: 'result_unavailable', execution_completed: true },
      }),
    )
    expect(upstream()).toBe(1)
    expect(produced.isError).toBe(true)
    expect(produced.execution).toEqual({ target: 'node:dev', recovery: 'read_only' })
    expect(produced.text).toContain('do not repeat the operation')
    expect(produced.text).not.toContain('read { target: "result"')
  })

  it('keeps an inline answered wait failure without inventing a result receipt', async () => {
    const registrations: string[] = []
    const register: RegisterResult = (_place, id) => {
      registrations.push(id)
      return 'never-used'
    }

    const { produced, upstream } = await callShell(
      failure({ reason: 'wait_failed', id: null }),
      register,
    )

    expect(upstream()).toBe(1)
    expect(registrations).toEqual([])
    expect(produced.isError).toBe(true)
    expect(produced.value).toEqual({
      code: 'upstream_error',
      message: 'dev: upstream_error: wait_failed',
      data: {
        reason: 'wait_failed',
        stdout: 'partial out\n',
        stderr: 'partial err\n',
        facts,
      },
    })
    expect(produced.execution).toEqual({ target: 'node:dev' })
    expect(produced.text).toContain('partial out')
    expect(produced.text).toContain('partial err')
    expect(produced.text).not.toContain('read { target: "result"')
    expect(produced.text).not.toContain('registration unavailable')
  })

  it('does not take a receipt from lost transport or unrelated answered data', async () => {
    const registrations: string[] = []
    const register: RegisterResult = (_place, id) => {
      registrations.push(id)
      return 'never-used'
    }

    const lost = await callShell(failure({ delivery: 'sent' }), register)
    expect(lost.upstream()).toBe(1)
    expect(lost.produced.isError).toBe(true)
    expect(lost.produced.execution).toEqual({ target: 'node:dev', recovery: 'unknown' })
    expect(lost.produced.execution?.stored).toBeUndefined()
    expect(lost.produced.execution?.storageError).toBeUndefined()

    const unrelated = await callShell(
      new SigilError('upstream_error', 'dev: spawn failed', {
        delivery: 'answered',
        data: { reason: 'spawn_failed', shell: '/bin/bash', os_error: 2 },
      }),
      register,
    )
    expect(unrelated.upstream()).toBe(1)
    expect(unrelated.produced.isError).toBe(true)
    expect(unrelated.produced.execution).toEqual({ target: 'node:dev' })
    expect(unrelated.produced.value).toMatchObject({
      code: 'upstream_error',
      data: { reason: 'spawn_failed' },
    })

    const incomplete = await callShell(
      new SigilError('upstream_error', 'dev: malformed output', {
        delivery: 'answered',
        data: { reason: 'command_timeout', stdout: 'x', stderr: '', id: 'local-8' },
      }),
      register,
    )
    expect(incomplete.upstream()).toBe(1)
    expect(incomplete.produced.isError).toBe(true)
    expect(incomplete.produced.execution).toEqual({ target: 'node:dev' })
    expect(registrations).toEqual([])
  })
})
