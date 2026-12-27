import { NOTIFY_JOB_FINISHED } from 'sigil'
import { connectFakeNode, keypair, waitFor } from 'sigil/testing'
import { afterEach, describe, expect, it } from 'vitest'

import {
  JOB_FINISHED_LABEL,
  asJobFinished,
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

/** One system-issued opaque logical result path. */
const RESULT_PATH = '0123456789abcdef0123456789abcdef'

/** The text of one injected message. */
function textOf(message: UserMessage | undefined): string {
  const content = message?.content ?? []
  return content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')
}

/**
 * `job_finished` notices: the one frame a node sends when one background job's
 * result is closed.
 *
 * The unit cases cover decoding and display. The socket cases observe which
 * Agents receive completion notices and whether they open another turn.
 */
describe('reading a finished-job payload', () => {
  it('accepts the payload the node writes', () => {
    expect(asJobFinished(notice(NOTIFY_JOB_FINISHED, finished('agent-1', '3-1k')))).toEqual({
      agent: 'agent-1',
      job: JOB,
    })
  })

  it('keeps the exact optional workspace binding the node reports', () => {
    const registered = asJobFinished(
      notice(NOTIFY_JOB_FINISHED, {
        ...finished('agent-1', '3-1k'),
        workspace: 'proj',
        workspace_root: '/srv/project',
        workspace_registration: 'registration-7',
      }),
    )
    expect(registered).toEqual({
      agent: 'agent-1',
      workspace: { name: 'proj', root: '/srv/project', registration: 'registration-7' },
      job: JOB,
    })

    const bare = asJobFinished(
      notice(NOTIFY_JOB_FINISHED, {
        ...finished('agent-1', '3-1k'),
        workspace: 'proj',
        workspace_root: '/srv/project',
      }),
    )
    expect(bare?.workspace).toEqual({ name: 'proj', root: '/srv/project' })
    expect(bare?.workspace !== undefined && 'registration' in bare.workspace).toBe(false)
  })

  it('keeps an optional completion timestamp without changing the absence case', () => {
    const completed = 1_700_000_000_000
    expect(
      asJobFinished(
        notice(NOTIFY_JOB_FINISHED, {
          ...finished('agent-1', '3-1k'),
          completed_ms: completed,
        }),
      ),
    ).toEqual({
      agent: 'agent-1',
      job: { ...JOB, completed_ms: completed },
    })
    expect(
      asJobFinished(notice(NOTIFY_JOB_FINISHED, finished('agent-1', '3-1k')))?.job.completed_ms,
    ).toBeUndefined()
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
      { id: '3-1k', status: 'completed', bytes: 1, lines: 1, completed_ms: -1 },
      { id: '3-1k', status: 'completed', bytes: 1, lines: 1, completed_ms: 1.5 },
      { id: '3-1k', status: 'completed', bytes: 1, lines: 1, completed_ms: 'now' },
      { id: '3-1k', status: 'completed', bytes: 1, lines: 1, completed_ms: null },
      {
        id: '3-1k',
        status: 'completed',
        bytes: 1,
        lines: 1,
        completed_ms: Number.POSITIVE_INFINITY,
      },
      { id: '3-1k', status: 'completed', bytes: 1, lines: 1, completed_ms: Number.NaN },
      { id: '3-1k', status: 'completed', bytes: 1, lines: 1, workspace_registration: 'reg-1' },
      {
        id: '3-1k',
        status: 'completed',
        bytes: 1,
        lines: 1,
        workspace: 'proj',
        workspace_root: '/srv/project',
        workspace_registration: 7,
      },
      {
        id: '3-1k',
        status: 'completed',
        bytes: 1,
        lines: 1,
        workspace: 'proj',
        workspace_root: '/srv/project',
        workspace_registration: '',
      },
      { id: '3-1k', status: 'completed', bytes: 1, lines: 1, workspace_root: '/srv/project' },
    ]) {
      expect(asJobFinished(notice(NOTIFY_JOB_FINISHED, data)), JSON.stringify(data)).toBeUndefined()
    }
  })
})

describe('the message one job becomes', () => {
  it('names the job and the exact read call for a confirmed result path', () => {
    const text = jobFinishedText(RESULT_PATH, JOB)
    expect(text.startsWith(`${JOB_FINISHED_LABEL} `)).toBe(true)
    expect(text).toContain('job 3-1k finished (completed, exit 0, 24 lines)')
    expect(text).toContain(
      `; read: read { target: "result", path: "${RESULT_PATH}", selector: ["-200"] }`,
    )
    expect(text).not.toContain('result_read')
  })

  it('keeps the completion without a dead link when no result path is confirmed', () => {
    const text = jobFinishedText(undefined, JOB)
    expect(text).toContain('job 3-1k finished (completed, exit 0, 24 lines)')
    expect(text).toContain('no confirmed read target')
    expect(text).toContain('read { target: "result", path: "." }')
    expect(text).not.toContain('result_read')
    expect(text).not.toContain('result_ls')
    expect(text).not.toContain('target: "node:')
    expect(text).not.toContain('path: "3-1k"')
  })

  it('does not mistake an exited leader for a completed job when pipes were killed', () => {
    const message = jobFinishedText(undefined, { ...JOB, status: 'killed' })
    expect(message).toContain('killed, exit 0')
    expect(message).toContain('no confirmed read target')
    expect(message).toContain('read { target: "result", path: "." }')
    expect(message).not.toContain('result_read')
  })

  it('names the status when the command had no exit code', () => {
    expect(
      jobFinishedText(RESULT_PATH, { ...JOB, status: 'killed', exitCode: undefined }),
    ).toContain('job 3-1k finished (killed, 24 lines)')
  })

  it('does not put the completion timestamp into the notice text', () => {
    const text = jobFinishedText(RESULT_PATH, { ...JOB, completed_ms: 1_700_000_000_000 })
    expect(text).not.toContain('1700000000000')
    expect(text).not.toContain('completed_ms')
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
    node.send(notice(NOTIFY_JOB_FINISHED, finished('agent-1', '3-1k')))
    node.send(notice(NOTIFY_JOB_FINISHED, finished('agent-2', '4-2k', 7)))

    await waitFor(() => first.wakes.length === 1 && second.wakes.length === 1)
    // Replaying a completion frame must not wake its owner a second time.
    expect(first.wakes).toHaveLength(1)
    expect(second.wakes).toHaveLength(1)

    const firstText = textOf(first.wakes[0])
    const secondText = textOf(second.wakes[0])
    // No registration was confirmed for either job, so the notice teaches the
    // list call without inventing a path from the job id or trusting the node's
    // self-reported identity. The node alias is the authenticated link's name.
    expect(firstText).toContain('job 3-1k finished (completed, exit 0, 24 lines)')
    expect(firstText).toContain('no confirmed read target')
    expect(firstText).toContain('read { target: "result", path: "." }')
    expect(firstText).not.toContain('spoofed')
    expect(firstText).not.toContain('self-reported')
    expect(firstText).not.toContain('4-2k')
    expect(firstText).not.toContain('path: "3-1k"')
    expect(secondText).toContain('job 4-2k finished (completed, exit 0, 7 lines)')
    expect(secondText).toContain('read { target: "result", path: "." }')
    expect(secondText).not.toContain('3-1k')

    // Both Agents are idle, so the notice wakes each one with its own follow-up
    // turn; neither stays asleep with an unread message.
    expect(first.wakes[0]).toMatchObject({ role: 'user', source: { kind: 'grimoire-notice' } })
    expect(first.injected).toHaveLength(0)
    expect(second.injected).toHaveLength(0)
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

    await waitFor(() => agent.wakes.length === 1)
    expect(agent.wakes).toHaveLength(1)
    expect(textOf(agent.wakes[0])).toContain('4-2k')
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

    await waitFor(() => agent.wakes.length === 1)
    expect(agent.wakes).toHaveLength(1)
    expect(textOf(agent.wakes[0])).toContain('4-2k')
    expect(host.logs.some((line) => line.message.includes('agent_unknown'))).toBe(true)
  })
})
