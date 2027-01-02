import { resolve } from 'node:path'

import { BridgeClient, BridgeClientError } from '#omp-legendlore/client'
import { isPositiveSafeInteger, isRecord, isSpaceSelection } from '#omp-legendlore/protocol'
import {
  createAutomaticRecall,
  formatRecall,
  RECALL_CUSTOM_TYPE,
  RECALL_DELIVERY_TYPE,
} from '#omp-legendlore/recall'

import type { AgentToolResult, ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'

import type { BridgeCallRequest, BridgeResult } from '#omp-legendlore/protocol'
import type { RecallDelivery } from '#omp-legendlore/recall'

type ToolResult = AgentToolResult<Record<string, unknown>>

const WRITE_TOOLS = new Set(['retain', 'memory_edit', 'forget', 'memory_delete', 'learn'])

class ToolInputError extends Error {
  readonly code = 'invalid_arguments' as const

  constructor(message: string) {
    super(message)
    this.name = 'ToolInputError'
  }
}

function rootOf(ctx: ExtensionContext): boolean {
  return ctx.agent?.kind === 'main'
}

function requireRoot(ctx: ExtensionContext): void {
  if (!rootOf(ctx)) {
    throw new ToolInputError(
      'Only the main agent can change shared memory; subagents are read-only.',
    )
  }
}

async function invoke(work: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await work()
  } catch (error) {
    return errorResult(error)
  }
}

function textResult(text: string, details: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: 'text', text }], details }
}

function errorResult(error: unknown): ToolResult {
  if (error instanceof BridgeClientError || error instanceof ToolInputError) {
    return {
      content: [{ type: 'text', text: `Memory error (${error.code}): ${error.message}` }],
      details: { error: { code: error.code, message: error.message } },
      isError: true,
    }
  }
  return {
    content: [{ type: 'text', text: 'Memory error (upstream_error): Memory operation failed.' }],
    details: { error: { code: 'upstream_error', message: 'Memory operation failed.' } },
    isError: true,
  }
}

function requiredString(params: Record<string, unknown>, field: string): string {
  const value = params[field]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ToolInputError(`${field} must be a non-empty string`)
  }
  return value
}

function optionalString(params: Record<string, unknown>, field: string): string | undefined {
  const value = params[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new ToolInputError(`${field} must be a string`)
  return value
}

function optionalNonBlank(params: Record<string, unknown>, field: string): string | undefined {
  const value = optionalString(params, field)
  if (value === undefined) return undefined
  if (value.trim() === '') throw new ToolInputError(`${field} must not be blank`)
  return value
}

function optionalLimit(params: Record<string, unknown>): number | undefined {
  const value = params.limit
  if (value === undefined) return undefined
  if (!isPositiveSafeInteger(value))
    throw new ToolInputError('limit must be a positive safe integer')
  return value
}

function spaceSelection(params: Record<string, unknown>): { spaces?: readonly string[] } {
  const spaces = params.spaces
  if (spaces === undefined) return {}
  if (!isSpaceSelection(spaces)) {
    throw new ToolInputError('spaces must be a non-empty array of strings')
  }
  return { spaces }
}

function hasSkillPayload(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim() !== ''
  if (!isRecord(value)) throw new ToolInputError('skill must be an object')
  for (const field of ['action', 'name', 'description', 'body']) {
    const entry = value[field]
    if (typeof entry === 'string' && entry.trim() !== '') return true
  }
  return false
}

function formatReceipt(result: BridgeResult): string {
  const { result: receipt } = result
  const head = receipt.status ?? (receipt.id === undefined ? 'memory operation completed' : 'ok')
  const parts = [head]
  if (receipt.id !== undefined) parts.push(receipt.id)
  if (receipt.revision !== undefined) parts.push(`revision ${receipt.revision}`)
  const summary = parts.join(' ')
  return receipt.note === undefined
    ? `${summary} (space: ${result.space})`
    : `${summary} (space: ${result.space}) — ${receipt.note}`
}

export default function ompLegendLore(pi: ExtensionAPI): void {
  pi.setLabel('LegendLore Memory')
  pi.registerFlag('legendlore-config', {
    description: 'Path to the trusted omp-legendlore JSON configuration',
    type: 'string',
  })

  const configPath = (): string | undefined => {
    const flag = pi.getFlag('legendlore-config')
    if (typeof flag === 'string' && flag.trim() !== '') return resolve(flag.trim())
    const env = process.env.OMP_LEGENDLORE_CONFIG
    if (typeof env === 'string' && env.trim() !== '') return resolve(env.trim())
    return undefined
  }
  const client = new BridgeClient(configPath, (message) => pi.logger.warn(message))
  const autoRecall = createAutomaticRecall(client, configPath)

  const call = async (request: BridgeCallRequest, signal?: AbortSignal): Promise<BridgeResult> =>
    client.call(request, undefined, signal)

  pi.on('session_start', async (_event, ctx) => {
    autoRecall.reset()
    if (ctx.agent?.kind === 'sub') {
      const active = pi.getActiveTools()
      const kept = active.filter((name) => !WRITE_TOOLS.has(name))
      if (kept.length !== active.length) await pi.setActiveTools(kept)
    }
  })

  pi.on('session_clear', () => {
    autoRecall.reset()
  })
  pi.on('session_switch', () => {
    autoRecall.reset()
  })
  pi.on('session_branch', () => {
    autoRecall.reset()
  })
  pi.on('session_tree', () => {
    autoRecall.reset()
  })
  pi.on('session_compact', () => {
    autoRecall.compacted()
  })
  pi.on('agent_start', () => {
    autoRecall.accepted()
  })

  const appendRecallDelivery = (data: RecallDelivery): void => {
    pi.appendEntry(RECALL_DELIVERY_TYPE, data)
  }
  pi.on('before_provider_request', (event, ctx) => {
    if (rootOf(ctx)) autoRecall.providerRequest(event.payload)
  })
  pi.on('after_provider_response', (event, ctx) => {
    if (!rootOf(ctx) || event.status < 200 || event.status >= 300) return
    autoRecall.providerAcknowledged()
    autoRecall.recordDelivery(ctx.sessionManager, appendRecallDelivery)
  })
  pi.on('assistant_message', (event, ctx) => {
    // Persistent transports need not emit response headers for each generation.
    if (
      !rootOf(ctx) ||
      event.message.stopReason === 'aborted' ||
      event.message.stopReason === 'error'
    ) {
      return
    }
    autoRecall.providerAcknowledged()
    autoRecall.recordDelivery(ctx.sessionManager, appendRecallDelivery)
  })
  pi.on('agent_end', (_event, ctx) => {
    if (!rootOf(ctx)) return
    // Input persistence runs separately from provider callbacks.
    autoRecall.recordDelivery(ctx.sessionManager, appendRecallDelivery)
    autoRecall.ended()
  })
  pi.on('session_shutdown', async () => {
    autoRecall.reset()
    await client.close()
  })

  pi.on('tool_call', async (event, ctx) => {
    if (event.toolName === 'reflect') {
      return {
        block: true,
        reason: 'Native OMP memory is disabled; use the LegendLore recall tool instead.',
      }
    }
    if (WRITE_TOOLS.has(event.toolName) && !rootOf(ctx)) {
      return {
        block: true,
        reason: 'Only the main agent can change shared memory; subagents are read-only.',
      }
    }
    return undefined
  })

  pi.on('context', async (event, ctx) => {
    const messages = await autoRecall.filterContext(event.messages, rootOf(ctx) ? ctx : undefined)
    return messages === undefined ? undefined : { messages }
  })

  pi.on('before_agent_start', async (event, ctx) => {
    if (event.reason !== 'prompt' || !rootOf(ctx) || event.prompt.trim() === '') return undefined
    const prepared = await autoRecall.prepare(event.prompt, ctx.cwd, ctx.sessionManager.getBranch())
    return prepared === undefined
      ? undefined
      : {
          message: {
            customType: RECALL_CUSTOM_TYPE,
            content: prepared.content,
            display: false,
            attribution: 'agent',
            details: prepared.details,
          },
        }
  })

  const z = pi.zod
  function register({
    fields,
    execute,
    ...tool
  }: Pick<Parameters<typeof pi.registerTool>[0], 'name' | 'label' | 'description' | 'approval'> & {
    fields: Parameters<typeof z.object>[0]
    execute(
      this: void,
      params: Record<string, unknown>,
      signal: AbortSignal | undefined,
      ctx: ExtensionContext,
    ): Promise<ToolResult>
  }): void {
    pi.registerTool({
      ...tool,
      loadMode: 'essential',
      // Closed schemas cause OMP to drop unknown fields before tool_call. Reject them
      // here so a stale or misspelled selector never writes to the default project.
      parameters: z.object(fields).passthrough(),
      execute: (_id, params, signal, _update, ctx) =>
        invoke(async () => {
          if (tool.approval === 'write') requireRoot(ctx)
          for (const key in params) {
            if (!Object.hasOwn(fields, key))
              throw new ToolInputError(`Unknown ${tool.name} argument: ${key}`)
          }
          return execute(params, signal, ctx)
        }),
    })
  }
  const spacesParam = z
    .array(z.string())
    .min(1)
    .describe(
      'Authorized spaces: global, node, project, or explicit node:<machine>/project:/<repo> tags. Omit for the current repository or, outside Git, Global. Use project to explicitly select a non-Git directory.',
    )
    .optional()

  register({
    name: 'recall',
    label: 'Recall Memory',
    description:
      'Search shared LegendLore memory across authorized spaces. Read-only hits may lack revisions; use only the returned actions and references for changes.',
    fields: {
      query: z.string().describe('Search query; omit for recent items').optional(),
      limit: z.number().int().min(1).describe('Maximum items to return (default 10)').optional(),
      spaces: spacesParam,
      match: z
        .enum(['any', 'all'])
        .describe('Match any selected space (default) or all')
        .optional(),
    },
    approval: 'read',
    execute: async (params, signal, ctx) => {
      const query = optionalNonBlank(params, 'query')
      const limit = optionalLimit(params)
      const selector = spaceSelection(params)
      const match = params.match
      if (match !== undefined && match !== 'any' && match !== 'all') {
        throw new ToolInputError('match must be "any" or "all"')
      }
      const result = await call(
        {
          op: 'recall',
          cwd: ctx.cwd,
          root: rootOf(ctx),
          ...selector,
          ...(query === undefined ? {} : { query }),
          ...(limit === undefined ? {} : { limit }),
          ...(match === undefined ? {} : { match }),
        },
        signal,
      )
      return textResult(formatRecall(result.space, result), {
        space: result.space,
        result: result.result,
      })
    },
  })

  register({
    name: 'retain',
    label: 'Retain Memory',
    description:
      'Retain one memory with the selected LegendLore spaces as its full set of tags. Main agent only.',
    fields: {
      text: z.string().describe('Information to remember'),
      spaces: spacesParam,
    },
    approval: 'write',
    execute: async (params, signal, ctx) => {
      const text = requiredString(params, 'text')
      const selector = spaceSelection(params)
      const result = await call(
        {
          op: 'retain',
          cwd: ctx.cwd,
          root: true,
          text,
          ...selector,
        },
        signal,
      )
      return textResult(formatReceipt(result), { space: result.space, result: result.result })
    },
  })

  register({
    name: 'learn',
    label: 'Learn',
    description:
      'Explicitly capture a durable lesson in LegendLore memory. Main agent only. Skill generation is separate and must use manage_skill.',
    fields: {
      memory: z.string().describe('The durable lesson to remember'),
      context: z.string().describe('Optional source context appended to the lesson').optional(),
      spaces: spacesParam,
      skill: z
        .object({
          action: z.string().describe('create or update').optional(),
          name: z.string().describe('Skill name').optional(),
          description: z.string().describe('Skill description').optional(),
          body: z.string().describe('Skill body').optional(),
        })
        .describe('Not supported here; use manage_skill for skills')
        .optional(),
    },
    approval: 'write',
    execute: async (params, signal, ctx) => {
      const memory = requiredString(params, 'memory')
      if (hasSkillPayload(params.skill)) {
        throw new ToolInputError(
          'Skill generation is separate from long-term memory; use manage_skill. No memory was written.',
        )
      }
      const context = optionalString(params, 'context')
      const selector = spaceSelection(params)
      const text =
        context === undefined || context.trim() === '' ? memory : `${memory}\n\nContext: ${context}`
      const result = await call(
        {
          op: 'retain',
          cwd: ctx.cwd,
          root: true,
          text,
          ...selector,
        },
        signal,
      )
      return textResult(formatReceipt(result), { space: result.space, result: result.result })
    },
  })

  register({
    name: 'memory_edit',
    label: 'Memory Edit',
    description:
      'Correct a LegendLore fact. Requires the current id, revision and full original set of spaces. Main agent only.',
    fields: {
      id: z.string().describe('Memory item id from recall'),
      revision: z.string().describe('Current item revision from recall'),
      text: z.string().describe('Replacement text'),
      spaces: spacesParam,
    },
    approval: 'write',
    execute: async (params, signal, ctx) => {
      const targetId = requiredString(params, 'id')
      const revision = requiredString(params, 'revision')
      const text = requiredString(params, 'text')
      const selector = spaceSelection(params)
      const result = await call(
        {
          op: 'memory_edit',
          cwd: ctx.cwd,
          root: true,
          targetId,
          revision,
          text,
          ...selector,
        },
        signal,
      )
      return textResult(formatReceipt(result), { space: result.space, result: result.result })
    },
  })

  register({
    name: 'forget',
    label: 'Forget Memory',
    description:
      'Invalidate one LegendLore fact across clients. Requires the current id, revision and full original set of spaces. Main agent only.',
    fields: {
      id: z.string().describe('Memory item id from recall'),
      revision: z.string().describe('Current item revision from recall'),
      spaces: spacesParam,
    },
    approval: 'write',
    execute: async (params, signal, ctx) => {
      const targetId = requiredString(params, 'id')
      const revision = requiredString(params, 'revision')
      const selector = spaceSelection(params)
      const result = await call(
        {
          op: 'forget',
          cwd: ctx.cwd,
          root: true,
          targetId,
          revision,
          ...selector,
        },
        signal,
      )
      return textResult(formatReceipt(result), { space: result.space, result: result.result })
    },
  })

  register({
    name: 'memory_delete',
    label: 'Delete Memory',
    description:
      'Delete one record or a whole retained source. Requires the id, revision and full original set of spaces. Main agent only.',
    fields: {
      id: z.string().describe('Fact id for record scope, or source id for source scope'),
      revision: z.string().describe('Current revision for record scope, or source revision'),
      scope: z.enum(['record', 'source']).describe('Deletion scope'),
      spaces: spacesParam,
    },
    approval: 'write',
    execute: async (params, signal, ctx) => {
      const targetId = requiredString(params, 'id')
      const revision = requiredString(params, 'revision')
      const target = params.scope
      if (target !== 'record' && target !== 'source') {
        throw new ToolInputError('scope must be "record" or "source"')
      }
      const selector = spaceSelection(params)
      const result = await call(
        {
          op: 'memory_delete',
          cwd: ctx.cwd,
          root: true,
          targetId,
          revision,
          target,
          ...selector,
        },
        signal,
      )
      return textResult(formatReceipt(result), { space: result.space, result: result.result })
    },
  })

  register({
    name: 'memory_status',
    label: 'Memory Receipt Status',
    description:
      'Check the receipt and remote operation status using the original set of memory spaces.',
    fields: {
      id: z.string().describe('Retained source id or memory item id'),
      revision: z.string().describe('Optional revision').optional(),
      spaces: spacesParam,
    },
    approval: 'read',
    execute: async (params, signal, ctx) => {
      const targetId = requiredString(params, 'id')
      const revision = optionalNonBlank(params, 'revision')
      const selector = spaceSelection(params)
      const result = await call(
        {
          op: 'status',
          cwd: ctx.cwd,
          root: rootOf(ctx),
          targetId,
          ...(revision === undefined ? {} : { revision }),
          ...selector,
        },
        signal,
      )
      return textResult(formatReceipt(result), { space: result.space, result: result.result })
    },
  })
}
