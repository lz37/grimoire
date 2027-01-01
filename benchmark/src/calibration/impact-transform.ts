// This replaces model computation only. Baseline calibration uses the extra
// MCP read of the two fixture servers' last replies; paired direct calibration
// derives locations from the actual rendered lsp_references answer instead.
import { object } from 'e2e/harness/arguments'

import type { ScriptedResult, TransformContext } from 'e2e/harness/scripted'

interface Location {
  path: string
  line: number
  column: number
}

function input(ctx: TransformContext) {
  if (!object(ctx.input) || typeof ctx.input.target !== 'string')
    throw new Error('Missing impact target')
  return { target: ctx.input.target, index: ctx.input.index }
}

function replies(ctx: TransformContext, operation: string) {
  const { target } = input(ctx)
  const results = new Map(ctx.results.map((result) => [result.callId, result]))
  const matches: { args: Record<string, unknown>; result: ScriptedResult }[] = []
  for (const message of ctx.messages) {
    for (const call of message.toolCalls ?? []) {
      const args: unknown = JSON.parse(call.arguments)
      if (!object(args)) continue
      const mcp = call.tool === 'mcp_tool_call' && args.server === 'owner'
      if ((mcp ? args.tool : call.tool) !== operation) continue
      const result = results.get(call.callId)
      if (args.target !== target || !result || result.tool !== call.tool)
        throw new Error(`Missing, ambiguous or misaddressed ${operation} result`)
      matches.push({ args, result })
    }
  }
  return matches
}

function locations(ctx: TransformContext): Location[] {
  const responses = replies(ctx, 'observed_references')
  const rows = responses[0]?.result.json
  if (responses.length !== 1 || !Array.isArray(rows) || rows.length !== 2)
    throw new Error('Expected both server receipts from one query')
  const good: unknown = rows.find((row: unknown) => object(row) && row.mode === 'semantic')
  const failed: unknown = rows.find((row: unknown) => object(row) && row.mode === 'broken')
  if (!object(good) || !Array.isArray(good.result) || !object(failed) || !object(failed.error))
    throw new Error('Expected a successful and a failed reference service')
  const unique = new Map<string, Location>()
  for (const entry of good.result as unknown[]) {
    if (
      !object(entry) ||
      typeof entry.uri !== 'string' ||
      !/^file:\/\/\/work\/src\/[\w.-]+\.mjs$/u.test(entry.uri) ||
      !object(entry.range)
    )
      throw new Error('Unexpected location outside the project')
    const start = entry.range.start
    if (!object(start) || typeof start.line !== 'number' || typeof start.character !== 'number')
      throw new Error('Invalid location')
    // The synthetic files are ASCII. Raw LSP offsets start at zero.
    const path = entry.uri.slice('file:///work/'.length)
    const line = start.line + 1
    const column = start.character + 1
    unique.set(`${path}:${line}:${column}`, { path, line, column })
  }
  return [...unique.values()].sort((a, b) =>
    a.path === b.path ? a.line - b.line || a.column - b.column : a.path < b.path ? -1 : 1,
  )
}

function directLocations(ctx: TransformContext): Location[] {
  const responses = replies(ctx, 'lsp_references')
  if (responses.length !== 1) throw new Error('Expected exactly one lsp_references result')
  const [{ args, result }] = responses
  if (
    args.path !== 'src/registry.mjs' ||
    args.line !== 1 ||
    args.column !== 14 ||
    args.include_declaration === false
  )
    throw new Error('Unexpected lsp_references request')
  const lines: string[] = []
  for (const raw of result.content.split(/\r?\n/u)) {
    const numbered = /^\d+:(.*)$/u.exec(raw)
    const line = numbered ? (numbered[1] ?? '') : raw
    if (line.startsWith('↳') && lines.length > 0) {
      lines[lines.length - 1] = `${lines.at(-1) ?? ''}${line.slice(1)}`
      continue
    }
    lines.push(line)
  }
  const unique = new Map<string, Location>()
  for (const line of lines) {
    const match = /^\|\s*([^|]+?)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|$/u.exec(line)
    if (match === null) continue
    const file = match[1] ?? ''
    if (!/^src\/[\w.-]+\.mjs$/u.test(file))
      throw new Error('Unexpected location outside the project')
    const lineNumber = Number(match[2])
    const column = Number(match[3])
    if (
      !Number.isSafeInteger(lineNumber) ||
      lineNumber < 1 ||
      !Number.isSafeInteger(column) ||
      column < 1
    )
      throw new Error('Invalid location')
    unique.set(`${file}:${lineNumber}:${column}`, { path: file, line: lineNumber, column })
  }
  if (unique.size === 0) throw new Error('Expected rendered reference locations')
  return [...unique.values()].sort((a, b) =>
    a.path === b.path ? a.line - b.line || a.column - b.column : a.path < b.path ? -1 : 1,
  )
}

function contents(ctx: TransformContext, locs: Location[]) {
  const files = new Map<string, string[]>()
  for (const { args, result } of replies(ctx, 'read')) {
    if (typeof args.path !== 'string' || files.has(args.path))
      throw new Error('Ambiguous source file')
    files.set(args.path, result.content.split(/\r?\n/u))
  }
  return locs.map((location) => {
    const content = files.get(location.path)?.[location.line - 1]
    if (!content || !content.startsWith('OWNER_KEY', location.column - 1))
      throw new Error('Reference does not match the document')
    return { ...location, content }
  })
}

function readCalls(ctx: TransformContext, locs: Location[]) {
  const { target } = input(ctx)
  const paths = new Set(locs.map((location) => location.path))
  return [...paths].map((path) => ({ tool: 'read', args: { target, path, selector: ['raw'] } }))
}

function replyCalls(ctx: TransformContext, locs: Location[]) {
  const { target } = input(ctx)
  return contents(ctx, locs).map(({ content }) => ({
    tool: 'mcp_tool_call',
    args: {
      target,
      server: 'owner',
      tool: 'owner',
      arguments: { text: content },
      timeout_ms: 5000,
    },
  }))
}

function writeCall(ctx: TransformContext, locs: Location[]) {
  const { target } = input(ctx)
  const owners = new Map<string, string>()
  for (const { args, result } of replies(ctx, 'owner')) {
    const text = object(args.arguments) && args.arguments.text
    const answer = result.json
    if (
      typeof text !== 'string' ||
      owners.has(text) ||
      !object(answer) ||
      answer.text !== text.trim() ||
      typeof answer.owner !== 'string'
    )
      throw new Error('Uncorrelated ownership response')
    owners.set(text, answer.owner)
  }
  const references = contents(ctx, locs).map(({ path, line, column, content }) => {
    const owner = owners.get(content)
    if (owner === undefined) throw new Error('Missing ownership response')
    return { path, line, column, content, owner }
  })
  return {
    tool: 'write',
    args: {
      target,
      path: 'impact.json',
      content: `${JSON.stringify({ references }, null, 2)}\n`,
    },
  }
}

function select<T>(items: T[], index: unknown) {
  if (index === undefined) return { calls: items }
  if (typeof index !== 'number' || !items[index]) throw new Error('Missing impact input')
  return items[index]
}

export const transforms = {
  impactRead(ctx: TransformContext) {
    const { index } = input(ctx)
    return select(readCalls(ctx, locations(ctx)), index)
  },
  impactReply(ctx: TransformContext) {
    const { index } = input(ctx)
    return select(replyCalls(ctx, locations(ctx)), index)
  },
  impactWrite(ctx: TransformContext) {
    return writeCall(ctx, locations(ctx))
  },
  pairedImpactRead(ctx: TransformContext) {
    const { index } = input(ctx)
    return select(readCalls(ctx, directLocations(ctx)), index)
  },
  pairedImpactReply(ctx: TransformContext) {
    const { index } = input(ctx)
    return select(replyCalls(ctx, directLocations(ctx)), index)
  },
  pairedImpactWrite(ctx: TransformContext) {
    return writeCall(ctx, directLocations(ctx))
  },
}
