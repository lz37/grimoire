import fs from 'node:fs'

import type { TransformContext, TransformResult } from '../harness/scripted.ts'

const sleep = (ms: number) => {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, ms)
  return promise
}

export const transforms = {
  async awaitReady(context: TransformContext): Promise<TransformResult> {
    const input = (context.input ?? {}) as {
      file?: string
      timeoutMs?: number
      call?: { tool: string; args?: unknown }
    }
    const file = input.file ?? ''
    const deadline = Date.now() + (input.timeoutMs ?? 30000)
    while (!fs.existsSync(file)) {
      if (Date.now() >= deadline) throw new Error('awaitReady timeout: ' + file)
      // oxlint-disable-next-line no-await-in-loop
      await sleep(50)
    }
    if (input.call === undefined) throw new Error('awaitReady needs a call')
    return input.call
  },
  async awaitChildTerminal(context: TransformContext): Promise<TransformResult> {
    const input = (context.input ?? {}) as {
      target?: string
      marker?: string
      timeoutMs?: number
    }
    const target = input.target ?? ''
    const marker = input.marker ?? ''
    const content = context.latest.map((result) => result.content).join('\n')
    let id: string | undefined
    // Raw hides line numbers; any folded continuation still belongs to the same row.
    for (const line of content.replace(/\n\u21b3/gu, '').split('\n')) {
      const cells = line.split('|').map((cell) => cell.trim())
      if (cells.length < 7 || cells[1] !== target) continue
      if (!cells.some((cell) => cell.includes(marker))) continue
      if (cells[2] && /^[0-9A-Za-z.:_-]+$/u.test(cells[2])) id = cells[2]
    }
    if (id === undefined) throw new Error('awaitChildTerminal missing job row: ' + marker)
    return {
      tool: 'wait',
      args: {
        jobs: [{ target, id }],
        mode: 'all',
        timeout_ms: input.timeoutMs ?? 5000,
      },
    }
  },
}
