import { DRIFT_FILES, PROGRAM_BYTES } from './program-fixtures.ts'
import { diskText, observed } from './program-types.ts'

import type { ProgramContext, ProgramEvidence, ProgramResult } from './program-types.ts'

export interface DriftCallers {
  readonly roots: { readonly alpha: string; readonly beta: string }
  readonly programCall: (
    tool: string,
    args: Record<string, unknown>,
    program?: ProgramContext,
  ) => Promise<ProgramResult>
  readonly setupCall: (tool: string, args: Record<string, unknown>) => Promise<ProgramResult>
}

function driftAnswer(left: unknown, right: unknown): string {
  if (typeof left !== 'string' || typeof right !== 'string') {
    throw new Error('drift program data did not return complete file text')
  }
  const parse = (text: string): Map<string, Record<string, unknown>> => {
    const rows = new Map<string, Record<string, unknown>>()
    for (const raw of text.split('\n')) {
      if (raw.trim().length === 0) continue
      const value: unknown = JSON.parse(raw)
      if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
      const row = value as Record<string, unknown>
      if (typeof row['name'] === 'string') rows.set(row['name'], row)
    }
    return rows
  }
  const leftRows = parse(left)
  const rightRows = parse(right)
  const names = [...new Set([...leftRows.keys(), ...rightRows.keys()])].toSorted()
  const onlyLeft: string[] = []
  const onlyRight: string[] = []
  const changed: { name: string; left: Record<string, unknown>; right: Record<string, unknown> }[] =
    []
  for (const name of names) {
    const l = leftRows.get(name)
    const r = rightRows.get(name)
    if (l !== undefined && r === undefined) onlyLeft.push(name)
    else if (l === undefined && r !== undefined) onlyRight.push(name)
    else if (l !== undefined && r !== undefined && JSON.stringify(l) !== JSON.stringify(r)) {
      changed.push({ name, left: l, right: r })
    }
  }
  return `${JSON.stringify({ onlyLeft, onlyRight, changed })}\n`
}

/** C2 drift on the two permitted workspaces: exact diff, mutation sensitivity, empty case. */
export async function runDriftExercise(input: DriftCallers): Promise<ProgramEvidence['drift']> {
  const { roots, programCall, setupCall } = input
  const leftRead = observed(
    await programCall('read', { target: 'ws:alpha', path: 'drift/left.jsonl' }),
  )
  const rightRead = observed(
    await programCall('read', { target: 'ws:beta', path: 'drift/right.jsonl' }),
  )
  const initialAnswer = driftAnswer(leftRead.program?.value, rightRead.program?.value)
  const initialWrite = observed(
    await programCall(
      'write',
      { target: 'ws:alpha', path: 'drift/out.json', content: initialAnswer },
      { maxBytes: PROGRAM_BYTES, version: null },
    ),
  )
  const diskInitial = diskText(roots.alpha, 'drift/out.json')
  const outRead = observed(
    await programCall('read', { target: 'ws:alpha', path: 'drift/out.json' }),
  )
  const outVersion = recordVersion(outRead.value)
  const mutatedRight = observed(
    await setupCall('read', { target: 'ws:beta', path: 'drift/right.jsonl' }),
  )
  const mutatedRightWrite = observed(
    await setupCall('write', {
      target: 'ws:beta',
      path: 'drift/right.jsonl',
      content: DRIFT_FILES.rightChanged,
    }),
  )
  const secondLeft = observed(
    await programCall('read', { target: 'ws:alpha', path: 'drift/left.jsonl' }),
  )
  const secondRight = observed(
    await programCall('read', { target: 'ws:beta', path: 'drift/right.jsonl' }),
  )
  const secondAnswer = driftAnswer(secondLeft.program?.value, secondRight.program?.value)
  const editedWrite = observed(
    await programCall(
      'write',
      { target: 'ws:alpha', path: 'drift/out.json', content: secondAnswer },
      {
        maxBytes: PROGRAM_BYTES,
        ...(typeof outVersion === 'string' ? { version: outVersion } : {}),
      },
    ),
  )
  const diskEdited = diskText(roots.alpha, 'drift/out.json')
  const staleWrite = observed(
    await programCall(
      'write',
      { target: 'ws:alpha', path: 'drift/out.json', content: 'stale-overwrite\n' },
      {
        maxBytes: PROGRAM_BYTES,
        ...(typeof outVersion === 'string' ? { version: outVersion } : {}),
      },
    ),
  )
  const diskAfterStale = diskText(roots.alpha, 'drift/out.json')
  const emptyLeftRead = observed(
    await programCall('read', { target: 'ws:alpha', path: 'drift/empty-a.jsonl' }),
  )
  const emptyRightRead = observed(
    await programCall('read', { target: 'ws:beta', path: 'drift/empty-b.jsonl' }),
  )
  const emptyAnswer = driftAnswer(emptyLeftRead.program?.value, emptyRightRead.program?.value)
  const emptyWrite = observed(
    await programCall(
      'write',
      { target: 'ws:alpha', path: 'drift/empty-out.json', content: emptyAnswer },
      { maxBytes: PROGRAM_BYTES, version: null },
    ),
  )
  const diskEmpty = diskText(roots.alpha, 'drift/empty-out.json')
  const diskAlphaRightDecoy = diskText(roots.alpha, 'drift/right.jsonl')
  const diskBetaLeftDecoy = diskText(roots.beta, 'drift/left.jsonl')
  const diskAlphaEmptyDecoy = diskText(roots.alpha, 'drift/empty-b.jsonl')
  const diskBetaEmptyDecoy = diskText(roots.beta, 'drift/empty-a.jsonl')
  return {
    leftRead,
    rightRead,
    initialWrite,
    diskInitial,
    outRead,
    mutatedRight,
    mutatedRightWrite,
    secondLeftRead: secondLeft,
    secondRightRead: secondRight,
    editedWrite,
    diskEdited,
    staleWrite,
    diskAfterStale,
    emptyLeftRead,
    emptyRightRead,
    emptyWrite,
    diskEmpty,
    diskAlphaRightDecoy,
    diskBetaLeftDecoy,
    diskAlphaEmptyDecoy,
    diskBetaEmptyDecoy,
  }
}

function recordVersion(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return (value as Record<string, unknown>)['version']
}
