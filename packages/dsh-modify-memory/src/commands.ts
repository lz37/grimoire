import { CommandDefinitionId } from '@deepseek-ai/dsh-commands'
import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import { LlmError } from '@deepseek-ai/dsh-llm'

import { methodSchema } from '#modify-memory/policy'

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { CompactionResult } from '@deepseek-ai/dsh-compaction'

import type { Method } from '#modify-memory/policy'

export interface ManualSelection {
  readonly method?: Method
  readonly focus?: string
}

export interface ManualOutcome {
  readonly method: Method
  readonly result: CompactionResult | null
  readonly groups?: number
  readonly before?: number
  readonly after?: number
  readonly reason?: string
}

const USAGE = [
  '/compact (use the configured method)',
  '/compact auto|native|shake|snap',
  '/compact summary [focus]',
  '/compact [focus] (free text selects summary)',
  '/compact help',
  '/shake',
].join('\n')

function parseCompact(rawInput: string): ManualSelection | 'help' | CommandResult {
  const input = rawInput.trim()
  if (!input) return {}
  const end = input.search(/\s/u)
  const first = (end === -1 ? input : input.slice(0, end)).toLowerCase()
  const rest = end === -1 ? '' : input.slice(end).trimStart()
  if (first === 'help') return rest ? { kind: 'error', text: 'Usage: /compact help' } : 'help'
  const method = methodSchema.options.find((candidate) => candidate === first)
  if (method === undefined) return { method: 'summary', focus: input }
  if (!rest) return { method }
  if (method === 'summary') return { method, focus: rest }
  return { kind: 'error', text: `Usage: /compact ${method}` }
}

function describeOutcome({ method, result, groups = 0, before, after, reason }: ManualOutcome) {
  let text =
    groups > 0
      ? `Shake: ${groups} replacement${groups === 1 ? '' : 's'}.`
      : result !== null
        ? `Compaction (${method}): history compacted.`
        : `No gain (${method})${reason === undefined ? '.' : `: ${reason}`}`
  if (before !== undefined && after !== undefined) {
    text += ` Estimated tokens: ${before} -> ${after}`
    if (before > 0) {
      const saved = ((before - after) / before) * 100
      text += saved >= 0 ? ` (${saved.toFixed(1)}% saved)` : ` (${(-saved).toFixed(1)}% more)`
    }
    text += '.'
  } else if (before !== undefined) {
    text += ` Estimated tokens before: ${before}.`
  } else if (after !== undefined) {
    text += ` Estimated tokens after: ${after}.`
  }
  return text
}

export function registerCommands(
  ctx: Context,
  run: (invocation: CommandInvocation, selection: ManualSelection) => Promise<ManualOutcome>,
  help: (agent: Agent, signal: AbortSignal) => Promise<string>,
): void {
  const lifetime = new AbortController()

  async function handle(
    invocation: CommandInvocation,
    selection: ManualSelection | 'help',
  ): Promise<CommandResult> {
    const signal = AbortSignal.any([invocation.signal, lifetime.signal])
    try {
      signal.throwIfAborted()
      const output =
        selection === 'help'
          ? await help(invocation.agent, signal)
          : await run({ ...invocation, signal }, selection)
      signal.throwIfAborted()
      if (typeof output === 'string') return { kind: 'success', text: `${USAGE}\n\n${output}` }
      return {
        kind: 'success',
        text: describeOutcome(output),
        sourceEventSeq: output.result?.summarySeq,
      }
    } catch (error) {
      if (signal.aborted) return { kind: 'error', text: 'History compaction cancelled.' }
      // These messages are written for the user; their causes may contain provider diagnostics.
      if (error instanceof ManualCompactionError) return { kind: 'error', text: error.message }
      if (!(error instanceof LlmError)) throw error
      return {
        kind: 'error',
        text:
          error.code === 'NATIVE_UNSUPPORTED'
            ? 'Native compaction is unavailable for the current model or route.'
            : 'The model provider could not complete compaction.',
      }
    }
  }

  ctx.effect(function* () {
    yield () => lifetime.abort()
    yield ctx.commands.register({
      // Keep the replaced command's identity: SDK bare /compact and Web aliases resolve by ID.
      definitionId: CommandDefinitionId('@deepseek-ai/dsh-command-compact'),
      name: 'compact',
      description: 'Compact conversation history with Modify Memory',
      input: { hint: 'Method (auto, native, shake, snap, summary), summary focus, or help' },
      handler(invocation) {
        const selection = parseCompact(invocation.rawInput)
        return typeof selection !== 'string' && 'kind' in selection
          ? selection
          : handle(invocation, selection)
      },
    })
    yield ctx.commands.register({
      definitionId: CommandDefinitionId('dsh-modify-memory/shake'),
      name: 'shake',
      description: 'Reduce older tool outputs without calling a model',
      handler(invocation) {
        if (invocation.rawInput.trim()) return { kind: 'error', text: 'Usage: /shake' }
        return handle(invocation, { method: 'shake' })
      },
    })
  }, 'modify-memory.commands()')
}
