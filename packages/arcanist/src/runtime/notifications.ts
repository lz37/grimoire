import { evaluateTarget } from '#arcanist/domain/permissions'

import type { AgentAccessStore } from '#arcanist/domain/access'
import type { ResolvedTarget } from '#arcanist/domain/target'

export type AgentStatus = 'idle' | 'running'
export type NoticeDelivery = 'followup' | 'inject'

/** A completion wakes an idle Agent but does not start a second turn in a busy one. */
export function completionDelivery(status: AgentStatus): NoticeDelivery {
  return status === 'idle' ? 'followup' : 'inject'
}

/** Target notices go only to eligible live Agents with a current grant for the target. */
export function* targetNoticeRecipients(
  eligible: Iterable<string>,
  access: Pick<AgentAccessStore, 'get'>,
  target: ResolvedTarget,
): IterableIterator<string> {
  const owner = target.kind === 'workspace' ? target.node : undefined
  for (const id of eligible) {
    const permissions = access.get(id)?.permissions
    if (permissions !== undefined && evaluateTarget(permissions, target, owner) === 'allow') {
      yield id
    }
  }
}

interface JobNoticeDedup {
  claim(nodeId: string, agent: string, jobId: string): boolean
}

/** Bound the once-only window to the authenticated node, durable Agent and job identity. */
export function createJobNoticeDedup(limit = 1024): JobNoticeDedup {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('job-finished dedup limit must be a positive safe integer')
  }
  const seen = new Set<string>()
  return {
    claim(nodeId, agent, jobId) {
      const key = JSON.stringify([nodeId, agent, jobId])
      if (seen.has(key)) return false
      seen.add(key)
      if (seen.size > limit) {
        const oldest = seen.values().next()
        if (!oldest.done) seen.delete(oldest.value)
      }
      return true
    },
  }
}

interface JobNotice {
  readonly agent: string | undefined
  readonly nodeId: string
  readonly jobId: string
  readonly dedup: JobNoticeDedup
}

interface NoticeAgent {
  readonly id: string
  readonly status: AgentStatus
}

type JobNoticeOutcome =
  | { readonly delivered: true; readonly agent: string }
  | {
      readonly delivered: false
      readonly reason: 'agent_missing' | 'agent_unknown' | 'undelivered' | 'duplicate'
    }

/** The completion belongs only to the named owner, not a same-id instance installed during I/O. */
export function deliverJobNotice<Agent extends NoticeAgent>(
  { agent, nodeId, jobId, dedup }: JobNotice,
  expected: Agent | undefined,
  current: Agent | undefined,
  deliver: (agent: Agent, method: NoticeDelivery) => boolean,
): JobNoticeOutcome {
  if (agent === undefined) return { delivered: false, reason: 'agent_missing' }
  if (!dedup.claim(nodeId, agent, jobId)) return { delivered: false, reason: 'duplicate' }
  if (expected === undefined || expected.id !== agent || current !== expected) {
    return { delivered: false, reason: 'agent_unknown' }
  }
  if (!deliver(expected, completionDelivery(expected.status))) {
    return { delivered: false, reason: 'undelivered' }
  }
  return { delivered: true, agent }
}
