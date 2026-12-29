import { programOutputReceipt, storedHint } from '#arcanist/sources/result'

import type { PreparedTransfer } from '#arcanist/runtime/arcanegate'
import type { RuntimePorts } from '#arcanist/runtime/types'
import type { Produced } from '#arcanist/tools/produced'
import type { CallContext } from '#arcanist/tools/spec'

/** The transfer receipt carries metadata only. The executor owns cancellation and cleanup. */
export async function runTransfer(
  prepared: PreparedTransfer,
  call: CallContext,
  publish: RuntimePorts['publishOutput'],
): Promise<Produced> {
  const execution = call.execution!
  const expiry = new AbortController()
  const timer = setTimeout(
    () => expiry.abort('timeout'),
    Math.max(1, Math.ceil(execution.remainingMs)),
  )
  const signal = AbortSignal.any([call.signal, expiry.signal])
  try {
    execution.start()
    const { receipt, details } = await prepared.run(signal)
    const text = JSON.stringify(receipt)
    const failed = receipt.status !== 'completed'
    const result = {
      value: receipt,
      ...(failed ? { isError: true, cancelled: receipt.failed?.code === 'cancelled' } : {}),
    }
    if (!details) return { ...result, text }
    const report = text + '\n' + details
    const bytes = Buffer.byteLength(report)
    if (bytes <= 46_000) return { ...result, text: report }
    const stored = {
      ...programOutputReceipt(bytes, publish?.(call, report)),
      target: 'transfer',
    }
    return { ...result, text: `${text}\n${storedHint(stored)}`, execution: stored }
  } finally {
    clearTimeout(timer)
  }
}
