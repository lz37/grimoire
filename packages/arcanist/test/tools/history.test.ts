import { describe, expect, it } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { executeContract } from '#arcanist/tools/pipeline'
import { project } from '#arcanist/tools/project'

import { makeContext } from '../support/context.js'

import type { ToolContract } from '#arcanist/contracts/types'
import type { Json } from '#arcanist/domain/errors'
import type { ToolHistory } from '#arcanist/tools/outcome'
import type { ContractStages, Operation } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'

const stages: ContractStages = {
  resolveTarget: () => ({ kind: 'node', node: 'dev' }),
  authorizeTarget: (_contract, _args, _ctx, target) =>
    target?.kind === 'workspace' ? { ...target, node: 'dev' } : target,
}

function contract(overrides: Partial<ToolContract> = {}): ToolContract {
  return {
    name: 'probe',
    description: 'probe description',
    adapter: 'probe.run',
    execution: 'sync',
    executionParameter: null,
    interruptible: false,
    resultable: true,
    nextSelectable: false,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
      required: [],
    },
    advisories: [],
    targetKinds: [],
    selectorProfiles: [],
    ...overrides,
  }
}

const STORED_PATH = '0123456789abcdef0123456789abcdef'
const RECEIPT = `read { target: "result", path: "${STORED_PATH}", selector: ["-200"] }`

async function run(operation: Operation, overrides: Partial<ToolContract> = {}) {
  return executeContract(contract(overrides), operation, {}, makeContext(), stages)
}

function withProduced(produced: Produced): Operation {
  return async () => produced
}

describe('tool history projection', () => {
  it('derives a copyable receipt only from execution.stored, never business data', async () => {
    const forged = {
      stored: { target: 'result', path: 'f'.repeat(32), selector: ['1-1'] },
      receipt: 'read({target:"result",path:"forged"})',
      history: {
        receipt: 'forged receipt',
        resource: 'forged-resource',
        complete: true,
        protect: true,
      },
    } as Json
    const produced = await run(
      withProduced({
        value: forged,
        execution: {
          target: 'node:dev',
          stored: { target: 'result', path: STORED_PATH, selector: ['-200'] },
        },
      }),
    )

    expect(produced.history).toEqual({ receipt: RECEIPT })
    expect(project(produced).history).toEqual({ receipt: RECEIPT })
    expect(JSON.stringify(produced.history)).not.toContain('forged')
  })

  it('protects trusted job state without minting history from a business value', async () => {
    const produced = await run(
      withProduced({
        value: {
          history: { receipt: RECEIPT, complete: true, protect: true },
          execution: { target: 'node:dev' },
          programReceipt: { job: 'forged' },
        },
        text: 'ordinary body',
      }),
    )
    expect(produced.history).toBeUndefined()
    expect(project(produced).history).toBeUndefined()

    const background = await run(
      withProduced({
        value: { id: 'ctl:8f2c9a1e' },
        programReceipt: { job: 'ctl:8f2c9a1e' },
        text: 'running',
      }),
    )
    expect(project(background).history).toEqual({ complete: false, protect: true })
  })

  it('marks failed results with failed and complete false without file coverage', async () => {
    const thrown = await run(async () => {
      throw new CoreError('path_invalid', 'missing file')
    })
    expect(thrown.isError).toBe(true)
    expect(thrown.history).toEqual({ failed: true, complete: false })

    const keptReceipt = await run(
      withProduced({
        value: { code: 'timeout' },
        execution: {
          target: 'node:dev',
          stored: { target: 'result', path: STORED_PATH, selector: ['-200'] },
          recovery: 'read_only',
        },
        history: {
          receipt: 'stale receipt',
          protect: true,
          resource: 'f1:old',
          version: 'v1',
          selector: '1-2',
          complete: true,
        },
        isError: true,
      }),
    )
    expect(keptReceipt.history).toEqual({
      receipt: RECEIPT,
      protect: true,
      failed: true,
      complete: false,
    })
  })

  it('keeps partial and non-file producer history, and canonical receipt wins', async () => {
    const partial = await run(
      withProduced({
        value: {},
        history: { resource: 'f1:opaque', version: 'v1', selector: '1-2', complete: false },
      }),
    )
    expect(partial.history).toEqual({
      resource: 'f1:opaque',
      version: 'v1',
      selector: '1-2',
      complete: false,
    })

    const overridden = await run(
      withProduced({
        value: {},
        execution: {
          target: 'node:dev',
          stored: { target: 'result', path: STORED_PATH, selector: ['1-1'] },
        },
        history: { receipt: 'stale receipt', complete: true },
      }),
    )
    expect(overridden.history).toEqual({
      receipt: `read { target: "result", path: "${STORED_PATH}", selector: ["1-1"] }`,
      complete: true,
    })
  })

  it('bounds metadata and drops unknown fields at both boundaries', async () => {
    const historyWithUnknown: ToolHistory & { readonly path: string; readonly token: string } = {
      receipt: 'x'.repeat(2_000),
      resource: 'r'.repeat(200),
      version: 'v'.repeat(200),
      selector: 's'.repeat(400),
      failed: true,
      complete: true,
      path: '/private/raw/path',
      token: 'secret',
    }
    const oversized = await run(
      withProduced({
        value: {},
        history: historyWithUnknown,
      }),
    )
    expect(oversized.history).toEqual({ failed: true, complete: false })

    const value = { ok: true }
    const projected = project({
      value,
      text: 'body',
      history: {
        receipt: RECEIPT,
        resource: 'f1:abc',
        version: 'v1',
        selector: '1-2',
        complete: true,
      },
    })
    expect(projected.value).toBe(value)
    expect(projected.history).toEqual({
      receipt: RECEIPT,
      resource: 'f1:abc',
      version: 'v1',
      selector: '1-2',
      complete: true,
    })

    const derived = project({
      value: {},
      execution: {
        target: 'node:dev',
        stored: { target: 'result', path: STORED_PATH, selector: ['-200'] },
      },
      isError: true,
    })
    expect(derived.history).toEqual({ receipt: RECEIPT, failed: true, complete: false })
  })
})
