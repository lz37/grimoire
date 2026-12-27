import type { JobStatus, JobWaitResult } from 'sigil'

import type { WaitSource } from '#arcanist/sources/types'

export const unusedWait = {
  requestNode: async () => {
    throw new Error('unexpected node wait')
  },
  ledger: { get: () => undefined, onChange: () => () => {} },
  onMessage: () => () => {},
} satisfies WaitSource

export function waitSnapshot(
  rows: readonly (readonly [id: string, status: JobStatus])[],
  timedOut = false,
): JobWaitResult {
  return {
    jobs: rows.map(([id, status]) => ({
      id,
      status,
      kind: 'bash',
      label: 'test job',
      started_at: 0,
      bytes: 0,
      lines: 0,
    })),
    pending: rows.flatMap(([id, status]) =>
      status === 'running' || status === 'stopping' ? [id] : [],
    ),
    timed_out: timedOut,
  }
}
