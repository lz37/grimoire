import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  completionDelivery,
  configChangesText,
  createJobNoticeDedup,
  deliverJobNotice,
  formatTarget,
  targetNoticeRecipients,
} from 'arcanist'
import {
  describeError,
  isNodeName,
  NOTIFY_CONFIG_CHANGED,
  NOTIFY_JOB_FINISHED,
  NOTIFY_MCP_IDLE_STOPPED,
} from 'sigil'

import { asJobFinished, jobFinishedText } from '#dsh-grimoire/notices/job-finished'
import { asMcpIdleStop, mcpIdleStoppedText } from '#dsh-grimoire/notices/mcp-idle'

import type { Context, Logger } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AgentAccessStore, Arcanist, NoticeDelivery, ResolvedTarget } from 'arcanist'
import type { NodeNotice, SigilHub, SigilLink } from 'sigil'

import type { HostBroker } from '#dsh-grimoire/host/wait'

interface NoticeHost {
  readonly ctx: Context
  readonly hub: SigilHub
  readonly log: Logger
  readonly modeAgents: ReadonlyMap<string, symbol>
  readonly access: Pick<AgentAccessStore, 'get'>
  readonly broker: Pick<HostBroker, 'announce'>
}

export interface NodeNotices {
  readonly reloadNotice: (owner: string, instance: object, text: string) => boolean
  readonly sameTree: (left: string, right: string) => boolean
  readonly controllerFinished: (owner: string, instance: object | undefined, text: string) => void
  readonly notifyTarget: (target: ResolvedTarget, text: string) => void
  readonly configChanged: (target: ResolvedTarget, changes: unknown) => void
}

/** Translate authenticated node events and deliver the notices selected by Arcanist. */
export function installNotices(host: NoticeHost, arcanist: Arcanist): NodeNotices {
  const { ctx, hub, log, modeAgents, access, broker } = host
  const finishedJobs = createJobNoticeDedup()
  let active = true

  const deliver = (target: Agent, method: NoticeDelivery, text: string): boolean => {
    try {
      target[method](
        createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'grimoire-notice', form: 'notice' },
        }),
      )
      if (active && ctx.agents.get(target.id) === target) broker.announce(target.id)
      return true
    } catch (error) {
      log.warn(`sigil: cannot deliver message to agent ${target.id}: ${describeError(error)}`)
      return false
    }
  }

  const rootOf = (id: string): Agent | undefined => {
    let agent = ctx.agents.get(SessionId(id))
    const seen = new Set<Agent>()
    while (agent && !seen.has(agent)) {
      seen.add(agent)
      const { origin, parentSession } = agent.session.header
      if (origin !== 'subagent') return agent
      if (!parentSession) return undefined
      agent = ctx.agents.get(parentSession)
    }
    return undefined
  }

  const notifyTarget = (target: ResolvedTarget, text: string): void => {
    if (!active) return
    for (const id of targetNoticeRecipients(modeAgents.keys(), access, target)) {
      const recipient = ctx.agents.get(SessionId(id))
      if (recipient !== undefined) deliver(recipient, 'inject', text)
    }
  }

  const configChanged = (target: ResolvedTarget, changes: unknown): void => {
    const text = configChangesText(formatTarget(target), changes)
    if (text) notifyTarget(target, text)
  }

  const nodeIdentity = (link: SigilLink, kind: string) => {
    const meta = link.nodeId === undefined ? undefined : hub.registry.get(link.nodeId)
    if (meta === undefined) log.warn(`sigil: dropping ${kind} notice from an unregistered node`)
    return meta
  }

  const nodeChanges = (link: SigilLink, notice: NodeNotice): void => {
    const meta = nodeIdentity(link, notice.kind)
    const data = notice.data
    if (!meta || !data || typeof data !== 'object' || !('changes' in data)) return
    const node = meta.name
    if (!('workspace' in data)) {
      configChanged({ kind: 'node', node }, data.changes)
      return
    }
    const workspace = data.workspace
    if (typeof workspace !== 'string' || !isNodeName(workspace)) return
    const location = arcanist.locateWorkspace(workspace, meta.node_id)
    if (location.kind !== 'unique' || location.node !== node) return
    configChanged({ kind: 'workspace', workspace, node }, data.changes)
  }

  const idleStopped = (link: SigilLink, notice: NodeNotice): void => {
    const stop = asMcpIdleStop(notice)
    if (stop === undefined) return
    const meta = nodeIdentity(link, notice.kind)
    if (meta === undefined) return
    notifyTarget(
      { kind: 'workspace', workspace: stop.workspace, node: meta.name },
      mcpIdleStoppedText(meta.name, stop),
    )
  }

  const jobFinished = async (link: SigilLink, notice: NodeNotice): Promise<void> => {
    const finished = asJobFinished(notice)
    if (finished === undefined) {
      log.warn('sigil: dropping a job_finished notice whose payload cannot be read')
      return
    }
    const meta = nodeIdentity(link, notice.kind)
    if (meta === undefined) return
    const { name: node, node_id: nodeId } = meta
    const { agent, job, workspace } = finished
    const grant = agent === undefined ? undefined : modeAgents.get(agent)
    const expected =
      agent === undefined || grant === undefined ? undefined : ctx.agents.get(SessionId(agent))
    // Durable result reconciliation is independent of the runtime recipient.
    const path =
      agent === undefined
        ? undefined
        : await arcanist.finishJob(agent, node, nodeId, job, workspace)
    if (!active || hub.registry.findByName(node)?.node_id !== nodeId) return
    const current =
      expected !== undefined && modeAgents.get(expected.id) === grant
        ? ctx.agents.get(expected.id)
        : undefined
    const outcome = deliverJobNotice(
      { agent, nodeId, jobId: job.id, dedup: finishedJobs },
      expected,
      current,
      (recipient, method) => deliver(recipient, method, jobFinishedText(path, job)),
    )
    if (!outcome.delivered && outcome.reason !== 'duplicate') {
      log.warn(`sigil: dropping job_finished for job ${job.id}: ${outcome.reason}`)
    }
  }

  ctx.effect(() => {
    const stop = hub.onNotify((link, notice) => {
      switch (notice.kind) {
        case NOTIFY_CONFIG_CHANGED:
          nodeChanges(link, notice)
          break
        case NOTIFY_MCP_IDLE_STOPPED:
          idleStopped(link, notice)
          break
        case NOTIFY_JOB_FINISHED:
          void jobFinished(link, notice).catch((error: unknown) =>
            log.warn(`sigil: cannot deliver job completion: ${describeError(error)}`),
          )
          break
      }
    })
    return () => {
      active = false
      stop()
    }
  })
  return {
    notifyTarget,
    configChanged,
    sameTree(left, right) {
      const root = rootOf(left)
      return !!root && root === rootOf(right)
    },
    reloadNotice(owner, instance, text) {
      if (!active || !modeAgents.has(owner)) return false
      const agent = ctx.agents.get(SessionId(owner))
      return !!agent && agent === instance && deliver(agent, 'inject', text)
    },
    controllerFinished(owner, instance, text) {
      if (!active || !modeAgents.has(owner)) return
      const agent = ctx.agents.get(SessionId(owner))
      if (agent && agent === instance) deliver(agent, completionDelivery(agent.status), text)
    },
  }
}
