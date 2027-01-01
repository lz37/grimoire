import { sleep } from '../harness/wait.ts'

import { LIMIT_ONLY_FILE, programFilesFor, TINY_BUDGET } from './program-fixtures.ts'
import { diskText, observed, recordOf, trace } from './program-types.ts'

import type {
  LosslessObservation,
  ProgramContext,
  ProgramEvidence,
  ProgramResult,
  ProgramTraces,
} from './program-types.ts'

export interface FilesCallers {
  readonly roots: { readonly alpha: string; readonly beta: string }
  readonly traces: ProgramTraces
  readonly programCall: (
    tool: string,
    args: Record<string, unknown>,
    program?: ProgramContext,
  ) => Promise<ProgramResult>
}

export type FilesExercise = Pick<
  ProgramEvidence['b3'],
  | 'lossless'
  | 'limitOnlyRead'
  | 'limitOnlyWrite'
  | 'diskAfterLimitOnlyWrite'
  | 'sameName'
  | 'list'
  | 'glob'
  | 'grepContent'
  | 'grepCount'
  | 'grepEmpty'
  | 'grepPartial'
  | 'grepLimit'
  | 'syncs'
>

/** B3 lossless file/search program data beside bounded display plus LSP sync counting. */
export async function runFilesExercise(input: FilesCallers): Promise<FilesExercise> {
  const { roots, traces, programCall } = input
  const filesAlpha = programFilesFor('alpha')
  const losslessPaths = Object.keys(filesAlpha).filter(
    (relative) =>
      relative.startsWith('lossless/') && relative !== LIMIT_ONLY_FILE && relative.endsWith('.txt'),
  )
  const lspBeforeReads = trace(traces.alphaLsp).length
  const lossless: LosslessObservation[] = []
  for (const relative of losslessPaths) {
    // oxlint-disable-next-line no-await-in-loop -- Read reference files in sorted order and compare each with its disk bytes.
    const read = observed(await programCall('read', { target: 'ws:alpha', path: relative }))
    lossless.push({ path: relative, read, disk: diskText(roots.alpha, relative) })
  }
  const limitOnlyRead = observed(
    await programCall(
      'read',
      { target: 'ws:alpha', path: LIMIT_ONLY_FILE },
      { maxBytes: TINY_BUDGET },
    ),
  )
  const limitOnlyVersion = recordOf(limitOnlyRead.value)?.['version']
  const limitOnlyWrite = observed(
    await programCall(
      'write',
      { target: 'ws:alpha', path: LIMIT_ONLY_FILE, content: 'limit-overwrite\n' },
      {
        maxBytes: 262_144,
        ...(typeof limitOnlyVersion === 'string' ? { version: limitOnlyVersion } : {}),
      },
    ),
  )
  const diskAfterLimitOnlyWrite = diskText(roots.alpha, LIMIT_ONLY_FILE)
  const alphaA = observed(
    await programCall('read', { target: 'ws:alpha', path: 'alias-a/same.mjs' }),
  )
  const alphaB = observed(
    await programCall('read', { target: 'ws:alpha', path: 'alias-b/same.mjs' }),
  )
  const betaA = observed(await programCall('read', { target: 'ws:beta', path: 'alias-a/same.mjs' }))
  const sameName = {
    alphaA,
    alphaB,
    betaA,
    diskAlphaA: diskText(roots.alpha, 'alias-a/same.mjs'),
    diskAlphaB: diskText(roots.alpha, 'alias-b/same.mjs'),
    diskBetaA: diskText(roots.beta, 'alias-a/same.mjs'),
  }
  const list = observed(await programCall('read', { target: 'ws:alpha', path: 'alias-a' }))
  const glob = observed(
    await programCall('glob', {
      target: 'ws:alpha',
      path: 'search',
      pattern: '*.txt',
      selector: ['1-1'],
    }),
  )
  const grepContent = observed(
    await programCall('grep', {
      target: 'ws:alpha',
      path: 'search',
      pattern: 'needle',
      selector: ['1-1'],
    }),
  )
  const grepCount = observed(
    await programCall('grep', {
      target: 'ws:alpha',
      path: 'search',
      pattern: 'needle',
      mode: 'count',
    }),
  )
  const grepEmpty = observed(
    await programCall('grep', {
      target: 'ws:alpha',
      path: 'search',
      pattern: 'NO_SUCH_TOKEN_XYZ',
    }),
  )
  const grepPartial = observed(
    await programCall('grep', {
      target: 'ws:alpha',
      path: 'search/one.txt',
      pattern: 'needle',
    }),
  )
  const grepLimit = observed(
    await programCall(
      'grep',
      { target: 'ws:alpha', path: 'search', pattern: 'needle' },
      { maxBytes: TINY_BUDGET },
    ),
  )
  const lspBeforeWrite = trace(traces.alphaLsp).length
  const sameNameVersion = recordOf(alphaA.value)?.['version']
  const sameNameWrite = observed(
    await programCall(
      'write',
      {
        target: 'ws:alpha',
        path: 'alias-a/same.mjs',
        content: "export const SAME = 'written'\n",
      },
      {
        maxBytes: 262_144,
        ...(typeof sameNameVersion === 'string' ? { version: sameNameVersion } : {}),
      },
    ),
  )
  // A write acknowledges enqueueing, not delivery. Sample one trace snapshot after
  // both fixtures have processed the save behind their document sync.
  const { writeAfter, writeDelta } = await savedDocument(traces.alphaLsp, lspBeforeWrite)
  const writeReceipts = recordOf(sameNameWrite.value)?.['lsp']
  return {
    lossless,
    limitOnlyRead,
    limitOnlyWrite,
    diskAfterLimitOnlyWrite,
    sameName,
    list,
    glob,
    grepContent,
    grepCount,
    grepEmpty,
    grepPartial,
    grepLimit,
    syncs: {
      readsBefore: lspBeforeReads,
      readsAfter: lspBeforeWrite,
      writeAfter,
      writeReceipts,
      writeDelta,
    },
  }
}

async function savedDocument(file: string, offset: number) {
  const deadline = Date.now() + 5000
  for (;;) {
    const rows = trace(file)
    const saved = new Set<string>()
    const opened: string[] = []
    for (const row of rows.slice(offset)) {
      const doc = recordOf(recordOf(row['params'])?.['textDocument'])
      const uri = doc?.['uri']
      const server = row['fixture']
      if (
        typeof uri !== 'string' ||
        !uri.endsWith('/alias-a/same.mjs') ||
        typeof server !== 'string'
      )
        continue
      if (row['method'] === 'textDocument/didSave') saved.add(server)
      if (row['method'] === 'textDocument/didOpen' || row['method'] === 'textDocument/didChange') {
        opened.push(server)
      }
    }
    if (saved.has('broken') && saved.has('semantic')) {
      if (opened.length !== 2 || !opened.includes('broken') || !opened.includes('semantic'))
        throw new Error(`unexpected sync sequence: ${opened.join(',')}`)
      return { writeAfter: rows.length, writeDelta: opened.length }
    }
    if (Date.now() >= deadline)
      throw new Error(`missing didSave after guarded write; saw: ${[...saved].join(',')}`)
    // oxlint-disable-next-line no-await-in-loop -- Poll the LSP trace before the next backoff.
    await sleep(10)
  }
}
