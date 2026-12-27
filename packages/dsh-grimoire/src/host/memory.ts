import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'

import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { MemoryMessage } from 'arcanist'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'grimoire-memory': { kind: 'grimoire-memory'; form: 'recall' }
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
    remote: z.string(),
    confirmation: z.string(),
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
    fallback: z.boolean().default(true),
  },
  'memory',
).default({})

/** Only original messages still admitted by downstream hooks, newest first. */
export function* memoryMessages(
  messages: readonly UserMessage[],
  admitted: readonly UserMessage[],
): Iterable<MemoryMessage> {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (messages !== admitted && !admitted.includes(message)) continue
    const [first] = message.content
    yield {
      user: message.source.kind === 'user',
      partCount: message.content.length,
      firstText: first?.type === 'text' ? first.text : undefined,
    }
  }
}

export function recallMessage(text: string): UserMessage {
  return createUserMessage({
    source: { kind: 'grimoire-memory', form: 'recall' },
    content: [{ type: 'text', text }],
  })
}
