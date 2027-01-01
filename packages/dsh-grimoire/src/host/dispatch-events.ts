import { channel } from 'node:diagnostics_channel'

import type { Produced } from 'arcanist'

const completed = channel('grimoire.dispatch.completed')

/** Host diagnostics only. Never expose source text, tool arguments or output. */
export function dispatchEvent(
  entry: 'direct' | 'code-mode' | 'bridge',
  method: string,
  target: unknown,
  args: object,
  result: Produced,
  partial = false,
): void {
  if (!completed.hasSubscribers) return
  const path: unknown = Reflect.get(args, 'path')
  const server: unknown = Reflect.get(args, 'server')
  const tool: unknown = Reflect.get(args, 'tool')
  const data = result.program
  completed.publish({
    entry,
    method,
    target,
    path,
    server,
    tool,
    ok: !result.isError && (partial || !data || data.status === 'complete'),
    ...(partial ? { partial } : {}),
    ...(method === 'fs.readFile' && data?.status === 'complete' && typeof data.value === 'string'
      ? { bytes: Buffer.byteLength(data.value) }
      : {}),
  })
}
