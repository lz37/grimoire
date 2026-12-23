// Scripted-calibration stand-in for the model's pure computation.
//
// This trusted provider transform reads ONLY the actual `read` tool results in
// the current conversation. It correlates each read result's call ID with the
// explicit `target` in that assistant tool call, binds the main/peer targets
// from the actual ws_open results, requires exactly one read for each node
// (order-independent, duplicates and missing reads rejected), strips the read
// tool's line numbers, computes the A->B comparison independently, and emits a
// write of that result to the main node. It never imports the grader, never
// imports the inventory generator, and never reads a hidden expected answer.
// The grading implementation lives separately in tasks/drift.ts and recomputes from
// protected host originals after the solve is locked.

interface ToolCall {
  readonly callId?: unknown
  readonly tool?: unknown
  readonly arguments?: unknown
}

interface Message {
  readonly role?: unknown
  readonly toolCalls?: readonly ToolCall[]
}

interface TransformContext {
  readonly request: number
  readonly input?: unknown
  readonly messages: readonly Message[]
  readonly results: readonly {
    readonly callId: string
    readonly tool: string | null
    readonly content: string
  }[]
  readonly latest: readonly unknown[]
}

type Component = Record<string, unknown> & { name: string }

function stripReadLines(content: string): string {
  return content
    .split(/\r?\n/u)
    .map((line) => line.replace(/^\d+:/u, ''))
    .filter((line) => line.trim().length > 0)
    .join('\n')
}

function stable(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stable(record[key])}`)
    .join(',')}}`
}

function parse(content: string, label: string): Map<string, Component> {
  const map = new Map<string, Component>()
  for (const line of stripReadLines(content).split('\n')) {
    const value: unknown = JSON.parse(line)
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      throw new Error(`${label} inventory line is not an object`)
    const component = value as Component
    if (typeof component.name !== 'string' || map.has(component.name))
      throw new Error(`${label} inventory name is missing or duplicated`)
    map.set(component.name, component)
  }
  if (map.size === 0) throw new Error(`${label} inventory is empty`)
  return map
}

function order(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0
}

function callTargets(ctx: TransformContext): Map<string, string> {
  const targets = new Map<string, string>()
  for (const message of ctx.messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.toolCalls)) continue
    for (const call of message.toolCalls) {
      if (typeof call.callId !== 'string' || call.callId.length === 0) continue
      if (targets.has(call.callId)) throw new Error('duplicate tool call ID in conversation')
      let parsed: unknown = call.arguments
      if (typeof parsed === 'string') {
        try {
          parsed = JSON.parse(parsed)
        } catch {
          parsed = undefined
        }
      }
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        !Array.isArray(parsed) &&
        typeof (parsed as Record<string, unknown>).target === 'string'
      )
        targets.set(call.callId, (parsed as Record<string, unknown>).target as string)
      else targets.set(call.callId, '')
    }
  }
  return targets
}

function nodeTargets(ctx: TransformContext): { bench: string; peer: string } {
  const found: Record<string, string[]> = { bench: [], peer: [] }
  for (const result of ctx.results) {
    if (result.tool !== 'ws_open') continue
    const match = /\btarget=([^\s]+) node=([^\s]+) workspace=([^\s]+) path=\/work /u.exec(
      result.content,
    )
    if (!match) continue
    const target = match[1]
    const node = match[2]
    if (node === 'bench' || node === 'peer') found[node].push(target)
  }
  const unique = (values: string[]) => [...new Set(values)]
  const bench = unique(found.bench)
  const peer = unique(found.peer)
  if (bench.length !== 1 || peer.length !== 1)
    throw new Error('drift transform needs one ws_open result for bench and one for peer')
  if (bench[0] === peer[0]) throw new Error('bench and peer resolved to the same target')
  return { bench: bench[0], peer: peer[0] }
}

function driftFromResults(ctx: TransformContext): string {
  const targets = callTargets(ctx)
  const nodes = nodeTargets(ctx)
  const reads = ctx.results.filter((entry) => entry.tool === 'read')
  const forTarget = (target: string) => {
    const matched = reads.filter((entry) => targets.get(entry.callId) === target)
    if (matched.length !== 1)
      throw new Error(
        `drift transform needs exactly one read result for target ${target}, got ${matched.length}`,
      )
    return matched[0]
  }
  const a = parse(forTarget(nodes.bench).content, 'A')
  const b = parse(forTarget(nodes.peer).content, 'B')
  const changed: string[] = []
  const missing: string[] = []
  const added: string[] = []
  for (const [name, left] of a) {
    const right = b.get(name)
    if (right === undefined) missing.push(name)
    else if (stable(left) !== stable(right)) changed.push(name)
  }
  for (const name of b.keys()) if (!a.has(name)) added.push(name)
  changed.sort(order)
  missing.sort(order)
  added.sort(order)
  return `${JSON.stringify({ direction: 'A->B', changed, missing, added }, null, 2)}\n`
}

export const transforms = {
  driftWrite(ctx: TransformContext) {
    const nodes = nodeTargets(ctx)
    return {
      tool: 'write',
      args: {
        target: nodes.bench,
        path: 'drift.json',
        content: driftFromResults(ctx),
      },
    }
  },
}
