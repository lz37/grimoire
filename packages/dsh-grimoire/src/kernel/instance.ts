import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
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

/** A deployment can move; only a sweep of the original endpoint may prune its leases. */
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
  return path.join(kernelInstancesDirectory(stateDir), `${instanceId}.json`)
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
export function createInstanceLease(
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

/** Startup only: claim dead leases, reap their resources, then publish notices and prune. */
export function reapInstances(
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
