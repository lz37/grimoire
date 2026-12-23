// This replaces model computation only. Both builds see the same extra MCP
// read of the two fixture servers' last replies; it does not run LSP again.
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
  const replies: { args: Record<string, unknown>; result: ScriptedResult }[] = []
  for (const message of ctx.messages) {
    for (const call of message.toolCalls ?? []) {
      const args: unknown = JSON.parse(call.arguments)
      if (!object(args)) continue
      const mcp = call.tool === 'mcp_tool_call' && args.server === 'owner'
      if ((mcp ? args.tool : call.tool) !== operation) continue
      const result = results.get(call.callId)
      if (args.target !== target || !result || result.tool !== call.tool)
        throw new Error(`Missing, ambiguous or misaddressed ${operation} result`)
      replies.push({ args, result })
    }
  }
  return replies
}

function locations(ctx: TransformContext): Location[] {
  const responses = replies(ctx, 'observed_references')
  const rows = responses[0]?.result.json
  if (responses.length !== 1 || !Array.isArray(rows) || rows.length !== 2)
    throw new Error('Expected both server receipts from one query')
  const good = rows.find((row: unknown) => object(row) && row.mode === 'semantic')
  const failed = rows.find((row: unknown) => object(row) && row.mode === 'broken')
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

function contents(ctx: TransformContext) {
  const files = new Map<string, string[]>()
  for (const { args, result } of replies(ctx, 'read')) {
    if (typeof args.path !== 'string' || files.has(args.path))
      throw new Error('Ambiguous source file')
    files.set(args.path, result.content.split(/\r?\n/u))
  }
  return locations(ctx).map((location) => {
    const content = files.get(location.path)?.[location.line - 1]
    if (!content || !content.startsWith('OWNER_KEY', location.column - 1))
      throw new Error('Reference does not match the document')
    return { ...location, content }
  })
}

function select<T>(items: T[], index: unknown) {
  if (index === undefined) return { calls: items }
  if (typeof index !== 'number' || !items[index]) throw new Error('Missing impact input')
  return items[index]
}

export const transforms = {
  impactRead(ctx: TransformContext) {
    const { target, index } = input(ctx)
    const paths = new Set(locations(ctx).map((location) => location.path))
    return select(
      [...paths].map((path) => ({ tool: 'read', args: { target, path, selector: ['raw'] } })),
      index,
    )
  },
  impactReply(ctx: TransformContext) {
    const { target, index } = input(ctx)
    return select(
      contents(ctx).map(({ content }) => ({
        tool: 'mcp_tool_call',
        args: {
          target,
          server: 'owner',
          tool: 'owner',
          arguments: { text: content },
          timeout: 5000,
        },
      })),
      index,
    )
  },
  impactWrite(ctx: TransformContext) {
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
    const references = contents(ctx).map((row) => {
      const owner = owners.get(row.content)
      if (owner === undefined) throw new Error('Missing ownership response')
      return { ...row, owner }
    })
    return {
      tool: 'write',
      args: {
        target,
        path: 'impact.json',
        content: `${JSON.stringify({ references }, null, 2)}\n`,
      },
    }
  },
}
