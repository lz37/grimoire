/** Durable per-Agent result metadata under `<root>/catalog/`; fail closed on bad files. */
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { resultEntryExpired } from 'arcanist'
import { z } from 'zod'

import {
  createResultFile,
  openResultFile,
  RESULT_FILE_MODE,
  resultFileIfPresent,
  WINDOWS,
} from '#dsh-grimoire/result/files'

import type { BigIntStats } from 'node:fs'

import type { ResultEntry, ResultIndexStore } from 'arcanist'

const CATALOG_DIRECTORY = 'catalog'
const INDEX_FORMAT = 'dsh-grimoire-result-index'
const INDEX_VERSION = 1
const MAX_INDEX_BYTES = 8 * 1024 * 1024
const HASH_PATTERN = /^[0-9a-f]{64}$/u
const SNAPSHOT_NAME = /^[0-9a-f]{64}\.json$/u
const RESULT_PATH_PATTERN = /^[0-9a-f]{32}$/u
const CATALOG_ERROR = 'result index catalog is not a real directory'

const nonNegativeInt = z.number().int().min(0)
const SnapshotTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('global') }),
  z.strictObject({ kind: z.literal('node'), node: z.string().min(1) }),
  z.strictObject({
    kind: z.literal('workspace'),
    node: z.string().min(1),
    workspace: z.string().min(1),
  }),
])
const SnapshotBindingSchema = z.strictObject({
  target: SnapshotTargetSchema,
  nodeId: z.string().min(1).optional(),
  root: z.string().optional(),
  registration: z.string().optional(),
  identity: z.string().min(1).optional(),
})
const EntrySchema = z.strictObject({
  path: z.string().regex(RESULT_PATH_PATTERN),
  source: z.string().min(1),
  target: z.string().min(1),
  nodeId: z.string().optional(),
  storeId: z.string().regex(RESULT_PATH_PATTERN).optional(),
  root: z.string().optional(),
  registration: z.string().optional(),
  localId: z.string().min(1),
  createdMs: nonNegativeInt,
  touchedMs: nonNegativeInt,
  bytes: nonNegativeInt,
  lines: nonNegativeInt,
  closed: z.boolean(),
  retired: z.boolean().optional(),
  idleMs: nonNegativeInt.optional(),
  lifetimeMs: nonNegativeInt.optional(),
  snapshot: z.strictObject({ bindings: z.array(SnapshotBindingSchema).min(1) }).optional(),
})
const EnvelopeSchema = z.strictObject({
  format: z.literal(INDEX_FORMAT),
  version: z.literal(INDEX_VERSION),
  agent: z.string().regex(HASH_PATTERN),
  digest: z.string().regex(HASH_PATTERN),
  payload: z.string(),
})

export interface ResultIndexCatalog extends ResultIndexStore {
  /** Reclaim expired closed entries and delete snapshots left empty. */
  sweep?(nowMs: number): void
}

const sha256Hex = (data: string): string => createHash('sha256').update(data, 'utf8').digest('hex')
function fail(message: string, cause?: unknown): never {
  throw cause === undefined ? new Error(message) : new Error(message, { cause })
}
const quiet = (action: () => void): void => {
  try {
    action()
  } catch {
    // Cleanup never hides the original failure.
  }
}
const errnoOf = (error: unknown): string | undefined =>
  error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined

function requireDirectory(path: string, message: string, makePrivate = false): void {
  const stats = lstatSync(path)
  if (!stats.isDirectory()) fail(message)
  if (makePrivate && !WINDOWS && (stats.mode & 0o777) !== 0o700) chmodSync(path, 0o700)
}

function confined(catalog: string, name: string): string {
  const path = join(catalog, name)
  if (dirname(path) !== catalog) fail('result index path escaped its catalog directory')
  return path
}

function snapshotIfPresent(path: string): BigIntStats | undefined {
  const stats = resultFileIfPresent(path)
  if (stats !== undefined && stats.size > MAX_INDEX_BYTES)
    fail('result index exceeds the size limit')
  return stats
}

function unlinkTarget(target: string): void {
  if (resultFileIfPresent(target) !== undefined) unlinkSync(target)
}

function validateEntries(entries: readonly ResultEntry[]): readonly ResultEntry[] {
  const parsed = z.array(EntrySchema).safeParse(entries)
  if (!parsed.success) fail('result index entry is invalid', parsed.error)
  const paths = new Set<string>()
  const sources = new Set<string>()
  for (const entry of parsed.data) {
    if (paths.has(entry.path)) fail(`result index has a duplicate logical id: ${entry.path}`)
    if (sources.has(entry.source)) fail('result index has a duplicate source key')
    paths.add(entry.path)
    sources.add(entry.source)
  }
  return parsed.data
}

function readSnapshot(path: string, stats = snapshotIfPresent(path)): Buffer | undefined {
  if (stats === undefined) return undefined
  let fd: number
  try {
    fd = openResultFile(path, constants.O_RDONLY, stats)
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined
    fail('cannot open result index', error)
  }
  try {
    const buffer = Buffer.allocUnsafe(Number(stats.size))
    for (let offset = 0; offset < buffer.length;) {
      const took = readSync(fd, buffer, offset, buffer.length - offset, null)
      if (took <= 0) fail('result index was truncated while reading')
      offset += took
    }
    if (readSync(fd, Buffer.allocUnsafe(1), 0, 1, null) !== 0) {
      fail('result index changed while reading')
    }
    return buffer
  } finally {
    closeSync(fd)
  }
}

function parseJson(text: string, message: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    return fail(message, error)
  }
}

function decodeSnapshot(text: string, agentHash: string): readonly ResultEntry[] {
  const envelope = EnvelopeSchema.safeParse(parseJson(text, 'result index is not valid JSON'))
  if (!envelope.success) fail('result index envelope is invalid', envelope.error)
  if (envelope.data.agent !== agentHash) fail('result index belongs to another Agent')
  if (sha256Hex(envelope.data.payload) !== envelope.data.digest) {
    fail('result index checksum does not match')
  }
  const payload = parseJson(envelope.data.payload, 'result index payload is not valid JSON')
  if (!Array.isArray(payload)) fail('result index payload is not an array')
  return validateEntries(payload as readonly ResultEntry[])
}

function encodeSnapshot(agentHash: string, entries: readonly ResultEntry[]): Buffer {
  const payload = JSON.stringify(entries)
  const bytes = Buffer.from(
    JSON.stringify({
      format: INDEX_FORMAT,
      version: INDEX_VERSION,
      agent: agentHash,
      digest: sha256Hex(payload),
      payload,
    }),
    'utf8',
  )
  if (bytes.length > MAX_INDEX_BYTES) fail('result index exceeds the size limit')
  return bytes
}

function writeTemp(catalog: string, bytes: Buffer): string {
  const temp = confined(catalog, `.tmp-${randomBytes(12).toString('hex')}`)
  let fd: number | undefined
  try {
    fd = createResultFile(temp)
    if (!WINDOWS) fchmodSync(fd, RESULT_FILE_MODE)
    writeFileSync(fd, bytes)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    return temp
  } catch (error) {
    const handle = fd
    if (handle !== undefined) {
      quiet(() => closeSync(handle))
      quiet(() => unlinkSync(temp))
    }
    throw error
  }
}

function openCatalogDirectory(catalog: string): number | undefined {
  // Node cannot flush a directory on Windows. The staged file itself is still
  // flushed before its same-directory rename, on every platform.
  if (WINDOWS) return undefined
  return openSync(catalog, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
}

function rollbackSnapshot(
  catalog: string,
  target: string,
  previous: Buffer | undefined,
  directory: number,
): void {
  if (previous === undefined) {
    unlinkTarget(target)
    fsyncSync(directory)
    return
  }
  const temp = writeTemp(catalog, previous)
  try {
    resultFileIfPresent(target)
    renameSync(temp, target)
  } catch (error) {
    quiet(() => unlinkSync(temp))
    throw error
  }
  fsyncSync(directory)
}

function writeSnapshotAtomic(catalog: string, target: string, bytes: Buffer): void {
  const directory = openCatalogDirectory(catalog)
  let temp: string | undefined
  try {
    const current = snapshotIfPresent(target)
    const previous =
      directory === undefined || current === undefined ? undefined : readSnapshot(target, current)
    temp = writeTemp(catalog, bytes)
    resultFileIfPresent(target)
    renameSync(temp, target)
    temp = undefined
    if (directory === undefined) return
    try {
      fsyncSync(directory)
    } catch (error) {
      try {
        rollbackSnapshot(catalog, target, previous, directory)
      } catch (rollbackError) {
        // oxlint-disable-next-line preserve-caught-error -- Both failures are in errors; cause identifies the original flush failure.
        throw new AggregateError([error, rollbackError], 'result index rollback failed', {
          cause: error,
        })
      }
      throw error
    }
  } finally {
    const pending = temp
    if (pending !== undefined) quiet(() => unlinkSync(pending))
    if (directory !== undefined) quiet(() => closeSync(directory))
  }
}

function removeSnapshot(catalog: string, target: string): void {
  const directory = openCatalogDirectory(catalog)
  try {
    unlinkTarget(target)
    if (directory !== undefined) fsyncSync(directory)
  } finally {
    if (directory !== undefined) quiet(() => closeSync(directory))
  }
}

/** Open the durable result index rooted at a dedicated results directory. */
export function openResultIndex(directory: string): ResultIndexCatalog {
  const root = resolve(directory)
  const rootError = `result index root is not a real directory: ${root}`
  const catalog = join(root, CATALOG_DIRECTORY)
  if (lstatSync(root, { throwIfNoEntry: false }) === undefined) {
    mkdirSync(root, { recursive: true, mode: 0o700 })
  }
  requireDirectory(root, rootError)
  if (lstatSync(catalog, { throwIfNoEntry: false }) === undefined)
    mkdirSync(catalog, { mode: 0o700 })
  requireDirectory(catalog, CATALOG_ERROR, true)

  const verifyCatalog = (): void => {
    requireDirectory(root, rootError)
    requireDirectory(catalog, CATALOG_ERROR)
  }
  return {
    load(agentId: string): readonly ResultEntry[] {
      verifyCatalog()
      const agentHash = sha256Hex(agentId)
      const raw = readSnapshot(confined(catalog, `${agentHash}.json`))
      return raw === undefined ? [] : decodeSnapshot(raw.toString('utf8'), agentHash)
    },
    save(agentId: string, entries: readonly ResultEntry[]): void {
      const agentHash = sha256Hex(agentId)
      const target = confined(catalog, `${agentHash}.json`)
      const validated = validateEntries(entries)
      verifyCatalog()
      writeSnapshotAtomic(catalog, target, encodeSnapshot(agentHash, validated))
    },
    sweep(nowMs: number): void {
      verifyCatalog()
      for (const name of readdirSync(catalog)) {
        if (!SNAPSHOT_NAME.test(name)) continue
        const agentHash = name.slice(0, 64)
        const target = confined(catalog, name)
        const raw = readSnapshot(target)
        if (raw === undefined) continue
        const entries = decodeSnapshot(raw.toString('utf8'), agentHash)
        const kept = entries.filter((entry) => !resultEntryExpired(entry, nowMs))
        if (kept.length === entries.length && kept.length > 0) continue
        if (kept.length === 0) removeSnapshot(catalog, target)
        else writeSnapshotAtomic(catalog, target, encodeSnapshot(agentHash, kept))
      }
    },
  }
}
