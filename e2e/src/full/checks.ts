import { toolOutcomes } from '../harness/events.ts'

import type { DshEvent } from '../harness/events.ts'
import type { Check } from '../mode/scenario.ts'

const REQUIRED = [
  'node_ls',
  'ws_open',
  'set_default_target',
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'shell',
  'mcp_ls',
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
  const inputsOf = (tool: string): Record<string, unknown>[] =>
    rows.filter((row) => row.tool === tool).map((row) => input(row.input))
  const mcpList = inputsOf('mcp_ls')
  const catalog = rows.filter((row) => row.tool === 'mcp_ls')
  const firstCatalog = catalog.findIndex((row) => {
    const { target, server, selector } = input(row.input)
    return (
      row.status === 'completed' &&
      typeof target === 'string' &&
      target.startsWith('ws:') &&
      server === 'full' &&
      JSON.stringify(selector) === '["folded:1-34"]' &&
      row.result.includes(
        `next: mcp_ls { target: ${JSON.stringify(target)}, server: "full", selector: ["folded:35-36"] }`,
      )
    )
  })
  const continuedCatalog =
    firstCatalog >= 0 &&
    catalog
      .slice(firstCatalog + 1)
      .some(
        (row) =>
          row.status === 'completed' &&
          input(row.input).server === 'full' &&
          input(row.input).target === input(catalog[firstCatalog].input).target &&
          JSON.stringify(input(row.input).selector) === '["folded:35-36"]' &&
          row.result.includes('| full | tool-34 |'),
      )
  const mcpDescribe = inputsOf('mcp_tool_describe')
  const mcpResource = inputsOf('mcp_res')
  const resultRead = inputsOf('result_read')
  const shell = inputsOf('shell')
  const globalWrites = inputsOf('write').filter((entry) => entry.target === 'global')
  const globalReads = inputsOf('read').filter((entry) => entry.target === 'global')
  return [
    [code === 0, `dsh exited ${code}`],
    [called.has('node_ls'), `node_ls was called: ${names.join(', ')}`],
    [called.has('ws_open'), 'ws_open was called'],
    [called.has('set_default_target'), 'set_default_target was called'],
    [called.has('read'), 'read was called'],
    [called.has('write'), 'write was called'],
    [called.has('edit'), 'edit was called'],
    [called.has('glob'), 'glob was called'],
    [called.has('grep'), 'grep was called'],
    [called.has('shell'), 'shell was called'],
    [called.has('result_read'), 'result_read was called (job output)'],
    [called.has('job_ls'), 'job_ls was called'],
    [called.has('job_kill'), 'job_kill was called'],
    [
      globalWrites.length > 0 && globalReads.some((entry) => entry.path === 'AGENTS.md'),
      `the global file was written and read back: ${JSON.stringify(globalWrites)}`,
    ],
    [called.has('mcp_ls'), 'mcp_ls was called'],
    [continuedCatalog, `mcp_ls was continued with a selector: ${JSON.stringify(mcpList)}`],
    [mcpDescribe.length >= 1, 'mcp_tool_describe was called'],
    [
      mcpResource.some(
        (entry) =>
          entry.uri === 'memo://full' &&
          Array.isArray(entry.selector) &&
          entry.selector.includes('301-301'),
      ),
      `mcp_res used the requested text window: ${JSON.stringify(mcpResource)}`,
    ],
    [
      shell.some(
        (entry) => typeof entry.command === 'string' && entry.command.includes('seq 1 5000'),
      ),
      'the background job produced a large output',
    ],
    [
      resultRead.some((entry) => Array.isArray(entry.selector) && entry.selector.includes('-20')),
      `result_read read the stored tail: ${JSON.stringify(resultRead)}`,
    ],
    [REQUIRED.every((name) => called.has(name)), 'every required tool was reached'],
  ]
}
