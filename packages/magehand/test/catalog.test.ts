import { describe, expect, it } from 'vitest'

import { CommandUsageError, MageHand, classify } from '#magehand/index'

import type {
  CommandEntry,
  CommandInvoke,
  CommandInvokeResult,
  SchemaResolver,
} from '#magehand/index'

function schema(
  properties: Record<string, unknown> = {},
  required: readonly string[] = [],
): Record<string, unknown> {
  return { type: 'object', additionalProperties: false, properties, required }
}

const mcpSchema = schema(
  {
    query: { type: 'string', description: 'Search query' },
    per_page: {
      type: 'integer',
      description: 'Page size',
      minimum: 1,
      maximum: 100,
      default: 30,
    },
  },
  ['query'],
)

const lspSchema = schema(
  {
    target: { type: 'string', description: 'Workspace target: ws:<workspace>' },
    path: { type: 'string', description: 'File path' },
    line: { type: 'integer', description: 'One-based line number', minimum: 1 },
    column: { type: 'integer', description: 'One-based column', minimum: 1 },
    selector: { type: 'array', items: { type: 'string' }, description: 'Line ranges' },
    timeout: { type: 'integer', minimum: 5, maximum: 300, default: 30 },
    apply: { type: 'boolean', description: 'Apply the edit' },
  },
  ['path'],
)

const globalGithub: CommandEntry = {
  target: 'global',
  server: 'github',
  name: 'search_code',
  description: 'Search global GitHub code',
  schema: mcpSchema,
}
const nodeGithub: CommandEntry = {
  target: 'node:dev',
  server: 'github',
  name: 'search_code',
  description: 'Search node GitHub code',
  schema: mcpSchema,
}
const wsGithub: CommandEntry = {
  target: 'ws:repo',
  server: 'github',
  name: 'search_code',
  description: 'Search workspace GitHub code',
  schema: mcpSchema,
}
const lspHover: CommandEntry = {
  target: 'ws:repo',
  name: 'lsp_hover',
  description: 'Hover documentation for a symbol',
  schema: lspSchema,
}

interface Call {
  readonly entry: CommandEntry
  readonly input: Record<string, unknown>
}

function recorder(response: Partial<CommandInvokeResult> = {}): {
  readonly calls: Call[]
  readonly invoke: CommandInvoke
} {
  const calls: Call[] = []
  const invoke: CommandInvoke = async (entry, input) => {
    calls.push({ entry, input })
    return {
      value: { ok: true, tool: entry.name, input },
      text: `result:${entry.name}`,
      ...response,
    }
  }
  return { calls, invoke }
}

function readListings(stdout: string): readonly { readonly name: unknown }[] {
  const rows: unknown = JSON.parse(stdout)
  if (
    !Array.isArray(rows) ||
    !rows.every((row: unknown) => typeof row === 'object' && row !== null && 'name' in row)
  ) {
    throw new Error('expected command listing rows')
  }
  return rows
}

function readHelp(stdout: string) {
  const help: unknown = JSON.parse(stdout)
  if (typeof help !== 'object' || help === null || !('arguments' in help) || !('schema' in help)) {
    throw new Error('expected a command help document')
  }
  const { arguments: args, schema: helpSchema } = help
  const properties =
    typeof helpSchema === 'object' && helpSchema !== null && 'properties' in helpSchema
      ? helpSchema.properties
      : undefined
  if (
    typeof args !== 'object' ||
    args === null ||
    typeof properties !== 'object' ||
    properties === null
  ) {
    throw new Error('expected command help with arguments and schema properties')
  }
  return { help, args, properties }
}

describe('MageHand discovery and aliases', () => {
  it('exposes sorted unique aliases excluding targetcall', () => {
    const catalog = new MageHand([globalGithub, nodeGithub, wsGithub, lspHover])
    expect(catalog.names).toEqual([
      'lsp_hover',
      'mcp__github_search_code',
      'mcp__global__github_search_code',
      'mcp__node__github_search_code',
      'mcp__ws__github_search_code',
    ])
    expect(catalog.names).not.toContain('targetcall')
  })

  it('normalizes an LSP entry without the lsp_ prefix', () => {
    const catalog = new MageHand([
      { target: 'ws:proj', name: 'hover', description: 'Hover', schema: schema({}) },
    ])
    expect(catalog.names).toEqual(['lsp_hover'])
  })

  it('deduplicates identical descriptors and accepts empty catalogs', async () => {
    const catalog = new MageHand([globalGithub, { ...globalGithub }])
    expect(catalog.names).toEqual(['mcp__github_search_code', 'mcp__global__github_search_code'])
    const empty = new MageHand([])
    expect(empty.names).toEqual([])
    expect(await empty.execute('targetcall', ['ls'], recorder().invoke)).toEqual({
      stdout: '',
      stderr: '',
      exit_code: 0,
    })
    expect(await empty.execute('targetcall', ['ls', '--json'], recorder().invoke)).toEqual({
      stdout: '[]\n',
      stderr: '',
      exit_code: 0,
    })
  })

  it('rejects malformed descriptors at construction', () => {
    expect(
      () => new MageHand([{ target: 'bad', server: 's', name: 't', description: 'd', schema: {} }]),
    ).toThrow(/invalid target/)
    expect(
      () => new MageHand([{ target: 'global', name: '', description: 'd', schema: {} }]),
    ).toThrow(/name/)
    expect(
      () =>
        new MageHand([
          {
            target: 'global',
            server: 's',
            name: 't',
            description: 'd',
            // @ts-expect-error -- JavaScript callers can supply an array instead of a schema object.
            schema: [],
          },
        ]),
    ).toThrow(/schema/)
  })

  it('resolves short aliases ws -> node -> global and full aliases exactly', async () => {
    const catalog = new MageHand([globalGithub, nodeGithub, wsGithub])

    const ws = recorder()
    const wsResult = await catalog.execute(
      'mcp__github_search_code',
      ['--query', 'rust'],
      ws.invoke,
    )
    expect(wsResult.exit_code).toBe(0)
    expect(ws.calls).toEqual([{ entry: wsGithub, input: { query: 'rust' } }])

    const node = recorder()
    await catalog.execute('mcp__node__github_search_code', ['--query', 'rust'], node.invoke)
    expect(node.calls).toEqual([{ entry: nodeGithub, input: { query: 'rust' } }])

    const global = recorder()
    await catalog.execute('mcp__global__github_search_code', ['--query', 'rust'], global.invoke)
    expect(global.calls).toEqual([{ entry: globalGithub, input: { query: 'rust' } }])
  })

  it('falls back to node and then global when nearer layers are absent', async () => {
    const nodeOnly = new MageHand([globalGithub, nodeGithub])
    const nodeRun = recorder()
    await nodeOnly.execute('mcp__github_search_code', ['--query', 'x'], nodeRun.invoke)
    expect(nodeRun.calls[0].entry).toBe(nodeGithub)

    const globalOnly = new MageHand([globalGithub])
    const globalRun = recorder()
    await globalOnly.execute('mcp__github_search_code', ['--query', 'x'], globalRun.invoke)
    expect(globalRun.calls[0].entry).toBe(globalGithub)
  })

  it('matches literal objects with binary64 numbers and JavaScript key order', async () => {
    const value = { '2': 'two', '1': 'one', z: 1, a: 0 }
    const catalog = new MageHand([{ ...globalGithub, schema: schema({ arg: { const: value } }) }])
    const { calls, invoke } = recorder()
    const run = (raw: string) => catalog.execute('mcp__github_search_code', ['--arg', raw], invoke)
    const accepted = await run('{"z":1.0,"2":"two","1":"one","a":-0}')
    expect(accepted.exit_code).toBe(0)
    expect(calls[0].input.arg).toMatchObject({ z: 1 })

    const reordered = '{"a":0,"2":"two","1":"one","z":1}'
    const rejected = await run(reordered)
    expect(rejected.exit_code).toBe(2)
    expect(rejected.stderr).toContain(
      `--arg must be one of [${JSON.stringify(value)}], got ${JSON.stringify(reordered)}`,
    )
    expect(calls).toHaveLength(1)
  })

  it('invokes through targetcall <alias>, targetcall mcp and targetcall lsp original names', async () => {
    const catalog = new MageHand([globalGithub, wsGithub, lspHover])
    const viaAlias = recorder()
    await catalog.execute(
      'targetcall',
      ['mcp__global__github_search_code', '--query', 'x'],
      viaAlias.invoke,
    )
    expect(viaAlias.calls[0].entry).toBe(globalGithub)

    const viaMcp = recorder()
    await catalog.execute(
      'targetcall',
      ['mcp', 'global', 'github', 'search_code', '--query', 'y'],
      viaMcp.invoke,
    )
    expect(viaMcp.calls).toEqual([{ entry: globalGithub, input: { query: 'y' } }])

    const viaMethod = recorder()
    await catalog.execute('targetcall', ['lsp', 'hover', '--path', 'a.ts'], viaMethod.invoke)
    expect(viaMethod.calls).toEqual([{ entry: lspHover, input: { path: 'a.ts' } }])

    const viaToolName = recorder()
    await catalog.execute('targetcall', ['lsp', 'lsp_hover', '--path', 'b.ts'], viaToolName.invoke)
    expect(viaToolName.calls).toEqual([{ entry: lspHover, input: { path: 'b.ts' } }])
  })

  it('never rebinds a captured alias to a more distant layer after revocation', async () => {
    const initial = new MageHand([globalGithub, wsGithub])
    const updated = new MageHand([globalGithub], undefined, initial)
    const run = recorder()
    const alias = 'mcp__github_search_code'
    const args = ['--query', 'new']
    const expectChanged = async (command: string, flags: readonly string[]) => {
      const result = await updated.execute(command, flags, run.invoke)
      expect(result.exit_code).toBe(2)
      expect(result.stderr).toContain('Alias changed')
    }
    await expectChanged(alias, args)
    await expectChanged('targetcall', ['--json', alias, ...args])
    expect(run.calls).toEqual([])
    expect(
      (
        await updated.execute(
          'targetcall',
          ['mcp', 'global', 'github', 'search_code', ...args],
          run.invoke,
        )
      ).exit_code,
    ).toBe(0)
    expect(run.calls).toEqual([{ entry: globalGithub, input: { query: 'new' } }])
  })

  it('preserves original server and tool names that aliases cannot express', async () => {
    const weird: CommandEntry = {
      target: 'global',
      server: 'my-server.v2',
      name: 'do thing',
      description: 'Odd names',
      schema: schema({}),
    }
    const catalog = new MageHand([weird])
    expect(catalog.names).toEqual([])
    const run = recorder()
    const out = await catalog.execute(
      'targetcall',
      ['mcp', 'global', 'my-server.v2', 'do thing'],
      run.invoke,
    )
    expect(out.exit_code).toBe(0)
    expect(run.calls).toEqual([{ entry: weird, input: {} }])
  })

  it('excludes invalid Unix aliases but keeps targetcall route names', async () => {
    const slash: CommandEntry = {
      target: 'global',
      server: 'bad/name',
      name: 'tool',
      description: 'Slash server',
      schema: schema({}),
    }
    const space: CommandEntry = {
      target: 'global',
      server: 's',
      name: 'has space',
      description: 'Space tool',
      schema: schema({}),
    }
    const valid: CommandEntry = {
      target: 'global',
      server: 'ok',
      name: 'tool',
      description: 'Valid',
      schema: schema({}),
    }
    const slashLsp: CommandEntry = {
      target: 'ws:proj',
      name: 'lsp_a/b',
      description: 'Slash LSP',
      schema: schema({}),
    }
    const catalog = new MageHand([
      slash,
      space,
      valid,
      slashLsp,
      { ...valid, name: 'tool:internal' },
      { ...valid, name: 'x'.repeat(256) },
    ])
    expect(catalog.names).toEqual(['mcp__global__ok_tool', 'mcp__ok_tool'])
    expect(() => catalog.resolveAlias('mcp__global__bad/name_tool')).toThrow(/unknown command/)

    const slashRun = recorder()
    const slashOut = await catalog.execute(
      'targetcall',
      ['mcp', 'global', 'bad/name', 'tool'],
      slashRun.invoke,
    )
    expect(slashOut.exit_code).toBe(0)
    expect(slashRun.calls[0].entry).toBe(slash)

    const spaceRun = recorder()
    const spaceOut = await catalog.execute(
      'targetcall',
      ['mcp', 'global', 's', 'has space'],
      spaceRun.invoke,
    )
    expect(spaceOut.exit_code).toBe(0)
    expect(spaceRun.calls[0].entry).toBe(space)

    const lspRun = recorder()
    const lspOut = await catalog.execute('targetcall', ['lsp', 'a/b'], lspRun.invoke)
    expect(lspOut.exit_code).toBe(0)
    expect(lspRun.calls[0].entry).toBe(slashLsp)
  })

  it('resolves one PATH alias to its current entry for host identity checks', () => {
    const catalog = new MageHand([globalGithub, nodeGithub, wsGithub, lspHover])
    expect(catalog.resolveAlias('mcp__github_search_code')).toBe(wsGithub)
    expect(catalog.resolveAlias('mcp__node__github_search_code')).toBe(nodeGithub)
    expect(catalog.resolveAlias('mcp__global__github_search_code')).toBe(globalGithub)
    expect(catalog.resolveAlias('lsp_hover')).toBe(lspHover)
    expect(() => catalog.resolveAlias('targetcall')).toThrow(/unknown command/)
    expect(() => catalog.resolveAlias('nope')).toThrow(/unknown command/)

    const ambiguous = new MageHand([
      { target: 'ws:a', server: 'fs', name: 'read', description: 'A', schema: {} },
      { target: 'ws:b', server: 'fs', name: 'read', description: 'B', schema: {} },
    ])
    expect(() => ambiguous.resolveAlias('mcp__fs_read')).toThrow(/ambiguous/)
  })

  it('accepts an invoked alias with a filesystem path as argv0', async () => {
    const catalog = new MageHand([globalGithub])
    const run = recorder()
    const out = await catalog.execute(
      '/tmp/targetcall-bin/mcp__global__github_search_code',
      ['--query', 'x'],
      run.invoke,
    )
    expect(out.exit_code).toBe(0)
    expect(run.calls[0].entry).toBe(globalGithub)
  })

  it('reports ambiguity instead of silently choosing a target or splitting names', async () => {
    const wsA: CommandEntry = {
      target: 'ws:a',
      server: 'fs',
      name: 'read',
      description: 'Read A',
      schema: schema({}),
    }
    const wsB: CommandEntry = {
      target: 'ws:b',
      server: 'fs',
      name: 'read',
      description: 'Read B',
      schema: schema({}),
    }
    const catalog = new MageHand([wsA, wsB])
    const expectAmbiguousAlias = async (command: string) => {
      const run = recorder()
      const result = await catalog.execute(command, [], run.invoke)
      expect(result.exit_code).toBe(2)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain('ambiguous')
      expect(run.calls).toHaveLength(0)
    }
    await expectAmbiguousAlias('mcp__fs_read')
    await expectAmbiguousAlias('mcp__ws__fs_read')
    const original = recorder()
    const out = await catalog.execute('targetcall', ['mcp', 'ws', 'fs', 'read'], original.invoke)
    expect(out.exit_code).toBe(2)
    expect(out.stderr).toContain('ambiguous')
    expect(original.calls).toHaveLength(0)

    const splitA: CommandEntry = {
      target: 'global',
      server: 'a_b',
      name: 'c',
      description: 'Split A',
      schema: schema({}),
    }
    const splitB: CommandEntry = {
      target: 'global',
      server: 'a',
      name: 'b_c',
      description: 'Split B',
      schema: schema({}),
    }
    const splitCatalog = new MageHand([splitA, splitB])
    expect((await splitCatalog.execute('mcp__a_b_c', [], recorder().invoke)).exit_code).toBe(2)
    expect(
      (await splitCatalog.execute('mcp__global__a_b_c', [], recorder().invoke)).exit_code,
    ).toBe(2)
    const exact = recorder()
    const exactOut = await splitCatalog.execute(
      'targetcall',
      ['mcp', 'global', 'a', 'b_c'],
      exact.invoke,
    )
    expect(exactOut.exit_code).toBe(0)
    expect(exact.calls[0].entry).toBe(splitB)
  })

  it('reports unknown commands and bad routes on stderr only', async () => {
    const catalog = new MageHand([globalGithub, lspHover])
    const unknown = await catalog.execute('nope', [], recorder().invoke)
    expect(unknown.exit_code).toBe(2)
    expect(unknown.stdout).toBe('')
    expect(unknown.stderr).toContain("unknown command 'nope'")

    const subcommand = await catalog.execute('targetcall', ['nope'], recorder().invoke)
    expect(subcommand.exit_code).toBe(2)
    expect(subcommand.stdout).toBe('')
    expect(subcommand.stderr).toContain("unknown command 'nope'")

    const layer = await catalog.execute(
      'targetcall',
      ['mcp', 'other', 'github', 'search_code'],
      recorder().invoke,
    )
    expect(layer.exit_code).toBe(2)
    expect(layer.stderr).toContain("invalid layer 'other'")

    const missingTool = await catalog.execute(
      'targetcall',
      ['mcp', 'global', 'github', 'missing'],
      recorder().invoke,
    )
    expect(missingTool.exit_code).toBe(2)
    expect(missingTool.stderr).toContain("no MCP tool 'github/missing'")

    const missingLsp = await catalog.execute('targetcall', ['lsp', 'missing'], recorder().invoke)
    expect(missingLsp.exit_code).toBe(2)
    expect(missingLsp.stderr).toContain("no LSP tool 'missing'")

    const missingMcpArgs = await catalog.execute('targetcall', ['mcp', 'global'], recorder().invoke)
    expect(missingMcpArgs.exit_code).toBe(2)
    expect(missingMcpArgs.stderr).toContain('mcp expects <layer> <server> <tool>')

    const missingLspArgs = await catalog.execute('targetcall', ['lsp'], recorder().invoke)
    expect(missingLspArgs.exit_code).toBe(2)
    expect(missingLspArgs.stderr).toContain('lsp expects <method>')
  })
})

describe('MageHand discovery output', () => {
  it('lists aliases with descriptions and JSON metadata', async () => {
    const catalog = new MageHand([globalGithub, nodeGithub, wsGithub, lspHover])
    const text = await catalog.execute('targetcall', ['ls'], recorder().invoke)
    expect(text.exit_code).toBe(0)
    expect(text.stderr).toBe('')
    const lines = text.stdout.trimEnd().split('\n')
    expect(lines).toContain('mcp__github_search_code  Search workspace GitHub code')
    expect(lines).toContain('mcp__node__github_search_code  Search node GitHub code')
    expect(lines).toContain('mcp__global__github_search_code  Search global GitHub code')
    expect(lines).toContain('lsp_hover  Hover documentation for a symbol')

    const json = await catalog.execute('targetcall', ['ls', '--json'], recorder().invoke)
    const rows = readListings(json.stdout)
    expect(rows).toHaveLength(5)
    expect(rows.find((row) => row.name === 'mcp__github_search_code')).toMatchObject({
      kind: 'mcp',
      layer: 'ws',
      target: 'ws:repo',
      server: 'github',
      tool: 'search_code',
    })
    expect(rows.find((row) => row.name === 'lsp_hover')).toMatchObject({
      kind: 'lsp',
      layer: 'ws',
      target: 'ws:repo',
      method: 'hover',
      tool: 'lsp_hover',
    })

    const leading = await catalog.execute('targetcall', ['--json', 'ls'], recorder().invoke)
    expect(JSON.parse(leading.stdout)).toEqual(rows)
  })

  it('shows canonical MCP required names from summaries without fetching schemas', async () => {
    let resolved = 0
    const required: CommandEntry = {
      target: 'global',
      server: 'github',
      name: 'create_issue',
      description: 'Create an issue',
      schema: {},
      required: ['repository', 'title'],
    }
    const optional: CommandEntry = {
      target: 'global',
      server: 'github',
      name: 'ping',
      description: 'Ping the server',
      schema: {},
    }
    const empty: CommandEntry = {
      target: 'global',
      server: 'github',
      name: 'status',
      description: 'Show status',
      schema: {},
      required: [],
    }
    const catalog = new MageHand([required, optional, empty], async () => {
      resolved += 1
      throw new Error('listing must not resolve a schema')
    })
    const text = await catalog.execute('targetcall', ['ls'], recorder().invoke)
    expect(text.exit_code).toBe(0)
    expect(text.stdout).toContain(
      'mcp__github_create_issue  required: repository, title; Create an issue',
    )
    expect(text.stdout).toContain('mcp__github_ping  Ping the server')
    expect(text.stdout).toContain('mcp__github_status  Show status')

    const json = await catalog.execute('targetcall', ['ls', '--json'], recorder().invoke)
    const rows = readListings(json.stdout)
    expect(rows.find((row) => row.name === 'mcp__github_create_issue')).toMatchObject({
      required: ['repository', 'title'],
    })
    expect(rows.find((row) => row.name === 'mcp__github_ping')).not.toHaveProperty('required')
    expect(rows.find((row) => row.name === 'mcp__github_status')).not.toHaveProperty('required')
    expect(resolved).toBe(0)
    expect(() => new MageHand([{ ...required, required: [''] }])).toThrow(
      'required must be non-empty argument names',
    )
  })

  it('marks ambiguous short aliases in listings', async () => {
    const catalog = new MageHand([
      { target: 'ws:a', server: 'fs', name: 'read', description: 'Read A', schema: {} },
      { target: 'ws:b', server: 'fs', name: 'read', description: 'Read B', schema: {} },
    ])
    const out = await catalog.execute('targetcall', ['ls', '--json'], recorder().invoke)
    const rows = readListings(out.stdout)
    expect(rows.find((row) => row.name === 'mcp__fs_read')).toMatchObject({ ambiguous: true })
    expect(rows.find((row) => row.name === 'mcp__ws__fs_read')).toMatchObject({
      ambiguous: true,
    })
  })

  it('renders help without executing tools', async () => {
    const catalog = new MageHand([globalGithub, lspHover])
    const invoke = recorder().invoke

    const main = await catalog.execute('targetcall', ['help'], invoke)
    expect(main.exit_code).toBe(0)
    expect(main.stdout).toContain('Usage: targetcall <command> [options]')
    expect(main.stdout).toContain('mcp <layer> <server> <tool>')
    expect(main.stdout).toContain('--json')
    expect((await catalog.execute('targetcall', [], invoke)).stdout).toBe(main.stdout)

    const mainJson = await catalog.execute('targetcall', ['help', '--json'], invoke)
    expect(JSON.parse(mainJson.stdout)).toMatchObject({ name: 'targetcall' })
    expect((await catalog.execute('targetcall', ['--help'], invoke)).stdout).toBe(main.stdout)
    expect((await catalog.execute('targetcall', ['--json', '--help'], invoke)).stdout).toBe(
      mainJson.stdout,
    )

    const expectHelpTopic = async (topic: string) => {
      const text = await catalog.execute('targetcall', ['help', topic], invoke)
      expect(text.exit_code).toBe(0)
      expect(text.stdout).toContain('Usage:')
      const json = await catalog.execute('targetcall', ['help', topic, '--json'], invoke)
      expect(JSON.parse(json.stdout)).toMatchObject({ name: topic })
      expect((await catalog.execute('targetcall', [topic, '--help'], invoke)).stdout).toContain(
        'Usage:',
      )
    }
    await expectHelpTopic('ls')
    await expectHelpTopic('help')
    await expectHelpTopic('mcp')
    await expectHelpTopic('lsp')

    const unknown = await catalog.execute('targetcall', ['help', 'nope'], invoke)
    expect(unknown.exit_code).toBe(2)
    expect(unknown.stdout).toBe('')
    expect(unknown.stderr).toContain("unknown command 'nope'")
  })

  it('renders schema-derived command help for aliases and original forms', async () => {
    const catalog = new MageHand([globalGithub, lspHover])
    const invoke = recorder().invoke

    const byHelp = await catalog.execute(
      'targetcall',
      ['help', 'mcp__global__github_search_code'],
      invoke,
    )
    expect(byHelp.exit_code).toBe(0)
    expect(byHelp.stdout).toContain('mcp__global__github_search_code [options]')
    expect(byHelp.stdout).toContain('mcp__github_search_code [options]')
    expect(byHelp.stdout).toContain('targetcall mcp global github search_code [options]')
    expect(byHelp.stdout).toContain('--query <string>  (required)  Search query')
    expect(byHelp.stdout).toContain('default: 30')
    expect(byHelp.stdout).toContain('minimum: 1')
    expect(byHelp.stdout).toContain('maximum: 100')

    const byAlias = await catalog.execute('mcp__github_search_code', ['--help', '--json'], invoke)
    expect(JSON.parse(byAlias.stdout)).toMatchObject({
      name: 'mcp__github_search_code',
      kind: 'mcp',
      layer: 'global',
      target: 'global',
      server: 'github',
      tool: 'search_code',
      aliases: ['mcp__global__github_search_code', 'mcp__github_search_code'],
      arguments: {
        query: { flag: '--query', type: 'string', required: true },
        per_page: {
          flag: '--per_page',
          type: 'integer',
          required: false,
          default: 30,
          minimum: 1,
          maximum: 100,
        },
      },
    })

    const viaMcp = await catalog.execute(
      'targetcall',
      ['mcp', 'global', 'github', 'search_code', '--help'],
      invoke,
    )
    expect(viaMcp.exit_code).toBe(0)
    expect(viaMcp.stdout).toContain('--query <string>')
    const viaMcpJson = await catalog.execute(
      'targetcall',
      ['mcp', 'global', 'github', 'search_code', '--help', '--json'],
      invoke,
    )
    expect(JSON.parse(viaMcpJson.stdout)).toMatchObject({
      name: 'mcp__global__github_search_code',
    })

    const lsp = await catalog.execute('targetcall', ['help', 'lsp', 'hover'], invoke)
    expect(lsp.exit_code).toBe(0)
    expect(lsp.stdout).toContain('targetcall lsp hover [options]')
    expect(lsp.stdout).toContain('--path <string>')
    expect(lsp.stdout).not.toContain('--target')
    expect(lsp.stdout).toContain('The target is fixed by the command route.')

    const lspJson = await catalog.execute('lsp_hover', ['--help', '--json'], invoke)
    const { help: parsed, args, properties } = readHelp(lspJson.stdout)
    expect(parsed).toMatchObject({ name: 'lsp_hover', method: 'hover', target: 'ws:repo' })
    expect(args).toMatchObject({ path: { required: true } })
    expect(args).not.toHaveProperty('target')
    expect(properties).not.toHaveProperty('target')
  })

  it('uses the optional schema resolver only for a selected entry', async () => {
    const calls: CommandEntry[] = []
    const placeholders: CommandEntry[] = [
      { ...globalGithub, schema: {} },
      { ...lspHover, schema: {} },
    ]
    const resolveSchema: SchemaResolver = async (entry) => {
      calls.push(entry)
      return entry.server === undefined ? lspSchema : mcpSchema
    }
    const catalog = new MageHand(placeholders, resolveSchema)

    expect((await catalog.execute('targetcall', ['ls'], recorder().invoke)).exit_code).toBe(0)
    expect(
      (await catalog.execute('targetcall', ['ls', '--json'], recorder().invoke)).exit_code,
    ).toBe(0)
    expect(calls).toHaveLength(0)

    const run = recorder()
    const executed = await catalog.execute(
      'mcp__global__github_search_code',
      ['--query', 'resolved'],
      run.invoke,
    )
    expect(executed.exit_code).toBe(0)
    expect(run.calls).toEqual([{ entry: placeholders[0], input: { query: 'resolved' } }])
    expect(calls).toEqual([placeholders[0]])

    const help = await catalog.execute('lsp_hover', ['--help'], recorder().invoke)
    expect(help.exit_code).toBe(0)
    expect(help.stdout).toContain('--path <string>')
    expect(calls).toHaveLength(2)
    expect(calls[1]).toBe(placeholders[1])
  })

  it('reports resolver and invocation failures without polluting stdout', async () => {
    const entry: CommandEntry = { ...globalGithub, schema: {} }
    const throwingResolver = new MageHand([entry], async () => {
      throw new Error('stale descriptor')
    })
    const stale = await throwingResolver.execute(
      'mcp__github_search_code',
      ['--query', 'x'],
      recorder().invoke,
    )
    expect(stale).toEqual({
      stdout: '',
      stderr: 'mcp__github_search_code: stale descriptor\n',
      exit_code: 1,
    })

    const badResolver = new MageHand(
      [entry],
      // @ts-expect-error -- Exercise runtime validation of a JavaScript resolver returning null.
      async () => null,
    )
    const bad = await badResolver.execute(
      'mcp__github_search_code',
      ['--query', 'x'],
      recorder().invoke,
    )
    expect(bad.exit_code).toBe(1)
    expect(bad.stdout).toBe('')
    expect(bad.stderr).toContain('schema resolver returned no schema object')

    const catalog = new MageHand([globalGithub])
    const failed = await catalog.execute('mcp__github_search_code', ['--query', 'x'], async () => {
      throw new Error('permission revoked')
    })
    expect(failed).toEqual({
      stdout: '',
      stderr: 'mcp__github_search_code: permission revoked\n',
      exit_code: 1,
    })
  })

  it('preserves tool error and structured output semantics', async () => {
    const catalog = new MageHand([globalGithub])

    const text = recorder({ text: 'bad query' })
    const textRun = await catalog.execute('mcp__github_search_code', ['--query', 'x'], text.invoke)
    expect(textRun).toEqual({ stdout: 'bad query\n', stderr: '', exit_code: 0 })

    const errorRun = recorder({ value: { reason: 'nope' }, text: 'bad query', isError: true })
    const errorText = await catalog.execute(
      'mcp__github_search_code',
      ['--query', 'x'],
      errorRun.invoke,
    )
    expect(errorText).toEqual({ stdout: '', stderr: 'bad query\n', exit_code: 1 })

    const errorJson = await catalog.execute(
      'mcp__github_search_code',
      ['--query', 'x', '--json'],
      recorder({ value: { reason: 'nope' }, text: 'bad query', isError: true }).invoke,
    )
    expect(errorJson).toEqual({
      stdout: '',
      stderr: 'bad query\n',
      exit_code: 1,
    })

    const errorValueOnly = await catalog.execute(
      'mcp__github_search_code',
      ['--query', 'x', '--json'],
      recorder({ value: { reason: 'nope' }, text: '', isError: true }).invoke,
    )
    expect(errorValueOnly).toEqual({
      stdout: '',
      stderr: '{"reason":"nope"}\n',
      exit_code: 1,
    })

    const json = await catalog.execute(
      'mcp__github_search_code',
      ['--query', 'x', '--json'],
      recorder().invoke,
    )
    expect(json.exit_code).toBe(0)
    expect(json.stderr).toBe('')
    expect(JSON.parse(json.stdout)).toEqual({
      ok: true,
      tool: 'search_code',
      input: { query: 'x' },
    })
  })

  it('rejects an invalid invoke result as a runtime failure', async () => {
    const catalog = new MageHand([globalGithub])
    const bad = await catalog.execute(
      'mcp__github_search_code',
      ['--query', 'x'],
      // @ts-expect-error -- Exercise runtime validation of a JavaScript callback returning null.
      async () => null,
    )
    expect(bad.exit_code).toBe(1)
    expect(bad.stdout).toBe('')
    expect(bad.stderr).toContain('returned an invalid result')
  })
})

describe('MageHand targetcall entry names and builtin families', () => {
  const builtinSchema = schema(
    {
      query: { type: 'string' },
      limit: { type: 'integer', minimum: 1 },
    },
    ['query'],
  )
  const wsMemory: CommandEntry = {
    family: 'memory',
    target: 'ws:proj',
    name: 'recall',
    description: 'Recall from the workspace',
    schema: builtinSchema,
  }
  const nodeMemory: CommandEntry = {
    family: 'memory',
    target: 'node:dev',
    name: 'recall',
    description: 'Recall from the node',
    schema: builtinSchema,
  }
  const globalMemory: CommandEntry = {
    family: 'memory',
    target: 'global',
    name: 'recall',
    description: 'Recall from global',
    schema: builtinSchema,
  }
  const unlayeredResult: CommandEntry = {
    family: 'result',
    name: 'read',
    description: 'Read a visible result',
    schema: schema({ id: { type: 'string' } }, ['id']),
  }

  it('treats targetcall, __targetcall and tgtcl as one identical entry', async () => {
    const catalog = new MageHand([globalGithub])
    const call = async (command: string) => {
      const run = recorder()
      const result = await catalog.execute(
        command,
        ['mcp', 'global', 'github', 'search_code', '--query', 'x'],
        run.invoke,
      )
      expect(run.calls).toEqual([{ entry: globalGithub, input: { query: 'x' } }])
      return result
    }
    const results = [
      await call('targetcall'),
      await call('__targetcall'),
      await call('tgtcl'),
      await call('/tmp/bin/tgtcl'),
    ]
    expect(new Set(results.map((result) => JSON.stringify(result))).size).toBe(1)
    expect(results[0]).toEqual({ stdout: 'result:search_code\n', stderr: '', exit_code: 0 })

    const help = await catalog.execute('targetcall', ['help'], recorder().invoke)
    expect(help.stdout).toContain('__targetcall')
    expect(help.stdout).toContain('tgtcl')
    expect(help.stdout).toContain('TARGETCALL_BIN')
    expect((await catalog.execute('__targetcall', ['help'], recorder().invoke)).stdout).toBe(
      help.stdout,
    )
    expect((await catalog.execute('tgtcl', ['--help'], recorder().invoke)).stdout).toBe(help.stdout)
    expect((await catalog.execute('tgtcl', ['nope'], recorder().invoke)).stderr).toContain(
      "targetcall: unknown command 'nope'",
    )
    expect(catalog.names).not.toContain('__targetcall')
    expect(catalog.names).not.toContain('tgtcl')
  })

  it('classifies builtin routes and layer selectors through the shared grammar', () => {
    expect(
      classify('__targetcall', [
        '--json',
        'memory',
        'recall',
        '--layer',
        'node:dev',
        '--query',
        'x',
      ]),
    ).toEqual({
      kind: 'entry',
      family: 'memory',
      verb: 'recall',
      layer: 'node:dev',
      json: true,
      help: false,
      offset: 5,
    })
    expect(classify('targetcall', ['help', 'memory', 'recall'])).toEqual({
      kind: 'entry',
      family: 'memory',
      verb: 'recall',
      json: false,
      help: true,
      offset: 3,
    })
    expect(classify('tgtcl', ['result', 'read', '--id', 'r1'])).toEqual({
      kind: 'entry',
      family: 'result',
      verb: 'read',
      json: false,
      help: false,
      offset: 2,
    })
    expect(() => classify('targetcall', ['memory', 'recall', '--layer', 'ws:'])).toThrow(
      CommandUsageError,
    )
  })

  it('selects a printed builtin entry by family, verb and optional exact layer', async () => {
    const catalog = new MageHand([globalMemory, nodeMemory, wsMemory])
    const invoked: Array<{ entry: CommandEntry; input: Record<string, unknown> }> = []
    const invoke: CommandInvoke = async (entry, input) => {
      invoked.push({ entry, input })
      return { value: input, text: 'ok' }
    }
    const run = (args: readonly string[]) => catalog.execute('targetcall', args, invoke)

    expect(await run(['memory', 'recall', '--query', 'nearest'])).toMatchObject({
      exit_code: 0,
    })
    expect(invoked.at(-1)).toEqual({ entry: wsMemory, input: { query: 'nearest' } })

    expect(
      await run(['memory', 'recall', '--layer', 'global', '--query', 'explicit']),
    ).toMatchObject({ exit_code: 0 })
    expect(invoked.at(-1)).toEqual({ entry: globalMemory, input: { query: 'explicit' } })

    expect(await run(['memory', 'recall', '--layer=node:dev', '--query', 'node'])).toMatchObject({
      exit_code: 0,
    })
    expect(invoked.at(-1)).toEqual({ entry: nodeMemory, input: { query: 'node' } })

    const nodeOnly = new MageHand([globalMemory, nodeMemory])
    const nodeRun = recorder()
    await nodeOnly.execute('targetcall', ['memory', 'recall', '--query', 'x'], nodeRun.invoke)
    expect(nodeRun.calls[0].entry).toBe(nodeMemory)

    const globalOnly = new MageHand([globalMemory])
    const globalRun = recorder()
    await globalOnly.execute('targetcall', ['memory', 'recall', '--query', 'x'], globalRun.invoke)
    expect(globalRun.calls[0].entry).toBe(globalMemory)

    const missing = recorder()
    const wrongLayer = await globalOnly.execute(
      'tgtcl',
      ['memory', 'recall', '--layer', 'ws:proj', '--query', 'x'],
      missing.invoke,
    )
    expect(wrongLayer.exit_code).toBe(2)
    expect(wrongLayer.stdout).toBe('')
    expect(wrongLayer.stderr).toContain(
      "no builtin 'memory recall' is available at layer 'ws:proj'",
    )
    expect(missing.calls).toHaveLength(0)
  })

  it('handles target-less builtins and rejects arbitrary layer routing', async () => {
    const catalog = new MageHand([unlayeredResult, wsMemory])
    expect(catalog.names).toEqual([])
    const run = recorder()
    const read = await catalog.execute('targetcall', ['result', 'read', '--id', 'r1'], run.invoke)
    expect(read.exit_code).toBe(0)
    expect(run.calls).toEqual([{ entry: unlayeredResult, input: { id: 'r1' } }])

    const listed = await catalog.execute('targetcall', ['ls'], recorder().invoke)
    expect(listed.stdout).toBe('')

    const layered = await catalog.execute(
      'targetcall',
      ['result', 'read', '--layer', 'global', '--id', 'r1'],
      recorder().invoke,
    )
    expect(layered.exit_code).toBe(2)
    expect(layered.stderr).toContain("no builtin 'result read' is available at layer 'global'")

    const mixed = new MageHand([
      unlayeredResult,
      { ...unlayeredResult, target: 'global', description: 'Layered result' },
    ])
    const ambiguous = await mixed.execute(
      'targetcall',
      ['result', 'read', '--id', 'r1'],
      recorder().invoke,
    )
    expect(ambiguous.exit_code).toBe(2)
    expect(ambiguous.stderr).toContain("ambiguous builtin 'result read'")
  })

  it('requires --layer only when same-layer builtin targets compete', async () => {
    const wsA: CommandEntry = { ...wsMemory, target: 'ws:a', description: 'A' }
    const wsB: CommandEntry = { ...wsMemory, target: 'ws:b', description: 'B' }
    const catalog = new MageHand([wsA, wsB])
    const ambiguous = await catalog.execute(
      'targetcall',
      ['memory', 'recall', '--query', 'x'],
      recorder().invoke,
    )
    expect(ambiguous.exit_code).toBe(2)
    expect(ambiguous.stderr).toContain("ambiguous builtin 'memory recall'")
    expect(ambiguous.stderr).toContain('ws:a')
    expect(ambiguous.stderr).toContain('ws:b')

    const exact = recorder()
    const out = await catalog.execute(
      'targetcall',
      ['memory', 'recall', '--layer', 'ws:b', '--query', 'x'],
      exact.invoke,
    )
    expect(out.exit_code).toBe(0)
    expect(exact.calls).toEqual([{ entry: wsB, input: { query: 'x' } }])
  })

  it('renders live builtin help without invoking the business tool', async () => {
    const resolved: CommandEntry[] = []
    const invoke = recorder().invoke
    const catalog = new MageHand([wsMemory], async (entry) => {
      resolved.push(entry)
      return builtinSchema
    })
    const text = await catalog.execute('targetcall', ['help', 'memory', 'recall'], invoke)
    expect(text.exit_code).toBe(0)
    expect(text.stdout).toContain('targetcall memory recall [options]')
    expect(text.stdout).toContain('targetcall memory recall --layer ws:proj [options]')
    expect(text.stdout).toContain('--query <string>  (required)')
    expect(text.stdout).toContain('The target is fixed by the command route.')
    expect(text.stdout).toContain('--layer <target>')

    const json = await catalog.execute(
      'tgtcl',
      ['memory', 'recall', '--layer', 'ws:proj', '--help', '--json'],
      invoke,
    )
    expect(JSON.parse(json.stdout)).toMatchObject({
      name: 'memory recall',
      kind: 'builtin',
      family: 'memory',
      layer: 'ws',
      target: 'ws:proj',
      tool: 'recall',
      aliases: [],
    })
    expect(resolved).toEqual([wsMemory, wsMemory])

    const familyHelp = await catalog.execute('targetcall', ['memory', '--help'], invoke)
    expect(familyHelp.exit_code).toBe(0)
    expect(familyHelp.stdout).toContain('Usage: targetcall memory <verb>')
    const familyJson = await catalog.execute('__targetcall', ['help', 'memory', '--json'], invoke)
    expect(JSON.parse(familyJson.stdout)).toMatchObject({ name: 'memory' })
  })

  for (const [args, message] of [
    [
      ['memory', 'recall', '--layer', 'ws:proj', '--query', 'x', '--target', 'global'],
      "argument 'target' is fixed by the command route",
    ],
    [
      ['memory', 'recall', '--layer', 'ws:proj', '--query', 'x', '--layer', 'global'],
      "argument 'layer' is reserved by the command route",
    ],
    [
      ['memory', 'recall', '--layer', 'ws:proj', '-j', '{"query":"x","target":"global"}'],
      "argument 'target' is fixed by the command route",
    ],
    [
      ['memory', 'recall', '--layer', 'ws:proj', '-j', '{"query":"x","layer":"global"}'],
      "argument 'layer' is reserved by the command route",
    ],
  ] as const) {
    it(`rejects builtin business overrides: ${args.join(' ')}`, async () => {
      const catalog = new MageHand([wsMemory])
      const run = recorder()
      const out = await catalog.execute('targetcall', args, run.invoke)
      expect(out.exit_code).toBe(2)
      expect(out.stdout).toBe('')
      expect(out.stderr).toContain(message)
      expect(run.calls).toHaveLength(0)
    })
  }
})

describe('MageHand unified reload command', () => {
  const reloadSchema = schema(
    {
      component: {
        type: 'string',
        enum: ['all', 'mcp', 'lsp', 'shell'],
        description: 'One component, or all (default)',
      },
      server: { type: 'string', description: 'Exact server for mcp or lsp' },
      reason: { type: 'string' },
      timeout_ms: {
        type: 'integer',
        description: 'Caller wait in ms',
        default: 60000,
        minimum: 1,
        maximum: 2147478647,
      },
    },
    [],
  )
  const reloadEntry = (target: string, description = 'Restart target services.'): CommandEntry => ({
    family: 'reload',
    target,
    name: 'reload',
    description,
    schema: reloadSchema,
  })

  it('requires an explicit visible layer and dispatches the selected reload entry', async () => {
    expect(
      classify('targetcall', ['reload', 'ws', '--component', 'lsp', '--server', 'ts']),
    ).toEqual({
      kind: 'reload',
      layer: 'ws',
      json: false,
      help: false,
      offset: 2,
    })

    const ws = reloadEntry('ws:proj')
    const node = reloadEntry('node:dev')
    const global = reloadEntry('global')
    const catalog = new MageHand([ws, node, global])
    const run = recorder()
    const selected = await catalog.execute(
      'targetcall',
      [
        'reload',
        'ws',
        '--component',
        'lsp',
        '--server',
        'ts',
        '--reason',
        'update',
        '--timeout_ms',
        '5000',
      ],
      run.invoke,
    )
    expect(selected.exit_code).toBe(0)
    expect(run.calls).toEqual([
      {
        entry: ws,
        input: {
          component: 'lsp',
          server: 'ts',
          reason: 'update',
          timeout_ms: 5000,
        },
      },
    ])
    const asJson = await catalog.execute(
      'targetcall',
      ['reload', 'node', '--json', '--component', 'mcp'],
      run.invoke,
    )
    expect(asJson.exit_code).toBe(0)
    expect(JSON.parse(asJson.stdout)).toMatchObject({
      ok: true,
      tool: 'reload',
      input: { component: 'mcp' },
    })
    expect(run.calls.at(-1)?.entry).toBe(node)
    await catalog.execute('targetcall', ['reload', 'global', '--component', 'mcp'], run.invoke)
    expect(run.calls.at(-1)?.entry).toBe(global)

    const nodeOnly = new MageHand([node, global])
    const noWorkspace = await nodeOnly.execute(
      'targetcall',
      ['reload', 'ws', '--component', 'mcp'],
      recorder().invoke,
    )
    expect(noWorkspace.exit_code).toBe(2)
    expect(noWorkspace.stdout).toBe('')
    expect(noWorkspace.stderr).toContain("no reload is available at layer 'ws'")

    const invalid = await catalog.execute(
      'targetcall',
      ['reload', 'other', '--component', 'mcp'],
      recorder().invoke,
    )
    expect(invalid.exit_code).toBe(2)
    expect(invalid.stderr).toContain("invalid layer 'other'; expected ws, node, or global")

    const competing = new MageHand([reloadEntry('ws:a', 'A'), reloadEntry('ws:b', 'B')])
    const ambiguous = await competing.execute(
      'targetcall',
      ['reload', 'ws', '--component', 'mcp'],
      recorder().invoke,
    )
    expect(ambiguous.exit_code).toBe(2)
    expect(ambiguous.stderr).toContain("ambiguous reload at layer 'ws'")
    expect(ambiguous.stderr).toContain('ws:a')
    expect(ambiguous.stderr).toContain('ws:b')
  })

  for (const [args, message] of [
    [['reload'], 'reload expects <layer>'],
    [['reload', '--component', 'lsp'], "reload expects <layer> before options; got '--component'"],
    [['reload', 'ws', 'extra'], "unexpected argument 'extra'"],
    [['reload', 'ws', '--layer', 'node:dev'], "argument 'layer' is reserved by the command route"],
    [['reload', 'ws', '--target', 'global'], "argument 'target' is fixed by the command route"],
    [['reload', 'ws', '--component', 'env'], '--component must be one of'],
    [['reload', 'ws', '--timeout_ms', '0'], "argument 'timeout_ms' must be at least 1"],
    [['reload', 'ws', '--timeout_ms', 'abc'], '--timeout_ms expects integer'],
    [['reload', 'ws', '--server'], '--server expects a value'],
    [
      ['reload', 'ws', '-j', '{"target":"global"}'],
      "argument 'target' is fixed by the command route",
    ],
    [['reload', 'ws', '-j', '{"layer":"ws"}'], "argument 'layer' is reserved by the command route"],
  ] as const) {
    it(`rejects malformed reload invocation: ${args.join(' ')}`, async () => {
      const catalog = new MageHand([reloadEntry('ws:proj')])
      const run = recorder()
      const out = await catalog.execute('targetcall', args, run.invoke)
      expect(out.exit_code).toBe(2)
      expect(out.stdout).toBe('')
      expect(out.stderr).toContain(message)
      expect(run.calls).toHaveLength(0)
    })
  }

  it('renders reload command and topic help without invoking the tool', async () => {
    const catalog = new MageHand([reloadEntry('ws:proj')])
    const invoke = recorder().invoke
    const text = await catalog.execute('targetcall', ['reload', 'ws', '--help'], invoke)
    expect(text.exit_code).toBe(0)
    expect(text.stdout).toContain('targetcall reload <layer> [options]')
    expect(text.stdout).toContain('targetcall reload ws [options]')
    expect(text.stdout).toContain('targetcall help reload [--json]')
    expect(text.stdout).toContain('--component <string>  (optional; enum:')
    expect(text.stdout).toContain('--timeout_ms <integer>  (optional; default: 60000')
    expect(text.stdout).not.toContain('--target')
    expect(text.stdout).toContain('The target is fixed by the command route.')
    expect(text.stdout).toContain('Choose the layer explicitly as ws, node, or global')

    const json = await catalog.execute('targetcall', ['reload', 'ws', '--help', '--json'], invoke)
    const { help, args, properties } = readHelp(json.stdout)
    expect(help).toMatchObject({
      name: 'reload',
      kind: 'reload',
      layer: 'ws',
      target: 'ws:proj',
      tool: 'reload',
    })
    expect(Object.keys(args)).toEqual(['component', 'server', 'reason', 'timeout_ms'])
    expect(properties).not.toHaveProperty('target')
    expect(properties).not.toHaveProperty('layer')

    const topic = await catalog.execute('targetcall', ['help', 'reload'], invoke)
    expect(topic.exit_code).toBe(0)
    expect(topic.stdout).toContain('targetcall reload <layer> [options]')
    expect(topic.stdout).toContain('ws, node, or global')
    const topicJson = await catalog.execute('targetcall', ['help', 'reload', '--json'], invoke)
    expect(JSON.parse(topicJson.stdout)).toMatchObject({
      name: 'reload',
      layers: ['ws', 'node', 'global'],
    })
    const direct = await catalog.execute('targetcall', ['reload', '--help'], invoke)
    expect(direct.stdout).toBe(topic.stdout)
  })

  it('removes the old reload names and never exposes reload_reply', async () => {
    const catalog = new MageHand([globalGithub, lspHover])
    const invoke = recorder().invoke
    const expectUnknownAlias = async (name: string) => {
      const out = await catalog.execute(name, [], invoke)
      expect(out.exit_code).toBe(2)
      expect(out.stdout).toBe('')
      expect(out.stderr).toContain(`unknown command '${name}'`)
    }
    await expectUnknownAlias('lsp_reload')
    await expectUnknownAlias('mcp_reload')
    await expectUnknownAlias('reload_reply')
    const lspReload = await catalog.execute('targetcall', ['lsp', 'reload'], invoke)
    expect(lspReload.exit_code).toBe(2)
    expect(lspReload.stderr).toContain("no LSP tool 'reload' is available")
    const helpReply = await catalog.execute('targetcall', ['help', 'reload_reply'], invoke)
    expect(helpReply.exit_code).toBe(2)
    expect(helpReply.stderr).toContain("unknown command 'reload_reply'")
    expect(catalog.names).not.toContain('reload')
    expect(catalog.names).not.toContain('reload_reply')
  })
})

describe('MageHand host session tool family', () => {
  const hostLs: CommandEntry = {
    family: 'host',
    name: 'ls',
    description: 'List session host tools.',
    schema: schema(),
  }
  const todoSchema = schema(
    {
      todos: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
      },
    },
    ['todos'],
  )
  const todo: CommandEntry = {
    family: 'host',
    name: 'todo_write',
    description: 'Replace the todo list.',
    schema: todoSchema,
  }
  const catalog = new MageHand([hostLs, todo])

  it('routes bare host discovery, host ls and host calls through the shared grammar', () => {
    expect(classify('targetcall', ['host'])).toEqual({
      kind: 'entry',
      family: 'host',
      verb: 'ls',
      json: false,
      help: false,
      offset: 1,
    })
    expect(classify('targetcall', ['host', 'ls', '--json'])).toEqual({
      kind: 'entry',
      family: 'host',
      verb: 'ls',
      json: false,
      help: false,
      offset: 2,
    })
    expect(classify('targetcall', ['host', 'todo_write', '-j', '{"todos":[]}'])).toEqual({
      kind: 'entry',
      family: 'host',
      verb: 'todo_write',
      json: false,
      help: false,
      offset: 2,
    })
    expect(classify('targetcall', ['help', 'host', 'todo_write'])).toEqual({
      kind: 'entry',
      family: 'host',
      verb: 'todo_write',
      json: false,
      help: true,
      offset: 3,
    })
    expect(() => classify('targetcall', ['host', 'ls', '--layer', 'ws:proj'])).toThrow(
      CommandUsageError,
    )
  })

  it('invokes host tools and renders their schema-derived help without invoking', async () => {
    const calls = recorder()
    const listed = await catalog.execute('targetcall', ['host', '--json'], calls.invoke)
    expect(listed.exit_code).toBe(0)
    expect(calls.calls).toEqual([{ entry: hostLs, input: {} }])

    const args = { todos: [{ id: 'one' }] }
    const written = await catalog.execute(
      'targetcall',
      ['host', 'todo_write', '-j', JSON.stringify(args)],
      calls.invoke,
    )
    expect(written.exit_code).toBe(0)
    expect(calls.calls.at(-1)).toEqual({ entry: todo, input: args })

    const before = calls.calls.length
    const help = await catalog.execute('targetcall', ['host', 'todo_write', '--help'], calls.invoke)
    expect(help.exit_code).toBe(0)
    expect(help.stdout).toContain('targetcall host todo_write [options]')
    expect(help.stdout).toContain('--todos <json-or-value>  (required; repeatable)')
    expect(help.stdout).not.toContain('--layer')
    expect(calls.calls).toHaveLength(before)

    const family = await catalog.execute('targetcall', ['host', '--help'], calls.invoke)
    expect(family.exit_code).toBe(0)
    expect(family.stdout).toContain('targetcall host [<verb>] [options]')

    const missing = await catalog.execute('targetcall', ['host', 'missing'], calls.invoke)
    expect(missing.exit_code).toBe(2)
    expect(missing.stdout).toBe('')
    expect(missing.stderr).toContain("no builtin 'host missing' is available")
    expect(calls.calls).toHaveLength(before)
  })

  it('keeps an absent question out of help and reports a typed runtime failure on an explicit attempt', async () => {
    const closed = new MageHand([hostLs], undefined, undefined, (family, verb) =>
      family === 'host' && verb === 'ask_user_question'
        ? Object.assign(new Error('Foreground interaction is unavailable'), {
            code: 'interaction_unavailable',
          })
        : undefined,
    )
    const calls = recorder()
    const help = await closed.execute('targetcall', ['host', '--help'], calls.invoke)
    expect(help.stdout).not.toContain('ask_user_question')
    const denial = await closed.execute(
      'targetcall',
      ['host', 'ask_user_question', '-j', '{}'],
      calls.invoke,
    )
    expect(denial).toEqual({
      stdout: '',
      stderr: 'targetcall: interaction_unavailable: Foreground interaction is unavailable\n',
      exit_code: 1,
    })
    expect(calls.calls).toEqual([])
  })

  it('uses an unknown schema fallback without exposing route overrides', async () => {
    const unknown: CommandEntry = {
      family: 'host',
      name: 'mystery',
      description: 'Unknown host method',
      schema: { type: 'unknown' },
    }
    const open = new MageHand([unknown])
    const calls = recorder()
    const out = await open.execute(
      'targetcall',
      ['host', 'mystery', '-j', '{"anything":[1,2]}'],
      calls.invoke,
    )
    expect(out.exit_code).toBe(0)
    expect(calls.calls).toEqual([{ entry: unknown, input: { anything: [1, 2] } }])
    const override = await open.execute(
      'targetcall',
      ['host', 'mystery', '-j', '{"layer":"global"}'],
      calls.invoke,
    )
    expect(override.exit_code).toBe(2)
    expect(override.stderr).toContain("argument 'layer' is reserved by the command route")
    expect(calls.calls).toHaveLength(1)
  })
})
