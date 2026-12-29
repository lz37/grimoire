import assert from 'node:assert/strict'
import fs from 'node:fs'

import { object } from '../harness/arguments.ts'
import { isResultPath, parseResultReadHint } from '../harness/result-hints.ts'

import type { ScriptedResult, ScriptedTransforms } from '../harness/scripted.ts'

interface JobRef {
  readonly id: string
  readonly target?: string
}

const sleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, ms)
  return promise
}

function shellJob(content: string): JobRef | undefined {
  const line = content.split('\n').find((item) => item.startsWith('job: '))
  if (line === undefined) return undefined
  const value: unknown = JSON.parse(line.slice('job: '.length))
  if (!object(value) || typeof value.id !== 'string') return undefined
  return {
    id: value.id,
    ...(typeof value.target === 'string' ? { target: value.target } : {}),
  }
}

function controllerJob(kind: string, content: string): JobRef | undefined {
  const marker = `${kind} running: `
  const start = content.indexOf(marker)
  if (start < 0) return undefined
  const rest = content.slice(start + marker.length)
  const end = rest.indexOf('. Use wait or job_kill')
  assert(end > 0, `${kind} handoff receipt has no job reference`)
  const value: unknown = JSON.parse(rest.slice(0, end))
  if (!object(value) || typeof value.id !== 'string') {
    throw new Error(`${kind} handoff job is invalid`)
  }
  return { id: value.id }
}

function referenceOf(tool: string, content: string): JobRef | undefined {
  if (tool === 'shell') return shellJob(content)
  if (tool === 'code_mode' || tool === 'transfer') return controllerJob(tool, content)
  return undefined
}

function references(tool: string, results: readonly ScriptedResult[]): JobRef[] {
  const found: JobRef[] = []
  for (const result of results) {
    if (result.tool !== tool) continue
    const ref = referenceOf(tool, result.content)
    if (ref !== undefined && !found.some((item) => item.id === ref.id)) found.push(ref)
  }
  return found
}

function jobRefInput(value: unknown): { readonly target?: string; readonly id: string } {
  assert(object(value), 'job reference must be an object')
  const { id, target } = value
  assert(typeof id === 'string', 'job reference must have an id')
  return {
    id,
    ...(typeof target === 'string' ? { target } : {}),
  }
}

export const transforms: ScriptedTransforms = {
  waitForJobs({ input, results }) {
    assert(object(input), 'waitForJobs needs an input object')
    const tools = input.tools
    assert(Array.isArray(tools), 'waitForJobs needs a tool list')
    const jobs: JobRef[] = []
    for (const value of tools) {
      assert(typeof value === 'string', 'waitForJobs needs string tool names')
      const refs = references(value, results)
      const ref = refs.at(-1)
      assert(ref !== undefined, `no running ${value} job is available to wait for`)
      jobs.push(ref)
    }
    return {
      tool: 'wait',
      args: {
        jobs: jobs.map(jobRefInput),
        mode: typeof input.mode === 'string' ? input.mode : 'all',
        timeout_ms: typeof input.timeout_ms === 'number' ? input.timeout_ms : 10_000,
      },
    }
  },
  waitForShellJobs({ input, results }) {
    assert(object(input), 'waitForShellJobs needs an input object')
    const count = typeof input.count === 'number' ? input.count : 2
    const refs = references('shell', results).slice(-count)
    assert(refs.length === count, `expected ${count} shell jobs to wait for`)
    return {
      tool: 'wait',
      args: {
        jobs: refs.map(jobRefInput),
        mode: typeof input.mode === 'string' ? input.mode : 'all',
        timeout_ms: typeof input.timeout_ms === 'number' ? input.timeout_ms : 10_000,
      },
    }
  },
  waitForJob({ input, results }) {
    assert(object(input), 'waitForJob needs an input object')
    const tool = input.tool
    assert(typeof tool === 'string', 'waitForJob needs a tool name')
    const refs = references(tool, results)
    const fromEnd = typeof input.indexFromEnd === 'number' ? input.indexFromEnd : 0
    const ref = refs.at(-1 - fromEnd)
    assert(ref !== undefined, `no ${tool} job is available to wait for`)
    return {
      tool: 'wait',
      args: {
        jobs: [jobRefInput(ref)],
        mode: typeof input.mode === 'string' ? input.mode : 'all',
        timeout_ms: typeof input.timeout_ms === 'number' ? input.timeout_ms : 10_000,
      },
    }
  },
  async waitForFileThenKill({ input, results }) {
    assert(object(input), 'waitForFileThenKill needs an input object')
    const { file, reason } = input
    assert(typeof file === 'string', 'waitForFileThenKill needs a file')
    assert(typeof reason === 'string', 'waitForFileThenKill needs a reason')
    const tool = typeof input.tool === 'string' ? input.tool : 'shell'
    const fromEnd = typeof input.indexFromEnd === 'number' ? input.indexFromEnd : 0
    const deadline = Date.now() + (typeof input.timeout_ms === 'number' ? input.timeout_ms : 10_000)
    while (!fs.existsSync(file)) {
      assert(Date.now() < deadline, `timed out waiting for ${file}`)
      // oxlint-disable-next-line no-await-in-loop -- Poll one fixture marker before issuing the kill.
      await sleep(20)
    }
    const refs = references(tool, results)
    const ref = refs.at(-1 - fromEnd)
    assert(ref !== undefined, `no ${tool} job is available to kill`)
    return {
      tool: 'job_kill',
      args: {
        ...jobRefInput(ref),
        reason,
      },
    }
  },
  readFinishedResult({ input, messages }) {
    assert(object(input), 'readFinishedResult needs an input object')
    const { kind } = input
    assert(typeof kind === 'string', 'readFinishedResult needs a job kind')
    const selector = input.selector
    let chosen: readonly string[] | undefined
    if (selector !== undefined) {
      assert(Array.isArray(selector), 'readFinishedResult selector must be a string list')
      assert(
        selector.every((item) => typeof item === 'string'),
        'readFinishedResult selector must be a string list',
      )
      chosen = selector
    }
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message.role !== 'user' || !message.content.includes(`[job_finished] ${kind}`)) continue
      const hint = parseResultReadHint(message.content)
      if (hint === undefined || !isResultPath(hint.path)) continue
      return {
        tool: 'read',
        args: {
          target: 'result',
          path: hint.path,
          selector: chosen === undefined ? [...hint.selector] : [...chosen],
        },
      }
    }
    throw new Error(`no finished ${kind} result hint in the conversation`)
  },
}
