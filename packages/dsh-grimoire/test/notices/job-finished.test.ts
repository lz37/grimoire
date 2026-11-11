import { NOTIFY_JOB_FINISHED } from 'sigil'
import { connectFakeNode, keypair, waitFor } from 'sigil/testing'
import { afterEach, describe, expect, it } from 'vitest'

import {
  JOB_FINISHED_LABEL,
  asJobFinished,
  deliverJobFinished,
  jobFinishedText,
} from '#dsh-grimoire/notices/job-finished'

import { startPlugin } from '../support/plugin.js'

import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { NodeNotice } from 'sigil'
import type { FakeNode } from 'sigil/testing'

import type { JobFinished } from '#dsh-grimoire/notices/job-finished'

import type { PluginHost } from '../support/plugin.js'

const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

/** One notice with an arbitrary payload, as a socket would deliver it. */
function notice(kind: string, data: unknown): NodeNotice {
  return { type: 'notify', kind, data }
}

/** The payload the node writes for one finished job. */
function finished(agent: string | undefined, id: string, lines = 24): Record<string, unknown> {
  return {
    // A field the host must ignore: node identity comes from the link that
    // delivered the frame, never from what the frame says about itself.
    node: 'spoofed',
    ...(agent === undefined ? {} : { agent }),
    id,
    status: 'completed',
    exit_code: 0,
    bytes: lines * 12,
    lines,
  }
}

/** The job one test payload stands for. */
const JOB: JobFinished = { id: '3-1k', status: 'completed', exitCode: 0, bytes: 288, lines: 24 }

/** The text of one injected message. */
function textOf(message: UserMessage | undefined): string {
  const content = message?.content ?? []
  return content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')
}

/**
 * `job_finished` notices: the one frame a node sends when one background job's
 * result is closed.
 *
 * The unit cases pin the halves separately — reading the payload, and choosing the
 * single Agent it is addressed to — so a malformed payload never becomes a
 * sentence and a missing address never becomes a broadcast. The live-link cases
 * run the real `apply` over a real socket: a fake node finishes two jobs for two
 * Agents, and the assertions are what each Agent actually received.
 */
describe('reading a finished-job payload', () => {
  it('accepts the payload the node writes', () => {
    expect(asJobFinished(notice(NOTIFY_JOB_FINISHED, finished('agent-1', '3-1k')))).toEqual({
      agent: 'agent-1',
      job: JOB,
    })
  })

  it('keeps a job that had no exit code and a request that named no Agent', () => {
    const read = asJobFinished(
      notice(NOTIFY_JOB_FINISHED, {
        id: '5-3',
        status: 'killed',
        bytes: 0,
        lines: 0,
      }),
    )
    expect(read).toEqual({
      agent: undefined,
      job: { id: '5-3', status: 'killed', bytes: 0, lines: 0 },
    })
  })

  it('drops kinds and payloads it cannot render', () => {
    expect(asJobFinished(notice('job_started', finished('agent-1', '3-1k')))).toBeUndefined()
    expect(asJobFinished(notice(NOTIFY_JOB_FINISHED, null))).toBeUndefined()
    expect(asJobFinished(notice(NOTIFY_JOB_FINISHED, []))).toBeUndefined()
    // Each required field, missing or of the wrong shape, is a payload this
    // build cannot describe honestly; so is a status a closed result never has.
    for (const data of [
      { status: 'completed', bytes: 1, lines: 1 },
      { id: '', status: 'completed', bytes: 1, lines: 1 },
      { id: '3-1k', bytes: 1, lines: 1 },
      { id: '3-1k', status: 'running', bytes: 1, lines: 1 },
      { id: '3-1k', status: 'stopping', bytes: 1, lines: 1 },
      { id: '3-1k', status: 'completed', lines: 1 },
      { id: '3-1k', status: 'completed', bytes: -1, lines: 1 },
      { id: '3-1k', status: 'completed', bytes: 1, lines: 1.5 },
      { id: '3-1k', status: 'completed', bytes: 1, lines: 1, agent: '' },
      { id: '3-1k', status: 'completed', bytes: 1, lines: 1, agent: 7 },
      { id: '3-1k', status: 'completed', bytes: 1, lines: 1, exit_code: 'zero' },
    ]) {
      expect(asJobFinished(notice(NOTIFY_JOB_FINISHED, data)), JSON.stringify(data)).toBeUndefined()
    }
  })
})

describe('the message one job becomes', () => {
  it('names the job and the exact call that reads it', () => {
    const text = jobFinishedText('alpha', JOB)
    expect(text.startsWith(`${JOB_FINISHED_LABEL} `)).toBe(true)
    expect(text).toContain('job 3-1k finished (exit 0, 24 lines)')
    expect(text).toContain('result { node: "alpha", id: "3-1k", selector: ["-200"] }')
  })

  it('names the status when the command had no exit code', () => {
    expect(jobFinishedText('alpha', { ...JOB, status: 'killed', exitCode: undefined })).toContain(
      'job 3-1k finished (killed, 24 lines)',
    )
  })
})

describe('choosing the audience', () => {
  it('delivers once, to the Agent the payload names', () => {
    const received: Array<{ id: string; text: string }> = []
    const outcome = deliverJobFinished({
      agents: [{ id: 'agent-1' }, { id: 'agent-2' }],
      agent: 'agent-2',
      node: 'alpha',
      job: JOB,
      inject: (agentId, text) => {
        received.push({ id: agentId, text })
        return true
      },
    })
    expect(outcome).toEqual({ delivered: true, agent: 'agent-2' })
    expect(received).toEqual([{ id: 'agent-2', text: jobFinishedText('alpha', JOB) }])
  })

  it('reports a drop instead of broadcasting', () => {
    const received: string[] = []
    const inject = (agentId: string): boolean => {
      received.push(agentId)
      return true
    }
    const base = { agents: [{ id: 'agent-1' }], node: 'alpha', job: JOB, inject }
    expect(deliverJobFinished({ ...base, agent: undefined })).toEqual({
      delivered: false,
      reason: 'agent_missing',
    })
    expect(deliverJobFinished({ ...base, agent: 'agent-9' })).toEqual({
      delivered: false,
      reason: 'agent_unknown',
    })
    // The failing injector still records the attempt: "undelivered" means the
    // address was right and the Agent disappeared in between, not that nobody
    // was tried.
    const failing = (agentId: string): boolean => {
      received.push(agentId)
      return false
    }
    expect(deliverJobFinished({ ...base, agent: 'agent-1', inject: failing })).toEqual({
      delivered: false,
      reason: 'undelivered',
    })
    expect(received).toEqual(['agent-1'])
  })
})

describe('a notice over a live link', () => {
  it('gives each Agent exactly one notice, for its own job only', async () => {
    const keys = keypair()
    const host = await startPlugin({ trusted: [{ name: 'alpha', key: keys.publicKey }] })
    hosts.push(host)
    const first = host.createAgent('agent-1')
    const second = host.createAgent('agent-2')

    const node = connectFakeNode({ url: host.url, keys, nodeId: 'node-1', name: 'self-reported' })
    nodes.push(node)
    await node.welcome

    node.send(notice(NOTIFY_JOB_FINISHED, finished('agent-1', '3-1k')))
    node.send(notice(NOTIFY_JOB_FINISHED, finished('agent-2', '4-2k', 7)))

    await waitFor(() => first.injected.length === 1 && second.injected.length === 1)
    // Nothing else arrives afterwards: one job is one frame, one frame one message.
    expect(first.injected).toHaveLength(1)
    expect(second.injected).toHaveLength(1)

    const firstText = textOf(first.injected[0])
    const secondText = textOf(second.injected[0])
    // The node is the authenticated link's name, never the node's self-report
    // and never a field inside the payload.
    expect(firstText).toContain('result { node: "alpha", id: "3-1k", selector: ["-200"] }')
    expect(firstText).not.toContain('spoofed')
    expect(firstText).not.toContain('self-reported')
    expect(firstText).not.toContain('4-2k')
    expect(secondText).toContain('result { node: "alpha", id: "4-2k", selector: ["-200"] }')
    expect(secondText).not.toContain('3-1k')

    // Injected, not followed up: both Agents are idle and stay idle, reading the
    // message at their next step.
    expect(first.injected[0]).toMatchObject({ role: 'user', source: { kind: 'user' } })
    expect(first.wakes).toHaveLength(0)
    expect(second.wakes).toHaveLength(0)
  })

  it('drops a notice that names no Agent, and says why', async () => {
    const keys = keypair()
    const host = await startPlugin({ trusted: [{ name: 'alpha', key: keys.publicKey }] })
    hosts.push(host)
    const agent = host.createAgent('agent-1')

    const node = connectFakeNode({ url: host.url, keys, nodeId: 'node-1', name: 'self-reported' })
    nodes.push(node)
    await node.welcome

    node.send(notice(NOTIFY_JOB_FINISHED, finished(undefined, '3-1k')))
    // A later, addressed notice proves the first was processed and dropped
    // rather than queued behind it.
    node.send(notice(NOTIFY_JOB_FINISHED, finished('agent-1', '4-2k')))

    await waitFor(() => agent.injected.length === 1)
    expect(agent.injected).toHaveLength(1)
    expect(textOf(agent.injected[0])).toContain('4-2k')
    expect(host.logs.some((line) => line.message.includes('agent_missing'))).toBe(true)
  })

  it('drops a notice addressed to an Agent this plugin does not serve', async () => {
    const keys = keypair()
    const host = await startPlugin({ trusted: [{ name: 'alpha', key: keys.publicKey }] })
    hosts.push(host)
    const agent = host.createAgent('agent-1')

    const node = connectFakeNode({ url: host.url, keys, nodeId: 'node-1', name: 'self-reported' })
    nodes.push(node)
    await node.welcome

    node.send(notice(NOTIFY_JOB_FINISHED, finished('agent-9', '3-1k')))
    node.send(notice(NOTIFY_JOB_FINISHED, finished('agent-1', '4-2k')))

    await waitFor(() => agent.injected.length === 1)
    expect(agent.injected).toHaveLength(1)
    expect(textOf(agent.injected[0])).toContain('4-2k')
    expect(host.logs.some((line) => line.message.includes('agent_unknown'))).toBe(true)
  })
})
