import assert from 'node:assert/strict'

import { functionOutputs } from '../compact/assertions.ts'
import {
  assistantMessage,
  functionCallItem,
  inputItems,
  itemText,
  usage,
} from '../compact/protocol.ts'
import { startResponsesProvider } from '../compact/provider.ts'
import { object } from '../harness/arguments.ts'

import { MODEL } from './host.ts'

import type { SdkClient } from '../compact/dsh.ts'
import type { JsonRecord } from '../compact/protocol.ts'
import type { CapturedRequest, Reply } from '../compact/provider.ts'

export interface Step {
  readonly tool: string
  readonly args: JsonRecord
  // Intentionally exercise a denied tool despite its absence from the advertisement.
  readonly denied?: true
}

export const call = (tool: string, args: Step['args']): Step => ({ tool, args })

interface Branch {
  readonly steps: readonly Step[]
  readonly requests: CapturedRequest[]
  readonly results: string[]
  readonly ids: string[]
  readonly inputTokens?: number
}

function branch(steps: readonly Step[], inputTokens?: number): Branch {
  return { steps, requests: [], results: [], ids: [], inputTokens }
}

export function messages(request: CapturedRequest): string[] {
  return inputItems(request.body)
    .filter(({ type }) => type === 'message')
    .map(itemText)
}

export function memories(request: CapturedRequest): string[] {
  return messages(request).flatMap((text) =>
    [...text.matchAll(/<memories>[^]*?<\/memories>/gu)].map(([value]) => value),
  )
}

export function toolNames(request: CapturedRequest): string[] {
  const tools = request.body['tools']
  assert(Array.isArray(tools), 'missing tool surface')
  return tools.flatMap((tool: unknown) =>
    object(tool) && typeof tool.name === 'string' ? [tool.name] : [],
  )
}

export async function startScript(logPath: string) {
  let active:
    | { prompt: string; parent: Branch; child?: { prompt: string; branch: Branch } }
    | undefined
  let summary: Reply | undefined
  const errors: unknown[] = []
  const peer = await startResponsesProvider({
    model: MODEL,
    logPath,
    handler(request) {
      if (summary) return summary
      try {
        assert(active, 'unexpected model request outside a scripted turn')
        const { prompt, parent, child } = active
        const text = messages(request)
        const target =
          child && text.some((item) => item.includes(child.prompt)) ? child.branch : parent
        assert(
          target !== parent || text.some((item) => item.includes(prompt)),
          'unrecognized root request',
        )
        target.requests.push(request)
        const previous = target.ids.at(-1)
        if (previous && target.results.length < target.ids.length) {
          const results = functionOutputs(request).filter(({ call_id }) => call_id === previous)
          assert.equal(results.length, 1, `missing or duplicate result: ${previous}`)
          target.results.push(results[0].output)
        }
        const step = target.steps[target.ids.length]
        if (!step)
          return {
            kind: 'items',
            items: [assistantMessage(`msg_${request.seq}`, 'Fixture turn complete.')],
            usage: usage(target.inputTokens),
          }
        if (!step.denied)
          assert(toolNames(request).includes(step.tool), `missing advertised tool ${step.tool}`)
        const id = `call_${request.seq}`
        target.ids.push(id)
        return {
          kind: 'items',
          items: [functionCallItem(`fc_${request.seq}`, id, step.tool, step.args)],
        }
      } catch (error) {
        errors.push(error)
        return {
          kind: 'error',
          status: 400,
          body: {
            error: { type: 'invalid_request_error', message: 'unexpected scripted request' },
          },
        }
      }
    },
  })
  return {
    peer,
    setSummary(reply: Reply | undefined) {
      summary = reply
    },
    async turn(
      sdk: SdkClient,
      sessionId: string,
      prompt: string,
      steps: readonly Step[] = [],
      {
        child,
        inputTokens,
      }: { child?: { prompt: string; steps: readonly Step[] }; inputTokens?: number } = {},
    ) {
      const parent = branch(steps, inputTokens)
      const delegated = child && { prompt: child.prompt, branch: branch(child.steps) }
      active = { prompt: prompt.split('\n', 1)[0], parent, child: delegated }
      const start = sdk.events.length
      const failureStart = errors.length
      try {
        const messageId = await sdk.prompt(sessionId, prompt)
        await sdk.wait(sessionId)
        assert.deepEqual(errors.slice(failureStart), [], 'scripted reply rejected a real request')
        const events = sdk.events.slice(start)
        const rootEvents = events.filter((event) => event.sessionId === sessionId)
        assert(
          rootEvents.some(({ type, data }) => type === 'user/message' && data.id === messageId),
          'prompt acknowledgment had no committed message',
        )
        const reason = rootEvents.findLast(({ type }) => type === 'turn/end')?.data.reason
        assert(
          object(reason) && reason.kind === 'completed',
          `turn did not complete: ${JSON.stringify(reason)}`,
        )
        for (const value of delegated ? [parent, delegated.branch] : [parent]) {
          assert.equal(value.results.length, value.steps.length, 'missing provider tool result')
          for (const id of value.ids) {
            const calls = events.filter(
              ({ type, data }) =>
                type === 'tool/call' &&
                typeof data.callId === 'string' &&
                data.callId.split('|')[0] === id,
            )
            assert.equal(calls.length, 1, `tool ${id} had no unique execution`)
            const [executed] = calls
            assert.equal(
              executed.sessionId === sessionId,
              value === parent,
              `tool ${id} executed in the wrong branch`,
            )
            const results = events.filter(
              ({ type, surfaceOp, data, sessionId: owner }) =>
                owner === executed.sessionId &&
                type === 'tool/result' &&
                surfaceOp === 'append' &&
                object(data.message) &&
                data.message.toolCallId === executed.data.callId,
            )
            assert.equal(results.length, 1, `tool ${id} had no unique committed result`)
          }
        }
        return { ...parent, child: delegated?.branch, events }
      } finally {
        active = undefined
      }
    },
  }
}
