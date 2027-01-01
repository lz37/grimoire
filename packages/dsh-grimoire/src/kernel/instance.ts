import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { ResolvedKernelBackend } from '#dsh-grimoire/kernel/config'

/** One kernel's immutable scheduling identity, bound at creation. */
export interface KernelIdentity {
  readonly deployment: string
  readonly instanceId: string
  readonly kernelId: string
  readonly generation: number
  readonly ownerTag: string
}

export function randomInstanceId(): string {
  return randomBytes(16).toString('hex')
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function createKernelIdentity(input: {
  readonly owner: string
  readonly generation: number
  readonly deployment?: string
  readonly instanceId?: string
}): KernelIdentity {
  return {
    deployment: input.deployment ?? 'local',
    instanceId: input.instanceId ?? randomInstanceId(),
    kernelId: randomInstanceId(),
    generation: input.generation,
    ownerTag: digest(input.owner).slice(0, 16),
  }
}

/** Local Windows and Linux share durable owner tracking, using different locks. */
export function supportsKernelInstanceLeases(): boolean {
  return process.platform === 'linux' || process.platform === 'win32'
}

/** A deployment can move; only a sweep of the original endpoint may prune its leases. */
// oxlint-disable-next-line consistent-return -- Every resolved backend is named explicitly so new kinds must choose their own scope.
export function schedulingScope(backend: ResolvedKernelBackend): string {
  switch (backend.kind) {
    case 'local':
      return 'local'
    case 'docker':
      return digest(JSON.stringify([backend.kind, backend.host]))
    case 'kubernetes':
      return digest(
        JSON.stringify([backend.kind, backend.kubeconfig, backend.context, backend.namespace]),
      )
  }
}

export interface KernelInstanceLease {
  readonly instanceId: string
  /** Only the presence of a persistent heap is durable, never its contents. */
  track(owner: string): void
  forget(owner: string): void
  release(): void
  abandon(): void
}

export function kernelInstancesDirectory(stateDir: string): string {
  return path.join(stateDir, 'instances')
}

export function kernelCliHome(stateDir: string): string {
  return path.join(stateDir, 'cli-home')
}

export function ensureKernelStateDirs(stateDir: string): void {
  mkdirSync(kernelInstancesDirectory(stateDir), { recursive: true, mode: 0o700 })
  mkdirSync(kernelCliHome(stateDir), { recursive: true, mode: 0o700 })
}

export function kernelInstanceRecordPath(stateDir: string, instanceId: string): string {
  const suffix = process.platform === 'win32' ? '.sqlite' : '.json'
  return path.join(kernelInstancesDirectory(stateDir), `${instanceId}${suffix}`)
}

// flock applies to the shared open file description, not the helper PID. The
// controller holds fd until retirement or death, even across PID namespaces.
function acquire(fd: number): boolean {
  const result = spawnSync('flock', ['--nonblock', '--conflict-exit-code', '75', '3'], {
    cwd: '/',
    stdio: ['ignore', 'ignore', 'pipe', fd],
    timeout: 2_000,
  })
  if (result.status === 75) return false
  if (result.status !== 0)
    throw new Error('cannot lock Kernel state: requires flock on shared state storage')
  return true
}

/** The lease file is immutable: replacing its inode would lose mutual exclusion. */
function createFlockInstanceLease(
  deployment: string,
  stateDir: string,
  scope: string,
): KernelInstanceLease {
  ensureKernelStateDirs(stateDir)
  const instanceId = randomInstanceId()
  const file = kernelInstanceRecordPath(stateDir, instanceId)
  const fd = openSync(file, 'wx', 0o600)
  try {
    if (!acquire(fd)) throw new Error('Kernel instance lease already in use')
    writeFileSync(fd, JSON.stringify({ version: 1, deployment, scope, instanceId }))
  } catch (error) {
    closeSync(fd)
    rmSync(file, { force: true })
    throw error
  }
  let finished = false
  const finish = (clean: boolean) => {
    if (finished) return
    finished = true
    try {
      if (clean) rmSync(file, { force: true })
    } finally {
      closeSync(fd)
    }
  }
  return {
    instanceId,
    track(owner) {
      writeFileSync(`${file}.${digest(owner)}`, '', { mode: 0o600 })
    },
    forget(owner) {
      rmSync(`${file}.${digest(owner)}`, { force: true })
    },
    release: () => finish(true),
    abandon: () => finish(false),
  }
}

const SQLITE_ERROR = 1
const SQLITE_BUSY = 5
const SQLITE_LOCKED = 6
const SQLITE_CORRUPT = 11
const SQLITE_NOTADB = 26

function sqliteErrcode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('errcode' in error)) return undefined
  const code: unknown = error.errcode
  if (typeof code !== 'number') return undefined
  return code & 0xff
}

function isSqliteBusy(error: unknown): boolean {
  const code = sqliteErrcode(error)
  return code === SQLITE_BUSY || code === SQLITE_LOCKED
}

function isSqliteUnreadable(error: unknown): boolean {
  const code = sqliteErrcode(error)
  return code === SQLITE_ERROR || code === SQLITE_CORRUPT || code === SQLITE_NOTADB
}

function openSqliteLease(
  file: string,
  deployment: string,
  scope: string,
  instanceId: string,
): DatabaseSync {
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA locking_mode = EXCLUSIVE')
    db.exec('BEGIN IMMEDIATE')
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
    db.exec('CREATE TABLE owners (digest TEXT PRIMARY KEY) STRICT')
    const meta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)')
    meta.run('version', '1')
    meta.run('deployment', deployment)
    meta.run('scope', scope)
    meta.run('instanceId', instanceId)
    meta.run('state', 'active')
    db.exec('COMMIT')
    return db
  } catch (error) {
    try {
      db.close()
    } catch {
      // Closing a failed initialization has no consequence for creation retry.
    }
    throw error
  }
}

function createSqliteInstanceLease(
  deployment: string,
  stateDir: string,
  scope: string,
): KernelInstanceLease {
  ensureKernelStateDirs(stateDir)
  const instanceId = randomInstanceId()
  const file = kernelInstanceRecordPath(stateDir, instanceId)
  closeSync(openSync(file, 'wx', 0o600))
  let db: DatabaseSync
  try {
    db = openSqliteLease(file, deployment, scope, instanceId)
  } catch (error) {
    rmSync(file, { force: true })
    throw error
  }
  let finished = false
  const finish = (clean: boolean) => {
    if (finished) return
    finished = true
    if (!clean) {
      db.close()
      return
    }
    try {
      // Release is clean, so a later reaper must discard the record without
      // inventing a crash notice if unlinking the closed database fails.
      db.exec("UPDATE meta SET value = 'released' WHERE key = 'state'")
    } catch {
      // Closing still releases the lock; the record stays reapable.
    }
    try {
      db.close()
    } finally {
      rmSync(file, { force: true })
    }
  }
  return {
    instanceId,
    track(owner) {
      db.prepare('INSERT OR IGNORE INTO owners (digest) VALUES (?)').run(digest(owner))
    },
    forget(owner) {
      db.prepare('DELETE FROM owners WHERE digest = ?').run(digest(owner))
    },
    release: () => finish(true),
    abandon: () => finish(false),
  }
}

/** The lease file is immutable: replacing its inode would lose mutual exclusion. */
export function createInstanceLease(
  deployment: string,
  stateDir: string,
  scope: string,
): KernelInstanceLease {
  return process.platform === 'win32'
    ? createSqliteInstanceLease(deployment, stateDir, scope)
    : createFlockInstanceLease(deployment, stateDir, scope)
}

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

/** Call only on a restored owner's accepted step. Unlink is the single-consumer claim. */
export function takeKernelLoss(stateDir: string, owner: string): boolean {
  try {
    unlinkSync(path.join(stateDir, `lost-${digest(owner)}`))
    return true
  } catch (error) {
    if (missing(error)) return false
    throw error
  }
}

function readSqliteMeta(db: DatabaseSync): Map<string, string> | undefined {
  try {
    const rows = db.prepare('SELECT key, value FROM meta').all()
    const meta = new Map<string, string>()
    for (const row of rows) {
      if (typeof row.key !== 'string' || typeof row.value !== 'string') return undefined
      meta.set(row.key, row.value)
    }
    return meta
  } catch (error) {
    if (isSqliteUnreadable(error)) return undefined
    throw error
  }
}

function readSqliteOwners(db: DatabaseSync): readonly string[] | undefined {
  try {
    const owners: string[] = []
    for (const row of db.prepare('SELECT digest FROM owners').all()) {
      if (typeof row.digest === 'string' && /^[0-9a-f]{64}$/u.test(row.digest))
        owners.push(row.digest)
    }
    return owners
  } catch (error) {
    if (isSqliteUnreadable(error)) return undefined
    throw error
  }
}

function unlinkIfPresent(file: string): void {
  try {
    unlinkSync(file)
  } catch (error) {
    if (!missing(error)) throw error
  }
}

interface SqliteLeaseClaim {
  readonly file: string
  readonly id: string
  readonly db: DatabaseSync
  readonly owners: readonly string[]
  closed: boolean
}

function reapSqliteInstances(
  deployment: string,
  stateDir: string,
  scope: string,
  sweep: (ids: ReadonlySet<string>) => void,
): void {
  ensureKernelStateDirs(stateDir)
  const directory = kernelInstancesDirectory(stateDir)
  let entries: string[]
  try {
    entries = readdirSync(directory)
  } catch (error) {
    if (missing(error)) return
    throw error
  }
  const claimed: SqliteLeaseClaim[] = []
  const discard: string[] = []
  try {
    for (const name of entries) {
      const match = /^([0-9a-f]{32})\.sqlite$/u.exec(name)
      if (match === null || match[1] === undefined) continue
      const id = match[1]
      const file = path.join(directory, name)
      if (!existsSync(file)) continue
      let db: DatabaseSync
      try {
        db = new DatabaseSync(file, { timeout: 0 })
      } catch (error) {
        if (missing(error) || isSqliteBusy(error) || isSqliteUnreadable(error)) continue
        throw error
      }
      let keep = false
      try {
        try {
          db.exec('PRAGMA locking_mode = EXCLUSIVE')
          db.exec('BEGIN EXCLUSIVE')
        } catch (error) {
          if (isSqliteBusy(error) || isSqliteUnreadable(error) || missing(error)) continue
          throw error
        }
        const meta = readSqliteMeta(db)
        if (meta === undefined) continue
        if (
          meta.get('version') !== '1' ||
          meta.get('deployment') !== deployment ||
          meta.get('scope') !== scope ||
          meta.get('instanceId') !== id
        )
          continue
        const state = meta.get('state')
        if (state !== 'active' && state !== 'released' && state !== 'reaped') continue
        if (state !== 'active') {
          discard.push(file)
          continue
        }
        const owners = readSqliteOwners(db)
        if (owners === undefined) continue
        claimed.push({ file, id, db, owners, closed: false })
        keep = true
      } finally {
        if (!keep) {
          try {
            db.close()
          } catch {
            // The claim was abandoned before any state changed.
          }
        }
      }
    }
    if (claimed.length > 0) {
      sweep(new Set(claimed.map((entry) => entry.id)))
      for (const entry of claimed) {
        for (const ownerDigest of entry.owners)
          writeFileSync(path.join(stateDir, `lost-${ownerDigest}`), '', { mode: 0o600 })
        entry.db.exec("UPDATE meta SET value = 'reaped' WHERE key = 'state'")
        entry.db.exec('COMMIT')
      }
    }
    for (const entry of claimed) {
      entry.db.close()
      entry.closed = true
    }
    for (const entry of claimed) unlinkIfPresent(entry.file)
    for (const file of discard) unlinkIfPresent(file)
  } finally {
    for (const entry of claimed) {
      if (entry.closed) continue
      try {
        entry.db.close()
      } catch {
        // Rolling back leaves the active record for a later reaper.
      }
    }
  }
}

/** Startup only: claim dead leases, reap their resources, then publish notices and prune. */
function reapFlockInstances(
  deployment: string,
  stateDir: string,
  scope: string,
  sweep: (ids: ReadonlySet<string>) => void,
): void {
  ensureKernelStateDirs(stateDir)
  const directory = kernelInstancesDirectory(stateDir)
  const claimed = new Map<string, number>()
  try {
    for (const name of readdirSync(directory)) {
      if (!/^[0-9a-f]{32}\.json$/u.test(name)) continue
      let fd: number
      try {
        fd = openSync(path.join(directory, name), 'r+')
      } catch (error) {
        if (missing(error)) continue
        throw error
      }
      const id = name.slice(0, 32)
      try {
        if (!acquire(fd) || fstatSync(fd).nlink === 0) continue
        const record: unknown = JSON.parse(readFileSync(fd, 'utf8'))
        if (
          typeof record !== 'object' ||
          record === null ||
          !('version' in record) ||
          record.version !== 1 ||
          !('instanceId' in record) ||
          record.instanceId !== id ||
          !('scope' in record) ||
          record.scope !== scope ||
          !('deployment' in record) ||
          record.deployment !== deployment
        )
          continue
        claimed.set(id, fd)
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
      } finally {
        if (!claimed.has(id)) closeSync(fd)
      }
    }
    if (!claimed.size) return
    sweep(new Set(claimed.keys()))
    // A dying controller may have added or removed owners before we took its lock.
    for (const name of readdirSync(directory)) {
      const match = /^([0-9a-f]{32})\.json\.([0-9a-f]{64})$/u.exec(name)
      if (match && claimed.has(match[1]))
        renameSync(path.join(directory, name), path.join(stateDir, `lost-${match[2]}`))
    }
    for (const id of claimed.keys()) unlinkSync(kernelInstanceRecordPath(stateDir, id))
  } finally {
    for (const fd of claimed.values()) closeSync(fd)
  }
}

/** Startup only: claim dead leases, reap their resources, then publish notices and prune. */
export function reapInstances(
  deployment: string,
  stateDir: string,
  scope: string,
  sweep: (ids: ReadonlySet<string>) => void,
): void {
  if (process.platform === 'win32') reapSqliteInstances(deployment, stateDir, scope, sweep)
  else reapFlockInstances(deployment, stateDir, scope, sweep)
}
