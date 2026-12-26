import { x1Attribution } from './attribution.ts'
import { codeModeReconnect } from './code-mode-reconnect.ts'
import { commandBridge } from './command-bridge.ts'
import { memoryFaults } from './memory-faults.ts'
import { r1Overlap } from './overlap.ts'
import { a3Params } from './params.ts'
import { x2Rebind } from './rebind.ts'
import { r1Results } from './results.ts'
import { scriptHandoff } from './script-handoff.ts'

import type { Case } from './profile.ts'

export const networkCases: Record<string, (test: Case) => Promise<void>> = {
  'a3-params': a3Params,
  'r1-overlap': r1Overlap,
  'r1-results': r1Results,
  'x1-attribution': x1Attribution,
  'x2-rebind': x2Rebind,
  'code-mode-reconnect': codeModeReconnect,
  'command-bridge': commandBridge,
  'script-handoff': scriptHandoff,
  'memory-faults': memoryFaults,
}
