import { CoreError } from '#arcanist/domain/errors'
import { isRecord } from '#arcanist/domain/json'
import { interactionUnavailable } from '#arcanist/runtime/foreground'

import type { Json } from '#arcanist/domain/errors'

export interface HostRule {
  readonly mode?: 'request' | 'question'
  readonly managed?: true
  readonly remote?: 'todo' | 'goal' | 'roster' | 'message' | 'answers'
}

const RULES: Readonly<Record<string, HostRule>> = {
  todo_write: { remote: 'todo' },
  get_goal: { mode: 'request', remote: 'goal' },
  create_goal: { mode: 'request' },
  update_goal: { mode: 'request' },
  list_agents: { remote: 'roster' },
  send_message: { remote: 'message' },
  list_subagent_models: {},
  subagent: { managed: true },
  subagent_fork: { mode: 'request', managed: true },
  ask_user_question: { mode: 'question', remote: 'answers' },
  session_search: { mode: 'request' },
  session_event_search: { mode: 'request' },
  session_trace: { mode: 'request' },
  session_event_trace: { mode: 'request' },
  // The locked session_event_read exposes raw events as one opaque string;
  // session_send_message has no native proof of a request for that exact delivery.
  // Neither is safe to offer as a programmable delegate of the current request.
}

export const hostToolEntries = Object.entries(RULES)

export function hostRule(name: string): HostRule | undefined {
  return Object.hasOwn(RULES, name) ? RULES[name] : undefined
}

/** Node replies carry only the fields this route admits, never native views or event data. */
export function projectHostValue(value: Json, remote: HostRule['remote']): Json {
  switch (remote) {
    case 'todo': {
      const counts = isRecord(value) ? value.counts : undefined
      if (isRecord(counts)) {
        const { pending, inProgress, completed } = counts
        if (
          typeof pending === 'number' &&
          typeof inProgress === 'number' &&
          typeof completed === 'number'
        ) {
          return { counts: { pending, inProgress, completed } }
        }
      }
      break
    }
    case 'goal': {
      if (!isRecord(value)) break
      if (value.goal === null) return { goal: null }
      if (!isRecord(value.goal)) break
      const { phase, revision, roundsStarted, maxGoalRounds } = value.goal
      const { activation } = value
      if (
        (phase === 'active' || phase === 'paused' || phase === 'blocked' || phase === 'complete') &&
        typeof revision === 'number' &&
        typeof roundsStarted === 'number' &&
        typeof maxGoalRounds === 'number' &&
        (activation === 'armed' || activation === 'disarmed')
      )
        return { goal: { phase, revision, roundsStarted, maxGoalRounds }, activation }
      break
    }
    case 'roster': {
      if (!isRecord(value) || !Array.isArray(value.agents)) break
      // The runtime's reserved lead is already addressable from a delegated script.
      // Other names, session ids, descriptions and capacity have no node grant.
      const lead = value.agents.find((row: unknown) => isRecord(row) && row.name === 'lead')
      if (isRecord(lead) && (lead.status === 'running' || lead.status === 'inactive')) {
        return { agents: [{ name: 'lead', status: lead.status }] }
      }
      break
    }
    case 'message':
      return { delivered: true }
    case 'answers': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) break
      if (value.pending === true) {
        throw new CoreError('interaction_timeout', 'The question expired before the user answered')
      }
      // Only the native structured answer is deliverable. Pending call ids and
      // other metadata belong to the host, even when a policy replaces the value.
      if (Array.isArray(value.answers)) {
        const answers: Json[] = []
        for (const item of value.answers) {
          if (item === null || typeof item !== 'object' || Array.isArray(item)) break
          const { id, selected, custom } = item
          if (typeof id !== 'string' || !Array.isArray(selected)) break
          if (!selected.every((label) => typeof label === 'string')) break
          if (custom !== undefined && typeof custom !== 'string') break
          answers.push({ id, selected, ...(custom === undefined ? {} : { custom }) })
        }
        if (answers.length === value.answers.length) return { answers }
      }
      break
    }
    case undefined:
      return value
  }
  throw new CoreError('upstream_error', 'Host tool did not return a deliverable result')
}

export function hostFailure(
  error: { readonly code?: string; readonly message: string },
  remote: boolean,
  question: boolean,
): CoreError {
  const { code, message } = error
  if (question) {
    if (code === 'NO_PROVIDER' || code === 'DELEGATED_CALLER' || code === 'CALLER_NOT_LIVE') {
      return interactionUnavailable()
    }
    if (code === 'ASK_TIMED_OUT') {
      return new CoreError('interaction_timeout', 'The question expired before the user answered')
    }
  }
  if (
    code === 'ABORTED' ||
    code === 'ABORTED_BEFORE_DISPATCH' ||
    code === 'ASK_ABORTED' ||
    code === 'ASK_CANCELLED'
  ) {
    return new CoreError('cancelled', 'Host tool call was cancelled')
  }
  if (code === 'UNKNOWN_TOOL' || code === 'TOOL_REGISTRY_UNAVAILABLE') {
    return new CoreError('precondition_failed', 'Host tool is no longer available')
  }
  if (code === 'UNAUTHORIZED' || code === 'TOOL_CONTEXT_UNAVAILABLE') {
    return new CoreError('target_denied', 'Host tool rejected this caller or recipient', {
      tool_code: code,
    })
  }
  if (code === 'GOAL_STALE_REVISION') {
    return new CoreError('precondition_failed', 'The goal changed; read its current revision', {
      tool_code: code,
    })
  }
  if (
    code === 'APPROVAL_REJECTED' ||
    code === 'APPROVAL_UNAVAILABLE' ||
    code === 'APPROVAL_CANCELLED'
  ) {
    return new CoreError('target_denied', 'Host tool approval was not granted', { tool_code: code })
  }
  if (code === 'INVALID_ARGS') {
    return new CoreError(
      'bad_frame',
      remote || Buffer.byteLength(message) > 1024 ? 'Invalid host tool arguments' : message,
      { tool_code: code },
    )
  }
  if (
    code === 'target_denied' ||
    code === 'target_invalid' ||
    code === 'bad_frame' ||
    code === 'precondition_failed' ||
    code === 'cancelled' ||
    code === 'timeout' ||
    code === 'overloaded'
  ) {
    return new CoreError(
      code,
      remote || Buffer.byteLength(message) > 1024 ? 'Host tool rejected the call' : message,
    )
  }
  // Never return raw policy diagnostics, rendered content, or provider errors to a node.
  if (
    code !== undefined &&
    /^(?:GOAL_|SESSION_QUERY_|SESSION_SEARCH_|MODEL_ROUTE_|LLM_PROVIDER_|AGENT_NAME_)[A-Z_]+$/u.test(
      code,
    )
  ) {
    return new CoreError(
      code.endsWith('UNAUTHORIZED') || code.endsWith('REQUIRED')
        ? 'target_denied'
        : 'upstream_error',
      remote || Buffer.byteLength(message) > 1024 ? 'Host tool rejected the call' : message,
      { tool_code: code },
    )
  }
  return new CoreError('upstream_error', 'Host tool failed')
}
