import { CoreError } from '#arcanist/domain/errors'
import { formatTarget } from '#arcanist/domain/target'
import {
  optionalNumber,
  optionalString,
  requiredNumber,
  requiredString,
} from '#arcanist/operations/args'
import { programOf } from '#arcanist/tools/produced'

import type { ReloadComponent } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { ResolvedTarget } from '#arcanist/domain/target'
import type { Operation } from '#arcanist/tools/pipeline'

export interface ReloadInput {
  readonly target: ResolvedTarget
  readonly component: ReloadComponent
  readonly server?: string
  readonly timeout: number
  readonly reason?: string
}

export interface ReplyInput {
  readonly request: string
  readonly decision: 'approve' | 'defer' | 'reject'
  readonly reason?: string
  readonly retryAfter?: number
}

export interface ReloadPort {
  request(input: ReloadInput): Promise<{ value: Json; text: string }>
  reply(input: ReplyInput): Json
}

function invalid(field: string, message: string): never {
  throw new CoreError('bad_frame', message, { reason: 'invalid_arguments', field })
}

function explanation(reason?: string): string | undefined {
  const text = reason?.trim()
  if (text && text.length > 512)
    invalid('reason', 'Use a brief explanation (at most 512 characters)')
  return text || undefined
}

export const reload: Operation = async (args, ctx) => {
  const { target } = ctx
  if (!target) throw new CoreError('target_required', 'Select a target for reload')
  const component = optionalString(args, 'component') ?? 'all'
  const server = optionalString(args, 'server')
  if (component !== 'mcp' && component !== 'lsp' && component !== 'shell' && component !== 'all') {
    invalid('component', 'Unknown reload component')
  }
  if (
    (component === 'lsp' && target.kind !== 'workspace') ||
    (component === 'shell' && target.kind === 'global')
  ) {
    invalid('component', `${formatTarget(target)} has no ${component} component`)
  }
  if (
    server !== undefined &&
    ((component !== 'mcp' && component !== 'lsp') || !server.trim() || server === '*')
  ) {
    invalid('server', 'Specify an exact server for component mcp or lsp, or omit server')
  }
  if (
    (component === 'shell' || component === 'all') &&
    ctx.bridge?.shellTarget === formatTarget(target)
  ) {
    throw new CoreError(
      'precondition_failed',
      'A shell cannot reload itself. Use the direct reload tool.',
      { reason: 'reload_self_wait' },
    )
  }
  if (!ctx.reload) throw new CoreError('precondition_failed', 'Reload is unavailable')
  const result = await ctx.reload.request({
    target,
    component,
    server,
    timeout: requiredNumber(args, 'timeout_ms'),
    reason: explanation(optionalString(args, 'reason')),
  })
  return { ...result, program: programOf(result.value, ctx.program?.maxBytes) }
}

export const reloadReply: Operation = async (args, ctx) => {
  const request = requiredString(args, 'request')
  const decision = requiredString(args, 'decision')
  if (decision !== 'approve' && decision !== 'reject' && decision !== 'defer')
    invalid('decision', 'Invalid decision')
  const reason = explanation(optionalString(args, 'reason'))
  const retryAfter = optionalNumber(args, 'retry_after_ms')
  if (decision !== 'approve' && !reason)
    invalid('reason', 'Explain why you reject or defer this request')
  if (decision !== 'defer' && retryAfter !== undefined)
    invalid('retry_after_ms', 'Only defer can suggest a wait')
  if (!ctx.reload) throw new CoreError('precondition_failed', 'Reload is unavailable')
  const value = ctx.reload.reply({ request, decision, reason, retryAfter })
  return { value, text: JSON.stringify(value) }
}
