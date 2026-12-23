import fs from 'node:fs'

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

export const transforms = {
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
