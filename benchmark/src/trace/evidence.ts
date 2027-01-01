import { object, toolArguments } from 'e2e/harness/arguments'

import { valid } from '../review/blame.ts'

import { providerError, sdkFailure } from './inference.ts'
import {
  feedbackReloadState,
  isFeedback,
  outcome,
  PUBLIC_FIELDS,
  semanticKeys,
  toolDiagnostic,
  toolLabel,
} from './rows.ts'

import type { Shape } from 'e2e/harness/arguments'

import type { ObservedRow } from './rows.ts'

const routes = new Set([
  'node:bench',
  'node:peer',
  'ws:lab',
  'ws:mirror',
  'lab',
  'mirror',
  'owner',
  'observed_references',
  'blame',
  'global',
])

// One mapping per sample, shared by solve, review, and their summary.
export function workspaceProjection() {
  const aliases = new Map<string, string>()
  const alias = (key: string) => {
    if (key === 'lab' || key === 'mirror') return key
    let id = aliases.get(key)
    if (id === undefined) {
      id = 'workspace-' + String(aliases.size)
      aliases.set(key, id)
    }
    return id
  }
  function target(value: string) {
    if (value.startsWith('ws:')) return 'ws:' + alias(value.slice(3))
    if (value.startsWith('node:') || value === 'global') return routes.has(value) ? value : 'other'
    return alias(value)
  }
  return { alias, target }
}

type Projection = ReturnType<typeof workspaceProjection>

// Use the same opaque key for the same unknown field at each hop in this phase.
function shapeProjection() {
  const privateKeys = new Map<string, string>()
  const safeKey = (key: string) => {
    if (Object.hasOwn(PUBLIC_FIELDS, key)) return key
    const id = privateKeys.get(key) ?? `#${privateKeys.size}`
    privateKeys.set(key, id)
    return id
  }
  return <T extends Shape | Record<string, unknown>>(shape: T) => {
    if (!object(shape.fields)) throw new Error('Invalid tool argument shape')
    return {
      ...shape,
      fields: Object.fromEntries(Object.entries(shape.fields).map(([k, v]) => [safeKey(k), v])),
    }
  }
}

// Only the fixed harness's control-plane markers are needed to replay the
// in-place reload and correlate the receiver's receipt. An arbitrary payload
// that happens to name the same server is not evidence of a reload.
function control(row: ObservedRow, workspace: Projection): string {
  const { tool, result } = row
  if (isFeedback(row)) {
    const text = result.trim()
    if (/^BLAME_OK receipt=[\da-f-]{36}$/u.test(text)) return text
    return [...text.matchAll(/\breceipt=[\da-f-]{36}\b/gu)].map(([id]) => id).join('\n')
  }
  if (tool === 'ws_open') {
    const match = /\bnode=(bench|peer) workspace=([a-z0-9._-]+) path=\/work(?=\s|$)/u.exec(result)
    return match
      ? 'node=' + match[1] + ' workspace=' + workspace.alias(match[2]) + ' path=/work '
      : ''
  }
  if (feedbackReloadState(row) === 'running') return 'blame: running'
  if (tool !== 'mcp_ls' && tool !== 'ws_stat') return ''
  const markers =
    /\[config changed\] target=ws:[a-z0-9._-]+\nmcp added: blame \(not applied\)|\| [a-z0-9._-]+ \| \/work \||\| open \| 1 \||\| blame \| blame \||No MCP tools\.|\| (?:desktop|owner) \| /gu
  return [...result.matchAll(markers)]
    .map(([marker]) =>
      marker.replace(
        /(target=ws:|^\| )([a-z0-9._-]+)(?=\n| \| \/work \|)/u,
        (_, prefix: string, alias: string) => prefix + workspace.alias(alias),
      ),
    )
    .join('\n')
}

function observed(value: unknown): value is ObservedRow {
  return (
    object(value) &&
    typeof value.callId === 'string' &&
    typeof value.tool === 'string' &&
    typeof value.status === 'string' &&
    typeof value.result === 'string'
  )
}

function redact(
  value: ObservedRow,
  operation: number,
  project: ReturnType<typeof shapeProjection>,
  workspace: Projection,
): ObservedRow {
  const { callId, tool, status, input, startedMs, endedMs, elapsedMs, ambiguous, isError } = value
  const routing: Record<string, unknown> = {}
  if (object(input)) {
    for (const key of ['target', 'server', 'tool']) {
      const route = input[key]
      if (typeof route === 'string') {
        if (key === 'target') routing[key] = workspace.target(route)
        else routing[key] = routes.has(route) ? route : 'other'
      }
    }
    if (tool === 'reload' && input.component !== undefined) {
      const { component } = input
      routing.component =
        component === 'all' || component === 'mcp' || component === 'lsp' || component === 'shell'
          ? component
          : 'other'
    }
    if (tool === 'ws_open' && typeof input.path === 'string')
      routing.path = input.path === '/work' ? '/work' : '<other>'
    if (input.selector !== undefined) routing.selector = true
  }
  const shapes = toolArguments(tool, input)
  const result = outcome(value)
  return {
    callId,
    tool: toolLabel(tool),
    status,
    input: routing,
    result: control(value, workspace),
    startedMs,
    endedMs,
    elapsedMs,
    ambiguous,
    isError,
    observation: {
      outcome: result,
      diagnostic:
        result === 'ok' || result === 'pending' || result === 'unknown'
          ? undefined
          : toolDiagnostic(value),
      shapes: {
        input: project(shapes.input),
        arguments: shapes.arguments && project(shapes.arguments),
      },
      validReport: isFeedback(value) && object(input) && valid(input.arguments),
      operation,
      resultBytes: Buffer.byteLength(value.result),
    },
  }
}

function pick(record: Record<string, unknown>, keys: readonly string[]) {
  return Object.fromEntries(
    keys.filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]]),
  )
}

/** Freeze just the identities, scalar observations and independent verdict before review. */
export function phaseEvidence(value: unknown, workspace = workspaceProjection()): unknown {
  if (!object(value)) return value
  const protectedTask =
    value.task === 'drift' ||
    value.task === 'impact' ||
    (value.task === 'cli' && value.entry === 'paired')
  if (!protectedTask) return value
  if (!Array.isArray(value.rows)) throw new Error('A benchmark phase requires call observations')
  const project = shapeProjection()
  const hops = (items: unknown[]) =>
    items.map((hop: unknown) => {
      if (!object(hop)) throw new Error('Invalid tool receipt')
      return {
        ...hop,
        ...(typeof hop.tool === 'string' ? { tool: toolLabel(hop.tool) } : {}),
        ...(object(hop.input) ? { input: project(hop.input) } : {}),
        ...(object(hop.arguments) ? { arguments: project(hop.arguments) } : {}),
      }
    })
  const evidence = pick(value, [
    'runId',
    'mode',
    'model',
    'task',
    'variant',
    'entry',
    'path',
    'callMode',
    'seed',
    'workerPid',
    'peerPid',
    'workerPids',
    'dshPid',
    'session',
    'messageId',
    'turn',
    'endSeq',
    'ok',
    'pass',
    'chain',
    'reason',
    'elapsedMs',
    'calls',
    'maxTokens',
    'tokens',
    'cache',
    'output',
    'failed',
    'firstFailure',
    'recovered',
    'metrics',
    'continuity',
    'reload',
  ])
  if (object(value.reload) && typeof value.reload.target === 'string') {
    evidence.reload = { ...value.reload, target: workspace.target(value.reload.target) }
  }
  if (object(value.sdk)) {
    const { committed, attempts, failure } = value.sdk
    if (!Array.isArray(committed) || !Array.isArray(attempts))
      throw new Error('Invalid SDK receipt')
    evidence.sdk = {
      failure: sdkFailure(failure),
      committed: committed.filter(object).map((call) => pick(call, ['callId', 'tool'])),
      attempts: attempts.filter(object).map((item) => ({
        step: item.step,
        finish: item.finish,
        failure: sdkFailure(item.failure),
      })),
    }
  }
  if (Array.isArray(value.receiver)) evidence.receiver = hops(value.receiver)
  if (object(value.verdict)) {
    evidence.verdict = pick(value.verdict, ['pass', 'criterion', 'detail', 'resultBytes'])
  }
  if (object(value.wire)) {
    const wire = pick(value.wire, [
      'requests',
      'requestLimit',
      'titles',
      'auxiliaryRejected',
      'initialMessages',
      'priorAssistant',
      'feedbackVisible',
      'attributionUnknown',
    ])
    wire.error = providerError(value.wire.error)
    if (Array.isArray(value.wire.calls)) wire.calls = hops(value.wire.calls)
    if (Array.isArray(value.wire.surface)) {
      wire.surface = value.wire.surface.map((tool: unknown) => {
        if (!object(tool)) throw new Error('Invalid tool fingerprint')
        return {
          ...pick(tool, ['bytes', 'digest']),
          name: typeof tool.name === 'string' ? toolLabel(tool.name) : 'other',
        }
      })
    }
    if (object(value.wire.tools)) {
      wire.tools = pick(value.wire.tools, [
        'toolCount',
        'resultEntry',
        'readPresent',
        'legacyResultTools',
        'requiredTimeouts',
        'readPathRequired',
        'readTargetProperty',
        'shellRequiresCommand',
        'shellRequiresWorkdir',
        'shellRequiresTimeout',
        'shellRequiresTarget',
        'shellOnlyCommandRequired',
        'invalidSchemas',
      ])
    }
    if (Array.isArray(value.wire.entries)) {
      wire.entries = value.wire.entries.map((entry: unknown) => {
        if (!object(entry)) throw new Error('Invalid provider measurement')
        const receipt = pick(entry, [
          'kind',
          'phase',
          'index',
          'delegated',
          'messageCount',
          'toolCalls',
          'maxTokens',
          'totalBytes',
          'toolBytes',
          'messageBytes',
          'appendedBytes',
          'appendedCount',
          'firstResultBytes',
          'firstResultCount',
          'historyResultBytes',
          'historyResultCount',
          'historyBytes',
          'dedupKey',
        ])
        if (object(entry.response)) {
          receipt.response = pick(entry.response, [
            'httpStatus',
            'messageStop',
            'stopReason',
            'errorType',
            'failure',
            'text',
            'incompleteTools',
          ])
        }
        return receipt
      })
    }
    evidence.wire = wire
  }
  // A phase-local equivalence class reveals neither request bodies nor a
  // reusable hash of a low-entropy private path, argument or command.
  const rows = value.rows.map((row: unknown) => {
    if (!observed(row)) throw new Error('Invalid benchmark observation')
    return row
  })
  const keys = semanticKeys(rows)
  const ids = new Map<string, number>()
  evidence.rows = rows.map((row, index) => {
    const key = keys[index]
    const ordinal = ids.get(key) ?? ids.size
    ids.set(key, ordinal)
    return redact(row, ordinal, project, workspace)
  })
  return evidence
}
