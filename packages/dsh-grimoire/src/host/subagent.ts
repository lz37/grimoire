/**
 * The host's replacement for dsh's built-in `subagent` tool.
 *
 * The built-in delegates with the parent's ambient host surface. This wrapper
 * does the same delegation under the Grimoire contract: the child starts with an
 * explicit, closed target policy that is a subset of the caller's, its durable
 * access row exists before the child does and disappears if startup fails, and
 * its one completion message is delivered by this host instead of the default
 * parent-delivery path.
 */
import { randomUUID } from 'node:crypto'

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  assertPermissionsSubset,
  CoreError,
  evaluateTarget,
  parsePermissions,
  parseTarget,
} from 'arcanist'
import { describeError } from 'sigil'

import { settledText } from '#dsh-grimoire/host/activation'
import { HostBroker } from '#dsh-grimoire/host/wait'

import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type {
  SubagentActivation,
  SubagentActivationSpec,
  SubagentResult,
  SubagentSettledMessageSource,
} from '@deepseek-ai/dsh-subagent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { AgentAccessStore, Permissions, Target, WorkspaceLocation } from 'arcanist'

import type { ActivationLedger, ActivationTable } from '#dsh-grimoire/host/activation'

/** The model-facing name this wrapper takes from the built-in tool. */
export const SUBAGENT_TOOL_NAME = 'subagent'

/** The provider the grimoire preset's delegation group already configures. */
export const SUBAGENT_PROVIDER = 'spawn'

/** The exact argument object the wrapper accepts. */
export interface SubagentArgs {
  readonly description: string
  readonly prompt: string
  readonly default_target?: string
  readonly permissions: {
    readonly allow?: readonly string[]
    readonly deny?: readonly string[]
  }
}

/** What the wrapper needs from one live parent Agent. */
export interface SubagentParent {
  readonly id: string
  readonly status: 'idle' | 'running'
  readonly session: { readonly id: string }
  followup(message: UserMessage): void
  inject(message: UserMessage): void
}

/** The live Agent registry, reduced to lookup by durable id. */
export interface SubagentAgents {
  get(id: string): SubagentParent | undefined
}

/** The one subagent service method this tool calls. */
export interface SubagentService {
  startActivation(spec: SubagentActivationSpec): Promise<SubagentActivation>
}

/** Everything the wrapper reads. */
export interface SubagentToolOptions {
  /** Resolve the service at call time; a composition may mount it after this plugin. */
  readonly service: () => SubagentService | undefined
  readonly agents: SubagentAgents
  readonly access: AgentAccessStore
  readonly ledger: ActivationLedger
  readonly activations: ActivationTable
  readonly broker: Pick<HostBroker, 'announce'>
  readonly log: (message: string) => void
  /** Resolve one workspace alias to its node for a default-target policy check. */
  readonly locateWorkspace?: (name: string) => WorkspaceLocation
  /** Provider name; defaults to the preset's `spawn`. */
  readonly provider?: string
}

/** Why one child ended, as its one completion notice states it. */
function stopSummary(stopReason: SubagentResult['stopReason']): string {
  switch (stopReason) {
    case 'completed':
      return 'finished.'
    case 'aborted':
      return 'was stopped before it finished.'
    case 'max-tokens':
      return 'ran out of room before it finished.'
    case 'refusal':
      return 'declined the task.'
    case 'error':
      return 'failed before it finished.'
    default:
      return `ended abnormally (${String(stopReason)}) before it finished.`
  }
}

/** The one message a settled child delivers to its parent. */
function completionMessage(childId: SessionId, result: SubagentResult): UserMessage {
  const summary = `[subagent finished] subagent ${childId} ${stopSummary(result.stopReason)}`
  const body =
    result.stopReason === 'completed'
      ? settledText(result) || 'It left no closing message.'
      : (result.diagnostic ??
        (settledText(result) || 'It stopped before finishing and left no diagnostic.'))
  const source: SubagentSettledMessageSource = {
    kind: 'subagent-settled',
    form: 'notice',
    // The source summary is a one-line account, not the closing text.
    summary: summary.length > 200 ? `${summary.slice(0, 197)}...` : summary,
    senderSessionId: childId,
  }
  return createUserMessage({
    content: [
      { type: 'text', text: summary },
      { type: 'text', text: body },
    ],
    source,
  })
}

/** A target string the store would accept back; refuses a malformed spelling. */
function childPolicy(
  args: SubagentArgs,
  locateWorkspace: ((name: string) => WorkspaceLocation) | undefined,
): {
  readonly permissions: Permissions
  readonly defaultTarget: Target | undefined
} {
  const permissions = parsePermissions(args.permissions)
  const wireTarget = args.default_target
  const defaultTarget = wireTarget === undefined ? undefined : parseTarget(wireTarget)
  // A default the child's own policy does not allow would make every unspecified
  // call fail after the child already exists; refuse it before startup instead.
  // A workspace target uses the host mirror only to decide which node's rule
  // covers it; an unknown or ambiguous alias stays `unresolved` and fails closed.
  const location =
    defaultTarget?.kind === 'workspace' ? locateWorkspace?.(defaultTarget.workspace) : undefined
  const node = location?.kind === 'unique' ? location.node : undefined
  if (defaultTarget !== undefined && evaluateTarget(permissions, defaultTarget, node) !== 'allow') {
    throw new CoreError(
      'target_denied',
      `${String(wireTarget)} is outside this child's permissions`,
      { target: String(wireTarget) },
    )
  }
  return { permissions, defaultTarget }
}

/**
 * Build the `subagent` tool definition.
 *
 * One shared definition serves every Agent scope: the parent is the call's own
 * `exec.agent`, so no per-agent closure is needed and no definition outlives the
 * plugin that built it.
 */
export function createSubagentTool(options: SubagentToolOptions): ToolDefinition {
  const provider = options.provider ?? SUBAGENT_PROVIDER

  const deliverSettlement = (
    parentId: string,
    expectedParent: SubagentParent,
    childId: SessionId,
    result: SubagentResult,
  ): void => {
    const parent = options.agents.get(parentId)
    if (parent !== expectedParent) {
      options.log(
        `grimoire: subagent ${childId} settled after its parent ${parentId} was disposed; no message was delivered`,
      )
      return
    }
    try {
      const message = completionMessage(childId, result)
      // An idle parent must be woken by the one notice; a running parent reads it
      // at its next step without this message starting a second turn.
      if (parent.status === 'idle') parent.followup(message)
      else parent.inject(message)
      options.ledger.markDelivered(childId)
      options.broker.announce(parentId)
    } catch (error) {
      options.log(
        `grimoire: cannot deliver subagent ${childId} completion to ${parentId}: ${describeError(error)}`,
      )
    }
  }

  /** Record one activation once, no matter which settlement path reports it. */
  const watchActivation = (
    parentId: string,
    parent: SubagentParent,
    activation: SubagentActivation,
  ): void => {
    let recorded = false
    const record = (result: SubagentResult): void => {
      if (recorded) return
      recorded = true
      options.ledger.settle(activation.childId, result)
      deliverSettlement(parentId, parent, activation.childId, result)
    }
    activation.result.then(record, (error: unknown) => {
      record({ output: [], stopReason: 'error', diagnostic: describeError(error) })
    })
  }

  return defineTool({
    name: SUBAGENT_TOOL_NAME,
    description:
      "Delegate a self-contained task to a subagent (a separate agent that works in its own context) to offload focused, independent work — research, a scoped implementation, an analysis — so it does not consume this conversation's context. The subagent returns its result, not its intermediate steps. This tool starts an independently managed subagent and immediately returns its id; the runtime notifies you with its final answer when it finishes.",
    parameters: {
      description: {
        type: 'string',
        required: true,
        description: 'A short (3-5 word) description of the delegated task, for display.',
      },
      prompt: {
        type: 'string',
        required: true,
        description:
          "The complete, self-contained task for the subagent. It does not share this conversation's context, so include everything it needs.",
      },
      default_target: {
        type: 'string',
        description:
          'Target the child uses when a call omits one. Must be allowed by `permissions`.',
      },
      permissions: {
        type: 'object',
        required: true,
        additionalProperties: false,
        description:
          "Closed target policy for the child. It must be a subset of this agent's permissions; `allow` omitted means no allow list narrows the child, and `deny` always wins.",
        properties: {
          allow: {
            type: 'array',
            items: { type: 'string' },
            description: "Targets the child may use; omitted means the parent's narrowing stays.",
          },
          deny: {
            type: 'array',
            items: { type: 'string' },
            description: 'Targets the child may never use, checked after `allow`.',
          },
        },
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => {
        const id =
          typeof value === 'object' && value !== null && 'subagentId' in value
            ? value.subagentId
            : undefined
        return [
          {
            type: 'text',
            text:
              typeof id === 'string'
                ? `started subagent ${id}`
                : 'started subagent (id unavailable)',
          },
        ]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args: SubagentArgs, exec) {
      const parent = exec.agent
      if (parent === undefined) {
        throw new CoreError('target_invalid', 'the subagent tool requires a calling agent')
      }
      const parentId = String(parent.id)
      const parentAccess = options.access.get(parentId)
      if (parentAccess === undefined) {
        throw new CoreError('target_denied', `agent ${parentId} has no target policy record`, {
          reason: 'agent_record_missing',
        })
      }
      const policy = childPolicy(args, options.locateWorkspace)
      // Widening is the one thing a delegation can never do: the check names the
      // first target class the child would reach and the parent would not.
      assertPermissionsSubset(parentAccess.permissions, policy.permissions)

      const service = options.service()
      if (service === undefined) {
        throw new CoreError(
          'upstream_error',
          'the subagent service is unavailable; delegation cannot start',
        )
      }

      const childId = SessionId(`session-${randomUUID()}`)
      // The durable row must exist before the child is published, so a child that
      // is already visible can never be read as unrestricted while its policy is
      // still in flight.
      await options.access.registerManaged(childId, {
        permissions: policy.permissions,
        ...(policy.defaultTarget === undefined ? {} : { defaultTarget: policy.defaultTarget }),
      })

      try {
        const activation = await service.startActivation({
          provider,
          label: args.description,
          childId,
          request: {
            prompt: [{ type: 'text', text: args.prompt }],
            parent,
          },
          signal: exec.signal,
          delivery: 'caller',
        })
        options.ledger.begin(childId, parentId)
        options.activations.keep(childId, { parentId, activation })
        watchActivation(parentId, parent, activation)
        return { subagentId: String(childId) }
      } catch (error) {
        options.ledger.remove(childId)
        try {
          await options.access.remove(childId)
        } catch (cleanup: unknown) {
          // The startup failure is the caller's answer; a cleanup failure is
          // this host's problem and must not replace it.
          options.log(
            `grimoire: failed to remove the access row for subagent ${childId}: ${describeError(cleanup)}`,
          )
        }
        throw error
      }
    },
  })
}
