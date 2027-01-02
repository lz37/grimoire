import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { MemoryMessage, MemorySnapshot } from 'arcanist'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'grimoire-memory': {
      kind: 'grimoire-memory'
      form: 'recall'
      snapshot?: MemorySnapshot
      taskId?: string
    }
    'grimoire-notice': { kind: 'grimoire-notice'; form: 'notice' }
  }
}

type ObjectSchema<Fields extends Record<string, unknown>> = ReturnType<typeof z.object<Fields>>

function strictObject<Fields extends Record<string, unknown>>(
  fields: Fields,
  section: string,
): z<Parameters<ObjectSchema<Fields>>[0], ReturnType<ObjectSchema<Fields>>> {
  const shape = z.object(fields)
  // Inspect raw keys before Schemastery has a chance to discard them.
  return z.transform(
    z.any<Parameters<typeof shape>[0]>(),
    (input) => {
      if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
        for (const key of Reflect.ownKeys(input)) {
          if (!Object.hasOwn(fields, key)) {
            if (key === 'fallback' && section === 'memory') {
              throw new z.ValidationError(
                'memory.fallback was removed: back up the old ledger, preview migration, then choose direct or durable delivery',
                { path: [section, key] },
              )
            }
            throw new z.ValidationError('unrecognized key', { path: [section, key] })
          }
        }
      }
      return shape(input)
    },
    true,
  )
}

const project = strictObject(
  {
    node: z.string().required(),
    path: z.string().required(),
    project: z.string().required(),
  },
  'memory.projects',
).required()

export const memoryConfig = strictObject(
  {
    enabled: z.boolean().default(true),
    projects: z.array(project).default([]),
    provider: z.string(),
    // Keep provider-owned keys untouched for the service to validate.
    options: z.any<Record<string, unknown>>(),
    autoRecall: z.boolean().default(true),
    rootRecall: z.union([z.const('recall'), z.const('reflect')]).default('recall'),
    childRecall: z.union([z.const('recall'), z.const('reflect')]).default('recall'),
    mentalModels: z.boolean().default(false),
    machines: z.transform(
      z.any<Record<string, string> | undefined>(),
      (v): Record<string, string> | undefined =>
        v === undefined ? undefined : z.dict(z.string().required())(v),
      true,
    ),
    prepareSwitchOnClose: z.boolean().default(false),
    delivery: z.union([z.const('direct'), z.const('durable')]).default('direct'),
  },
  'memory',
).default({})

/** dsh puts the parent attribution in its own block ahead of the delegated task. */
export function initialRelay(message: UserMessage, parent: SessionId): boolean {
  return (
    message.source.kind === 'agent-message' &&
    message.source.senderSessionId === parent &&
    message.content.length === 2
  )
}

/** Track only the first claimed task of a newly started child, never restored history. */
export class InitialDelegationTasks {
  readonly #children = new WeakMap<Agent, { readonly parent: SessionId; task?: MessageId }>()

  started(agent: Agent): void {
    const { origin, parentSession } = agent.session.header
    if (origin === 'subagent' && parentSession !== undefined) {
      this.#children.set(agent, { parent: parentSession })
    }
  }

  claim(agent: Agent, messages: readonly UserMessage[]): MessageId | undefined {
    const initial = this.#children.get(agent)
    if (initial === undefined || initial.task !== undefined) return initial?.task
    // dsh claims next-step messages first, then appends the single queued turn input.
    const task = messages.at(-1)
    if (task === undefined || !initialRelay(task, initial.parent)) {
      this.#children.delete(agent)
      return undefined
    }
    // Keep just the id so a returned inbox claim can retry without accepting a follow-up.
    initial.task = task.id
    return task.id
  }
}

/** Only original messages still admitted by downstream hooks, newest first. */
export function* memoryMessages(
  messages: readonly UserMessage[],
  admitted: readonly UserMessage[],
  delegatedTask: MessageId | undefined,
): Iterable<MemoryMessage> {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (messages !== admitted && !admitted.includes(message)) continue
    yield memoryMessage(message, delegatedTask)
  }
}

export function memoryMessage(
  message: UserMessage,
  delegatedTask: MessageId | undefined,
): MemoryMessage {
  const offset = message.id === delegatedTask ? 1 : 0
  const first = message.content[offset]
  return {
    id: message.id,
    user: offset === 1 || message.source.kind === 'user',
    partCount: message.content.length - offset,
    firstText: first?.type === 'text' ? first.text : undefined,
  }
}

export function recallMessage(
  text: string,
  snapshot: MemorySnapshot,
  taskId?: string,
): UserMessage {
  return createUserMessage({
    source: {
      kind: 'grimoire-memory',
      form: 'recall',
      snapshot,
      ...(taskId === undefined ? {} : { taskId }),
    },
    content: [{ type: 'text', text }],
  })
}
