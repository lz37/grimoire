import assert from 'node:assert/strict'
import fs from 'node:fs'

import { object } from '../harness/arguments.ts'
import { parseJsonObject } from '../harness/scripted.ts'

import type { TransformContext, TransformResult } from '../harness/scripted.ts'

const READ_HINT =
  /read \{ target: \\?"result\\?", path: \\?"([0-9a-f]{32})\\?", selector: (\[(?:[^\]\\]|\\.)*\]) \}/u

function latestHint(context: TransformContext): { path: string; selector: string[] } {
  for (let index = context.messages.length - 1; index >= 0; index -= 1) {
    const message = context.messages[index]
    if (message?.role !== 'tool') continue
    const match = READ_HINT.exec(message.content)
    if (match === null) continue
    const path = match[1]
    const selector = JSON.parse(match[2].replaceAll('\\"', '"')) as unknown
    if (path === undefined || !Array.isArray(selector)) continue
    if (!selector.every((token) => typeof token === 'string')) continue
    return { path, selector: selector }
  }
  throw new Error('no result read receipt in tool messages')
}

function inputOf(context: TransformContext): { file?: string; selector?: string[] } {
  const input = context.input
  if (typeof input !== 'object' || input === null) return {}
  return input
}

function readResult(path: string, selector: readonly string[]): TransformResult {
  return { tool: 'read', args: { target: 'result', path, selector: [...selector] } }
}

function pendingReload(context: TransformContext): string {
  const value = context.results.find((result) => result.tool === 'reload')?.json
  assert(
    object(value) &&
      value.status === 'pending' &&
      typeof value.request === 'string' &&
      value.request.length > 0,
    'expected a pending reload with a request ID',
  )
  assert(typeof value.expires_in_ms === 'number' && value.expires_in_ms > 0)
  return value.request
}

function reloadCompleted(context: TransformContext, request: string, server: string): boolean {
  return context.messages.some(({ role, content }) => {
    if (role !== 'user') return false
    const lines = content.split('\n')
    return lines.includes(`[reload ${request}] completed`) && lines.includes(`${server}: running`)
  })
}

export const transforms = {
  approveRebind(context: TransformContext): TransformResult {
    const { input } = context
    assert(object(input) && typeof input.target === 'string' && typeof input.server === 'string')
    const prefix = '[reload request] '
    const requests = context.messages.flatMap(({ role, content }) =>
      role === 'user' ? content.split('\n').filter((line) => line.startsWith(prefix)) : [],
    )
    assert.equal(requests.length, 1, 'expected one request addressed to the old MCP caller')
    const notice = parseJsonObject(requests[0].slice(prefix.length))
    assert.equal(notice.target, input.target)
    assert.deepEqual(notice.impact, [`mcp:${input.server}`])
    assert(typeof notice.request === 'string' && notice.request.length > 0)
    return { tool: 'reload_reply', args: { request: notice.request, decision: 'approve' } }
  },
  waitRebind(context: TransformContext): TransformResult {
    const { input } = context
    assert(object(input))
    const { node, server, pendingFile, releaseFile } = input
    assert(
      typeof node === 'string' && typeof server === 'string' && typeof releaseFile === 'string',
    )
    const request = pendingReload(context)
    if (typeof pendingFile === 'string')
      fs.writeFileSync(pendingFile, `pending ${request}\n`, { flag: 'wx' })
    if (reloadCompleted(context, request, server)) fs.writeFileSync(releaseFile, '')
    return { tool: 'wait', args: { jobs: [{ target: node, id: '$JOB_ID' }], timeout_ms: 12_000 } }
  },
  listRebound(context: TransformContext): TransformResult {
    const { input } = context
    assert(object(input))
    const { target, server, releaseFile } = input
    assert(
      typeof target === 'string' && typeof server === 'string' && typeof releaseFile === 'string',
    )
    assert(
      reloadCompleted(context, pendingReload(context), server),
      'missing reload completion notice',
    )
    fs.writeFileSync(releaseFile, '')
    return { tool: 'mcp_ls', args: { target, server } }
  },
  async publishResult(context: TransformContext): Promise<TransformResult> {
    const input = inputOf(context)
    const hint = latestHint(context)
    if (input.file !== undefined) fs.writeFileSync(input.file, hint.path)
    return readResult(hint.path, input.selector ?? hint.selector)
  },
  async readSharedResult(context: TransformContext): Promise<TransformResult> {
    const input = inputOf(context)
    if (input.file === undefined) throw new Error('readSharedResult needs a file')
    const path = fs.readFileSync(input.file, 'utf8').trim()
    if (!/^[0-9a-f]{32}$/u.test(path)) throw new Error(`invalid saved result path ${path}`)
    return readResult(path, input.selector ?? [])
  },
}
