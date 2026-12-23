import type { RequestReceipt } from '../runtime/wire.ts'

export interface BytePerRequest {
  readonly index: number | null
  readonly toolCalls: number | null
  readonly totalBytes: number | null
  readonly toolBytes: number | null
  readonly messageBytes: number | null
  readonly appendedBytes: number | null
  readonly appendedCount: number | null
  readonly firstResultBytes: number | null
  readonly firstResultCount: number | null
  readonly historyResultBytes: number | null
  readonly historyBytes: number | null
}

export interface ByteMetrics {
  readonly known: boolean
  readonly reason: string
  readonly dedupKey: string | null
  readonly fullRequest: number | null
  readonly toolDefinitions: number | null
  readonly firstAppendedResult: number | null
  readonly appendedResults: number | null
  readonly retransmittedHistory: number | null
  readonly retransmittedResults: number | null
  readonly perRequest: BytePerRequest[]
}

function sumField(entries: readonly RequestReceipt[], key: keyof RequestReceipt): number | null {
  let total = 0
  for (const entry of entries) {
    const value = entry[key]
    if (typeof value !== 'number') return null
    total += value
  }
  return total
}

const byteFields = [
  'totalBytes',
  'toolBytes',
  'messageBytes',
  'appendedBytes',
  'firstResultBytes',
  'historyResultBytes',
  'historyBytes',
] as const

// Byte totals are measured from the loopback request bodies by the harness.
// Missing scalars stay unknown, never zero; no payload is retained here.
export function measureBytes(
  entries: readonly RequestReceipt[] | undefined,
  attributionUnknown: boolean,
): { reason: string | undefined; bytes: ByteMetrics } {
  const byteMeasured =
    !attributionUnknown &&
    entries !== undefined &&
    entries.length > 0 &&
    byteFields.every((key) => entries.every((entry) => typeof entry[key] === 'number'))
  if (!byteMeasured) {
    const reason = attributionUnknown
      ? 'request delegation attribution unknown; byte attribution unavailable'
      : entries === undefined || entries.length === 0
        ? 'provider byte receipts unavailable'
        : 'provider did not emit all byte scalars'
    return {
      reason,
      bytes: {
        known: false,
        reason,
        dedupKey: entries?.[0]?.dedupKey ?? null,
        fullRequest: null,
        toolDefinitions: null,
        firstAppendedResult: null,
        appendedResults: null,
        retransmittedHistory: null,
        retransmittedResults: null,
        perRequest: [],
      },
    }
  }
  const perRequest: BytePerRequest[] = entries.map((entry) => ({
    index: entry.index ?? null,
    toolCalls: entry.toolCalls ?? null,
    totalBytes: entry.totalBytes ?? null,
    toolBytes: entry.toolBytes ?? null,
    messageBytes: entry.messageBytes ?? null,
    appendedBytes: entry.appendedBytes ?? null,
    appendedCount: entry.appendedCount ?? null,
    firstResultBytes: entry.firstResultBytes ?? null,
    firstResultCount: entry.firstResultCount ?? null,
    historyResultBytes: entry.historyResultBytes ?? null,
    historyBytes: entry.historyBytes ?? null,
  }))
  const withResult = entries.find((entry) => (entry.firstResultCount ?? 0) > 0)
  return {
    reason: undefined,
    bytes: {
      known: true,
      reason: '',
      dedupKey: entries[0]?.dedupKey ?? null,
      fullRequest: sumField(entries, 'totalBytes'),
      toolDefinitions: sumField(entries, 'toolBytes'),
      firstAppendedResult: withResult?.firstResultBytes ?? null,
      appendedResults: sumField(entries, 'firstResultBytes'),
      retransmittedHistory: sumField(entries, 'historyBytes'),
      retransmittedResults: sumField(entries, 'historyResultBytes'),
      perRequest,
    },
  }
}
