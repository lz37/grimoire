import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { endpoint } from './endpoint.ts'
import { logRoot, nodeTarget, execute } from './profile.ts'

import type { ToolRow } from '../harness/events.ts'

import type { Endpoint, Transport } from './endpoint.ts'
import type { Case } from './profile.ts'

export type RowCheck = (row: ToolRow) => void

export function assertStarts(peer: Endpoint, expected: number) {
  const method = peer.transport === 'json' ? 'server/discover' : 'initialize'
  assert.equal(
    peer.receipts.filter((r) => r.method === method).length,
    expected,
    `${peer.marker}: ${method}`,
  )
  if (peer.transport === 'legacy') {
    assert.equal(
      peer.receipts.filter((r) => r.event === 'endpoint').length,
      expected,
      `${peer.marker}: SSE opened`,
    )
    assert.equal(
      peer.receipts.filter((r) => r.event === 'closed').length,
      expected,
      `${peer.marker}: SSE released`,
    )
  }
}

/** Atomic rewrite of one workspace's `.mcp.json`. */
export function workspaceConfig(test: Case, name: string, mcpServers: Record<string, unknown>) {
  const root = path.join(test.dir, name)
  fs.mkdirSync(root, { recursive: true })
  const file = path.join(root, '.mcp.json')
  fs.writeFileSync(`${file}.new`, JSON.stringify({ mcpServers }))
  fs.renameSync(`${file}.new`, file)
}

export async function serve(
  test: Case,
  marker: string,
  transport: Transport,
  onEcho?: () => void | Promise<void>,
  inspectInputSchema?: Record<string, unknown>,
) {
  const peer = await endpoint(
    path.join(logRoot, test.id, `${marker}.ndjson`),
    marker,
    transport,
    onEcho,
    inspectInputSchema,
  )
  test.endpoints.push(peer)
  return peer
}

export interface PlanOptions {
  readonly childTask?: string
}

/**
 * A scripted turn with parent row checks and optional child steps. Parent rows
 * are the only rows dsh publishes on its `--json` stream; child outcomes are
 * read from the provider transcript after the turn settles.
 */
export function script(test: Case, options: PlanOptions = {}) {
  const checks: RowCheck[] = []
  if (options.childTask !== undefined) test.child = { task: options.childTask, steps: [] }
  const childTask = options.childTask

  function checkRow(tool: string, args: Record<string, unknown>, check: RowCheck | string[]) {
    checks.push(
      typeof check === 'function'
        ? check
        : (row) => {
            assert.equal(
              row.status,
              'completed',
              `${tool} ${JSON.stringify(args)}: ${row.result.slice(0, 350)}`,
            )
            for (const piece of check)
              assert(
                row.result.includes(piece),
                `${tool} ${JSON.stringify(args)} missing ${piece}: ${row.result.slice(0, 350)}`,
              )
          },
    )
  }

  function step(
    tool: string,
    args: Record<string, unknown>,
    check: RowCheck | string[],
    delay_ms?: number,
  ) {
    test.steps.push({ tool, args, delay_ms })
    checkRow(tool, args, check)
  }

  function transform(tool: string, name: string, input: unknown, check: RowCheck) {
    test.steps.push({ tool, transform: name, input })
    checks.push(check)
  }

  function childStep(tool: string, args: Record<string, unknown>, delay_ms?: number) {
    assert(childTask !== undefined, 'childStep needs a childTask')
    test.child!.steps.push({ tool, args, delay_ms })
  }

  function childTransform(tool: string, name: string, input: unknown) {
    assert(childTask !== undefined, 'childTransform needs a childTask')
    test.child!.steps.push({ tool, transform: name, input })
  }

  function echo(target: string, server: string, marker: string, delay_ms?: number, text = 'hi') {
    step(
      'mcp_tool_call',
      { target, server, tool: 'echo', arguments: { text }, timeout_ms: 10_000 },
      [`${marker}echo: ${text}`],
      delay_ms,
    )
  }

  function reload(target: string, server: string, timeout = 10_000) {
    const state = target === 'global' ? 'restarted running' : 'running'
    step('reload', { target, component: 'mcp', server, timeout_ms: timeout }, [
      `${server}: ${state}`,
    ])
  }

  function open(name: string) {
    step('ws_open', { target: nodeTarget, path: path.join(test.dir, name), name }, [
      `node=net-node workspace=${name}`,
      'lifecycle=open',
    ])
  }

  function close(name: string) {
    step('ws_close', { target: `ws:${name}`, timeout_ms: 10_000 }, (row) => {
      assert.equal(row.status, 'completed')
      assert.match(row.result, /clos(?:e|ed)|released/iu)
    })
  }

  function childText(text: string) {
    assert(childTask !== undefined, 'childText needs a childTask')
    test.child!.steps.push({ text })
  }

  async function verify() {
    const rows = await execute(test)
    for (const [i, check] of checks.entries()) check(rows[i])
    return rows
  }

  return {
    step,
    transform,
    childStep,
    childTransform,
    childText,
    echo,
    reload,
    open,
    close,
    verify,
  }
}
