import { KNOWN_SESSION_EVENT_TYPES, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { arePermissionsEqual, CONTRACTS, CoreError } from 'arcanist'

import { inboxProvenance } from '#dsh-grimoire/host/subagent-inbox'
import { publicAssistant } from '#dsh-grimoire/host/subagent-replay'
import { titleProvenance } from '#dsh-grimoire/host/subagent-title'

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SystemMessage, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { AgentAccess, Permissions } from 'arcanist'

import type { InboxProvenance } from '#dsh-grimoire/host/subagent-inbox'

const PUBLIC_SECTIONS = {
  'grimoire-workflow': true,
  'harness:identity': true,
  'tool:subagent': true,
  'tool:todo_write': true,
  'tool:web_fetch': true,
  'tool:web_search': true,
  'tool:wait_agent': true,
} as const
// The stock goal guidance carries a round limit, never a goal's actual state.
const STOCK_GOAL_GUIDANCE =
  /^create_goal may infer goal intent from a direct human request in any language\. After session resume or fork, an active goal is disarmed: when a human asks to continue or resume in any wording or language, use update_goal action resume to rearm it\. Mark complete only when the objective is actually achieved\. Mark blocked only after the same blocking condition persists for at least [1-9][0-9]* consecutive goal rounds, and report that concrete condition in blocked_reason; difficulty, uncertainty, or useful remaining work is not blocked\.$/u

const PUBLIC_CONTEXTS = {
  'subagent:delegation': true,
  'subagent:identity': true,
  'tool:subagent:depth': true,
} as const
const PUBLIC_SCHEMAS = new Set([
  ...CONTRACTS.map(({ name }) => name),
  'ask_user_question',
  'create_goal',
  'get_goal',
  'interrupt_agent',
  'list_agents',
  'list_subagent_models',
  'send_message',
  'todo_write',
  'update_goal',
  'wait_agent',
  'web_fetch',
  'web_search',
])
const HOST_POLICY_EVENTS = {
  'agent-preset/selected': true,
  'permission/preset': true,
  'sandbox/mode': true,
  'approval/policy': true,
  'workspace-root/change': true,
  'working-directory/change': true,
  'plugin:exec-host-policy/allowed-hosts': true,
} as const

type ApprovalPolicy = 'ask' | 'never'

const APPROVAL_CONTEXT: Readonly<Record<ApprovalPolicy, string>> = {
  ask: 'Approval prompts are enabled in this session: operations that require approval may ask through the configured answerers; without an available answerer, the request fails closed.',
  never:
    'Approval prompts are disabled in this session: actions that require approval are rejected automatically \u2014 do not request sandbox escalation (do not set `sandbox_permissions`).',
}
const FIRST_CONTEXT = 'The following information describes your current session:'
const UPDATED_CONTEXT =
  'The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.'
const CLEARED_CONTEXT =
  '<system-reminder>\nCurrent runtime context: none. Earlier runtime-context snapshots no longer apply.\n</system-reminder>'

export interface ForkHistory {
  prepare(permissions: Permissions, signal: AbortSignal): Promise<() => void>
  close(): void
}

export type ForkHistoryClaim =
  | ForkHistory
  | 'missing_authority'
  | 'imported_prefix'
  | 'request_already_present'
  | 'mode_reclaimed'

type HistoryCheck =
  | Exclude<ForkHistoryClaim, ForkHistory>
  | 'missing_turn_projection'
  | 'changed_authority'
  | 'changed_host_policy'
  | 'changed_boundary'
  | 'incomplete_step'
  | 'unproven_event'

export function refuseForkHistory(check: HistoryCheck, eventType?: string): never {
  throw new CoreError(
    'target_denied',
    'this history is not proven shareable under the current authority; use `subagent` instead',
    {
      reason: 'fork_history_unproven',
      history_check: check,
      // Names from external producers can themselves carry private material.
      ...(eventType === undefined
        ? {}
        : {
            event_type: KNOWN_SESSION_EVENT_TYPES.has(eventType) ? eventType : 'external',
          }),
    },
  )
}

function publicSystemMessage({ content, source }: SystemMessage): boolean {
  if (source.sections === undefined) return content.length === 0
  let attributed = 0
  for (const section of source.sections) {
    attributed += section.noticeIndex?.length ?? 0
    if (section.state === 'active') attributed++
    if (Object.hasOwn(PUBLIC_SECTIONS, section.name)) continue
    if (section.state !== 'active' || (section.noticeIndex?.length ?? 0) > 0) return false
    const block = content[section.contentIndex]
    if (block?.type !== 'text') return false
    if (section.name === 'tool:goal' && STOCK_GOAL_GUIDANCE.test(block.text)) continue
    if (section.name === 'deployment:persona-suffix' && block.text === '') continue
    if (
      section.name === 'deployment:persona-prefix' &&
      (block.text === '' ||
        /^You are a coding agent powered by the [^\n]+ model\.$/u.test(block.text))
    )
      continue
    return false
  }
  return attributed === content.length && content.every((block) => block.type === 'text')
}

function publicUserMessage(
  { content, source }: UserMessage,
  cwd: string | undefined,
  approval: ApprovalPolicy | undefined,
): boolean {
  const kind: string = source.kind
  if (kind === 'user' || kind === 'time-context') {
    return content.every((block) => block.type === 'text')
  }
  if (
    kind !== 'runtime-context' ||
    !('form' in source) ||
    source.form !== 'snapshot' ||
    !('sections' in source) ||
    !Array.isArray(source.sections)
  )
    return false
  const [block] = content
  if (content.length !== 1 || block?.type !== 'text') return false
  const sections: readonly unknown[] = source.sections
  if (sections.length === 0) return block.text === CLEARED_CONTEXT

  let body = ''
  for (const entry of sections) {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      !('name' in entry) ||
      typeof entry.name !== 'string' ||
      !('text' in entry) ||
      typeof entry.text !== 'string' ||
      entry.text === ''
    )
      return false
    const { name, text } = entry
    switch (name) {
      case 'working-directory:current':
        if (cwd === undefined || text !== `Current working directory: ${JSON.stringify(cwd)}.`)
          return false
        break
      case 'approval:policy':
        if (approval === undefined || text !== APPROVAL_CONTEXT[approval]) return false
        break
      case 'sandbox:policy':
        if (
          text !==
            'Current DSH file policy: read-only. Any available operation enforced by the DSH file sandbox cannot modify files in the standing mode. Do not refuse a required modification from this policy alone: try an available tool normally and follow any denial and escalation guidance it returns.' &&
          (cwd === undefined ||
            text !==
              `Current DSH file policy: workspace-write. Any available operation enforced by the DSH file sandbox may modify files under the session workspace: ${JSON.stringify(cwd)}. Some platform temporary areas may also be writable.`)
        )
          return false
        break
      default:
        if (!Object.hasOwn(PUBLIC_CONTEXTS, name)) return false
    }
    body = body === '' ? text : `${body}\n\n${text}`
  }
  // dsh persists both provenance and the actual reminder. The latter cannot
  // carry any additional text outside the audited contributions.
  const tail = `\n\n${body.replace(/<\/system-reminder\s*>/giu, (tag) => `<\\${tag.slice(1)}`)}\n</system-reminder>`
  return (
    block.text === `<system-reminder>\n${FIRST_CONTEXT}${tail}` ||
    block.text === `<system-reminder>\n${UPDATED_CONTEXT}${tail}`
  )
}

/** Only pinning a built-in non-privileged policy before the first step is shareable. */
function publicBaseline(
  event: { readonly type: string; readonly data: unknown },
  agent: Agent,
): boolean | ApprovalPolicy {
  const { type, data } = event
  if (typeof data !== 'object' || data === null) return false
  switch (type) {
    case 'agent-preset/selected':
      return (
        'agentPreset' in data &&
        data.agentPreset ===
          (agent.ctx.get('agentPresets')?.composedPreset(agent.ctx) ??
            agent.session.header.agentPreset)
      )
    case 'permission/preset':
      return 'preset' in data && (data.preset === 'workspace-write' || data.preset === 'read-only')
    case 'sandbox/mode':
      return 'mode' in data && (data.mode === 'workspace-write' || data.mode === 'read-only')
    case 'approval/policy':
      return 'policy' in data && (data.policy === 'ask' || data.policy === 'never')
        ? data.policy
        : false
    case 'workspace-root/change':
      return 'cwd' in data && data.cwd === agent.session.header.cwd && !('host' in data)
    default:
      return false
  }
}

function nativeForkBoundary(agent: Agent): number {
  const { ctx, session } = agent
  const agents = ctx.get('agents')
  if (agents === undefined) return refuseForkHistory('missing_turn_projection')
  // 0.4.0-rc.1 takes this very cut synchronously at startActivation, before
  // its async model, directory and persistence lookups. Recheck before calling.
  const { openTurnStartSeq, lastStepBoundary: step } = agents.turnBoundaryOf(session)
  return openTurnStartSeq !== null && step?.kind === 'start' && step.seq > openTurnStartSeq
    ? step.seq
    : session.seq
}

/**
 * A native fork copies a raw log prefix, not just display messages. Keep the
 * permit small: unknown producers, opaque replay, scoped results, live jobs,
 * approvals, attachments and private context cannot be removed from that seed.
 */
function checkPrefix(events: readonly SessionEvent[], agent: Agent): void {
  const safeCalls = new Set<string>()
  const checkTitle = titleProvenance(events)
  let inbox: InboxProvenance | undefined
  let enteredStep = false
  let completedStep = false
  let approval: ApprovalPolicy | undefined
  function refuse(kind: string): never {
    return refuseForkHistory('unproven_event', kind)
  }
  for (const event of events) {
    const title = checkTitle(event)
    if (title !== undefined) {
      if (!title) refuse(event.type)
      continue
    }
    if (Object.hasOwn(HOST_POLICY_EVENTS, event.type)) {
      const baseline = !enteredStep && publicBaseline(event, agent)
      if (!baseline) refuse(event.type)
      if (baseline !== true) approval = baseline
      continue
    }
    switch (event.type) {
      case 'agent/inbox/spliced':
        inbox ??= inboxProvenance()
        if (!inbox.splice(event.data)) refuse(event.type)
        break
      case 'step/start':
        enteredStep = true
        break
      case 'step/end':
        completedStep = true
        break
      case 'turn/start':
      case 'session/end-seed':
      case 'model/selection':
      case 'request/context':
        break
      case 'turn/end':
        if (event.data.reason.kind !== 'completed' && event.data.reason.kind !== 'forked') {
          refuse(event.type)
        }
        break
      case 'request/header':
        if (event.data.header.tools?.some(({ name }) => !PUBLIC_SCHEMAS.has(name))) {
          refuse(event.type)
        }
        break
      case 'system/message':
        if (!publicSystemMessage(event.data.message)) refuse(event.type)
        break
      case 'user/message':
        if (
          !publicUserMessage(event.data, agent.session.header.cwd, approval) ||
          inbox?.delivered(event.data) === false
        )
          refuse(event.type)
        break
      case 'assistant/message':
        if (!publicAssistant(event.data)) refuse(event.type)
        break
      case 'tool/call':
        // No parent target data, local host state or child-owned handle is
        // read by this operation. Other tools require explicit provenance.
        if (event.data.name !== 'get_default_target') refuse(event.type)
        safeCalls.add(event.data.callId)
        break
      case 'tool/result':
        if (
          !safeCalls.delete(event.data.message.toolCallId) ||
          event.data.meta !== undefined ||
          event.data.error !== undefined ||
          event.data.message.content.some(
            (block) => block.type !== 'text' || block.text !== 'default target not set',
          )
        )
          refuse(event.type)
        break
      default:
        refuse(event.type)
    }
  }
  if (inbox?.settled() === false) refuse('agent/inbox/spliced')
  if (!completedStep || safeCalls.size > 0) refuseForkHistory('incomplete_step')
}

/** Capture the continuous mode and authority from before any model request. */
export function claimForkHistory(agent: Agent, access: AgentAccess | undefined): ForkHistoryClaim {
  const session = agent.session
  if (access === undefined) return 'missing_authority'
  if (session.firstLifecycleSeq !== 0) return 'imported_prefix'
  if (session.requestHeader() !== undefined) return 'request_already_present'
  let unsafePolicy = false
  const stop = agent.ctx.on('session/event', (subject, event) => {
    if (subject !== session || !Object.hasOwn(HOST_POLICY_EVENTS, event.type)) return
    if (session.requestHeader() !== undefined || !publicBaseline(event, agent)) unsafePolicy = true
  })
  return {
    async prepare(permissions, signal) {
      if (unsafePolicy) refuseForkHistory('changed_host_policy')
      if (!arePermissionsEqual(access.permissions, permissions))
        refuseForkHistory('changed_authority')
      const cut = nativeForkBoundary(agent)
      const events = await session.readEvents(undefined, SessionLogOffset(cut))
      signal.throwIfAborted()
      checkPrefix(events, agent)
      return () => {
        if (unsafePolicy) refuseForkHistory('changed_host_policy')
        if (cut !== nativeForkBoundary(agent)) refuseForkHistory('changed_boundary')
      }
    },
    close: stop,
  }
}
