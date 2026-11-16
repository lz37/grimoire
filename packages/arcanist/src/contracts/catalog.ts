import { loadContracts } from './pkl.macro.ts' with { type: 'macro' }

import type { ToolContract } from './types.js'

/**
 * The tool catalog, inlined as plain literals by the macro at build time.
 *
 * The emitted module therefore imports no Pkl evaluator and names no `.pkl`
 * file; the declarations stay the single source for names, schemas, execution
 * modes, advisories, and target/selector metadata.
 */
export const CONTRACTS: readonly ToolContract[] = await loadContracts()
