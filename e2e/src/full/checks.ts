import { toolOutcomes } from '../harness/events.ts'

import type { DshEvent } from '../harness/events.ts'
import type { Check } from '../mode/scenario.ts'

const REQUIRED = [
  'node',
  'workspace',
  'anchor',
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'shell',
  'mcp',
] as const

/** Every tool name the turn called, in order. */
export const toolNames = (events: readonly DshEvent[]): string[] =>
  events
    .filter(
      (event): event is DshEvent & { readonly tool: string } =>
        event.type === 'tool_call' && typeof event.tool === 'string',
    )
    .map((event) => event.tool)

/**
 * What the real-model run has to prove: every tool the checklist names was
 * actually reached, and the turn exited clean.
 */
export function fullChecks(code: number, events: readonly DshEvent[]): Check[] {
  const names = toolNames(events)
  const called = new Set(names)
  const rows = toolOutcomes(events)
  const input = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  const mcp = rows.filter((row) => row.tool === 'mcp').map((row) => input(row.input))
  const mcpList = mcp.filter((entry) => (entry.action ?? 'list') === 'list')
  const mcpDescribe = mcp.filter((entry) => entry.action === 'describe')
  const mcpResource = mcp.filter((entry) => entry.action === 'resource')
  const resultRead = rows.filter((row) => row.tool === 'result').map((row) => input(row.input))
  const shell = rows.filter((row) => row.tool === 'shell').map((row) => input(row.input))
  return [
    [code === 0, `dsh exited ${code}`],
    [called.has('node'), `node was called: ${names.join(', ')}`],
    [called.has('workspace'), 'workspace was called'],
    [called.has('anchor'), 'anchor was called'],
    [called.has('read'), 'read was called'],
    [called.has('write'), 'write was called'],
    [called.has('edit'), 'edit was called'],
    [called.has('glob'), 'glob was called'],
    [called.has('grep'), 'grep was called'],
    [called.has('shell'), 'shell was called'],
    [called.has('result'), 'result was called (job output)'],
    [called.has('job'), 'job was called (list or kill)'],
    [called.has('global'), 'global was called'],
    [called.has('mcp'), 'mcp was called (list, continue, describe, resource)'],
    [
      mcpList.length >= 2 && mcpList.some((entry) => Array.isArray(entry.selector)),
      `mcp list was continued with a selector: ${JSON.stringify(mcpList)}`,
    ],
    [mcpDescribe.length >= 1, 'mcp describe was called'],
    [
      mcpResource.some(
        (entry) =>
          entry.uri === 'memo://full' &&
          Array.isArray(entry.selector) &&
          entry.selector.includes('301-301'),
      ),
      `mcp resource used the requested text window: ${JSON.stringify(mcpResource)}`,
    ],
    [
      shell.some(
        (entry) => typeof entry.command === 'string' && entry.command.includes('seq 1 5000'),
      ),
      'the background job produced a large output',
    ],
    [
      resultRead.some((entry) => Array.isArray(entry.selector) && entry.selector.includes('-20')),
      `result read the stored tail: ${JSON.stringify(resultRead)}`,
    ],
    [REQUIRED.every((name) => called.has(name)), 'every required tool was reached'],
  ]
}
