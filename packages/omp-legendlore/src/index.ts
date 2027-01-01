import { resolve } from 'node:path'

import { BridgeClient, BridgeClientError } from '#omp-legendlore/client'
import { isRecord } from '#omp-legendlore/protocol'
import { createAutomaticRecall } from '#omp-legendlore/recall'

import type { AgentToolResult, ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'

import type { BridgeCallRequest, BridgeResult } from '#omp-legendlore/protocol'

type ToolResult = AgentToolResult<Record<string, unknown>>

const WRITE_TOOLS = new Set(['retain', 'memory_edit', 'forget', 'memory_delete', 'learn'])
const RECALL_CUSTOM_TYPE = 'omp-legendlore-recall'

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
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new ToolInputError('limit must be an integer between 1 and 100')
  }
  return value
}

function optionalScope(params: Record<string, unknown>): 'project' | 'global' | undefined {
  const value = params.scope
  if (value === undefined || value === null) return undefined
  if (value !== 'project' && value !== 'global') {
    throw new ToolInputError('scope must be "project" or "global"')
  }
  return value
}

function spaceSelector(
  params: Record<string, unknown>,
  allowScope = true,
): {
  space?: string
  scope?: 'project' | 'global'
} {
  const space = optionalNonBlank(params, 'space')
  const scope = allowScope ? optionalScope(params) : undefined
  if (space !== undefined && scope !== undefined) {
    throw new ToolInputError('Use either space or scope, not both')
  }
  return {
    ...(space === undefined ? {} : { space }),
    ...(scope === undefined ? {} : { scope }),
  }
}

function paramsRecord(params: unknown): Record<string, unknown> {
  if (!isRecord(params)) throw new ToolInputError('Tool arguments must be an object')
  return params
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

function formatRecall(space: string, result: BridgeResult): string {
  const { result: memory } = result
  const items = memory.items ?? []
  if (items.length === 0) {
    return `No relevant memories found in ${space}.${memory.note === undefined ? '' : ` ${memory.note}`}`
  }
  const lines = [`Found ${items.length} memory item(s) in ${space} (source: ${memory.source}):`]
  for (const item of items) {
    lines.push(`- [${item.kind}] ${item.text}`)
    const meta = [`id: ${item.id}`, `revision: ${item.revision}`, `time: ${item.time}`]
    if (item.sourceId !== undefined) meta.push(`sourceId: ${item.sourceId}`)
    if (item.sourceRevision !== undefined) meta.push(`sourceRevision: ${item.sourceRevision}`)
    if (item.differentEnvironment === true) meta.push('differentEnvironment: true')
    if (item.actions.length > 0) meta.push(`actions: ${item.actions.join(', ')}`)
    lines.push(`  ${meta.join(' | ')}`)
  }
  if (memory.note !== undefined) lines.push(memory.note)
  return lines.join('\n')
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

  const requireRoot = (ctx: ExtensionContext): void => {
    if (!rootOf(ctx)) {
      throw new ToolInputError(
        'Only the main agent can change shared memory; subagents are read-only.',
      )
    }
  }

  const call = async (request: BridgeCallRequest, signal?: AbortSignal): Promise<BridgeResult> =>
    client.call(request, undefined, signal)

  pi.on('session_start', async (_event, ctx) => {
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
  pi.on('agent_start', () => {
    autoRecall.accepted()
  })
  pi.on('session_shutdown', async () => {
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

  pi.on('before_agent_start', async (event, ctx) => {
    if (event.reason !== 'prompt' || !rootOf(ctx) || event.prompt.trim() === '') return undefined
    const content = await autoRecall.prepare(event.prompt, ctx.cwd)
    return content === undefined
      ? undefined
      : {
          message: {
            customType: RECALL_CUSTOM_TYPE,
            content,
            display: false,
          },
        }
  })

  const z = pi.zod
  const spaceParam = z
    .string()
    .describe('Optional logical space: global, node:<machine>, or project:<project>')
    .optional()
  const scopeParam = z
    .string()
    .describe('Optional space scope alias: project (default workspace) or global')
    .optional()

  pi.registerTool({
    name: 'recall',
    label: 'Recall Memory',
    description:
      'Search shared LegendLore long-term memory in one confirmed space. Returns item ids and revisions for correction.',
    parameters: z.object({
      query: z.string().describe('Search query; omit for recent items').optional(),
      limit: z.number().describe('Maximum items (1-100, default 10)').optional(),
      space: spaceParam,
      scope: scopeParam,
    }),
    approval: 'read',
    loadMode: 'essential',
    execute: (_toolCallId, rawParams, signal, _onUpdate, ctx) =>
      invoke(async () => {
        const params = paramsRecord(rawParams)
        const query = optionalNonBlank(params, 'query')
        const limit = optionalLimit(params)
        const selector = spaceSelector(params)
        const result = await call(
          {
            op: 'recall',
            cwd: ctx.cwd,
            root: rootOf(ctx),
            ...selector,
            ...(query === undefined ? {} : { query }),
            ...(limit === undefined ? {} : { limit }),
          },
          signal,
        )
        return textResult(formatRecall(result.space, result), {
          space: result.space,
          result: result.result,
        })
      }),
  })

  pi.registerTool({
    name: 'retain',
    label: 'Retain Memory',
    description:
      'Explicitly retain one memory in a confirmed LegendLore space. Main agent only; subagents are read-only.',
    parameters: z.object({
      text: z.string().describe('Information to remember'),
      space: spaceParam,
      scope: scopeParam,
    }),
    approval: 'write',
    loadMode: 'essential',
    execute: (_toolCallId, rawParams, signal, _onUpdate, ctx) =>
      invoke(async () => {
        requireRoot(ctx)
        const params = paramsRecord(rawParams)
        const text = requiredString(params, 'text')
        const selector = spaceSelector(params)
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
      }),
  })

  pi.registerTool({
    name: 'learn',
    label: 'Learn',
    description:
      'Explicitly capture a durable lesson in LegendLore memory. Main agent only. Skill generation is separate and must use manage_skill.',
    parameters: z.object({
      memory: z.string().describe('The durable lesson to remember'),
      context: z.string().describe('Optional source context appended to the lesson').optional(),
      scope: scopeParam,
      space: spaceParam,
      skill: z
        .object({
          action: z.string().describe('create or update').optional(),
          name: z.string().describe('Skill name').optional(),
          description: z.string().describe('Skill description').optional(),
          body: z.string().describe('Skill body').optional(),
        })
        .describe('Not supported here; use manage_skill for skills')
        .optional(),
    }),
    approval: 'write',
    loadMode: 'essential',
    execute: (_toolCallId, rawParams, signal, _onUpdate, ctx) =>
      invoke(async () => {
        requireRoot(ctx)
        const params = paramsRecord(rawParams)
        const memory = requiredString(params, 'memory')
        if (hasSkillPayload(params.skill)) {
          throw new ToolInputError(
            'Skill generation is separate from long-term memory; use manage_skill. No memory was written.',
          )
        }
        const context = optionalString(params, 'context')
        const selector = spaceSelector(params)
        const text =
          context === undefined || context.trim() === ''
            ? memory
            : `${memory}\n\nContext: ${context}`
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
      }),
  })

  pi.registerTool({
    name: 'memory_edit',
    label: 'Memory Edit',
    description:
      'Correct the text of one LegendLore fact from a single source. Requires the current id and revision; main agent only.',
    parameters: z.object({
      id: z.string().describe('Memory item id from recall'),
      revision: z.string().describe('Current item revision from recall'),
      text: z.string().describe('Replacement text'),
      space: spaceParam,
      scope: scopeParam,
    }),
    approval: 'write',
    loadMode: 'essential',
    execute: (_toolCallId, rawParams, signal, _onUpdate, ctx) =>
      invoke(async () => {
        requireRoot(ctx)
        const params = paramsRecord(rawParams)
        const targetId = requiredString(params, 'id')
        const revision = requiredString(params, 'revision')
        const text = requiredString(params, 'text')
        const selector = spaceSelector(params)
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
      }),
  })

  pi.registerTool({
    name: 'forget',
    label: 'Forget Memory',
    description:
      'Invalidate one LegendLore fact so it leaves recall across clients. Requires the current id and revision; main agent only.',
    parameters: z.object({
      id: z.string().describe('Memory item id from recall'),
      revision: z.string().describe('Current item revision from recall'),
      space: spaceParam,
      scope: scopeParam,
    }),
    approval: 'write',
    loadMode: 'essential',
    execute: (_toolCallId, rawParams, signal, _onUpdate, ctx) =>
      invoke(async () => {
        requireRoot(ctx)
        const params = paramsRecord(rawParams)
        const targetId = requiredString(params, 'id')
        const revision = requiredString(params, 'revision')
        const selector = spaceSelector(params)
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
      }),
  })

  pi.registerTool({
    name: 'memory_delete',
    label: 'Delete Memory',
    description:
      'Delete one record or a whole retained source in a confirmed LegendLore space. Main agent only; requires id and revision.',
    parameters: z.object({
      id: z.string().describe('Fact id for record scope, or source id for source scope'),
      revision: z.string().describe('Current revision for record scope, or source revision'),
      scope: z.string().describe('Deletion scope: record or source'),
      space: spaceParam,
    }),
    approval: 'write',
    loadMode: 'essential',
    execute: (_toolCallId, rawParams, signal, _onUpdate, ctx) =>
      invoke(async () => {
        requireRoot(ctx)
        const params = paramsRecord(rawParams)
        const targetId = requiredString(params, 'id')
        const revision = requiredString(params, 'revision')
        const target = params.scope
        if (target !== 'record' && target !== 'source') {
          throw new ToolInputError('scope must be "record" or "source"')
        }
        const selector = spaceSelector(params, false)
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
      }),
  })

  pi.registerTool({
    name: 'memory_status',
    label: 'Memory Receipt Status',
    description:
      'Check the receipt and remote operation status for a retained source in a confirmed LegendLore space.',
    parameters: z.object({
      id: z.string().describe('Retained source id or memory item id'),
      revision: z.string().describe('Optional revision').optional(),
      space: spaceParam,
    }),
    approval: 'read',
    loadMode: 'essential',
    execute: (_toolCallId, rawParams, signal, _onUpdate, ctx) =>
      invoke(async () => {
        const params = paramsRecord(rawParams)
        const targetId = requiredString(params, 'id')
        const revision = optionalNonBlank(params, 'revision')
        const selector = spaceSelector(params, false)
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
      }),
  })
}
