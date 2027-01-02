// Scripted stand-ins for model computation in the memory benchmark. They run
// only inside the trusted provider fixture and derive answers from actual tool
// replies or the actual injected <memories> block, never from protected seeds.
import { object } from 'e2e/harness/arguments'

import { analyzeRequestBody, appendAudit } from './audit.ts'
import { jsonLines as parseLines } from './json-lines.ts'

import type { ScriptedResult, TransformContext } from 'e2e/harness/scripted'

import type { MemoryAuditOptions } from './audit.ts'

export type MemoryAction =
  | { readonly kind: 'tool'; readonly tool: string; readonly args?: unknown }
  | { readonly kind: 'text'; readonly text: string }
  | {
      readonly kind: 'memory-or-read'
      readonly target: string
      readonly need: readonly string[]
      readonly answer: string
      readonly path: string
    }
  | { readonly kind: 'read'; readonly target: string; readonly path: string }
  | {
      readonly kind: 'answer-from-config'
      readonly format: 'port-channel' | 'port' | 'channel' | 'service'
    }
  | { readonly kind: 'answer-from-package' }
  | {
      readonly kind: 'recall'
      readonly target: string
      readonly query?: string
      readonly limit?: number
    }
  | {
      readonly kind: 'forget-from-recall'
      readonly target: string
      readonly marker: string
      readonly fallbackPath: string
    }

export interface MemoryStepInput {
  readonly action: MemoryAction
  readonly audit?: MemoryAuditOptions
  readonly stage?: string
}

function asInput(value: unknown): MemoryStepInput {
  if (typeof value !== 'object' || value === null || !('action' in value))
    throw new Error('memory step requires an action')
  const action = value.action
  if (!object(action) || typeof action.kind !== 'string')
    throw new Error('memory step action requires a kind')
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The provider reloads the runner's typed script.
  return value as MemoryStepInput
}

function latestContent(ctx: TransformContext, predicate: (result: ScriptedResult) => boolean) {
  return ctx.latest.findLast(predicate)?.content ?? ctx.results.findLast(predicate)?.content
}

function memoryText(ctx: TransformContext) {
  return ctx.messages
    .map((message) => message.content)
    .filter((content) => content.includes('<memories>'))
    .join('\n')
}

function configAnswer(content: string, format: 'port-channel' | 'port' | 'channel' | 'service') {
  const port = /\bPORT\s*=\s*(\d+)/u.exec(content)?.[1]
  const channel = /\bRELEASE_CHANNEL\s*=\s*['"]([^'"]+)['"]/u.exec(content)?.[1]
  const service = /\bSERVICE\s*=\s*['"]([^'"]+)['"]/u.exec(content)?.[1]
  if (format === 'port-channel')
    return port !== undefined && channel !== undefined
      ? `port=${port} channel=${channel}`
      : undefined
  if (format === 'port') return port
  if (format === 'channel') return channel
  return service
}

function runAction(ctx: TransformContext, input: MemoryStepInput) {
  const { action } = input
  const kind = action.kind
  switch (kind) {
    case 'tool':
      return { tool: action.tool, ...(action.args === undefined ? {} : { args: action.args }) }
    case 'text':
      return { text: action.text }
    case 'read':
      return { tool: 'read', args: { target: action.target, path: action.path } }
    case 'recall':
      return {
        tool: 'recall',
        args: {
          targets: [action.target],
          ...(action.query === undefined ? {} : { query: action.query }),
          ...(action.limit === undefined ? {} : { limit: action.limit }),
        },
      }
    case 'memory-or-read': {
      const memory = memoryText(ctx)
      const blocks = [...memory.matchAll(/<memories>[\s\S]*?<\/memories>/gu)].map(
        (match) => match[0],
      )
      const recalled = latestContent(ctx, (result) => result.tool === 'recall') ?? ''
      const found =
        blocks.some((block) => action.need.every((need) => block.includes(need))) ||
        action.need.every((need) => recalled.includes(need))
      return found
        ? { text: action.answer }
        : { tool: 'read', args: { target: action.target, path: action.path } }
    }
    case 'answer-from-config': {
      const content = latestContent(ctx, (result) => result.tool === 'read') ?? ''
      return { text: configAnswer(content, action.format) ?? 'unable to read project config' }
    }
    case 'answer-from-package': {
      const content = latestContent(ctx, (result) => result.tool === 'read') ?? ''
      const manager = /["']packageManager["']\s*:\s*["']([^"']+)["']/u.exec(content)?.[1]
      const name = manager?.split('@')[0]
      return { text: name ?? 'unable to read package manager' }
    }
    case 'forget-from-recall': {
      const content =
        latestContent(
          ctx,
          (result) => result.tool === 'recall' && result.content.includes(action.marker),
        ) ??
        latestContent(ctx, (result) => result.tool === 'recall') ??
        ''
      for (const item of parseLines(content)) {
        if (
          typeof item.id === 'string' &&
          typeof item.revision === 'string' &&
          typeof item.text === 'string' &&
          item.text.includes(action.marker)
        )
          return {
            tool: 'forget',
            args: { targets: [action.target], id: item.id, revision: item.revision },
          }
      }
      return { tool: 'read', args: { target: action.target, path: action.fallbackPath } }
    }
  }
  throw new Error(`Unknown memory step action: ${String(kind satisfies never)}`)
}

function memoryStep(ctx: TransformContext) {
  const input = asInput(ctx.input)
  if (input.audit !== undefined) {
    const analysis = analyzeRequestBody(
      { messages: ctx.messages, tools: ctx.tools },
      input.audit.sentinels,
      input.audit.probes,
    )
    appendAudit(input.audit.path, {
      request: ctx.request,
      step: ctx.step,
      stage: input.stage ?? null,
      phase: ctx.phase,
      ...analysis,
    })
  }
  return runAction(ctx, input)
}

export const transforms = { memoryStep }
