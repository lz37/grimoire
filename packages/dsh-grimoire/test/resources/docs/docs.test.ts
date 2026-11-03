import { afterEach, describe, expect, it } from 'vitest'
import {
  validateJsonSchemaValue,
  type ToolDefinition,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import { startPlugin, type PluginHost } from '../../support/plugin.js'

const EXEC = { signal: new AbortController().signal } as unknown as ToolRunContext
const hosts: PluginHost[] = []

async function serve(): Promise<{ host: PluginHost; tool: ToolDefinition }> {
  const host = await startPlugin({ trusted: [] })
  hosts.push(host)
  const agent = host.createAgent('agent-docs')
  const tool = host.tool(agent.id, 'read')
  if (tool === undefined) throw new Error('the agent scope has no read tool')
  return { host, tool }
}

function render(tool: ToolDefinition, args: unknown, value: unknown): string {
  const blocks = tool.output.render(args, value as never)
  const [first] = blocks
  if (first === undefined || first.type !== 'text') throw new Error('expected one text block')
  return first.text
}

interface TestReadWindow {
  readonly path: string
  readonly offset: number
  readonly lines: Array<{ readonly number: number; readonly text: string }>
  readonly totalLines: number
}

/** Narrow the deliberately unknown ToolDefinition result at this test boundary. */
function readWindow(value: unknown): TestReadWindow {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('read returned a non-object result')
  }
  const path = 'path' in value ? value.path : undefined
  const offset = 'offset' in value ? value.offset : undefined
  const totalLines = 'totalLines' in value ? value.totalLines : undefined
  const rawLines = 'lines' in value ? value.lines : undefined
  if (typeof path !== 'string' || typeof offset !== 'number' || typeof totalLines !== 'number') {
    throw new Error('read returned invalid window metadata')
  }
  if (!Array.isArray(rawLines)) throw new Error('read returned no lines array')
  const lines = rawLines.map((line) => {
    if (typeof line !== 'object' || line === null || Array.isArray(line)) {
      throw new Error('read returned a non-object line')
    }
    const number = 'number' in line ? line.number : undefined
    const text = 'text' in line ? line.text : undefined
    if (typeof number !== 'number' || typeof text !== 'string') {
      throw new Error('read returned an invalid line')
    }
    return { number, text }
  })
  return { path, offset, lines, totalLines }
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
})

describe('built-in documentation reads', () => {
  it('reads the index with no trusted or online node and emits no observation', async () => {
    const { host, tool } = await serve()
    const observed: unknown[] = []
    host.events.on('fs/observed', (target) => {
      observed.push(target)
    })
    const args = { file_path: 'res://docs' }

    const raw = await tool.execute(args, EXEC)
    const value = readWindow(raw)

    expect(value.path).toBe('res://docs')
    expect(value.offset).toBe(1)
    expect(value.totalLines).toBe(value.lines.length)
    expect(value.lines.map((line) => line.text).join('\n')).toContain('res://docs/search')
    expect(raw).not.toHaveProperty('version')
    expect(raw).not.toHaveProperty('resolved_as')
    expect(raw).not.toHaveProperty('workspace')
    expect(observed).toEqual([])
    const text = render(tool, args, raw)
    expect(text).toContain('<path>res://docs</path>')
    expect(text).toContain('1: # Grimoire resources')
    expect(text).toContain(`(End of file - total ${value.totalLines} lines)`)
  })

  it('applies offset and limit without changing document line numbers', async () => {
    const { tool } = await serve()
    const args = { file_path: 'res://docs/files' }
    const full = readWindow(await tool.execute(args, EXEC))

    const window = readWindow(await tool.execute({ ...args, offset: 2, limit: 3 }, EXEC))

    expect(window.lines).toEqual(
      full.lines.slice(1, 4).map((line, index) => ({ ...line, number: index + 2 })),
    )
    expect(window.totalLines).toBe(full.totalLines)
    expect(window.offset).toBe(2)
  })

  it('requires filesystem observation fields without adding them to documents', async () => {
    const { tool } = await serve()
    const window = { offset: 1, lines: [], totalLines: 0 }
    const filesystem = {
      ...window,
      path: '/home/dev/project/a.ts',
      version: 'v1',
      resolved_as: 'literal',
    }
    const document = { ...window, path: 'res://docs', content_type: 'text/plain' }

    expect(validateJsonSchemaValue(tool.output.schema, filesystem)).toEqual([])
    expect(validateJsonSchemaValue(tool.output.schema, document)).toEqual([])
    expect(
      validateJsonSchemaValue(tool.output.schema, {
        ...window,
        path: filesystem.path,
        resolved_as: 'literal',
      }),
    ).not.toEqual([])
    expect(
      validateJsonSchemaValue(tool.output.schema, {
        ...window,
        path: filesystem.path,
        version: 'v1',
      }),
    ).not.toEqual([])
    expect(
      validateJsonSchemaValue(tool.output.schema, { ...document, version: 'not-a-file-version' }),
    ).not.toEqual([])
    expect(
      validateJsonSchemaValue(tool.output.schema, {
        ...document,
        version: 'v1',
        resolved_as: 'literal',
      }),
    ).not.toEqual([])
    expect(
      validateJsonSchemaValue(tool.output.schema, {
        ...document,
        version: 'v1',
        resolved_as: 'literal',
        workspace: 'project',
      }),
    ).not.toEqual([])
  })

  it('rejects unknown document addresses instead of probing a node or disk', async () => {
    const { tool } = await serve()

    await expect(tool.execute({ file_path: 'res://docs/missing' }, EXEC)).rejects.toMatchObject({
      code: 'path_invalid',
    })
    await expect(tool.execute({ file_path: 'res://docs/files.md' }, EXEC)).rejects.toMatchObject({
      code: 'path_invalid',
    })
  })

  it('refuses documentation addresses as write and edit targets', async () => {
    const { host } = await serve()
    const agent = host.createAgent('agent-docs-writes')
    const write = host.tool(agent.id, 'write')
    const edit = host.tool(agent.id, 'edit')
    if (write === undefined || edit === undefined) throw new Error('missing file mutation tools')

    await expect(
      write.execute({ file_path: 'res://docs/files', content: 'replacement' }, EXEC),
    ).rejects.toMatchObject({ code: 'path_invalid' })
    await expect(
      edit.execute({ file_path: 'res://docs/files', old_string: 'old', new_string: 'new' }, EXEC),
    ).rejects.toMatchObject({ code: 'path_invalid' })
  })
})
