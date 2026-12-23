/** Durable per-Agent result metadata under `<root>/catalog/`; fail closed on bad files. */
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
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

import type { Stats } from 'node:fs'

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

function lstatIfPresent(path: string): Stats | undefined {
  try {
    return lstatSync(path)
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined
    throw error
  }
}

function requireDirectory(path: string, message: string, makePrivate = false): void {
  const stats = lstatSync(path)
  if (stats.isSymbolicLink() || !stats.isDirectory()) fail(message)
  if (makePrivate && (stats.mode & 0o777) !== 0o700) chmodSync(path, 0o700)
}

function openCatalog(directory: string): string {
  const root = resolve(directory)
  if (lstatIfPresent(root) === undefined) mkdirSync(root, { recursive: true, mode: 0o700 })
  requireDirectory(root, `result index root is not a real directory: ${root}`)
  const catalog = join(root, CATALOG_DIRECTORY)
  if (lstatIfPresent(catalog) === undefined) mkdirSync(catalog, { mode: 0o700 })
  requireDirectory(catalog, CATALOG_ERROR, true)
  return catalog
}

function confined(catalog: string, name: string): string {
  const path = join(catalog, name)
  if (dirname(path) !== catalog) fail('result index path escaped its catalog directory')
  return path
}

function assertReplaceable(target: string): void {
  const stats = lstatIfPresent(target)
  if (stats !== undefined && (stats.isSymbolicLink() || !stats.isFile())) {
    fail('result index target is not a regular file')
  }
}

function unlinkTarget(target: string): void {
  const stats = lstatIfPresent(target)
  if (stats === undefined) return
  if (stats.isSymbolicLink() || !stats.isFile()) fail('result index target is not a regular file')
  unlinkSync(target)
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

function readSnapshot(path: string): Buffer | undefined {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined
    fail('cannot open result index', error)
  }
  try {
    const stats = fstatSync(fd)
    if (!stats.isFile()) fail('result index is not a regular file')
    if (stats.size > MAX_INDEX_BYTES) fail('result index exceeds the size limit')
    const buffer = Buffer.allocUnsafe(stats.size)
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
    fail(message, error)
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
    fd = openSync(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    )
    fchmodSync(fd, 0o600)
    writeFileSync(fd, bytes)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    return temp
  } catch (error) {
    const handle = fd
    if (handle !== undefined) quiet(() => closeSync(handle))
    quiet(() => unlinkSync(temp))
    throw error
  }
}

function openCatalogDirectory(catalog: string): number {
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
    assertReplaceable(target)
    renameSync(temp, target)
    fsyncSync(directory)
  } catch (error) {
    quiet(() => unlinkSync(temp))
    throw error
  }
}

function writeSnapshotAtomic(catalog: string, target: string, bytes: Buffer): void {
  const directory = openCatalogDirectory(catalog)
  let temp: string | undefined
  try {
    assertReplaceable(target)
    const previous = readSnapshot(target)
    temp = writeTemp(catalog, bytes)
    assertReplaceable(target)
    renameSync(temp, target)
    temp = undefined
    try {
      fsyncSync(directory)
    } catch (error) {
      try {
        rollbackSnapshot(catalog, target, previous, directory)
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'result index rollback failed', {
          cause: error,
        })
      }
      throw error
    }
  } finally {
    const pending = temp
    if (pending !== undefined) quiet(() => unlinkSync(pending))
    quiet(() => closeSync(directory))
  }
}

function removeSnapshot(catalog: string, target: string): void {
  const directory = openCatalogDirectory(catalog)
  try {
    unlinkTarget(target)
    fsyncSync(directory)
  } finally {
    quiet(() => closeSync(directory))
  }
}

/** Open the durable result index rooted at a dedicated results directory. */
export function openResultIndex(directory: string): ResultIndexCatalog {
  const catalog = openCatalog(directory)
  return {
    load(agentId: string): readonly ResultEntry[] {
      requireDirectory(catalog, CATALOG_ERROR)
      const agentHash = sha256Hex(agentId)
      const raw = readSnapshot(confined(catalog, `${agentHash}.json`))
      return raw === undefined ? [] : decodeSnapshot(raw.toString('utf8'), agentHash)
    },
    save(agentId: string, entries: readonly ResultEntry[]): void {
      const agentHash = sha256Hex(agentId)
      const target = confined(catalog, `${agentHash}.json`)
      const validated = validateEntries(entries)
      requireDirectory(catalog, CATALOG_ERROR)
      assertReplaceable(target)
      writeSnapshotAtomic(catalog, target, encodeSnapshot(agentHash, validated))
    },
    sweep(nowMs: number): void {
      requireDirectory(catalog, CATALOG_ERROR)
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
