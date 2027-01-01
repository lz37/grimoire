import { SigilError } from 'sigil'
import { describe, expect, it } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { executeContract, validateArguments } from '#arcanist/tools/pipeline'
import { project } from '#arcanist/tools/project'

import { makeContext } from '../support/context.js'

import type {
  ContractParameters,
  ContractSchema,
  ToolAdvisory,
  ToolContract,
} from '#arcanist/contracts/types'
import type { Json } from '#arcanist/domain/errors'
import type { Advisory } from '#arcanist/tools/advisory'
import type { ContractStages, Operation } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'

const ok = async (): Promise<Produced> => ({ value: { ok: true } })

const stages: ContractStages = {
  resolveTarget: () => ({ kind: 'global' }),
  authorizeTarget: (_contract, _args, _ctx, target) =>
    target?.kind === 'workspace' ? { ...target, node: 'dev' } : target,
}

function parameters(
  properties: Readonly<Record<string, ContractSchema>>,
  required: readonly string[] = [],
): ContractParameters {
  return { type: 'object', additionalProperties: false, properties, required }
}

function contract(
  name: string,
  properties: Readonly<Record<string, ContractSchema>> = {},
  required: readonly string[] = [],
  overrides: Partial<ToolContract> = {},
): ToolContract {
  return {
    name,
    description: `${name} description`,
    adapter: name,
    execution: 'sync',
    executionParameter: null,
    interruptible: false,
    resultable: false,
    nextSelectable: false,
    parameters: parameters(properties, required),
    advisories: [],
    targetKinds: [],
    selectorProfiles: [],
    ...overrides,
  }
}

function declared(kind: string, delivery: 'sync' | 'async' = 'sync'): ToolAdvisory {
  return {
    kind,
    delivery,
    occurrence: 'conditional',
    trigger: 'test',
    condition: 'test',
    carries: 'retry_matches',
    wakeIdle: false,
  }
}

function note(kind: string, order: number): Advisory {
  return {
    kind,
    order,
    render: () => `${kind} text`,
    fields: () => ({ kind }),
  }
}

/** The structured half of a failed call, as the pipeline projected it. */
function failureData(produced: Produced): Json {
  const value = produced.value
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value['data'] ?? null
}

/** Two matches reported by weaved: the failure the `edit_ambiguous` code owns. */
const fileAmbiguous: Operation = async () => {
  throw new SigilError('edit_ambiguous', 'dev: 2 matches in src/a.ts', {
    data: { matches: 2 },
  })
}

/** Three advisory families, only some of which a contract may declare. */
const advisoryMix: Operation = async () => ({
  value: { ok: true },
  advisories: [note('lsp-config', 10), note('retry', 5), note('lsp-diagnostics', 20)],
})

/** Ambiguity with no contract declaration to carry its repair. */
const bareAmbiguous: Operation = async () => {
  throw new CoreError('edit_ambiguous', 'two matches', { matches: 2 })
}

/** A value carrying the field a `resultable` contract declares. */
const resultIdValue: Operation = async () => ({ value: { result_id: 'res_1' } })

/** A stored-result receipt with the logical address and no provider-local id. */
const storedPath = '8c3f2a91b4d74e6f9a0c1d2e3f4a5b6c'
const storedReceipt: Operation = async () => ({
  value: { ok: true },
  execution: {
    target: 'node:dev',
    stored: { target: 'result', path: storedPath, selector: ['-200'] },
  },
})

/** A value carrying the continuation a `next_selectable` contract declares. */
const nextSelectorValue: Operation = async () => ({ value: { next_selector: ['3-4'] } })

/** A continuation no contract in the test declares. */
const undecidedNextSelector: Operation = async () => ({ value: { next_selector: ['1-2'] } })

/** Both selection fields at once, which no contract may declare. */
const bothSelections: Operation = async () => ({
  value: { result_id: 'res_1', next_selector: ['1-2'] },
})

describe('executeContract ordering', () => {
  it('validates arguments before resolving a target', async () => {
    const order: string[] = []
    const operation: Operation = async () => {
      order.push('operation')
      return ok()
    }
    const watched: ContractStages = {
      resolveTarget: () => {
        order.push('resolve')
        return { kind: 'global' }
      },
      authorizeTarget: () => {
        order.push('authorize')
        return { kind: 'global' }
      },
    }

    const produced = await executeContract(
      contract('read', { path: { type: 'string' } }, ['path']),
      operation,
      {},
      makeContext(),
      watched,
    )

    expect(produced.isError).toBe(true)
    expect(produced.value).toMatchObject({
      code: 'bad_frame',
      data: { reason: 'invalid_arguments', field: 'path', problem: 'missing' },
    })
    expect(order).toEqual([])
  })

  it('authorizes a resolved target before the operation runs', async () => {
    const order: string[] = []
    const operation: Operation = async (_args, ctx) => {
      order.push(`operation:${ctx.target?.kind}`)
      return ok()
    }
    const watched: ContractStages = {
      resolveTarget: () => {
        order.push('resolve')
        return { kind: 'node', node: 'alpha' }
      },
      authorizeTarget: (_contract, _args, _ctx, target) => {
        order.push(`authorize:${target?.kind}`)
        return target?.kind === 'workspace' ? { ...target, node: 'dev' } : target
      },
    }

    const produced = await executeContract(contract('read'), operation, {}, makeContext(), watched)

    expect(produced).toEqual({ value: { ok: true } })
    expect(order).toEqual(['resolve', 'authorize:node', 'operation:node'])
  })

  it('turns a denied target into a failed result without running the operation', async () => {
    let ran = false
    const operation: Operation = async () => {
      ran = true
      return ok()
    }
    const denied: ContractStages = {
      resolveTarget: () => ({ kind: 'global' }),
      authorizeTarget: () => {
        throw new CoreError('target_required', 'target is denied')
      },
    }

    const produced = await executeContract(contract('read'), operation, {}, makeContext(), denied)

    expect(ran).toBe(false)
    expect(produced.isError).toBe(true)
    expect(produced.value).toMatchObject({ code: 'target_required', message: 'target is denied' })
    expect(produced.text).toBe('target_required: target is denied')
    expect(produced.execution).toBeUndefined()
  })
})

describe('validateArguments', () => {
  const nested = parameters(
    {
      limits: {
        type: 'object',
        additionalProperties: false,
        properties: {
          max_bytes: { type: 'integer', minimum: 1, maximum: 64 },
          mode: { type: 'string', enum: ['text', 'img'] },
        },
        required: ['max_bytes'],
      },
      tags: { type: 'array', items: { type: 'string', enum: ['a', 'b'] } },
    },
    ['limits'],
  )

  function problem(raw: unknown): Json {
    try {
      validateArguments(nested, raw)
    } catch (error) {
      expect(error).toBeInstanceOf(CoreError)
      if (!(error instanceof CoreError)) throw error
      return error.data ?? null
    }
    throw new Error('arguments were accepted')
  }

  it('keeps a nested valid record without adding optional properties', () => {
    const args = validateArguments(nested, { limits: { max_bytes: 3 }, tags: ['a'] })
    expect(args).toEqual({ limits: { max_bytes: 3 }, tags: ['a'] })

    const withoutTags = validateArguments(nested, { limits: { max_bytes: 3, mode: 'text' } })
    expect(withoutTags).toEqual({ limits: { max_bytes: 3, mode: 'text' } })
    expect(Object.hasOwn(withoutTags, 'tags')).toBe(false)
  })

  it('rejects a missing nested required property', () => {
    expect(problem({ limits: { mode: 'text' } })).toMatchObject({
      reason: 'invalid_arguments',
      field: 'limits.max_bytes',
      problem: 'missing',
    })
  })

  it('rejects an undeclared nested property and names the closed set', () => {
    expect(problem({ limits: { max_bytes: 3, surprise: 1 } })).toMatchObject({
      reason: 'invalid_arguments',
      field: 'limits.surprise',
      problem: 'unknown_property',
      allowed: ['max_bytes', 'mode'],
    })
  })

  it('rejects a wrong item and an enum outside the declaration', () => {
    expect(problem({ limits: { max_bytes: 3 }, tags: ['a', 7] })).toMatchObject({
      field: 'tags[1]',
      problem: 'type',
      expected: 'string',
      received: 'number',
    })
    expect(problem({ limits: { max_bytes: 3 }, tags: ['c'] })).toMatchObject({
      field: 'tags[0]',
      problem: 'enum',
      allowed: ['a', 'b'],
    })
  })

  it('rejects out-of-range and unsafe integers without coercion', () => {
    expect(problem({ limits: { max_bytes: 0 } })).toMatchObject({
      field: 'limits.max_bytes',
      problem: 'minimum',
      minimum: 1,
    })
    expect(problem({ limits: { max_bytes: 65 } })).toMatchObject({
      problem: 'maximum',
      maximum: 64,
    })
    expect(problem({ limits: { max_bytes: 3.5 } })).toMatchObject({
      problem: 'unsafe_integer',
      expected: 'safe integer',
    })
    expect(problem({ limits: { max_bytes: '3' } })).toMatchObject({
      problem: 'type',
      expected: 'integer',
      received: 'string',
    })
  })

  it('rejects an undeclared top-level argument', () => {
    expect(problem({ limits: { max_bytes: 3 }, extra: true })).toMatchObject({
      reason: 'invalid_arguments',
      field: 'extra',
      problem: 'unknown_property',
      allowed: ['limits', 'tags'],
    })
  })

  it('copies a __proto__ property as data instead of a prototype', () => {
    const schema = parameters(
      Object.fromEntries([
        ['__proto__', { type: 'string' }],
        ['plain', { type: 'boolean' }],
      ]),
      ['__proto__'],
    )
    const raw = Object.fromEntries<string | boolean>([
      ['__proto__', 'kept'],
      ['plain', true],
    ])

    const args = validateArguments(schema, raw)

    expect(Object.getOwnPropertyNames(args)).toContain('__proto__')
    expect(args['__proto__']).toBe('kept')
    expect(args.plain).toBe(true)
    expect(Object.getPrototypeOf(args)).toBe(Object.prototype)
  })

  it('keeps undeclared properties of an open object', () => {
    const open = parameters({
      options: {
        type: 'object',
        additionalProperties: true,
        properties: { known: { type: 'string' } },
        required: [],
      },
    })

    expect(validateArguments(open, { options: { known: 'yes', custom: 1 } })).toEqual({
      options: { known: 'yes', custom: 1 },
    })
  })
})

describe('failure projection', () => {
  it.each(['fs.write', 'shell.run', 'mcp.tool_call', 'target.reload'])(
    'does not replay %s or trust a dispatch claim in the error body',
    async (adapter) => {
      for (const delivery of ['unsent', 'sent'] as const) {
        let attempts = 0
        // oxlint-disable-next-line no-await-in-loop -- each delivery outcome observes its own attempt count
        const outcome = await executeContract(
          contract(adapter),
          async () => {
            attempts++
            throw new SigilError('node_offline', 'disconnected', {
              delivery,
              data: { dispatched: false, target: 'node:forged' },
            })
          },
          {},
          makeContext(),
          stages,
        )
        expect(attempts).toBe(1)
        expect(outcome.execution).toEqual({
          target: 'global',
          recovery: delivery === 'sent' ? 'unknown' : 'not_dispatched',
        })
        expect(outcome.text).toContain(
          delivery === 'sent' ? 'Completion is unknown' : 'not dispatched',
        )
      }
    },
  )

  it.each(['reload_in_progress', 'mcp_reload_in_progress'])(
    'reports accepted reload after %s',
    async (reason) => {
      const outcome = await executeContract(
        contract('target.reload'),
        async () => {
          throw new CoreError('timeout', 'wait ended', { reason })
        },
        {},
        makeContext(),
        stages,
      )
      expect(outcome.execution?.recovery).toBe('in_progress')
      expect(outcome.text).toContain('reload was accepted')
    },
  )

  it('separates a missing provider before call from a storage failure after the answer', async () => {
    for (const completed of [false, true]) {
      // oxlint-disable-next-line no-await-in-loop -- each storage outcome is checked before the next
      const outcome = await executeContract(
        contract('mcp.tool_call'),
        async () => {
          throw new CoreError('gone', 'result unavailable', {
            reason: 'result_unavailable',
            execution_completed: completed,
          })
        },
        {},
        makeContext(),
        stages,
      )
      expect(outcome.execution?.recovery).toBe(completed ? 'read_only' : 'not_dispatched')
      expect(outcome.execution?.stored).toBeUndefined()
    }
  })

  it('attributes a failed call to its authorized default, not to the error payload', async () => {
    const mcp = contract(
      'mcp_tool_call',
      { server: { type: 'string' }, tool: { type: 'string' } },
      ['server', 'tool'],
      { resultable: true },
    )
    const result = await executeContract(
      mcp,
      async () => {
        throw new CoreError('upstream_error', 'lost reply', {
          target: 'global',
          result_id: 'forged',
        })
      },
      { server: 'build', tool: 'submit' },
      makeContext(),
      { ...stages, resolveTarget: () => ({ kind: 'workspace', workspace: 'proj' }) },
    )
    expect(result.execution).toEqual({ target: 'ws:proj', server: 'build', tool: 'submit' })
    expect(result.value).toMatchObject({
      code: 'upstream_error',
      data: { target: 'global', result_id: 'forged' },
    })
  })
  it('attributes an authorized raw LSP failure to its validated query method', async () => {
    const rawLsp = contract('lsp_request', { query: { type: 'string' } }, ['query'], {
      adapter: 'lsp.request',
      resultable: true,
    })
    const result = await executeContract(
      rawLsp,
      async () => {
        throw new SigilError('upstream_error', 'dev: hover failed', {
          data: {
            reason: 'lsp_request_failed',
            target: 'node:other',
            server: 'forged-server',
            tool: 'forged-tool',
            method: 'forged/method',
            result_id: 'forged',
          },
        })
      },
      { query: 'textDocument/hover' },
      makeContext(),
      { ...stages, resolveTarget: () => ({ kind: 'workspace', workspace: 'proj' }) },
    )
    expect(result.isError).toBe(true)
    expect(result.execution).toEqual({ target: 'ws:proj', method: 'textDocument/hover' })
    expect(result.value).toMatchObject({
      code: 'upstream_error',
      data: {
        target: 'node:other',
        server: 'forged-server',
        tool: 'forged-tool',
        method: 'forged/method',
        result_id: 'forged',
      },
    })
  })
  it('omits the method receipt when raw LSP authorization is refused', async () => {
    const rawLsp = contract('lsp_request', { query: { type: 'string' } }, ['query'], {
      adapter: 'lsp.request',
      resultable: true,
    })
    const denied: ContractStages = {
      resolveTarget: () => ({ kind: 'workspace', workspace: 'proj' }),
      authorizeTarget: () => {
        throw new CoreError('target_required', 'workspace denied')
      },
    }
    const result = await executeContract(
      rawLsp,
      ok,
      { query: 'textDocument/hover', method: 'forged/method' },
      makeContext(),
      denied,
    )
    expect(result.isError).toBe(true)
    expect(result.value).toMatchObject({
      code: 'bad_frame',
      data: { reason: 'invalid_arguments', field: 'method' },
    })
    expect(result.execution).toBeUndefined()
  })
  it('omits the method receipt when raw LSP authorization is refused after validation', async () => {
    const rawLsp = contract('lsp_request', { query: { type: 'string' } }, ['query'], {
      adapter: 'lsp.request',
      resultable: true,
    })
    const denied: ContractStages = {
      resolveTarget: () => ({ kind: 'workspace', workspace: 'proj' }),
      authorizeTarget: () => {
        throw new CoreError('target_required', 'workspace denied')
      },
    }
    const result = await executeContract(
      rawLsp,
      ok,
      { query: 'textDocument/hover' },
      makeContext(),
      denied,
    )
    expect(result.isError).toBe(true)
    expect(result.value).toMatchObject({ code: 'target_required', message: 'workspace denied' })
    expect(result.execution).toBeUndefined()
  })
  it('carries edit_ambiguous as structured retry advice, not only as text', async () => {
    const produced = await executeContract(
      contract('edit', { path: { type: 'string' } }, [], {
        advisories: [declared('retry')],
      }),
      fileAmbiguous,
      {},
      makeContext(),
      stages,
    )

    expect(produced.isError).toBe(true)
    expect(produced.value).toMatchObject({
      code: 'edit_ambiguous',
      message: 'dev: 2 matches in src/a.ts',
      data: { matches: 2 },
    })
    expect(produced.text).toBe('edit_ambiguous: dev: 2 matches in src/a.ts')
    expect(failureData(produced)).toEqual({ matches: 2 })
    expect(produced.advisories?.map((advisory) => advisory.kind)).toEqual(['retry'])
    expect(produced.advisories?.[0]?.fields()).toEqual({
      reason: 'edit_ambiguous',
      matches: 2,
      tool: 'edit',
    })
  })

  it('drops advice the contract does not declare as synchronous', async () => {
    const produced = await executeContract(
      contract('edit', {}, [], {
        advisories: [
          declared('lsp-config'),
          declared('lsp-diagnostics', 'async'),
          declared('retry'),
        ],
      }),
      advisoryMix,
      {},
      makeContext(),
      stages,
    )

    expect(produced.advisories?.map((advisory) => advisory.kind)).toEqual(['lsp-config', 'retry'])
    expect(project(produced).advisories.map((advisory) => advisory.kind)).toEqual([
      'lsp-config',
      'retry',
    ])
  })

  it('keeps the repair advice even when the contract declares no sync kind', async () => {
    const produced = await executeContract(
      contract('edit'),
      bareAmbiguous,
      {},
      makeContext(),
      stages,
    )

    expect(produced.isError).toBe(true)
    expect(produced.text).toBe('edit_ambiguous: two matches')
    expect(produced.advisories?.map((advisory) => advisory.kind)).toEqual(['retry'])
    expect(produced.advisories?.[0]?.fields()).toEqual({
      reason: 'edit_ambiguous',
      matches: 2,
      tool: 'edit',
    })
  })

  it('lets a non-CoreError defect keep unwinding', async () => {
    const defect = new TypeError('adapter exploded')
    const operation: Operation = async () => {
      throw defect
    }

    await expect(
      executeContract(contract('read'), operation, {}, makeContext(), stages),
    ).rejects.toBe(defect)
  })
})

describe('result and next declarations', () => {
  it('accepts a stored receipt the contract declares resultable', async () => {
    const produced = await executeContract(
      contract('shell', {}, [], { resultable: true }),
      storedReceipt,
      {},
      makeContext(),
      stages,
    )
    expect(produced.value).toEqual({ ok: true })
    expect(produced.execution).toEqual({
      target: 'node:dev',
      stored: { target: 'result', path: storedPath, selector: ['-200'] },
    })
    expect(produced.execution?.stored).not.toHaveProperty('id')
  })

  it('accepts a next_selector the contract declares next_selectable', async () => {
    const produced = await executeContract(
      contract('read', {}, [], { nextSelectable: true }),
      nextSelectorValue,
      {},
      makeContext(),
      stages,
    )
    expect(produced.value).toEqual({ next_selector: ['3-4'] })
  })

  it('refuses a top-level result_id the contract never declared', async () => {
    await expect(
      executeContract(contract('read'), resultIdValue, {}, makeContext(), stages),
    ).rejects.toThrow('contract read: produced result_id but is not resultable')
  })

  it('refuses a stored receipt the contract never declared resultable', async () => {
    await expect(
      executeContract(contract('read'), storedReceipt, {}, makeContext(), stages),
    ).rejects.toThrow('contract read: stored a result but is not resultable')
  })

  it('refuses a top-level next_selector the contract never declared', async () => {
    await expect(
      executeContract(contract('read'), undecidedNextSelector, {}, makeContext(), stages),
    ).rejects.toThrow('contract read: produced next_selector but is not next_selectable')
  })

  it('refuses both selection fields at once', async () => {
    await expect(
      executeContract(
        contract('read', {}, [], { resultable: true, nextSelectable: true }),
        bothSelections,
        {},
        makeContext(),
        stages,
      ),
    ).rejects.toThrow('contract read: result_id and next_selector are exclusive')
  })
})

describe('success projection', () => {
  it('keeps the value, the body and the parts by reference', async () => {
    const value = { ok: true }
    const parts = [{ type: 'text' as const, text: 'tail' }]
    const operation: Operation = async () => ({ value, text: 'body', parts })

    const produced = await executeContract(contract('read'), operation, {}, makeContext(), stages)

    expect(produced.value).toBe(value)
    expect(produced.text).toBe('body')
    expect(produced.parts).toBe(parts)
    expect(Object.hasOwn(produced, 'isError')).toBe(false)
    expect(Object.hasOwn(produced, 'advisories')).toBe(false)
  })
})
