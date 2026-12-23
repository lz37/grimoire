import { ProgramBudget } from '../../../packages/arcanist/lib/index.js'

import { BUDGET_FRESH, PROGRAM_BYTES } from './program-fixtures.ts'
import { diskText, observed, recordOf } from './program-types.ts'

import type { BudgetEvidence, ProgramContext, ProgramResult } from './program-types.ts'

type Caller = (
  agent: string,
  tool: string,
  args: Record<string, unknown>,
  program?: ProgramContext,
) => Promise<ProgramResult>

/** Shared generous budget for the two-workspace program exercise. */
export function createSharedBudget(): ProgramBudget {
  return new ProgramBudget({
    maxCalls: 10_000,
    maxBytes: 50_000_000,
    perAgent: 16,
    perNode: 16,
    perService: 16,
  })
}

/** Real-tool budget denial probes: call ceiling and byte ceiling with distinct errors. */
export async function runBudgetDenials(
  call: Caller,
  root: string,
): Promise<Pick<BudgetEvidence, 'maxCalls' | 'bytes'>> {
  const callsArgs = { target: 'ws:alpha', path: BUDGET_FRESH.maxCalls }
  const callsBudget = new ProgramBudget({
    maxCalls: 2,
    maxBytes: 100_000_000,
    perAgent: 8,
    perNode: 8,
    perService: 8,
  })
  const callProgram = (
    budget: ProgramBudget,
    tool: string,
    argsValue: Record<string, unknown>,
    version?: string | null,
  ) =>
    call('program', tool, argsValue, {
      maxBytes: PROGRAM_BYTES,
      ...(version === undefined ? {} : { version }),
      budget,
    })
  const first = observed(await callProgram(callsBudget, 'read', callsArgs))
  const second = observed(await callProgram(callsBudget, 'read', callsArgs))
  const third = observed(await callProgram(callsBudget, 'read', callsArgs))
  const maxCallsSnapshot = callsBudget.snapshot()

  const bytesArgs = { target: 'ws:alpha', path: BUDGET_FRESH.bytes }
  const bytesBudget = new ProgramBudget({
    maxCalls: 100,
    maxBytes: 4,
    perAgent: 8,
    perNode: 8,
    perService: 8,
  })
  const byteFirst = observed(await callProgram(bytesBudget, 'read', bytesArgs))
  const byteSecond = observed(await callProgram(bytesBudget, 'read', bytesArgs))
  const bytesSnapshot = bytesBudget.snapshot()
  const displayVersion = recordOf(byteFirst.value)?.['version']
  const writeBudget = new ProgramBudget({
    maxCalls: 10,
    maxBytes: 10_000_000,
    perAgent: 4,
    perNode: 4,
    perService: 4,
  })
  const write = observed(
    await callProgram(
      writeBudget,
      'write',
      { ...bytesArgs, content: 'tampered-after-limit\n' },
      typeof displayVersion === 'string' ? displayVersion : null,
    ),
  )
  const ordinaryWrite = observed(
    await call('program', 'write', {
      ...bytesArgs,
      content: 'tampered-via-ordinary-write\n',
    }),
  )
  return {
    maxCalls: { first, second, third, snapshot: maxCallsSnapshot },
    bytes: {
      first: byteFirst,
      second: byteSecond,
      write,
      ordinaryWrite,
      diskAfterWrite: diskText(root, BUDGET_FRESH.bytes),
      snapshot: bytesSnapshot,
    },
  }
}
