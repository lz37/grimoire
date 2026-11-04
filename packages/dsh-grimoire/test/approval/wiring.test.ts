/**
 * The plugin-level wiring: the tool is installed everywhere, the config owns the
 * prompt budget, and a protected write reaches the seam through a real socket.
 *
 * These assertions are about what a deployment gets, not about a helper: the
 * same `approvals` definition resolves in each agent scope, the model-facing
 * schemas gain a `reason` and never an `approval` or `version` field, and one
 * protected `fs.write` is refused once, approved once, and retried with the id.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Request, WeavedToSigil } from 'sigil'
import { connectFakeNode, keypair, type FakeNode } from 'sigil/testing'
import { Config } from '#src/index'
import { startPlugin, type PluginHost } from '../support/plugin.js'
import { DISPLAY, TARGET, seam, statResult, writeResult } from './harness.js'

const keys = keypair()
const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

/** Every property name declared anywhere in one tool schema. */
function propertyNames(schema: unknown, names: Set<string> = new Set()): Set<string> {
  if (typeof schema !== 'object' || schema === null) return names
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties' && typeof value === 'object' && value !== null) {
      for (const name of Object.keys(value)) names.add(name)
      propertyNames(value, names)
      continue
    }
    propertyNames(value, names)
  }
  return names
}

describe('approval wiring', () => {
  it('installs the same approvals tool in every agent scope', async () => {
    const host = await startPlugin({ trusted: [{ name: 'alpha', key: keys.publicKey }] })
    hosts.push(host)
    host.createAgent('agent-1')
    host.createAgent('agent-2')

    for (const agent of ['agent-1', 'agent-2']) {
      expect(host.tool(agent, 'approvals')).toBeDefined()
    }
    // A tool that only the main agent may call is still installed everywhere:
    // the guard is the caller's identity, not a missing definition.
    expect(host.registry.own('agent-1')).toContain('approvals')
  })

  it('defaults the prompt budget to the frozen 120 seconds', () => {
    expect(Config({ trusted: [] }).approval.promptMs).toBe(120_000)
    expect(Config({ trusted: [], approval: { promptMs: 5_000 } }).approval.promptMs).toBe(5_000)
  })

  it('keeps approval and version out of every model-facing schema', async () => {
    const host = await startPlugin({ trusted: [{ name: 'alpha', key: keys.publicKey }] })
    hosts.push(host)
    host.createAgent('agent-1')

    const tools = ['write', 'edit', 'delete', 'approvals'].map((name) => {
      const tool = host.tool('agent-1', name)
      if (tool === undefined) throw new Error(`the agent scope has no ${name} tool`)
      return tool
    })
    for (const tool of tools) {
      const names = propertyNames(tool.parameters)
      expect(names.has('version')).toBe(false)
      expect(names.has('approval')).toBe(false)
      const outputNames = propertyNames(tool.output.schema)
      expect(outputNames.has('version')).toBe(false)
      expect(outputNames.has('approval')).toBe(false)
    }
    for (const name of ['write', 'edit', 'delete']) {
      const tool = tools.find((candidate) => candidate.name === name)
      expect(propertyNames(tool?.parameters).has('reason')).toBe(true)
    }
  })

  it('refuses a protected write once, asks the seam, and retries with the id', async () => {
    const questions = seam('allowed-once')
    const host = await startPlugin({
      trusted: [{ name: 'alpha', key: keys.publicKey }],
      services: { approval: questions.service },
    })
    hosts.push(host)
    const agent = host.createAgent('agent-1')
    const tool = host.tool(agent.id, 'write')
    if (tool === undefined) throw new Error('the agent scope has no write tool')

    const holder: { node?: FakeNode } = {}
    const node = connectFakeNode({
      url: host.url,
      keys,
      answer: (request: Request) => {
        const params = request.params as Record<string, unknown>
        if (request.method === 'fs.stat') {
          holder.node?.send({
            type: 'response',
            id: request.id,
            ok: true,
            result: statResult(),
          })
          return
        }
        const frame: WeavedToSigil =
          params.approval === undefined
            ? {
                type: 'response',
                id: request.id,
                ok: false,
                error: {
                  code: 'path_denied',
                  message: 'protected configuration',
                  data: { reason: 'protected_config' },
                },
              }
            : {
                type: 'response',
                id: request.id,
                ok: true,
                result: writeResult('next\n'),
              }
        holder.node?.send(frame)
      },
    })
    holder.node = node
    nodes.push(node)
    await node.welcome

    const exec = {
      signal: new AbortController().signal,
      agent,
      token: 'token-1',
    } as unknown as ToolRunContext
    const value = (await tool.execute(
      { file_path: DISPLAY, content: 'next\n', reason: 'rotate the service token' },
      exec,
    )) as { path: string; operation: string }

    expect(value).toMatchObject({ path: TARGET, operation: 'update' })
    // The refusal, the stat that binds the commitment, then the approved retry.
    expect(node.requests.map((request) => request.method)).toEqual([
      'fs.write',
      'fs.stat',
      'fs.write',
    ])
    expect(node.requests[2]?.params).toMatchObject({
      path: TARGET,
      content: 'next\n',
      precondition: { kind: 'version', version: 'v1' },
      approval: expect.any(String),
    })
    expect(questions.requests).toHaveLength(1)
    expect(questions.requests[0]?.reason).toBe(`protected write: ${DISPLAY}`)
    expect(questions.requests[0]?.displayReason.en).toContain('rotate the service token')
  })
})
