import path from 'node:path'

import { runSemanticHarness } from '../../semantic/harness.ts'
import { verifySemanticPrograms } from '../../semantic/program-verify.ts'
import { verifySemantic } from '../../semantic/verify.ts'

import type { Scenario } from '../scenario.ts'

/**
 * L3 semantic mixed workload, through the typed Arcanist/Sigil consumer.
 *
 * The dsh model projection of LSP answers is Markdown, so the isolated consumer
 * in `e2e/src/semantic/` drives the same real tool specs and Sigil RPC instead of
 * parsing Markdown positions or hardcoding answers in the scripted model. It
 * seeds independent workspaces, establishes real LSP tracking with diagnostics,
 * consumes structured reference facts, reads each hit line with `read`, and
 * looks that exact content up in the target's MCP owner fixture. Negatives cover
 * a same-named service on another target, a per-server timeout while another
 * server succeeds, a server business failure, duplicate positions, a same-name
 * non-reference decoy, and an invisible target refused before any downstream MCP
 * call.
 *
 * The second rehearsal runs the scoped trusted-program data path on those two
 * nodes: exact two-workspace drift and LSP/MCP impact aggregation, lossless file
 * and search bytes, guarded program-version writes, and partial/limit/denied
 * program outcomes beside the unchanged bounded display tools.
 */
export const s15Semantic: Scenario = {
  id: 's15-semantic',
  task: 'semantic impact chain',
  nodes: [],
  steps: [{ text: 'semantic complete' }],
  async check({ logDir }) {
    const evidence = await runSemanticHarness(path.join(logDir, 'semantic'))
    return [...verifySemantic(evidence), ...verifySemanticPrograms(evidence.program)]
  },
}
