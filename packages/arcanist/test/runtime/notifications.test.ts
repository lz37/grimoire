import { describe, expect, it } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { parseTarget } from '#arcanist/domain/target'
import {
  createJobNoticeDedup,
  deliverJobNotice,
  targetNoticeRecipients,
} from '#arcanist/runtime/notifications'

import type { NoticeDelivery } from '#arcanist/runtime/notifications'

const OWNER = { id: 'agent-1', status: 'idle' } as const
const OTHER = { id: 'agent-2', status: 'running' } as const
const NOTICE = { agent: OWNER.id, nodeId: 'node-1', jobId: 'job-1' }

it('targets a workspace notice using its actual node and current grants', async () => {
  const access = new MemoryAgentAccessStore()
  access.registerRoot('root')
  await access.registerManaged('workspace', { permissions: { allow: [parseTarget('ws:repo')] } })
  await access.registerManaged('wrong-node', {
    permissions: { allow: [parseTarget('node:beta')] },
  })
  await access.registerManaged('denied-workspace', {
    permissions: { allow: [parseTarget('node:alpha')], deny: [parseTarget('ws:repo')] },
  })
  const eligible = ['root', 'workspace', 'wrong-node', 'denied-workspace', 'missing']
  expect([
    ...targetNoticeRecipients(eligible, access, {
      kind: 'workspace',
      workspace: 'repo',
      node: 'alpha',
    }),
  ]).toEqual(['root', 'workspace'])
  await access.remove('workspace')
  expect([
    ...targetNoticeRecipients(eligible, access, {
      kind: 'workspace',
      workspace: 'repo',
      node: 'alpha',
    }),
  ]).toEqual(['root'])
})

describe('job completion recipients', () => {
  it('drops an unowned completion or a replacement instead of waking anyone', () => {
    const received: string[] = []
    const dedup = createJobNoticeDedup()
    const deliver = (agent: { id: string }): boolean => {
      received.push(agent.id)
      return true
    }
    expect(
      deliverJobNotice({ ...NOTICE, agent: undefined, dedup }, OWNER, OWNER, deliver),
    ).toMatchObject({ delivered: false, reason: 'agent_missing' })
    expect(deliverJobNotice({ ...NOTICE, dedup }, OWNER, { ...OWNER }, deliver)).toMatchObject({
      delivered: false,
      reason: 'agent_unknown',
    })
    expect(
      deliverJobNotice({ ...NOTICE, jobId: 'job-2', dedup }, OTHER, OTHER, deliver),
    ).toMatchObject({ delivered: false, reason: 'agent_unknown' })
    expect(received).toEqual([])
  })

  it('does not reopen a completion when its recipient could not be reached', () => {
    const notice = { ...NOTICE, dedup: createJobNoticeDedup() }
    expect(deliverJobNotice(notice, OWNER, OWNER, () => false)).toMatchObject({
      delivered: false,
      reason: 'undelivered',
    })
    expect(deliverJobNotice(notice, OWNER, OWNER, () => true)).toMatchObject({
      delivered: false,
      reason: 'duplicate',
    })
  })

  it('scopes the once-only completion to node, owner, and job and retains a bounded window', () => {
    const received: [string, NoticeDelivery][] = []
    const dedup = createJobNoticeDedup(2)
    const deliver = (agent: { id: string }, method: NoticeDelivery): boolean => {
      received.push([agent.id, method])
      return true
    }
    const first = { ...NOTICE, dedup }
    const second = { ...first, nodeId: 'node-2' }
    deliverJobNotice(first, OWNER, OWNER, deliver)
    deliverJobNotice(second, OWNER, OWNER, deliver)
    expect(deliverJobNotice(second, OWNER, OWNER, deliver)).toMatchObject({ reason: 'duplicate' })
    deliverJobNotice({ ...first, agent: OTHER.id }, OTHER, OTHER, deliver)
    deliverJobNotice(first, OWNER, OWNER, deliver)
    deliverJobNotice({ ...first, jobId: 'job-2' }, OWNER, OWNER, deliver)
    expect(received).toEqual([
      [OWNER.id, 'followup'],
      [OWNER.id, 'followup'],
      [OTHER.id, 'inject'],
      [OWNER.id, 'followup'],
      [OWNER.id, 'followup'],
    ])
  })
})
