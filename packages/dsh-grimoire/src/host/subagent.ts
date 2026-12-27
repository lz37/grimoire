/**
 * The host's replacement for dsh's built-in `subagent` tool.
 *
 * Arcanist owns authorization and activation state; this adapter supplies
 * dsh's live instance, startup, and conversation delivery.
 */
import { randomUUID } from 'node:crypto'

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { CONTRACTS, CoreError, startDelegation } from 'arcanist'
import { describeError } from 'sigil'

import { toDshParameters } from '#dsh-grimoire/adapter/schema'

import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type {
  SubagentActivation,
  SubagentActivationSpec,
  SubagentResult,
  SubagentSettledMessageSource,
} from '@deepseek-ai/dsh-subagent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {
  ActivationLedger,
  AgentAccessStore,
  DelegationAdmission,
  SettledActivation,
  WorkspaceLocation,
} from 'arcanist'

import type { HostBroker } from '#dsh-grimoire/host/wait'

/** The catalog adapter this host wrapper implements. */
const SUBAGENT_ADAPTER = 'subagent.start'

/** The provider the grimoire preset's delegation group already configures. */
const SUBAGENT_PROVIDER = 'spawn'

/** The argument shape validated by dsh's catalog-driven tool schema. */
type SubagentArgs = {
  readonly description: string
  readonly prompt: string
  readonly default_target?: string
  readonly permissions: unknown
}

/** What the wrapper needs from one live parent Agent. */
export interface SubagentParent {
  readonly id: string
  readonly status: 'idle' | 'running'
  followup(message: UserMessage): void
  inject(message: UserMessage): void
}

/** The live Agent registry, reduced to lookup by durable id. */
interface SubagentAgents {
  get(id: string): SubagentParent | undefined
}

/** The one subagent service method this tool calls. */
interface SubagentService {
  startActivation(spec: SubagentActivationSpec): Promise<SubagentActivation>
}

/** Everything the wrapper reads. */
interface SubagentToolOptions {
  /** Resolve the service at call time; a composition may mount it after this plugin. */
  readonly service: () => SubagentService | undefined
  readonly agents: SubagentAgents
  readonly access: Pick<AgentAccessStore, 'get'>
  readonly admit: (childId: string) => DelegationAdmission | undefined
  readonly ledger: ActivationLedger
  readonly broker: Pick<HostBroker, 'announce'>
  readonly log: (message: string) => void
  readonly locateWorkspace: (name: string) => WorkspaceLocation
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
function completionMessage(result: SettledActivation<SubagentResult['stopReason']>): UserMessage {
  const childId = SessionId(result.id)
  const summary = `[subagent finished] subagent ${childId} ${stopSummary(result.stopReason)}`
  const body =
    result.stopReason === 'completed'
      ? (result.text ?? 'It left no closing message.')
      : (result.diagnostic ?? result.text ?? 'It stopped before finishing and left no diagnostic.')
  const source: SubagentSettledMessageSource = {
    kind: 'subagent-settled',
    form: 'notice',
    // The source summary is a one-line account, not the closing text.
    summary: summary.length > 200 ? `${summary.slice(0, 197)}...` : summary,
    stopReason: result.stopReason,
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

/** Project the dsh result once, for both wait state and the completion message. */
function activationReport(result: SubagentResult) {
  let text = ''
  for (const block of result.output) {
    if (block.type === 'text' && block.text.length > 0) {
      text = text.length === 0 ? block.text : `${text}\n\n${block.text}`
    }
  }
  return {
    stopReason: result.stopReason,
    ...(text.length === 0 ? {} : { text }),
    ...(result.diagnostic === undefined ? {} : { diagnostic: result.diagnostic }),
  }
}

/**
 * Build the `subagent` tool definition.
 *
 * One shared definition serves every Agent scope: the parent is the call's own
 * `exec.agent`, so no per-agent closure is needed and no definition outlives the
 * plugin that built it.
 */
export function createSubagentTool(options: SubagentToolOptions): ToolDefinition {
  const contract = CONTRACTS.find((entry) => entry.adapter === SUBAGENT_ADAPTER)
  if (contract === undefined) {
    throw new Error(`the tool catalog has no ${SUBAGENT_ADAPTER} declaration`)
  }

  return defineTool({
    name: contract.name,
    description: contract.description,
    parameters: toDshParameters(contract.parameters),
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
    async execute(input, exec) {
      // dsh validates the generated schema before execution. The runtime catalog
      // cannot retain the literal keys defineTool would infer from an inline spec.
      const args = input as SubagentArgs
      const parent = exec.agent
      if (parent === undefined) {
        throw new CoreError('target_invalid', 'the subagent tool requires a calling agent')
      }
      const parentId = String(parent.id)
      const childId = await startDelegation<SubagentResult['stopReason']>(
        {
          parentId,
          permissions: args.permissions,
          defaultTarget: args.default_target,
          signal: exec.signal,
        },
        {
          access: options.access,
          admit: options.admit,
          ledger: options.ledger,
          locateWorkspace: options.locateWorkspace,
          parentStatus: () => (options.agents.get(parentId) === parent ? parent.status : undefined),
          prepare() {
            const service = options.service()
            if (service === undefined) {
              throw new CoreError(
                'upstream_error',
                'the subagent service is unavailable; delegation cannot start',
              )
            }
            const childId = SessionId(`session-${randomUUID()}`)
            return {
              childId,
              async start() {
                const activation = await service.startActivation({
                  provider: SUBAGENT_PROVIDER,
                  label: args.description,
                  childId,
                  prompt: [{ type: 'text', text: args.prompt }],
                  parent,
                  signal: exec.signal,
                  delivery: 'caller',
                })
                return { result: activation.result.then(activationReport) }
              },
            }
          },
          deliver(entry, method) {
            try {
              parent[method](completionMessage(entry))
              return true
            } catch (error) {
              options.log(
                `grimoire: cannot deliver subagent ${entry.id} completion to ${parentId}: ${describeError(error)}`,
              )
              return false
            }
          },
          announce: (id) => options.broker.announce(id),
          cleanupFailed(childId, error) {
            options.log(
              `grimoire: access cleanup failed for subagent ${childId}: ${describeError(error)}`,
            )
          },
        },
      )
      return { subagentId: childId }
    },
  })
}
