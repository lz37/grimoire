// Trusted scripted-provider probe for the stored-result read contract. It reads
// only actual tool receipts: the shell receipt supplies the logical result
// address, and the first read's receipt supplies the next selector. The after
// arm always uses read(target:result); the before arm may follow either old or
// new receipt spelling, never a model answer or a grader import.

import { object } from 'e2e/harness/arguments'

import type { TransformContext } from 'e2e/harness/scripted'

interface ReadAddress {
  readonly tool: 'read' | 'result_read'
  readonly target: string
  readonly path?: string
  readonly id?: string
  readonly selector: string[]
}

function parseField(body: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}:\\s*("(?:[^"\\\\]|\\\\.)*")`, 'u').exec(body)
  if (!match) return undefined
  try {
    const value: unknown = JSON.parse(match[1])
    return typeof value === 'string' ? value : undefined
  } catch {
    return undefined
  }
}

function parseSelector(body: string): string[] | undefined {
  const match = /\bselector:\s*(\[[^\]]*\])/u.exec(body)
  if (!match) return undefined
  try {
    const value: unknown = JSON.parse(match[1])
    if (!Array.isArray(value)) return undefined
    const parts: string[] = []
    for (const item of value) {
      if (typeof item !== 'string') return undefined
      parts.push(item)
    }
    return parts
  } catch {
    return undefined
  }
}

function parseAddress(tool: string, body: string): ReadAddress {
  const target = parseField(body, 'target')
  const selector = parseSelector(body)
  if (!target || !selector) throw new Error('Stored result hint lacks target or selector')
  if (tool === 'read') {
    const path = parseField(body, 'path')
    if (!path || !/^[0-9a-f]{32}$/u.test(path) || target !== 'result')
      throw new Error('New stored result hint does not name an opaque result path')
    return { tool: 'read', target, path, selector }
  }
  if (tool === 'result_read') {
    const id = parseField(body, 'id')
    if (!id) throw new Error('Legacy stored result hint lacks an id')
    return { tool: 'result_read', target, id, selector }
  }
  throw new Error('Unrecognized stored result hint tool')
}

function parseHint(content: string, marker: 'read with' | 'next:'): ReadAddress {
  const pattern =
    marker === 'next:'
      ? /(?:^|\n)next:\s+(read|result_read)\s+(\{[^\n]*\})/u
      : /\bread with (read|result_read)\s+(\{[^\n]*\})/u
  const match = pattern.exec(content)
  if (!match) throw new Error(`Stored result receipt lacks ${marker} hint`)
  return parseAddress(match[1], match[2])
}

function listContains(content: string, id: string) {
  return content.split(/\r?\n/u).some((line) => {
    const row = line.replace(/^\d+:/u, '')
    return row
      .split('|')
      .slice(1, -1)
      .some((cell) => cell.trim() === id)
  })
}

function verifyListMembership(ctx: TransformContext, hint: ReadAddress) {
  const id = hint.tool === 'read' ? hint.path : hint.id
  if (!id) throw new Error('Stored result hint has no identity')
  for (let index = ctx.results.length - 1; index >= 0; index--) {
    const result = ctx.results[index]
    if (hint.tool === 'read') {
      if (result.tool !== 'read') continue
      if (listContains(result.content, id)) return
      if (result.content.includes('| Result | Status | Lines | Bytes |'))
        throw new Error('Result list does not contain the hinted identity')
    } else if (result.tool === 'result_ls') {
      if (listContains(result.content, id)) return
      throw new Error('Result list does not contain the hinted identity')
    }
  }
  throw new Error('No result list receipt validates the hinted identity')
}

function requiredReadTool(ctx: TransformContext): 'read' | undefined {
  return object(ctx.input) && ctx.input.arm === 'after' ? 'read' : undefined
}

function latestShellAddress(ctx: TransformContext, requiredTool?: 'read'): ReadAddress {
  for (let index = ctx.results.length - 1; index >= 0; index--) {
    const result = ctx.results[index]
    if (result.tool !== 'shell') continue
    if (!/\bread with (?:read|result_read)\s+\{/u.test(result.content)) continue
    const hint = parseHint(result.content, 'read with')
    if (requiredTool !== undefined && hint.tool !== requiredTool) continue
    return hint
  }
  if (requiredTool === 'read')
    throw new Error('After arm requires a read(target:"result") stored result hint')
  throw new Error('No shell result carries a stored result hint')
}

function previousReadAddress(
  ctx: TransformContext,
  requiredTool?: 'read',
): (ReadAddress & { callId: string }) | undefined {
  for (let message = ctx.messages.length - 1; message >= 0; message--) {
    const entry = ctx.messages[message]
    if (entry.role !== 'assistant') continue
    for (const call of entry.toolCalls ?? []) {
      let args: unknown
      try {
        args = JSON.parse(call.arguments)
      } catch {
        continue
      }
      if (!object(args)) continue
      if (
        call.tool === 'read' &&
        args.target === 'result' &&
        typeof args.path === 'string' &&
        /^[0-9a-f]{32}$/u.test(args.path)
      ) {
        const selector = Array.isArray(args.selector)
          ? args.selector.filter((item): item is string => typeof item === 'string')
          : []
        return { callId: call.callId, tool: 'read', target: 'result', path: args.path, selector }
      }
      if (
        requiredTool !== 'read' &&
        call.tool === 'result_read' &&
        typeof args.id === 'string' &&
        args.id.length > 0 &&
        typeof args.target === 'string'
      ) {
        const selector = Array.isArray(args.selector)
          ? args.selector.filter((item): item is string => typeof item === 'string')
          : []
        return {
          callId: call.callId,
          tool: 'result_read',
          target: args.target,
          id: args.id,
          selector,
        }
      }
    }
  }
  return undefined
}

export const transforms = {
  resultList(ctx: TransformContext) {
    const hint = latestShellAddress(ctx, requiredReadTool(ctx))
    return hint.tool === 'read'
      ? { tool: 'read', args: { target: 'result', path: '.' } }
      : { tool: 'result_ls', args: { target: hint.target } }
  },
  resultRead(ctx: TransformContext) {
    const hint = latestShellAddress(ctx, requiredReadTool(ctx))
    verifyListMembership(ctx, hint)
    return hint.tool === 'read'
      ? { tool: 'read', args: { target: 'result', path: hint.path } }
      : { tool: 'result_read', args: { target: hint.target, id: hint.id } }
  },
  resultNext(ctx: TransformContext) {
    const previous = previousReadAddress(ctx, requiredReadTool(ctx))
    if (!previous) throw new Error('No previous stored result read to continue')
    let next: ReadAddress | undefined
    for (let index = ctx.results.length - 1; index >= 0; index--) {
      const result = ctx.results[index]
      if (result.callId !== previous.callId) continue
      if (next !== undefined || result.tool !== previous.tool)
        throw new Error('Ambiguous stored result read receipt')
      if (!/(?:^|\n)next:\s+(?:read|result_read)\s+\{/u.test(result.content))
        throw new Error('Stored result read receipt lacks next page')
      next = parseHint(result.content, 'next:')
    }
    if (!next) throw new Error('Stored result read receipt lacks next page')
    if (next.tool !== previous.tool || next.target !== previous.target)
      throw new Error('Continuation changed result tool or target')
    if (previous.tool === 'read' && next.path !== previous.path)
      throw new Error('Continuation changed result path')
    if (previous.tool === 'result_read' && next.id !== previous.id)
      throw new Error('Continuation changed legacy result id')
    if (JSON.stringify(next.selector) === JSON.stringify(previous.selector))
      throw new Error('Continuation did not replace the selector')
    return next.tool === 'read'
      ? {
          tool: 'read',
          args: { target: 'result', path: next.path, selector: next.selector },
        }
      : {
          tool: 'result_read',
          args: { target: next.target, id: next.id, selector: next.selector },
        }
  },
}
