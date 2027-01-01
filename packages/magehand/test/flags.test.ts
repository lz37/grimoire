import { describe, expect, it } from 'vitest'

import { MageHand } from '#magehand/index'

import type {
  CommandEntry,
  CommandInvoke,
  CommandInvokeResult,
  CommandResult,
} from '#magehand/index'

const lspSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    target: { type: 'string', description: 'Workspace target' },
    path: { type: 'string', description: 'File path' },
    line: { type: 'integer', minimum: 1, maximum: 10 },
    column: { type: 'integer', minimum: 1 },
    symbol: { type: 'string' },
    apply: { type: 'boolean' },
    include_declaration: { type: 'boolean' },
    selector: { type: 'array', items: { type: 'string' } },
    tags: { type: 'array', items: { type: 'string' } },
    config: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: { type: 'string', enum: ['fast', 'slow'] },
        count: { type: 'integer', minimum: 0 },
      },
      required: ['mode'],
    },
    data: { type: 'object', additionalProperties: true, properties: {}, required: [] },
  },
  required: ['path'],
}

const mcpSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    query: { type: 'string' },
    rows: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { id: { type: 'integer' } },
        required: ['id'],
      },
    },
    tags: { type: 'array', items: { type: 'string' }, minItems: 1 },
    ratio: { type: 'number', minimum: 0, maximum: 10 },
  },
  required: ['query'],
}

const lspEntry: CommandEntry = {
  target: 'ws:proj',
  name: 'lsp_hover',
  description: 'Hover documentation',
  schema: lspSchema,
}

const mcpEntry: CommandEntry = {
  target: 'global',
  server: 'github',
  name: 'search_code',
  description: 'Search code',
  schema: mcpSchema,
}

const flagCatalog = new MageHand([lspEntry, mcpEntry])

interface Call {
  readonly entry: CommandEntry
  readonly input: Record<string, unknown>
}

async function run(
  command: string,
  args: readonly string[],
  response: Partial<CommandInvokeResult> = {},
): Promise<{ readonly calls: Call[]; readonly result: CommandResult }> {
  const calls: Call[] = []
  const invoke: CommandInvoke = async (entry, input) => {
    calls.push({ entry, input })
    return {
      value: { ok: true, input },
      text: 'ok',
      ...response,
    }
  }
  const result = await flagCatalog.execute(command, args, invoke)
  return { calls, result }
}

describe('MageHand named arguments', () => {
  it('parses flags by schema type, including booleans, arrays and nested fields', async () => {
    const { calls, result } = await run('lsp_hover', [
      '--path',
      'src/a.ts',
      '--line',
      '3',
      '--column',
      '2',
      '--apply',
      '--no-include_declaration',
      '--selector',
      '1-2',
      '--selector',
      '3-4',
      '--symbol',
      'foo',
      '--config.mode',
      'fast',
      '--config.count',
      '2',
    ])
    expect(result.exit_code).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0].input).toEqual({
      path: 'src/a.ts',
      line: 3,
      column: 2,
      apply: true,
      include_declaration: false,
      selector: ['1-2', '3-4'],
      symbol: 'foo',
      config: { mode: 'fast', count: 2 },
    })
  })

  it('parses number flags from raw MCP schemas', async () => {
    const { calls, result } = await run('mcp__global__github_search_code', [
      '--query',
      'q',
      '--ratio',
      '1.5',
      '--tags',
      'a',
    ])
    expect(result.exit_code).toBe(0)
    expect(calls[0].input).toEqual({ query: 'q', ratio: 1.5, tags: ['a'] })
  })

  it('accepts --flag=value, boolean value forms and JSON object values', async () => {
    const { calls, result } = await run('lsp_hover', [
      '--path=42',
      '--line=5',
      '--apply=false',
      '--include_declaration',
      'true',
      '--config',
      '{"mode":"slow"}',
      '--data',
      '{"a":[1,2]}',
    ])
    expect(result.exit_code).toBe(0)
    expect(calls[0].input).toEqual({
      path: '42',
      line: 5,
      apply: false,
      include_declaration: true,
      config: { mode: 'slow' },
      data: { a: [1, 2] },
    })
  })

  it('keeps numeric and boolean-looking string values as strings', async () => {
    const { calls } = await run('lsp_hover', ['--path', 'true', '--symbol', '123', '--line', '2'])
    expect(calls[0].input).toEqual({ path: 'true', symbol: '123', line: 2 })
  })

  it('accepts JSON arrays, repeated flags and a single array item', async () => {
    const first = await run('lsp_hover', [
      '--path',
      'a.ts',
      '--selector',
      '["1-2","3-4"]',
      '--tags',
      'x',
    ])
    expect(first.calls[0].input).toEqual({
      path: 'a.ts',
      selector: ['1-2', '3-4'],
      tags: ['x'],
    })

    const second = await run('lsp_hover', [
      '--path',
      'a.ts',
      '--selector',
      '1-2',
      '--selector',
      '["3-4","5-6"]',
    ])
    expect(second.calls[0].input.selector).toEqual(['1-2', '3-4', '5-6'])

    const emptyTags = await run('lsp_hover', ['--path', 'a.ts', '--tags', '[]'])
    expect(emptyTags.calls[0].input.tags).toEqual([])
  })

  it('parses arrays of objects both as one JSON item and as a JSON array', async () => {
    const one = await run('mcp__global__github_search_code', ['--query', 'q', '--rows', '{"id":1}'])
    expect(one.calls[0].input).toEqual({ query: 'q', rows: [{ id: 1 }] })

    const many = await run('mcp__global__github_search_code', [
      '--query',
      'q',
      '--rows',
      '[{"id":1},{"id":2}]',
    ])
    expect(many.calls[0].input).toEqual({ query: 'q', rows: [{ id: 1 }, { id: 2 }] })
  })

  it('merges dotted fields into a JSON object value and allows last-value overwrite', async () => {
    const merged = await run('lsp_hover', [
      '--path',
      'a.ts',
      '--config',
      '{"mode":"slow","count":1}',
      '--config.mode',
      'fast',
    ])
    expect(merged.calls[0].input.config).toEqual({ mode: 'fast', count: 1 })

    const overwritten = await run('lsp_hover', ['--path', 'first.ts', '--path', 'second.ts'])
    expect(overwritten.calls[0].input.path).toBe('second.ts')
  })

  it('keeps @file and - values literal when they are flag values', async () => {
    const atFile = await run('lsp_hover', ['--path', '@file'])
    expect(atFile.calls[0].input.path).toBe('@file')
    const dash = await run('lsp_hover', ['--path', '-'])
    expect(dash.calls[0].input.path).toBe('-')
  })
})

describe('MageHand -j input', () => {
  it('accepts one raw JSON object, including whitespace from host translation', async () => {
    const { calls, result } = await run('lsp_hover', [
      '-j',
      '{\n  "path": "src/a.ts",\n  "line": 2,\n  "apply": true\n}',
    ])
    expect(result.exit_code).toBe(0)
    expect(calls[0].input).toEqual({ path: 'src/a.ts', line: 2, apply: true })
  })

  it('works after targetcall mcp / targetcall lsp positional tokens and with --json', async () => {
    const lsp = await run('targetcall', [
      'lsp',
      'hover',
      '-j',
      '{"path":"a.ts","line":2}',
      '--json',
    ])
    expect(lsp.result.exit_code).toBe(0)
    expect(lsp.calls[0].input).toEqual({ path: 'a.ts', line: 2 })
    expect(JSON.parse(lsp.result.stdout)).toEqual({
      ok: true,
      input: { path: 'a.ts', line: 2 },
    })

    const mcp = await run('targetcall', [
      'mcp',
      'global',
      'github',
      'search_code',
      '-j',
      '{"query":"q","rows":[{"id":7}]}',
    ])
    expect(mcp.result.exit_code).toBe(0)
    expect(mcp.calls[0].input).toEqual({ query: 'q', rows: [{ id: 7 }] })
  })

  for (const args of [
    ['-j'],
    ['-j', 'not json'],
    ['-j', '[]'],
    ['-j', 'null'],
    ['-j', '"text"'],
    ['-j', '{"path":"a.ts"}', '-j', '{"path":"b.ts"}'],
  ]) {
    it(`rejects malformed, non-object, missing or repeated -j values: ${args.join(' ')}`, async () => {
      const { calls, result } = await run('lsp_hover', args)
      expect(result.exit_code).toBe(2)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain('-j')
      expect(calls).toHaveLength(0)
    })
  }

  it('rejects mixing -j with named arguments in either order', async () => {
    const first = await run('lsp_hover', ['--path', 'a.ts', '-j', '{"path":"b.ts"}'])
    expect(first.result.exit_code).toBe(2)
    expect(first.result.stderr).toContain('-j cannot be combined with named arguments')
    expect(first.calls).toHaveLength(0)

    const second = await run('lsp_hover', ['-j', '{"path":"b.ts"}', '--path', 'a.ts'])
    expect(second.result.exit_code).toBe(2)
    expect(second.result.stderr).toContain('-j cannot be combined with named arguments')
    expect(second.calls).toHaveLength(0)
  })

  it('validates the complete object against the effective schema', async () => {
    const missing = await run('lsp_hover', ['-j', '{"line":2}'])
    expect(missing.result.exit_code).toBe(2)
    expect(missing.result.stderr).toContain("argument 'path' is required")

    const unknown = await run('lsp_hover', ['-j', '{"path":"a.ts","bogus":1}'])
    expect(unknown.result.exit_code).toBe(2)
    expect(unknown.result.stderr).toContain("argument 'bogus' is not allowed")

    const nestedUnknown = await run('lsp_hover', [
      '-j',
      '{"path":"a.ts","config":{"mode":"fast","x":1}}',
    ])
    expect(nestedUnknown.result.exit_code).toBe(2)
    expect(nestedUnknown.result.stderr).toContain("argument 'config.x' is not allowed")
  })
})

describe('MageHand validation and errors', () => {
  it('rejects missing required flags and reports them on stderr', async () => {
    const { calls, result } = await run('lsp_hover', ['--line', '2'])
    expect(result.exit_code).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain("argument 'path' is required")
    expect(calls).toHaveLength(0)
  })

  for (const value of ['abc', '1.5', '1e2', '0x10', '9007199254740993']) {
    it(`rejects invalid integer input: ${value}`, async () => {
      const { result } = await run('lsp_hover', ['--path', 'a.ts', '--line', value])
      expect(result.exit_code).toBe(2)
      expect(result.stderr).toContain('--line expects integer')
    })
  }

  it('rejects integers outside the declared bounds', async () => {
    const low = await run('lsp_hover', ['--path', 'a.ts', '--line', '0'])
    expect(low.result.exit_code).toBe(2)
    expect(low.result.stderr).toContain("argument 'line' must be at least 1")

    const high = await run('lsp_hover', ['--path', 'a.ts', '--line', '11'])
    expect(high.result.exit_code).toBe(2)
    expect(high.result.stderr).toContain("argument 'line' must be at most 10")
  })

  for (const value of ['NaN', 'Infinity', '1e999']) {
    it(`rejects non-finite numeric input: ${value}`, async () => {
      const { result } = await run('mcp__global__github_search_code', [
        '--query',
        'q',
        '--ratio',
        value,
      ])
      expect(result.exit_code).toBe(2)
      expect(result.stderr).toContain('--ratio expects number')
    })
  }

  it('validates enums, nested requirements, array limits and object shape', async () => {
    const badEnum = await run('lsp_hover', ['--path', 'a.ts', '--config.mode', 'medium'])
    expect(badEnum.result.exit_code).toBe(2)
    expect(badEnum.result.stderr).toContain('--config.mode must be one of')
    expect(badEnum.result.stderr).toContain('fast')

    const missingNested = await run('lsp_hover', ['--path', 'a.ts', '--config.count', '2'])
    expect(missingNested.result.exit_code).toBe(2)
    expect(missingNested.result.stderr).toContain("argument 'config.mode' is required")

    const emptyTags = await run('mcp__global__github_search_code', ['--query', 'q', '--tags', '[]'])
    expect(emptyTags.result.exit_code).toBe(2)
    expect(emptyTags.result.stderr).toContain("argument 'tags' must have at least 1 items")

    const badObject = await run('lsp_hover', ['--path', 'a.ts', '--config', 'plain'])
    expect(badObject.result.exit_code).toBe(2)
    expect(badObject.result.stderr).toContain('--config expects object')

    const badItem = await run('mcp__global__github_search_code', [
      '--query',
      'q',
      '--rows',
      '{"id":"x"}',
    ])
    expect(badItem.result.exit_code).toBe(2)
    expect(badItem.result.stderr).toContain("argument 'rows[0].id' must be of type integer")
  })

  it('rejects unknown flags, options, positional arguments and missing values', async () => {
    const unknown = await run('lsp_hover', ['--path', 'a.ts', '--bogus', '1'])
    expect(unknown.result.exit_code).toBe(2)
    expect(unknown.result.stderr).toContain(
      "unknown argument '--bogus'; allowed arguments: --path, --line, --column, --symbol, --apply, --include_declaration, --selector, --tags, --config, --data",
    )

    const lateHelp = await run('lsp_hover', ['--bogus', '--help'])
    expect(lateHelp.result).toEqual(unknown.result)

    const nestedUnknown = await run('lsp_hover', ['--path', 'a.ts', '--config.bogus', '1'])
    expect(nestedUnknown.result.exit_code).toBe(2)
    expect(nestedUnknown.result.stderr).toContain("unknown argument '--config.bogus'")

    const option = await run('lsp_hover', ['-x'])
    expect(option.result.exit_code).toBe(2)
    expect(option.result.stderr).toContain("unknown option '-x'")

    const positional = await run('lsp_hover', ['--path', 'a.ts', 'extra'])
    expect(positional.result.exit_code).toBe(2)
    expect(positional.result.stderr).toContain("unexpected argument 'extra'")

    const separator = await run('lsp_hover', ['--'])
    expect(separator.result.exit_code).toBe(2)
    expect(separator.result.stderr).toContain('unexpected positional argument')

    const missingValue = await run('lsp_hover', ['--path'])
    expect(missingValue.result.exit_code).toBe(2)
    expect(missingValue.result.stderr).toContain('--path expects a value')

    const badBool = await run('lsp_hover', ['--path', 'a.ts', '--apply=maybe'])
    expect(badBool.result.exit_code).toBe(2)
    expect(badBool.result.stderr).toContain('--apply expects boolean')

    const badNegated = await run('lsp_hover', ['--path', 'a.ts', '--no-apply=true'])
    expect(badNegated.result.exit_code).toBe(2)
    expect(badNegated.result.stderr).toContain('--no-apply does not take a value')

    const nonBooleanNegated = await run('lsp_hover', ['--no-path'])
    expect(nonBooleanNegated.result.exit_code).toBe(2)
    expect(nonBooleanNegated.result.stderr).toContain("unknown argument '--no-path'")

    const strayBoolValue = await run('lsp_hover', ['--path', 'a.ts', '--apply', 'maybe'])
    expect(strayBoolValue.result.exit_code).toBe(2)
    expect(strayBoolValue.result.stderr).toContain("unexpected argument 'maybe'")
  })

  for (const args of [
    ['--path', 'a.ts', '--target', 'global'],
    ['--path', 'a.ts', '--target=node:dev'],
    ['--path', 'a.ts', '--no-target'],
    ['-j', '{"path":"a.ts","target":"global"}'],
  ]) {
    it(`rejects attempts to override the LSP target: ${args.join(' ')}`, async () => {
      const { calls, result } = await run('lsp_hover', args)
      expect(result.exit_code).toBe(2)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain("argument 'target' is fixed by the command route")
      expect(calls).toHaveLength(0)
    })
  }

  it('keeps --json stdout pure on validation and invoke failures', async () => {
    const invalid = await run('lsp_hover', ['--json', '--line', '2'])
    expect(invalid.result.exit_code).toBe(2)
    expect(invalid.result.stdout).toBe('')
    expect(invalid.result.stderr).toContain("argument 'path' is required")

    const emptyText = await run('lsp_hover', ['--path', 'a.ts'], { text: '' })
    expect(emptyText.result).toEqual({ stdout: '', stderr: '', exit_code: 0 })

    const invokeFailure = await flagCatalog.execute(
      'lsp_hover',
      ['--json', '--path', 'a.ts'],
      async () => {
        throw new Error('boom')
      },
    )
    expect(invokeFailure).toEqual({
      stdout: '',
      stderr: 'lsp_hover: boom\n',
      exit_code: 1,
    })
  })

  it('returns help before validation and supports --json help', async () => {
    const help = await run('lsp_hover', ['--help'])
    expect(help.result.exit_code).toBe(0)
    expect(help.result.stderr).toBe('')
    expect(help.result.stdout).toContain('Usage:')
    expect(help.result.stdout).toContain('--path <string>  (required)')
    expect(help.result.stdout).toContain('Boolean flags accept --flag, --no-flag')
    expect(help.result.stdout).toContain('Array flags may repeat')
    expect(help.result.stdout).toContain('Object values are JSON')
    expect(help.result.stdout).toContain('--config <object>')
    expect(help.calls).toHaveLength(0)

    const helpJson = await run('lsp_hover', ['--help', '--json'])
    expect(helpJson.result.exit_code).toBe(0)
    const document: unknown = JSON.parse(helpJson.result.stdout)
    expect(document).toMatchObject({
      name: 'lsp_hover',
      kind: 'lsp',
      target: 'ws:proj',
      arguments: { path: { flag: '--path', type: 'string', required: true } },
    })
    if (
      typeof document !== 'object' ||
      document === null ||
      !('arguments' in document) ||
      typeof document.arguments !== 'object' ||
      document.arguments === null
    ) {
      throw new Error('expected a help document with an arguments object')
    }
    expect(Object.keys(document.arguments)).toEqual(
      Object.keys(lspSchema.properties).filter((key) => key !== 'target'),
    )
  })

  it('does not pollute Object.prototype through JSON input', async () => {
    const openEntry: CommandEntry = {
      target: 'global',
      server: 'open',
      name: 'echo',
      description: 'Open schema',
      schema: { type: 'object', additionalProperties: true, properties: {} },
    }
    const openCatalog = new MageHand([openEntry])
    let captured: Record<string, unknown> | undefined
    const result = await openCatalog.execute(
      'mcp__open_echo',
      ['-j', '{"__proto__":{"polluted":true},"query":"x"}'],
      async (_entry, input) => {
        captured = input
        return { value: input, text: 'ok' }
      },
    )
    expect(result.exit_code).toBe(0)
    expect(captured).toBeDefined()
    expect(Object.hasOwn(captured!, '__proto__')).toBe(true)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})

describe('MageHand builtin route parsing', () => {
  const builtin: CommandEntry = {
    family: 'memory',
    target: 'ws:proj',
    name: 'recall',
    description: 'Recall',
    schema: mcpSchema,
  }
  const builtinCatalog = new MageHand([builtin])

  it('parses business flags and -j after the reserved layer selector', async () => {
    const calls: Call[] = []
    const invoke: CommandInvoke = async (entry, input) => {
      calls.push({ entry, input })
      return { value: { ok: true, input }, text: 'ok' }
    }
    const result = await builtinCatalog.execute(
      '__targetcall',
      ['memory', 'recall', '--layer', 'ws:proj', '--query', 'q', '--tags', 'a'],
      invoke,
    )
    expect(result.exit_code).toBe(0)
    expect(calls[0].entry).toBe(builtin)
    expect(calls[0].input).toEqual({ query: 'q', tags: ['a'] })

    const json = await builtinCatalog.execute(
      'tgtcl',
      ['--json', 'memory', 'recall', '--layer=ws:proj', '-j', '{"query":"q"}'],
      invoke,
    )
    expect(json.exit_code).toBe(0)
    expect(JSON.parse(json.stdout)).toEqual({ ok: true, input: { query: 'q' } })
    expect(calls).toHaveLength(2)
  })

  it('rejects a layer selector placed after business arguments', async () => {
    const calls: Call[] = []
    const result = await builtinCatalog.execute(
      'targetcall',
      ['memory', 'recall', '--query', 'q', '--layer', 'ws:proj'],
      async (entry, input) => {
        calls.push({ entry, input })
        return { value: input, text: 'ok' }
      },
    )
    expect(result.exit_code).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain("argument 'layer' is reserved by the command route")
    expect(calls).toHaveLength(0)
  })
})

describe('MageHand reload route parsing', () => {
  const reloadSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      component: { type: 'string', enum: ['all', 'mcp', 'lsp', 'shell'] },
      server: { type: 'string' },
      reason: { type: 'string' },
      timeout_ms: { type: 'integer', minimum: 1, maximum: 2147478647, default: 60000 },
    },
    required: [],
  }
  const ws: CommandEntry = {
    family: 'reload',
    target: 'ws:proj',
    name: 'reload',
    description: 'Restart target services.',
    schema: reloadSchema,
  }
  const node: CommandEntry = {
    ...ws,
    target: 'node:dev',
  }
  const catalog = new MageHand([ws, node])

  it('parses named flags and -j on the selected layer only', async () => {
    const calls: Call[] = []
    const invoke: CommandInvoke = async (entry, input) => {
      calls.push({ entry, input })
      return { value: { status: 'completed', target: entry.target, outcomes: [] }, text: 'ok' }
    }
    const result = await catalog.execute(
      'targetcall',
      [
        'reload',
        'ws',
        '--component',
        'lsp',
        '--server',
        'ts',
        '--reason',
        'update toolchain',
        '--timeout_ms',
        '5000',
      ],
      invoke,
    )
    expect(result.exit_code).toBe(0)
    expect(calls).toEqual([
      {
        entry: ws,
        input: {
          component: 'lsp',
          server: 'ts',
          reason: 'update toolchain',
          timeout_ms: 5000,
        },
      },
    ])

    const json = await catalog.execute(
      'targetcall',
      ['reload', 'node', '-j', '{"component":"mcp","server":"ops"}', '--json'],
      invoke,
    )
    expect(json.exit_code).toBe(0)
    expect(calls.at(-1)?.entry).toBe(node)
    expect(JSON.parse(json.stdout)).toMatchObject({
      status: 'completed',
      target: 'node:dev',
      outcomes: [],
    })
  })

  for (const [args, message] of [
    [['reload'], 'reload expects <layer>'],
    [['reload', '--component', 'mcp'], "reload expects <layer> before options; got '--component'"],
    [['reload', 'ws', 'extra'], "unexpected argument 'extra'"],
    [['reload', 'ws', '--layer', 'node:dev'], "argument 'layer' is reserved by the command route"],
    [['reload', 'ws', '--target', 'node:dev'], "argument 'target' is fixed by the command route"],
    [
      ['reload', 'ws', '-j', '{"target":"node:dev"}'],
      "argument 'target' is fixed by the command route",
    ],
    [['reload', 'ws', '--component', 'env'], '--component must be one of'],
    [['reload', 'ws', '--timeout_ms', '0'], "argument 'timeout_ms' must be at least 1"],
    [['reload', 'ws', '--server'], '--server expects a value'],
  ] as const) {
    it(`rejects invalid reload arguments: ${args.join(' ')}`, async () => {
      const calls: Call[] = []
      const result = await catalog.execute('targetcall', args, async (entry, input) => {
        calls.push({ entry, input })
        return { value: input, text: 'ok' }
      })
      expect(result.exit_code).toBe(2)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain(message)
      expect(calls).toHaveLength(0)
    })
  }

  it('rejects reload when the selected layer has no entry', async () => {
    const invalid = await catalog.execute(
      'targetcall',
      ['reload', 'global', '--component', 'mcp'],
      async () => ({ value: {}, text: 'ok' }),
    )
    expect(invalid.exit_code).toBe(2)
    expect(invalid.stderr).toContain("no reload is available at layer 'global'")
  })
})
