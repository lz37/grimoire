import path from 'node:path'

import { lastMessages } from '../../harness/surface.ts'
import { STANDARD_ROOT } from '../config.ts'
import { memoryBlocks } from '../memory-evidence.ts'

import type { Check, Scenario } from '../scenario.ts'

export const s0Standard: Scenario = {
  id: 's0-standard',
  task: 'standard baseline',
  nodes: [],
  standard: true,
  steps: [
    { tool: 'read', args: { file_path: path.join(STANDARD_ROOT, 'hello.txt') } },
    { text: 'standard baseline complete' },
  ],
  check({ rows, logDir }) {
    const [read] = rows
    const checks: Check[] = []
    checks.push([
      read?.tool === 'read' &&
        read.status === 'completed' &&
        read.result.includes('standard baseline'),
      `local read returns the host file: ${read?.status} ${read?.result?.slice(0, 200)}`,
    ])
    const input = read?.input
    const inputRecord =
      typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : undefined
    checks.push([
      typeof inputRecord?.file_path === 'string' && inputRecord.path === undefined,
      `local read uses file_path, not the remote path field: ${JSON.stringify(read?.input)}`,
    ])

    checks.push([
      memoryBlocks(lastMessages(logDir, 's0-standard', false)).length === 0,
      'Standard receives no Grimoire memory context',
    ])
    return checks
  },
}
