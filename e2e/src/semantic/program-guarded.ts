import fs from 'node:fs'
import path from 'node:path'

import { BINARY_FILE, PROGRAM_BYTES } from './program-fixtures.ts'
import { diskExists, diskText, observed, recordOf } from './program-types.ts'

import type { ProgramContext, ProgramEvidence, ProgramResult } from './program-types.ts'

export interface GuardedCallers {
  readonly roots: { readonly alpha: string; readonly beta: string }
  readonly programCall: (
    tool: string,
    args: Record<string, unknown>,
    program?: ProgramContext,
  ) => Promise<ProgramResult>
  readonly setupCall: (tool: string, args: Record<string, unknown>) => Promise<ProgramResult>
  readonly call: (
    agent: string,
    tool: string,
    args: Record<string, unknown>,
    program?: ProgramContext,
  ) => Promise<ProgramResult>
}

/** B3 guarded writes, stale/cross-agent/cross-target versions, delete, failures and bounds. */
export async function runGuardedExercise(
  input: GuardedCallers,
): Promise<ProgramEvidence['b3']['guarded']> {
  const { roots, programCall, setupCall, call } = input
  const create = observed(
    await programCall(
      'write',
      { target: 'ws:alpha', path: 'program/created.txt', content: 'one\r\n二↳\nno-tail' },
      { maxBytes: PROGRAM_BYTES, version: null },
    ),
  )
  const diskCreate = diskText(roots.alpha, 'program/created.txt')
  const createExisting = observed(
    await programCall(
      'write',
      { target: 'ws:alpha', path: 'program/seed.txt', content: 'again\n' },
      { maxBytes: PROGRAM_BYTES, version: null },
    ),
  )
  const diskAfterExisting = diskText(roots.alpha, 'program/seed.txt')
  const readCreated = observed(
    await programCall('read', { target: 'ws:alpha', path: 'program/created.txt' }),
  )
  const createdVersion = recordOf(readCreated.value)?.['version']
  const edit = observed(
    await programCall(
      'edit',
      {
        target: 'ws:alpha',
        path: 'program/created.txt',
        old_string: '二',
        new_string: '三',
      },
      {
        maxBytes: PROGRAM_BYTES,
        ...(typeof createdVersion === 'string' ? { version: createdVersion } : {}),
      },
    ),
  )
  const diskEdit = diskText(roots.alpha, 'program/created.txt')
  const staleEdit = observed(
    await programCall(
      'edit',
      {
        target: 'ws:alpha',
        path: 'program/created.txt',
        old_string: '三',
        new_string: '四',
      },
      {
        maxBytes: PROGRAM_BYTES,
        ...(typeof createdVersion === 'string' ? { version: createdVersion } : {}),
      },
    ),
  )
  const diskAfterStaleEdit = diskText(roots.alpha, 'program/created.txt')
  const rereadCreated = observed(
    await programCall('read', { target: 'ws:alpha', path: 'program/created.txt' }),
  )
  const staleAfterReread = observed(
    await programCall(
      'edit',
      {
        target: 'ws:alpha',
        path: 'program/created.txt',
        old_string: '三',
        new_string: '四',
      },
      {
        maxBytes: PROGRAM_BYTES,
        ...(typeof createdVersion === 'string' ? { version: createdVersion } : {}),
      },
    ),
  )
  const diskAfterStaleReread = diskText(roots.alpha, 'program/created.txt')
  const omittedVersion = observed(
    await programCall(
      'write',
      { target: 'ws:alpha', path: 'program/seed.txt', content: 'no-version\n' },
      { maxBytes: PROGRAM_BYTES },
    ),
  )
  const diskAfterOmitted = diskText(roots.alpha, 'program/seed.txt')
  const setupRead = observed(
    await setupCall('read', { target: 'ws:alpha', path: 'program/seed.txt' }),
  )
  const setupVersion = recordOf(setupRead.value)?.['version']
  const crossAgent = observed(
    await programCall(
      'write',
      { target: 'ws:alpha', path: 'program/seed.txt', content: 'cross-agent\n' },
      {
        maxBytes: PROGRAM_BYTES,
        ...(typeof setupVersion === 'string' ? { version: setupVersion } : {}),
      },
    ),
  )
  const diskAfterCrossAgent = diskText(roots.alpha, 'program/seed.txt')
  const ownReadAfterCross = observed(
    await programCall('read', { target: 'ws:alpha', path: 'program/seed.txt' }),
  )
  const ownVersion = recordOf(ownReadAfterCross.value)?.['version']
  const ownWriteAfterCross = observed(
    await programCall(
      'write',
      { target: 'ws:alpha', path: 'program/seed.txt', content: 'cross-agent\n' },
      {
        maxBytes: PROGRAM_BYTES,
        ...(typeof ownVersion === 'string' ? { version: ownVersion } : {}),
      },
    ),
  )
  const diskAfterOwnWrite = diskText(roots.alpha, 'program/seed.txt')
  const crossTargetRead = await programCall('read', {
    target: 'ws:alpha',
    path: 'alias-a/same.mjs',
  })
  const crossTargetVersion = recordOf(crossTargetRead.value)?.['version']
  const diskBetaBefore = diskText(roots.beta, 'alias-a/same.mjs')
  const crossTarget = observed(
    await programCall(
      'write',
      { target: 'ws:beta', path: 'alias-a/same.mjs', content: 'cross-target\n' },
      {
        maxBytes: PROGRAM_BYTES,
        ...(typeof crossTargetVersion === 'string' ? { version: crossTargetVersion } : {}),
      },
    ),
  )
  const diskBetaAfter = diskText(roots.beta, 'alias-a/same.mjs')
  await programCall(
    'write',
    { target: 'ws:alpha', path: 'program/delete-me.txt', content: 'delete-target\n' },
    { maxBytes: PROGRAM_BYTES, version: null },
  )
  const deleteRead = observed(
    await programCall('read', { target: 'ws:alpha', path: 'program/delete-me.txt' }),
  )
  const deleteVersion = recordOf(deleteRead.value)?.['version']
  const deleteWithoutVersion = observed(
    await call('program', 'delete', { target: 'ws:alpha', path: 'program/delete-me.txt' }),
  )
  const diskAfterDeleteExists = diskExists(roots.alpha, 'program/delete-me.txt')
  const writeAfterDelete = observed(
    await programCall(
      'write',
      { target: 'ws:alpha', path: 'program/delete-me.txt', content: 'revive\n' },
      {
        maxBytes: PROGRAM_BYTES,
        ...(typeof deleteVersion === 'string' ? { version: deleteVersion } : {}),
      },
    ),
  )
  const diskAfterDeleteWriteExists = diskExists(roots.alpha, 'program/delete-me.txt')
  const readFailure = observed(await programCall('read', { target: 'ws:alpha', path: BINARY_FILE }))
  const corruptNullWrite = observed(
    await programCall(
      'write',
      { target: 'ws:alpha', path: BINARY_FILE, content: 'not-binary\n' },
      { maxBytes: PROGRAM_BYTES, version: null },
    ),
  )
  const corruptVersionWrite = observed(
    await programCall(
      'write',
      { target: 'ws:alpha', path: BINARY_FILE, content: 'not-binary\n' },
      { maxBytes: PROGRAM_BYTES, version: 'fabricated-version' },
    ),
  )
  const diskBinaryAfter = fs.readFileSync(path.join(roots.alpha, BINARY_FILE)).toString('base64')
  const outOfBoundsRead = observed(
    await programCall('read', { target: 'ws:alpha', path: '../escape.txt' }),
  )
  const outOfBoundsWrite = observed(
    await programCall(
      'write',
      { target: 'ws:alpha', path: '../escape.txt', content: 'escape\n' },
      { maxBytes: PROGRAM_BYTES, version: null },
    ),
  )
  const escapeExists = diskExists(roots.alpha, '../escape.txt')
  await programCall('grep', {
    target: 'ws:alpha',
    path: 'program/search-proof.txt',
    pattern: 'proof-needle',
  })
  const searchProofWrite = observed(
    await programCall(
      'write',
      { target: 'ws:alpha', path: 'program/search-proof.txt', content: 'overwritten\n' },
      { maxBytes: PROGRAM_BYTES, version: null },
    ),
  )
  const diskAfterSearchProof = diskText(roots.alpha, 'program/search-proof.txt')
  return {
    create,
    diskCreate,
    createExisting,
    diskAfterExisting,
    readCreated,
    edit,
    diskEdit,
    staleEdit,
    diskAfterStaleEdit,
    rereadCreated,
    staleAfterReread,
    diskAfterStaleReread,
    omittedVersion,
    diskAfterOmitted,
    crossAgent,
    diskAfterCrossAgent,
    ownReadAfterCross,
    ownWriteAfterCross,
    diskAfterOwnWrite,
    crossTarget,
    diskBetaBefore,
    diskBetaAfter,
    deleteWithoutVersion,
    diskAfterDeleteExists,
    writeAfterDelete,
    diskAfterDeleteWriteExists,
    readFailure,
    corruptNullWrite,
    corruptVersionWrite,
    diskBinaryAfter,
    outOfBoundsRead,
    outOfBoundsWrite,
    escapeExists,
    searchProofWrite,
    diskAfterSearchProof,
  }
}
