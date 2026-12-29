import { s0Standard } from './scenarios/s0-standard.ts'
import { s1FsCycle } from './scenarios/s1-fs-cycle.ts'
import { s2DefaultTarget } from './scenarios/s2-default-target.ts'
import { s3ReadShapes } from './scenarios/s3-read-shapes.ts'
import { s4Global } from './scenarios/s4-global.ts'
import { s5Mcp } from './scenarios/s5-mcp.ts'
import { s6Lsp } from './scenarios/s6-lsp.ts'
import { s7ShellJob } from './scenarios/s7-shell-job.ts'
import { s8Errors } from './scenarios/s8-errors.ts'
import { s9ProtocolVersion } from './scenarios/s9-protocol-version.ts'
import { s10Image } from './scenarios/s10-image.ts'
import { s11Stream } from './scenarios/s11-stream.ts'
import { s12Wait } from './scenarios/s12-wait.ts'
import { s13Delegation } from './scenarios/s13-delegation.ts'
import { s13Fork } from './scenarios/s13-fork.ts'
import { s14Config } from './scenarios/s14-config.ts'
import { s15Semantic } from './scenarios/s15-semantic.ts'
import { s16CodeMode } from './scenarios/s16-code-mode.ts'
import { s17MemoryAccess } from './scenarios/s17-memory-access.ts'
import { s18MemoryContext } from './scenarios/s18-memory-context.ts'
import { s19MemoryLive } from './scenarios/s19-memory-live.ts'
import { s20CrossNode } from './scenarios/s20-cross-node.ts'
import { s20Resident } from './scenarios/s20-resident.ts'
import { s21Joint } from './scenarios/s21-joint.ts'

import type { Scenario } from './scenario.ts'

/** The scenarios, in the order the run prints them and the README lists them. */
export const SCENARIOS: readonly Scenario[] = [
  s0Standard,
  s1FsCycle,
  s2DefaultTarget,
  s3ReadShapes,
  s4Global,
  s5Mcp,
  s6Lsp,
  s7ShellJob,
  s11Stream,
  s8Errors,
  s9ProtocolVersion,
  s10Image,
  s12Wait,
  s13Delegation,
  s13Fork,
  s14Config,
  s15Semantic,
  s16CodeMode,
  s17MemoryAccess,
  s18MemoryContext,
  s19MemoryLive,
  s20Resident,
  s20CrossNode,
  s21Joint,
]
