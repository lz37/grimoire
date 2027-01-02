import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { UriSource, newEvaluator } from '@pkl-community/pkl-typescript'
import { build } from 'esbuild'
import Macros from 'unplugin-macros/esbuild'
import { describe, expect, it } from 'vitest'

import { CONTRACTS, withSourceDelete } from '#arcanist/contracts/catalog'
import { normalizeTools } from '#arcanist/contracts/normalize'
import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { validateArguments } from '#arcanist/tools/pipeline'

import { composedRuntime } from '../runtime/target-stages-fixture.js'

import type { ContractSchema, ToolContract } from '#arcanist/contracts/types'
import type { MemoryPort } from '#arcanist/ports/memory'

const REPOSITORY = fileURLToPath(new URL('../../../..', import.meta.url))
const TOOLS_DIRECTORY = path.join(REPOSITORY, 'conformance', 'tools')

function contract(name: string): ToolContract {
  const found = CONTRACTS.find((entry) => entry.name === name)
  if (!found) throw new Error(`missing contract: ${name}`)
  return found
}

function schemaAt(entry: ToolContract, schemaPath: readonly string[]): ContractSchema | undefined {
  let schema: ContractSchema = entry.parameters
  for (const segment of schemaPath) {
    if (segment === '[]') {
      if (schema.type !== 'array') return undefined
      schema = schema.items
      continue
    }
    if (schema.type !== 'object') return undefined
    const next: ContractSchema | undefined = schema.properties[segment]
    if (!next) return undefined
    schema = next
  }
  return schema
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

interface ExpectedMetadata {
  readonly targetKinds: unknown[]
  readonly selectorProfiles: unknown[]
}

function expectRecord(value: unknown, owner: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${owner} is not an object`)
  return value
}

/** Compares the direct Pkl value with the catalog without reusing its normalizer. */
function expectRawSchema(
  raw: Record<string, unknown>,
  schema: ContractSchema,
  schemaPath: readonly string[],
  metadata: ExpectedMetadata,
): void {
  expect(schema.type).toBe(raw.type)
  expect(schema.description).toBe(raw.description ?? undefined)
  switch (schema.type) {
    case 'string':
      expect(schema.enum).toEqual(raw.enum ?? undefined)
      expect(schema).not.toHaveProperty('kinds')
      if (raw.kinds != null) metadata.targetKinds.push({ path: schemaPath, kinds: raw.kinds })
      return
    case 'integer':
      expect(schema.minimum).toBe(raw.minimum ?? undefined)
      expect(schema.maximum).toBe(raw.maximum ?? undefined)
      expect(schema.default).toBe(raw.default ?? undefined)
      return
    case 'boolean':
      return
    case 'object': {
      expect(schema.additionalProperties).toBe(raw.additionalProperties)
      expect(schema.required).toEqual(raw.required)
      const properties = raw.properties == null ? new Map() : raw.properties
      if (!(properties instanceof Map)) throw new Error('raw object properties are not a mapping')
      expect(Object.keys(schema.properties)).toEqual([...properties.keys()])
      for (const [name, child] of properties) {
        expectRawSchema(
          expectRecord(child, `raw property ${String(name)}`),
          schema.properties[String(name)],
          [...schemaPath, String(name)],
          metadata,
        )
      }
      return
    }
    case 'array':
      expect(schema.minItems).toBe(raw.minItems ?? undefined)
      expect(schema).not.toHaveProperty('profile')
      if (raw.profile != null) {
        metadata.selectorProfiles.push({ path: schemaPath, profile: raw.profile })
      }
      expectRawSchema(
        expectRecord(raw.items, 'raw array items'),
        schema.items,
        [...schemaPath, '[]'],
        metadata,
      )
  }
}

async function evaluateRawTools(): Promise<{ file: string; value: Record<string, unknown> }[]> {
  const files = (await readdir(TOOLS_DIRECTORY)).filter((name) => name.endsWith('.pkl')).toSorted()
  const evaluator = await newEvaluator({
    allowedModules: ['pkl:', 'file:'],
    allowedResources: [],
    env: {},
    properties: {},
    rootDir: REPOSITORY,
  })
  try {
    return await Promise.all(
      files.map(async (file) => {
        const value: unknown = await evaluator.evaluateOutputValue(
          UriSource(pathToFileURL(path.join(TOOLS_DIRECTORY, file)).href),
        )
        if (!isRecord(value)) throw new Error(`raw tool ${file} is not an object`)
        return { file, value }
      }),
    )
  } finally {
    evaluator.close()
  }
}

describe('tool contract catalog', () => {
  it('preserves __proto__ as own schema data across macro serialization', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'arcanist-macro-'))
    try {
      await writeFile(
        path.join(directory, 'fixture.macro.ts'),
        `export function value() {
          return Object.fromEntries([[
            '__proto__',
            { properties: Object.fromEntries([['__proto__', { type: 'string' }]]) },
          ]])
        }\n`,
      )
      await writeFile(
        path.join(directory, 'entry.ts'),
        `import { value } from './fixture.macro.ts' with { type: 'macro' }
         export const result = value()\n`,
      )
      const output = await build({
        absWorkingDir: directory,
        entryPoints: ['entry.ts'],
        format: 'esm',
        logLevel: 'silent',
        platform: 'node',
        plugins: [Macros()],
        target: 'es2023',
        write: false,
      })
      if (output.outputFiles.length !== 1) throw new Error('macro regression did not build once')
      const code = output.outputFiles[0].text
      // The module exists only as generated bytes in this module-loading regression.
      const loaded = expectRecord(
        await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`),
        'compiled macro module',
      )
      const root = expectRecord(loaded.result, 'compiled macro result')
      expect(Object.hasOwn(root, '__proto__')).toBe(true)
      expect(Object.getPrototypeOf(root)).toBe(Object.prototype)
      const nested = expectRecord(root['__proto__'], 'nested prototype property')
      const properties = expectRecord(nested.properties, 'nested schema properties')
      expect(Object.hasOwn(properties, '__proto__')).toBe(true)
      expect(Object.getPrototypeOf(properties)).toBe(Object.prototype)
      expect(properties['__proto__']).toEqual({ type: 'string' })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('checks the active execution and result contracts', () => {
    expect(new Set(CONTRACTS.map((entry) => entry.name)).size).toBe(CONTRACTS.length)
    expect(new Set(CONTRACTS.map((entry) => entry.adapter)).size).toBe(CONTRACTS.length)
    expect(CONTRACTS.filter((entry) => entry.resultable).map((entry) => entry.name)).toEqual([
      'code_mode',
      'lsp_request',
      'mcp_tool_call',
      'recall',
      'shell',
      'transfer',
    ])
    expect(CONTRACTS.filter((entry) => entry.interruptible).map((entry) => entry.name)).toEqual([
      'wait',
    ])
    expect(
      CONTRACTS.filter((entry) => entry.execution === 'async').map((entry) => entry.name),
    ).toEqual(['subagent', 'subagent_fork'])
    expect(
      CONTRACTS.filter((entry) => entry.execution === 'by_parameter').map((entry) => [
        entry.name,
        entry.executionParameter,
      ]),
    ).toEqual(['code_mode', 'shell', 'transfer'].map((name) => [name, 'run_in_background']))
    for (const entry of CONTRACTS) {
      if (entry.execution === 'by_parameter') continue
      expect(entry.executionParameter).toBeNull()
    }
  })

  it('rejects split output ownership and filename mismatches during the build', () => {
    const value = {
      name: 'invalid',
      description: 'Invalid contract used to prove build validation',
      adapter: 'invalid.operation',
      execution: 'sync',
      execution_parameter: null,
      interruptible: false,
      parameters: new Map(),
      required: [],
      resultable: false,
      next_selectable: true,
      advisories: [],
    }
    expect(() =>
      normalizeTools([{ source: 'invalid.pkl', value: { ...value, resultable: true } }]),
    ).toThrow('resultable and next_selectable are mutually exclusive')
    expect(() => normalizeTools([{ source: 'other.pkl', value }])).toThrow(
      'tool name "invalid" must match its filename',
    )
  })

  it('keeps advisory keys and declaration order', () => {
    const shell = contract('shell').advisories
    expect(shell).toHaveLength(1)
    expect(Object.keys(shell[0])).toEqual([
      'kind',
      'delivery',
      'occurrence',
      'trigger',
      'condition',
      'carries',
      'wakeIdle',
    ])
    expect(shell[0]).toMatchObject({
      kind: 'job_finished',
      delivery: 'async',
      occurrence: 'conditional',
      carries: 'result_id',
      wakeIdle: true,
    })
    expect(
      contract('subagent').advisories.map(({ kind, carries, wakeIdle }) => [
        kind,
        carries,
        wakeIdle,
      ]),
    ).toEqual([['subagent_finished', 'final_result', true]])
    expect(contract('edit').advisories.map(({ kind }) => kind)).toEqual([
      'lsp-diagnostics',
      'lsp-config',
      'retry',
    ])
    expect(contract('write').advisories.map(({ kind }) => kind)).toEqual([
      'lsp-diagnostics',
      'lsp-config',
    ])
    expect(contract('ws_open').advisories.map(({ kind }) => kind)).toEqual([
      'lsp-config',
      'mcp_startup',
    ])
    expect(contract('wait').advisories).toEqual([])
    expect(contract('delete').advisories).toEqual([])
  })

  it('keeps nested object shapes, closure, and required names', () => {
    const permissions = schemaAt(contract('subagent'), ['permissions'])
    expect(permissions).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: [],
    })
    if (permissions?.type !== 'object') throw new Error('permissions is not an object')

    const allow = permissions.properties.allow
    expect(allow).toMatchObject({ type: 'array' })
    if (allow?.type !== 'array') throw new Error('allow is not an array')
    expect(allow.items).toEqual({ type: 'string' })

    const argumentsSchema = schemaAt(contract('mcp_tool_call'), ['arguments'])
    expect(argumentsSchema).toMatchObject({
      type: 'object',
      additionalProperties: true,
      properties: {},
      required: [],
    })

    const job = schemaAt(contract('wait'), ['jobs', '[]'])
    expect(job).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['id'],
    })
    if (job?.type !== 'object') throw new Error('wait job is not an object')
    expect(Object.keys(job.properties)).toEqual(['target', 'id'])
  })

  it('preserves enums, integer bounds, and array items', () => {
    expect(schemaAt(contract('grep'), ['mode'])).toMatchObject({
      type: 'string',
      enum: ['content', 'count'],
    })
    expect(schemaAt(contract('wait'), ['timeout_ms'])).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 600000,
    })
    expect(schemaAt(contract('reload'), ['timeout_ms'])).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 2_147_478_647,
      default: 60_000,
    })
    expect(schemaAt(contract('lsp_definition'), ['line'])).toEqual({
      type: 'integer',
      description: 'One-based line number',
      minimum: 1,
    })
    expect(schemaAt(contract('glob'), ['selector'])).toMatchObject({
      type: 'array',
      items: { type: 'string' },
      // The glob document is one logical surface, so it takes the shared
      // generated selector: logical ranges, folded ranges, or `raw`.
      description:
        'Logical ranges ("100-200", "-100", "100+20"), folded ranges ("folded:1-2000"), or "raw" to drop line numbers; omit for folded:1-2000. Do not mix logical and folded coordinates; raw is incompatible with folded.',
    })
  })

  it('applies millisecond deadlines only to omitted arguments and rejects the legacy surface', () => {
    const endpoints = {
      from: { target: 'ws:left', path: 'src' },
      to: { target: 'ws:right', path: 'out' },
    }
    for (const [name, args, min, max, fallback] of [
      ['shell', { command: 'pwd' }, 1, 2_147_478_647, 120_000],
      ['lsp_ls', { target: 'ws:left' }, 5000, 300_000, 30_000],
      ['code_mode', { code: 'return 2' }, 1, 2_147_478_647, undefined],
      ['transfer', endpoints, 1, 86_400_000, 600_000],
      ['wait', {}, 1, 600_000, undefined],
    ] as const) {
      const schema = contract(name).parameters
      expect(validateArguments(schema, args).timeout_ms).toBe(fallback)
      for (const timeout_ms of [min, max])
        expect(validateArguments(schema, { ...args, timeout_ms }).timeout_ms).toBe(timeout_ms)
      for (const timeout_ms of [null, 0, -1, min - 1, min + 0.5, max + 1])
        expect(() => validateArguments(schema, { ...args, timeout_ms })).toThrow()
      expect(() => validateArguments(schema, { ...args, timeout: max })).toThrow()
    }
    expect(() =>
      validateArguments(contract('grep').parameters, {
        pattern: 'search',
        path: 'src',
        include: ['*.ts'],
      }),
    ).toThrow()
  })

  it('encodes each timeout default once in its normalized schema', () => {
    const expected: Record<string, number> = {
      lsp_capabilities: 30_000,
      lsp_code_actions: 30_000,
      lsp_definition: 30_000,
      lsp_diagnostics: 60_000,
      lsp_hover: 30_000,
      lsp_implementation: 30_000,
      lsp_ls: 30_000,
      lsp_references: 30_000,
      lsp_rename: 30_000,
      lsp_rename_file: 30_000,
      lsp_request: 30_000,
      lsp_stat: 30_000,
      lsp_symbols: 30_000,
      lsp_type_definition: 30_000,
      reload: 60_000,
      mcp_tool_call: 120_000,
      shell: 120_000,
      transfer: 600_000,
      ws_close: 10_000,
    }
    const actual: Record<string, number> = {}
    for (const entry of CONTRACTS) {
      const timeout = entry.parameters.properties.timeout_ms
      if (timeout?.type !== 'integer' || timeout.default === undefined) continue
      actual[entry.name] = timeout.default
      expect(entry.parameters.required).not.toContain('timeout_ms')
    }
    expect(actual).toEqual(expected)
    for (const name of ['reload', 'mcp_tool_call', 'shell', 'ws_close']) {
      const timeout = schemaAt(contract(name), ['timeout_ms'])
      expect(timeout).toMatchObject({ minimum: 1, maximum: 2_147_478_647 })
    }
    expect(contract('wait').parameters.properties.timeout_ms).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 600_000,
    })
    expect(contract('wait').parameters.properties.timeout_ms).not.toHaveProperty('default')
    expect(contract('code_mode').parameters.properties.timeout_ms).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 2_147_478_647,
    })
    expect(contract('code_mode').parameters.properties.timeout_ms).not.toHaveProperty('default')
  })

  it('extracts target kinds and selector profiles without schema leakage', () => {
    expect(contract('glob').targetKinds).toEqual([
      { path: ['target'], kinds: ['node', 'workspace'] },
    ])
    expect(contract('glob').selectorProfiles).toEqual([{ path: ['selector'], profile: 'logical' }])
    expect(contract('subagent').targetKinds).toEqual([
      { path: ['default_target'], kinds: ['global', 'node', 'workspace'] },
      { path: ['permissions', 'allow', '[]'], kinds: ['global', 'node', 'workspace'] },
      { path: ['permissions', 'deny', '[]'], kinds: ['global', 'node', 'workspace'] },
    ])
    expect(contract('wait').targetKinds).toEqual([
      { path: ['jobs', '[]', 'target'], kinds: ['node', 'workspace'] },
    ])
    expect(contract('recall').targetKinds).toEqual([
      { path: ['targets', '[]'], kinds: ['global', 'node', 'workspace'] },
    ])

    for (const entry of CONTRACTS) {
      for (const { path: schemaPath, kinds } of entry.targetKinds) {
        const schema = schemaAt(entry, schemaPath)
        expect(schema?.type).toBe('string')
        expect(kinds.length).toBeGreaterThan(0)
        expect(JSON.stringify(schema)).not.toContain('"kinds"')
      }
      for (const { path: schemaPath } of entry.selectorProfiles) {
        expect(schemaAt(entry, schemaPath)?.type).toBe('array')
        expect(JSON.stringify(entry.parameters)).not.toContain('"profile"')
      }
    }
    expect(JSON.stringify(CONTRACTS.map((entry) => entry.parameters))).not.toContain('"kinds"')
  })

  it('matches every direct-evaluation field, nested schema, and description', async () => {
    const raw = await evaluateRawTools()
    expect(raw.map(({ file }) => file.replace(/\.pkl$/, ''))).toEqual(
      CONTRACTS.map((entry) => entry.name),
    )

    for (const [index, entry] of CONTRACTS.entries()) {
      const value = raw[index].value
      expect(entry.description).toBe(value.description)
      expect(entry.adapter).toBe(value.adapter)
      expect(entry.execution).toBe(value.execution)
      expect(entry.executionParameter).toBe(value.execution_parameter ?? null)
      expect(entry.interruptible).toBe(value.interruptible)
      expect(entry.resultable).toBe(value.resultable)
      expect(entry.nextSelectable).toBe(value.next_selectable)
      expect(entry.parameters.required).toEqual(value.required)

      if (!(value.parameters instanceof Map)) throw new Error(`${entry.name} has no parameters`)
      expect(Object.keys(entry.parameters.properties)).toEqual([...value.parameters.keys()])
      const metadata: ExpectedMetadata = { targetKinds: [], selectorProfiles: [] }
      for (const [name, parameter] of value.parameters) {
        expectRawSchema(
          expectRecord(parameter, `${entry.name}.${String(name)}`),
          entry.parameters.properties[String(name)],
          [String(name)],
          metadata,
        )
      }
      expect(entry.targetKinds).toEqual(metadata.targetKinds)
      expect(entry.selectorProfiles).toEqual(metadata.selectorProfiles)
      if (value.source_delete != null) {
        const active = withSourceDelete(entry)
        const extension = expectRecord(value.source_delete, `${entry.name} source delete`)
        expect(active.description).toBe(extension.description)
        if (!(extension.parameters instanceof Map)) throw new Error('missing extension parameters')
        if (!Array.isArray(extension.required)) throw new Error('missing extension requirements')
        const required: readonly unknown[] = extension.required
        expect(active.parameters.required).toEqual([...entry.parameters.required, ...required])
        expect(Object.keys(active.parameters.properties)).toEqual([
          ...Object.keys(entry.parameters.properties),
          ...extension.parameters.keys(),
        ])
        for (const [name, parameter] of extension.parameters) {
          expectRawSchema(
            expectRecord(parameter, `${entry.name}.source_delete.${String(name)}`),
            active.parameters.properties[String(name)],
            [String(name)],
            metadata,
          )
        }
        expect(active.targetKinds).toEqual(metadata.targetKinds)
        expect(active.selectorProfiles).toEqual(metadata.selectorProfiles)
      }

      if (!Array.isArray(value.advisories)) throw new Error(`${entry.name} has no advisories`)
      expect(entry.advisories).toEqual(
        value.advisories.map((item) => {
          const advisory = expectRecord(item, `${entry.name} advisory`)
          return {
            kind: advisory.kind,
            delivery: advisory.delivery,
            occurrence: advisory.occurrence,
            trigger: advisory.trigger,
            condition: advisory.condition,
            carries: advisory.carries,
            wakeIdle: advisory.wake_idle,
          }
        }),
      )
    }
  })

  it('validates off, record-only and source-capable runtimes independently', () => {
    const access = new MemoryAgentAccessStore()
    const recordOnly: MemoryPort = {
      canWrite: () => true,
      available: () => true,
      async execute() {
        throw new Error('schema inspection must not invoke the memory port')
      },
    }
    const local = composedRuntime(access, { memory: recordOnly }).arcanist
    const external = composedRuntime(access, {
      memory: { ...recordOnly, capabilities: { sourceDelete: true } },
    }).arcanist
    const off = composedRuntime(access).arcanist
    const offNames = off.toolSpecs.map(({ name }) => name)
    for (const name of ['retain', 'recall', 'memory_edit', 'forget', 'memory_delete']) {
      expect(offNames).not.toContain(name)
    }
    const localDelete = local.toolSpecs.find(({ name }) => name === 'memory_delete')?.contract
    const externalDelete = external.toolSpecs.find(({ name }) => name === 'memory_delete')?.contract
    if (!localDelete || !externalDelete) throw new Error('memory deletion missing from catalog')

    const args = { targets: ['global', 'ws:repo'], id: 'reference', revision: 'rev' }
    expect(validateArguments(localDelete.parameters, args)).toEqual(args)
    expect(() => validateArguments(localDelete.parameters, { ...args, scope: 'record' })).toThrow(
      /scope/u,
    )
    expect(() => validateArguments(externalDelete.parameters, args)).toThrow(/scope/u)
    for (const scope of ['record', 'source']) {
      expect(validateArguments(externalDelete.parameters, { ...args, scope })).toEqual({
        ...args,
        scope,
      })
    }
    expect(() => validateArguments(externalDelete.parameters, { ...args, scope: 'all' })).toThrow(
      /scope/u,
    )
    expect(localDelete.parameters.properties).not.toHaveProperty('scope')
    expect(externalDelete.parameters.required).toContain('scope')
    expect(localDelete.description).not.toContain('input source')
    expect(externalDelete.description).toContain('input source')

    const recall = local.toolSpecs.find(({ name }) => name === 'recall')?.contract
    if (!recall) throw new Error('recall missing from catalog')
    expect(validateArguments(recall.parameters, { receipt: 'save' })).toEqual({ receipt: 'save' })
    expect(
      validateArguments(recall.parameters, { targets: args.targets, match: 'all' }).match,
    ).toBe('all')
    for (const invalid of [
      { target: 'global' },
      { targets: [] },
      { targets: [17] },
      { match: 'some' },
    ]) {
      expect(() => validateArguments(recall.parameters, invalid)).toThrow()
    }
    const enabledRead = local.toolSpecs.find(({ name }) => name === 'read')
    const disabledRead = off.toolSpecs.find(({ name }) => name === 'read')
    expect(enabledRead?.parameters).toBeDefined()
    expect(disabledRead?.parameters).toEqual(enabledRead?.parameters)
  })

  it('matches the built catalog and ships no Pkl runtime', async () => {
    // The built catalog cannot be a static import: this test asserts the
    // artifact boundary, so it must resolve lib/ only after pretest built it.
    const built = await import('../../lib/contracts/catalog.js')
    expect(built.CONTRACTS).toEqual(CONTRACTS)
    const deletion = contract('memory_delete')
    expect(built.withSourceDelete(deletion)).toEqual(withSourceDelete(deletion))

    const artifact = await readFile(
      new URL('../../lib/contracts/catalog.js', import.meta.url),
      'utf8',
    )
    expect(artifact).not.toContain('.pkl')
    expect(artifact).not.toContain('pkl.macro')
    expect(artifact).not.toMatch(/^import /m)
  })
})
