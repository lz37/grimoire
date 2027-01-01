import { randomUUID } from 'node:crypto'

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { CONTRACTS, CoreError, startDelegation } from 'arcanist'
import { describeError } from 'sigil'

import { asHarnessError } from '#dsh-grimoire/adapter/failure'
import { toDshParameters } from '#dsh-grimoire/adapter/schema'
import { claimForkHistory, refuseForkHistory } from '#dsh-grimoire/host/subagent-history'
import { prepareChildRoute } from '#dsh-grimoire/host/subagent-model'
import { sameCordisIdentity } from '#dsh-grimoire/host/subagent-service'

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type {
  SubagentActivation,
  SubagentActivationSpec,
  SubagentProvider,
  SubagentResult,
  SubagentSettledMessageSource,
} from '@deepseek-ai/dsh-subagent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {
  ActivationLedger,
  AgentAccessStore,
  DelegationAdmission,
  DelegationModelRequest,
  SettledActivation,
  WorkspaceLocation,
} from 'arcanist'

import type { ForkHistoryClaim } from '#dsh-grimoire/host/subagent-history'
import type { HostBroker } from '#dsh-grimoire/host/wait'

const ADAPTERS = { spawn: 'subagent.start', fork: 'subagent.fork' } as const
type Kind = keyof typeof ADAPTERS

type SubagentArgs = DelegationModelRequest & {
  readonly description: string
  readonly prompt: string
  readonly name?: string
  readonly default_target?: string
  readonly permissions: unknown
}

export interface SubagentReceipt {
  readonly name: string
  readonly activation_id: string
}

interface SubagentService {
  getProvider(name: string): SubagentProvider | undefined
  resolveMaxDepth(): number | undefined
  startActivation(spec: SubagentActivationSpec): Promise<SubagentActivation>
}

interface SubagentToolOptions {
  readonly service: () => SubagentService | undefined
  readonly agents: { get(id: string): Agent | undefined }
  readonly access: Pick<AgentAccessStore, 'get'>
  readonly admit: (childId: string) => DelegationAdmission | undefined
  readonly ledger: ActivationLedger
  readonly broker: Pick<HostBroker, 'announce'>
  readonly log: (message: string) => void
  readonly locateWorkspace: (name: string) => WorkspaceLocation
}

export interface SubagentTools {
  readonly definitions: readonly ToolDefinition[]
  claim(agent: Agent): () => void
  close(): Promise<void>
}

interface Claim {
  readonly controller: AbortController
  readonly history: ForkHistoryClaim
}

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

function completionMessage(
  name: string,
  result: SettledActivation<SubagentResult['stopReason']>,
): UserMessage {
  const childId = SessionId(result.id)
  const summary = `[subagent finished] subagent ${childId} (${name}) ${stopSummary(result.stopReason)}`
  const body =
    result.stopReason === 'completed'
      ? (result.text ?? 'It left no closing message.')
      : (result.diagnostic ?? result.text ?? 'It stopped before finishing and left no diagnostic.')
  const source: SubagentSettledMessageSource = {
    kind: 'subagent-settled',
    form: 'notice',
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

/** Both start tools share the same admission, tree, and exact-activation cleanup. */
export function createSubagentTools(options: SubagentToolOptions): SubagentTools {
  const claims = new Map<Agent, Claim>()
  const claimedSessions = new WeakSet<Agent['session']>()
  const disposing = new Set<Promise<void>>()
  let closed = false

  function ownActivation(activation: SubagentActivation, signal: AbortSignal): void {
    const dispose = (): void => {
      const done = activation.dispose().catch((error: unknown) => {
        options.log(
          `grimoire: subagent ${activation.childId} did not stop: ${describeError(error)}`,
        )
      })
      disposing.add(done)
      void done.finally(() => disposing.delete(done))
    }
    signal.addEventListener('abort', dispose, { once: true })
    const off = (): void => signal.removeEventListener('abort', dispose)
    void activation.result.then(off, off)
    if (signal.aborted) dispose()
  }

  function definition(kind: Kind): ToolDefinition {
    const adapter = ADAPTERS[kind]
    const contract = CONTRACTS.find((entry) => entry.adapter === adapter)
    if (contract === undefined) throw new Error(`the tool catalog has no ${adapter} declaration`)
    return defineTool({
      name: contract.name,
      host: 'independent',
      description: contract.description,
      parameters: toDshParameters(contract.parameters),
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', required: true },
            activation_id: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [
          { type: 'text', text: `started subagent ${value.activation_id} (${value.name})` },
        ],
        presentationMeta: (_args, value) => ({ kind: 'activation', name: value.name }),
      },
      isConcurrencySafe: () => true,
      async execute(input, exec): Promise<SubagentReceipt> {
        // oxlint-disable-next-line no-unsafe-type-assertion -- dsh validated the dynamic catalog schema before invoking execute.
        const args = input as typeof input & SubagentArgs
        const parent = exec.agent
        const claim = parent === undefined ? undefined : claims.get(parent)
        if (parent === undefined || claim === undefined) {
          throw asHarnessError(
            new CoreError('target_denied', 'delegation requires a live Grimoire agent'),
          )
        }
        const parentId = String(parent.id)
        const lifetime = claim.controller.signal
        const signal = AbortSignal.any([exec.signal, lifetime])
        const parentStatus = () =>
          !lifetime.aborted && options.agents.get(parentId) === parent ? parent.status : undefined
        return startDelegation<SubagentResult['stopReason']>(
          {
            kind,
            parentId,
            permissions: args.permissions,
            defaultTarget: args.default_target,
            signal,
          },
          {
            access: options.access,
            admit: options.admit,
            ledger: options.ledger,
            locateWorkspace: options.locateWorkspace,
            parentStatus,
            async prepare(permissions) {
              const service = options.service()
              const provider = service?.getProvider(kind)
              if (
                service === undefined ||
                provider?.continuable !== true ||
                provider.inheritsParentContext !== (kind === 'fork')
              ) {
                throw new CoreError('upstream_error', `the local ${kind} provider is unavailable`)
              }
              const route = await prepareChildRoute(parent, args, signal, exec.toolStep)
              const assertHistory =
                kind === 'fork'
                  ? await (typeof claim.history === 'string'
                      ? refuseForkHistory(claim.history)
                      : claim.history.prepare(permissions, signal))
                  : undefined
              const childId = SessionId(`session-${randomUUID()}`)
              return {
                childId,
                async start() {
                  if (
                    !sameCordisIdentity(service, options.service()) ||
                    !sameCordisIdentity(provider, service.getProvider(kind))
                  ) {
                    throw new CoreError(
                      'upstream_error',
                      `the local ${kind} provider changed before dispatch`,
                    )
                  }
                  const maxDepth = service.resolveMaxDepth()
                  const activation = await route.dispatch((activationSignal) => {
                    assertHistory?.()
                    return service.startActivation({
                      provider: kind,
                      label: args.description,
                      childId,
                      prompt: [{ type: 'text', text: args.prompt }],
                      parent,
                      signal: activationSignal,
                      delivery: 'caller',
                      ...(args.name === undefined ? {} : { name: args.name }),
                      ...(route.options === undefined ? {} : { agentOptions: route.options }),
                      ...(maxDepth === undefined ? {} : { maxDepth }),
                    })
                  })
                  ownActivation(activation, lifetime)
                  return {
                    name: activation.name,
                    result: activation.result.then(activationReport),
                  }
                },
              }
            },
            deliver(entry, method, name) {
              try {
                parent[method](completionMessage(name, entry))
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
        ).then(
          ({ name, activationId }) => ({ name, activation_id: activationId }),
          (error: unknown) => {
            throw asHarnessError(error)
          },
        )
      },
    })
  }

  return {
    definitions: [definition('spawn'), definition('fork')],
    claim(agent) {
      if (closed) throw new CoreError('cancelled', 'the managed child runtime is closed')
      const session = agent.session
      const first = !claimedSessions.has(session)
      claimedSessions.add(session)
      const history = first
        ? claimForkHistory(agent, options.access.get(String(agent.id)))
        : 'mode_reclaimed'
      const claim = { controller: new AbortController(), history }
      claims.set(agent, claim)
      return () => {
        if (claims.get(agent) === claim) claims.delete(agent)
        claim.controller.abort()
        if (typeof history !== 'string') history.close()
      }
    },
    async close() {
      closed = true
      for (const { controller, history } of claims.values()) {
        controller.abort()
        if (typeof history !== 'string') history.close()
      }
      claims.clear()
      // A dispatched startup owns its storage lease and observes the abort;
      // if it publishes late, ownActivation stops that exact activation.
      await Promise.allSettled(disposing)
    },
  }
}
