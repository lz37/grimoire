/**
 * The `approvals` tool: what the main agent may do with a parked protected
 * change.
 *
 * A subagent cannot ask the human, so its refused `write`, `edit` or `delete`
 * arrives here as a pending request. This tool is the whole decision surface:
 *
 * - `list` shows the requests that belong to the calling main agent;
 * - `reject` refuses one, delivering the rejection (and an optional note) to the
 *   subagent that asked;
 * - `forward` asks the human through the approval seam on the request's behalf.
 *   When the answer is `allowed-once`, the queue re-issues the stored call with
 *   the stored grants — the requester never replays it — and both agents are
 *   told what happened.
 *
 * A request belongs to the conversation that can answer for it: another root
 * agent that learns an id is refused (`not_your_request`) rather than being able
 * to forward the change to its own human, or to reject it silently. And an
 * answer that is not a decision — no approval service, or a prompt that ran out
 * of time — leaves the request pending instead of consuming it.
 *
 * There is deliberately no approve action. Approval is the human's, through the
 * seam; an agent that could approve would be asking itself. The same definition
 * is installed in every agent scope, and a subagent that calls it is refused
 * before any state is read.
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { fail } from '#src/errors'
import { isSubagent, type GrantSubject } from '#src/grant'
import { SigilError } from 'sigil'
import type { ApprovalRequestRecord, ApprovalToolName } from '#src/approval/queue'
import {
  applyDomainRecord,
  askApproval,
  capModelText,
  previewDigest,
  PROTECTED_APPLIED_LABEL,
  PROTECTED_FAILED_LABEL,
  PROTECTED_REJECTED_LABEL,
  protectedDenial,
  renderPreview,
  seamQuestion,
  type ApprovalSurface,
} from '#src/approval/request'
import type { RemoteLink } from '#src/tools/remote'

/** Model-visible tool name. */
export const APPROVALS_TOOL_NAME = 'approvals'

/** Relative deadline for the stored call a forwarded request applies. */
export const APPROVAL_APPLY_DEADLINE_MS = 30_000

/** Everything the tool reads from its owner. */
export interface ApprovalsDeps {
  /** Live link for a node identity, the same lookup the fs tools use. */
  readonly linkFor: (nodeId: string) => RemoteLink | undefined
  /** The shared approval surface; absent means nothing can be decided. */
  readonly approval?: ApprovalSurface
}

/** One request as the model sees it in a listing. */
export interface ApprovalSummary {
  readonly id: string
  readonly tool: ApprovalToolName
  readonly target: string
  readonly reason: string
  readonly ageMs: number
}

/** The result value of every action. */
export interface ApprovalsValue {
  readonly action: 'list' | 'reject' | 'forward'
  /** Pending requests; empty for the two decision actions. */
  readonly requests: ApprovalSummary[]
  /** The request a decision named. */
  readonly id?: string
  /** How the decision left it. */
  readonly state?: 'rejected' | 'applied' | 'pending'
  /** The seam's answer or the failure that followed approval, when either matters. */
  readonly detail?: string
}

/** One `approvals` call, already validated by the parameter schema. */
interface ApprovalsArguments {
  readonly action: 'list' | 'reject' | 'forward'
  readonly id?: string
  readonly note?: string
}

/** Whether a value is a non-null, non-array object. */
function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** One request as a listing row, with its age measured now. */
function summarize(record: ApprovalRequestRecord, now: number): ApprovalSummary {
  return {
    id: record.id,
    tool: record.tool,
    target: record.displayPath,
    reason: record.reason,
    ageMs: Math.max(0, now - record.createdAt),
  }
}

/** Render one listing or decision the way the model reads it. */
function formatApprovalsOutput(value: ApprovalsValue): string {
  if (value.action === 'list') {
    if (value.requests.length === 0) return 'No protected change requests are waiting.'
    const noun = value.requests.length === 1 ? 'request' : 'requests'
    return [
      `${value.requests.length} protected change ${noun} waiting:`,
      ...value.requests.map(
        (request) =>
          `${request.id} ${request.tool} ${request.target} (${Math.round(request.ageMs / 1000)}s) — ${request.reason}`,
      ),
    ].join('\n')
  }
  if (value.action === 'reject') {
    return `Rejected protected change request ${value.id ?? ''}.`
  }
  switch (value.state) {
    case 'applied':
      return `Applied protected change request ${value.id ?? ''}.`
    case 'pending':
      return value.detail === 'approval_unavailable'
        ? `Protected change request ${value.id ?? ''} is still pending: no approval service is available to ask the human.`
        : `Protected change request ${value.id ?? ''} is still pending: the approval prompt expired.`
    default:
      return `Protected change request ${value.id ?? ''} was rejected${value.detail === undefined ? '' : ` (${value.detail})`}.`
  }
}

/** One injected rejection, labelled and self-contained. */
function rejectionMessage(record: ApprovalRequestRecord, note: string, detail?: string): string {
  return [
    `${PROTECTED_REJECTED_LABEL} request ${record.id}: ${record.tool} on ${record.canonicalPath} was rejected.`,
    ...(detail === undefined ? [] : [`Outcome: ${detail}.`]),
    ...(note.length === 0 ? [] : [`Note: ${note}`]),
  ].join(' ')
}

/** Tell both the decision maker and the requester what happened. */
function announce(surface: ApprovalSurface, record: ApprovalRequestRecord, message: string): void {
  surface.inject(record.requesterAgentId, message)
  if (record.mainAgentId !== undefined && record.mainAgentId !== record.requesterAgentId) {
    surface.inject(record.mainAgentId, message)
  }
}

/**
 * Apply one stored request through the landing action it carries.
 *
 * A domain record is written here, on the dsh side, and audited; a node call is
 * re-issued on the node with its approval id. The record was already taken from
 * the queue, so an approval is spent exactly once: a failed apply is reported as
 * failed, never re-queued for a second human answer that would replay a change
 * the node may already have applied.
 *
 * @param deps - live links.
 * @param surface - the queue's owner, for the context the domains resolve from.
 * @param record - the request being applied.
 * @param exec - the running call, for its cancellation.
 * @throws HarnessError `node_offline` when the node is no longer reachable.
 * @throws SigilError `precondition_failed` when a global write lost its version.
 */
async function applyStored(
  deps: ApprovalsDeps,
  surface: ApprovalSurface,
  record: ApprovalRequestRecord,
  exec: { readonly signal?: AbortSignal },
): Promise<void> {
  const apply = record.apply
  if (apply.kind === 'domain') {
    await applyDomainRecord(surface.ctx, apply, {
      requestId: record.id,
      tool: record.tool,
      target: record.canonicalPath,
    })
    return
  }
  const link = apply.nodeId === undefined ? undefined : deps.linkFor(apply.nodeId)
  if (link === undefined) {
    fail('node_offline', `node ${apply.node} is offline, so request ${record.id} cannot be applied`)
  }
  const params: Record<string, unknown> = isRecordObject(apply.params) ? { ...apply.params } : {}
  // A removal is applied only to the scope the human saw: the node rebuilds the
  // plan and refuses a digest that no longer matches, so an approval cannot
  // cover a tree that grew or shrank while the question was open.
  const expected = previewDigest(record.preview)
  if (record.tool === 'delete' && expected !== undefined && params.expected === undefined) {
    params.expected = expected
  }
  await link.request(
    apply.method,
    { ...params, approval: record.id },
    {
      deadlineMs: APPROVAL_APPLY_DEADLINE_MS,
      ...(exec.signal === undefined ? {} : { signal: exec.signal }),
      grantRoots: apply.grantRoots,
      grantCapabilities: apply.grantCapabilities,
      agent: record.requesterAgentId,
    },
  )
}

/**
 * Build the `approvals` tool definition.
 * @param deps - live links and the shared approval surface.
 */
export function createApprovalsTool(deps: ApprovalsDeps): ToolDefinition {
  const surface = deps.approval
  return defineTool({
    name: APPROVALS_TOOL_NAME,
    description:
      'Decide protected change requests that a subagent parked because only this conversation can approve them. action "list" shows the pending requests belonging to this agent, action "reject" refuses one with an optional note, and action "forward" asks the human and, when allowed once, applies the stored change exactly as the requester made it. Only the main agent may call this; there is no action that approves without the human.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['list', 'reject', 'forward'],
        description:
          'list for the pending requests, reject to refuse one, forward to ask the human and apply an allowed one.',
      },
      id: {
        type: 'string',
        description: 'Request id from list; required for reject and forward.',
      },
      note: {
        type: 'string',
        description: 'reject only: a short note delivered to the agent that asked.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            required: true,
            enum: ['list', 'reject', 'forward'],
          },
          requests: {
            type: 'array',
            required: true,
            description: 'Pending requests; empty for reject and forward.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                tool: {
                  type: 'string',
                  required: true,
                  enum: ['write', 'edit', 'delete'],
                },
                target: { type: 'string', required: true },
                reason: { type: 'string', required: true },
                ageMs: { type: 'integer', required: true },
              },
            },
          },
          id: { type: 'string', description: 'The request a decision named.' },
          state: {
            type: 'string',
            enum: ['rejected', 'applied', 'pending'],
            description:
              'rejected, applied, or pending when the prompt expired or no approval service could be asked; a pending request can be forwarded again.',
          },
          detail: { type: 'string', description: 'The seam answer or failure that followed.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatApprovalsOutput(value) }],
      presentationMeta: (_args, value): JsonValue => ({
        action: value.action,
        ...(value.id === undefined ? {} : { id: value.id }),
        ...(value.state === undefined ? {} : { state: value.state }),
        requests: value.requests.map((request) => request.id),
      }),
    },
    async execute(args: ApprovalsArguments, exec): Promise<ApprovalsValue> {
      const agent: GrantSubject | undefined = exec.agent
      if (agent === undefined) {
        throw new SigilError(
          'path_denied',
          'approvals needs the calling agent: only a main agent can decide a protected change',
          { data: { reason: 'approval_unavailable' } },
        )
      }
      if (isSubagent(agent)) {
        throw new SigilError(
          'path_denied',
          'a subagent cannot decide protected changes; its request is waiting for the main agent',
          { data: { reason: 'subagent_cannot_approve' } },
        )
      }
      if (surface === undefined) {
        throw new SigilError(
          'path_denied',
          'this deployment has no approval queue, so no protected change can be decided',
          { data: { reason: 'approval_unavailable' } },
        )
      }
      if (args.action === 'list') {
        const now = Date.now()
        return {
          action: 'list',
          requests: surface.queue
            .list(agent.id)
            // The store already scopes by main agent; repeating the check here is
            // what keeps the listing from ever showing a request this agent
            // cannot decide, even if the store's filter changes.
            .filter((record) => record.mainAgentId === agent.id)
            .map((record) => summarize(record, now)),
        }
      }
      if (args.id === undefined || args.id.trim().length === 0) {
        fail('path_invalid', `${args.action} requires the id of a pending protected change request`)
      }
      const id = args.id
      const record = surface.queue.get(id)
      if (record === undefined) {
        fail('path_invalid', `no pending protected change request ${id}`)
      }
      // A request belongs to the conversation that can answer for it. Without
      // this, another root agent holding an id could forward A's request to its
      // own human — which would apply with A's stored grants — or silently
      // reject it.
      if (record.mainAgentId !== agent.id) {
        throw new SigilError(
          'path_invalid',
          `protected change request ${id} does not belong to this agent`,
          { data: { reason: 'not_your_request', requestId: id } },
        )
      }
      if (args.action === 'reject') {
        // The note is model-authored free text that reaches the requester's
        // conversation, so it is capped at the same boundary as a reason.
        const note = capModelText(args.note?.trim() ?? '')
        const rejected = surface.queue.reject(id) ?? record
        surface.inject(rejected.requesterAgentId, rejectionMessage(rejected, note))
        return { action: 'reject', requests: [], id, state: 'rejected' }
      }
      const question = seamQuestion(
        record.tool,
        record.canonicalPath,
        record.reason,
        renderPreview(
          record.tool,
          record.canonicalPath,
          record.preview,
          record.apply.kind === 'node-fs' ? record.apply.params : undefined,
        ),
      )
      const outcome = await askApproval(surface, agent, question)
      if (outcome === 'expired') {
        throw protectedDenial(
          'approval_expired',
          record.canonicalPath,
          record.id,
          record.tool,
          'still-pending',
        )
      }
      if (outcome === 'unavailable') {
        // No human was asked, so this is not a decision: the request stays
        // pending and neither conversation is told the change was rejected.
        return {
          action: 'forward',
          requests: [],
          id,
          state: 'pending',
          detail: 'approval_unavailable',
        }
      }
      if (outcome !== 'allowed-once') {
        const rejected = surface.queue.reject(id)
        if (rejected === undefined) {
          fail('path_invalid', `protected change request ${id} is no longer pending`)
        }
        announce(surface, rejected, rejectionMessage(rejected, '', outcome))
        return { action: 'forward', requests: [], id, state: 'rejected', detail: outcome }
      }
      // The approval is spent once, whether or not the re-issue succeeds: taking
      // the record first is what stops a second forward from replaying a change
      // the node may already have applied.
      if (surface.queue.markApplied(id) === undefined) {
        fail('path_invalid', `protected change request ${id} is no longer pending`)
      }
      try {
        await applyStored(deps, surface, record, exec)
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        announce(
          surface,
          record,
          `${PROTECTED_FAILED_LABEL} request ${record.id}: ${record.tool} on ${record.canonicalPath} was approved but failed: ${detail}`,
        )
        throw error
      }
      announce(
        surface,
        record,
        `${PROTECTED_APPLIED_LABEL} request ${record.id}: ${record.tool} on ${record.canonicalPath} was approved and applied.`,
      )
      return { action: 'forward', requests: [], id, state: 'applied' }
    },
  })
}
