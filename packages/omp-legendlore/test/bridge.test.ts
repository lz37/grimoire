import { spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { isBridgeResponse } from '#omp-legendlore/protocol'

import { hindsightFixture } from './hindsight-fixture.js'
import { repoRoot, writeClientConfig } from './omp-runtime.js'

import type { ChildProcessWithoutNullStreams } from 'node:child_process'

import type { BridgeErrorPayload, BridgeResponse, BridgeResult } from '#omp-legendlore/protocol'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  const pending = cleanups.splice(0)
  pending.reverse()
  for (const cleanup of pending) {
    // oxlint-disable-next-line no-await-in-loop -- Stop the bridge process before removing its home and state directories.
    await cleanup()
  }
})

function tempDir(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'omp-legendlore-bridge-')))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}

function bridgePath(): string {
  const path = join(repoRoot(), 'packages', 'omp-legendlore', 'lib', 'bridge.js')
  if (!existsSync(path)) throw new Error('Build omp-legendlore before running bridge tests.')
  return path
}

interface LegacyFact {
  readonly id: string
  readonly text: string
  readonly updatedAt: string
}

function writeMigrationCatalog(
  path: string,
  options: {
    readonly namespace: string
    readonly sourceKey: string
    readonly bank: string
    readonly bankMode: 'shared' | 'per-space'
    readonly tag: string
    readonly documentId: string
    readonly space: string
    readonly originNode: string
    readonly updatedAt: string
    readonly facts: readonly LegacyFact[]
  },
): void {
  const origin = createHmac('sha256', options.sourceKey)
    .update(JSON.stringify(['grimoire-legend-origin-v1', options.namespace, options.originNode]))
    .digest('hex')
  const fingerprint = options.facts
    .toSorted((left, right) => left.id.localeCompare(right.id))
    .reduce(
      (hmac, fact) =>
        hmac.update('\0').update(JSON.stringify([fact.id, fact.updatedAt, 'world', fact.text])),
      createHmac('sha256', options.sourceKey)
        .update(
          JSON.stringify([
            'legendlore-legacy-document-v1',
            options.namespace,
            options.bank,
            options.tag,
            options.documentId,
            null,
            options.updatedAt,
          ]),
        )
        .update(''),
    )
    .digest('hex')
  const payload = {
    version: 1,
    namespace: options.namespace,
    bank: options.bank,
    bankMode: options.bankMode,
    entries: [
      {
        bank: options.bank,
        tag: options.tag,
        id: options.documentId,
        space: options.space,
        origin,
        revision: null,
        updatedAt: options.updatedAt,
        fingerprint,
        factIds: options.facts.map((fact) => fact.id),
      },
    ],
  }
  const signature = createHmac('sha256', options.sourceKey)
    .update('legendlore-migration-catalog-v1\0')
    .update(JSON.stringify(payload))
    .digest('hex')
  writeFileSync(path, `${JSON.stringify({ payload, signature })}\n`, { mode: 0o600 })
}

type BridgeReply = BridgeResponse & {
  readonly result?: BridgeResult
  readonly error?: BridgeErrorPayload
}

class BridgeProcess {
  readonly #child: ChildProcessWithoutNullStreams
  readonly #pending = new Map<number, (response: BridgeReply) => void>()
  readonly #exited: Promise<number | null>
  #buffer = ''
  #nextId = 1

  constructor() {
    this.#child = spawn(process.execPath, [bridgePath()], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: tempDir(),
        LANG: 'C.UTF-8',
        NODE_NO_WARNINGS: '1',
      },
    })
    this.#exited = new Promise((resolve) => {
      this.#child.once('exit', (code) => resolve(code))
    })
    cleanups.push(() => this.close())
    this.#child.stdout.setEncoding('utf8')
    this.#child.stdout.on('data', (chunk: string) => {
      this.#buffer += chunk
      for (;;) {
        const newline = this.#buffer.indexOf('\n')
        if (newline < 0) break
        const line = this.#buffer.slice(0, newline).trim()
        this.#buffer = this.#buffer.slice(newline + 1)
        if (line === '') continue
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          continue
        }
        if (!isBridgeResponse(parsed) || parsed.id === null) continue
        const resolve = this.#pending.get(parsed.id)
        if (resolve === undefined) continue
        this.#pending.delete(parsed.id)
        resolve(parsed)
      }
    })
  }

  call(payload: Record<string, unknown>, timeoutMs = 20_000): Promise<BridgeReply> {
    const id = this.#nextId++
    const response = Promise.withResolvers<BridgeReply>()
    const timer = setTimeout(() => {
      this.#pending.delete(id)
      response.reject(new Error('bridge call timed out'))
    }, timeoutMs)
    this.#pending.set(id, (value) => {
      clearTimeout(timer)
      response.resolve(value)
    })
    this.#child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`)
    return response.promise
  }

  async close(): Promise<void> {
    if (this.#child.exitCode !== null) return
    this.#child.stdin.end()
    const timer = setTimeout(() => this.#child.kill('SIGKILL'), 2000)
    await this.#exited
    clearTimeout(timer)
  }
}

// Durable restarts span multiple processes and PGlite opens. Let the 20s RPC deadline fire first.
const durableRestartTimeout = 30_000

async function closeForRetry(bridge: BridgeProcess) {
  // PGlite uses the child process's SQL clock. Its 1s backoff already runs at pending_sync.
  await Promise.all([bridge.close(), delay(1200)])
}

describe('node bridge protocol', () => {
  it(
    'keeps one durable PGlite owner, resumes an unsent task after restart and never duplicates it',
    async () => {
      const remote = await hindsightFixture()
      cleanups.push(() => remote.close())
      const root = tempDir()
      const workspace = join(root, 'workspace')
      mkdirSync(workspace, { recursive: true, mode: 0o700 })
      const path = join(root, 'bridge.json')
      writeClientConfig(path, {
        clientId: 'bridge-x',
        nodeId: 'node-x',
        writer: 'writer-x',
        stateDirectory: join(root, 'state'),
        hindsightUrl: remote.url,
        bank: 'test-bank',
        bankMode: 'shared',
        namespace: 'atlas-synthetic-team',
        sourceKey: 'synthetic-source-domain-key-0001',
        workspace,
        project: 'atlas',
        delivery: 'durable',
        timeoutMs: 1500,
      })
      remote.control.offline = true
      const first = new BridgeProcess()
      const queued = await first.call({
        op: 'retain',
        configPath: path,
        cwd: workspace,
        root: true,
        text: 'Durable synthetic fact',
      })
      expect(queued.ok, JSON.stringify(queued)).toBe(true)
      expect(queued.result?.result.status).toBe('pending_sync')
      const sourceId = queued.result?.result.id
      const revision = queued.result?.result.revision
      expect(typeof sourceId).toBe('string')
      expect(typeof revision).toBe('string')
      expect(remote.retained).toHaveLength(0)
      await closeForRetry(first)

      remote.control.offline = false
      const second = new BridgeProcess()
      const status = await second.call({
        op: 'status',
        configPath: path,
        cwd: workspace,
        root: true,
        ...(sourceId === undefined ? {} : { targetId: sourceId }),
        ...(revision === undefined ? {} : { revision }),
      })
      expect(status.ok, JSON.stringify(status)).toBe(true)
      expect(status.result?.result.status).toBe('accepted')
      expect(remote.retained).toHaveLength(1)
      const posts = remote.requests.filter(
        (request) => request.method === 'POST' && request.pathname.endsWith('/memories'),
      )
      expect(posts).toHaveLength(1)

      const third = new BridgeProcess()
      const contention = await third.call({
        op: 'retain',
        configPath: path,
        cwd: workspace,
        root: true,
        text: 'Second owner must not send',
      })
      expect(contention.ok, JSON.stringify(contention)).toBe(true)
      expect(contention.result?.result.status).toBe('pending_verify')
      expect(remote.retained).toHaveLength(1)
      const postsAfter = remote.requests.filter(
        (request) => request.method === 'POST' && request.pathname.endsWith('/memories'),
      )
      expect(postsAfter).toHaveLength(1)
      await third.close()
      await second.close()
    },
    durableRestartTimeout,
  )

  it(
    'rechecks the trusted mapping after a restart and refuses to resume a revoked space',
    async () => {
      const remote = await hindsightFixture()
      cleanups.push(() => remote.close())
      const root = tempDir()
      const workspace = join(root, 'workspace')
      mkdirSync(workspace, { recursive: true, mode: 0o700 })
      const path = join(root, 'bridge.json')
      const base = {
        clientId: 'bridge-x',
        nodeId: 'node-x',
        writer: 'writer-x',
        stateDirectory: join(root, 'state'),
        hindsightUrl: remote.url,
        bank: 'test-bank',
        bankMode: 'shared' as const,
        namespace: 'atlas-synthetic-team',
        sourceKey: 'synthetic-source-domain-key-0001',
        workspace,
        project: 'atlas',
        delivery: 'durable' as const,
        timeoutMs: 1500,
      }
      writeClientConfig(path, base)
      remote.control.offline = true
      const first = new BridgeProcess()
      const queued = await first.call({
        op: 'retain',
        configPath: path,
        cwd: workspace,
        root: true,
        text: 'Revoked pending fact',
      })
      expect(queued.ok).toBe(true)
      const sourceId = queued.result?.result.id
      const revision = queued.result?.result.revision
      await first.close()

      writeClientConfig(path, { ...base, workspace: undefined, project: undefined })
      remote.control.offline = false
      const second = new BridgeProcess()
      const status = await second.call({
        op: 'status',
        configPath: path,
        cwd: workspace,
        root: true,
        ...(sourceId === undefined ? {} : { targetId: sourceId }),
        ...(revision === undefined ? {} : { revision }),
      })
      expect(status.ok).toBe(false)
      expect(status.error?.code).toBe('target_denied')
      expect(remote.retained).toHaveLength(0)
      await second.close()
    },
    durableRestartTimeout,
  )

  it(
    'pins the physical workspace across same-path replacement until reconfirmed',
    async () => {
      const remote = await hindsightFixture()
      cleanups.push(() => remote.close())
      const root = tempDir()
      const workspace = join(root, 'workspace')
      mkdirSync(workspace, { recursive: true, mode: 0o700 })
      const path = join(root, 'bridge.json')
      const base = {
        clientId: 'bridge-x',
        nodeId: 'node-x',
        writer: 'writer-x',
        stateDirectory: join(root, 'state'),
        hindsightUrl: remote.url,
        bank: 'test-bank',
        bankMode: 'shared' as const,
        namespace: 'atlas-synthetic-team',
        sourceKey: 'synthetic-source-domain-key-0001',
        workspace,
        project: 'atlas',
        delivery: 'durable' as const,
        timeoutMs: 1500,
      }
      writeClientConfig(path, base)
      remote.control.offline = true
      const first = new BridgeProcess()
      const queued = await first.call({
        op: 'retain',
        configPath: path,
        cwd: workspace,
        root: true,
        text: 'Workspace-bound pending fact',
      })
      expect(queued.ok, JSON.stringify(queued)).toBe(true)
      expect(queued.result?.result.status).toBe('pending_sync')
      const sourceId = queued.result?.result.id
      const revision = queued.result?.result.revision
      await closeForRetry(first)

      renameSync(workspace, `${workspace}-old`)
      mkdirSync(workspace, { recursive: true, mode: 0o700 })
      remote.control.offline = false
      const replaced = new BridgeProcess()
      const deniedStatus = await replaced.call({
        op: 'status',
        configPath: path,
        cwd: workspace,
        root: true,
        ...(sourceId === undefined ? {} : { targetId: sourceId }),
        ...(revision === undefined ? {} : { revision }),
      })
      expect(deniedStatus.ok).toBe(false)
      expect(deniedStatus.error?.code).toBe('target_denied')
      expect(deniedStatus.error?.message).toContain('Workspace directory changed')
      const deniedRecall = await replaced.call({
        op: 'recall',
        configPath: path,
        cwd: workspace,
        root: true,
      })
      expect(deniedRecall.ok).toBe(false)
      expect(deniedRecall.error?.code).toBe('target_denied')
      const deniedRetain = await replaced.call({
        op: 'retain',
        configPath: path,
        cwd: workspace,
        root: true,
        text: 'Replacement must not write before confirmation',
      })
      expect(deniedRetain.ok).toBe(false)
      expect(deniedRetain.error?.code).toBe('target_denied')
      expect(remote.retained).toHaveLength(0)
      await replaced.close()

      writeClientConfig(path, { ...base, confirmation: 'replacement-confirmed-1' })
      const reconfirmed = new BridgeProcess()
      const allowed = await reconfirmed.call({
        op: 'recall',
        configPath: path,
        cwd: workspace,
        root: true,
      })
      expect(allowed.ok, JSON.stringify(allowed)).toBe(true)
      const oldStatus = await reconfirmed.call({
        op: 'status',
        configPath: path,
        cwd: workspace,
        root: true,
        ...(sourceId === undefined ? {} : { targetId: sourceId }),
        ...(revision === undefined ? {} : { revision }),
      })
      expect(oldStatus.ok, JSON.stringify(oldStatus)).toBe(true)
      expect(oldStatus.result?.result.status).toBe('pending_sync')
      expect(remote.retained).toHaveLength(0)
      await reconfirmed.close()
    },
    durableRestartTimeout,
  )

  it('accepts and forwards a trusted migration catalog for historical facts', async () => {
    const remote = await hindsightFixture()
    cleanups.push(() => remote.close())
    const root = tempDir()
    const workspace = join(root, 'workspace')
    mkdirSync(workspace, { recursive: true, mode: 0o700 })
    const updatedAt = '2026-12-01T00:00:00.000Z'
    const namespace = 'atlas-synthetic-team'
    const sourceKey = 'synthetic-source-domain-key-0001'
    const bank = 'test-bank'
    const tag = 'legacy-omp-project-tag'
    const documentId = 'legacy-omp-document'
    const factId = 'legacy-omp-fact'
    remote.seedLegacyDocument(bank, {
      id: documentId,
      tag,
      facts: [{ id: factId, text: 'Migrated historical OMP fact', updatedAt }],
    })
    const catalogPath = join(root, 'migration-catalog.json')
    writeMigrationCatalog(catalogPath, {
      namespace,
      sourceKey,
      bank,
      bankMode: 'shared',
      tag,
      documentId,
      space: 'project:atlas',
      originNode: 'old-node',
      updatedAt,
      facts: [{ id: factId, text: 'Migrated historical OMP fact', updatedAt }],
    })
    const path = join(root, 'with-catalog.json')
    writeClientConfig(path, {
      clientId: 'bridge-x',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state-catalog'),
      hindsightUrl: remote.url,
      bank,
      bankMode: 'shared',
      namespace,
      sourceKey,
      workspace,
      project: 'atlas',
      migrationCatalog: catalogPath,
      timeoutMs: 3000,
    })
    const bridged = new BridgeProcess()
    const recalled = await bridged.call({
      op: 'recall',
      configPath: path,
      cwd: workspace,
      root: true,
      query: 'Migrated historical',
    })
    expect(recalled.ok, JSON.stringify(recalled)).toBe(true)
    const item = recalled.result?.result.items?.find((entry) => entry.id === factId)
    expect(item).toMatchObject({
      id: factId,
      text: 'Migrated historical OMP fact',
      revision: updatedAt,
    })
    await bridged.close()

    const withoutPath = join(root, 'without-catalog.json')
    writeClientConfig(withoutPath, {
      clientId: 'bridge-x',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state-no-catalog'),
      hindsightUrl: remote.url,
      bank,
      bankMode: 'shared',
      namespace,
      sourceKey,
      workspace,
      project: 'atlas',
      timeoutMs: 3000,
    })
    const untrusted = new BridgeProcess()
    const hidden = await untrusted.call({
      op: 'recall',
      configPath: withoutPath,
      cwd: workspace,
      root: true,
      query: 'Migrated historical',
    })
    expect(hidden.ok, JSON.stringify(hidden)).toBe(true)
    expect(hidden.result?.result.items).toEqual([])
    await untrusted.close()
  })

  it('distinguishes source deletion from unsupported single-record hard deletion', async () => {
    const remote = await hindsightFixture()
    cleanups.push(() => remote.close())
    const root = tempDir()
    const workspace = join(root, 'workspace')
    mkdirSync(workspace, { recursive: true, mode: 0o700 })
    const path = join(root, 'bridge.json')
    writeClientConfig(path, {
      clientId: 'bridge-x',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      bankMode: 'shared',
      namespace: 'atlas-synthetic-team',
      sourceKey: 'synthetic-source-domain-key-0001',
      workspace,
      project: 'atlas',
    })
    const bridge = new BridgeProcess()
    const denied = await bridge.call({
      op: 'retain',
      configPath: path,
      cwd: workspace,
      root: false,
      text: 'Read-only synthetic write',
    })
    expect(denied.ok).toBe(false)
    expect(denied.error?.code).toBe('target_denied')
    expect(denied.error?.message).toContain('Only the main agent')
    expect(remote.retained).toHaveLength(0)
    const retained = await bridge.call({
      op: 'retain',
      configPath: path,
      cwd: workspace,
      root: true,
      text: 'Deletable synthetic fact',
    })
    expect(retained.ok, JSON.stringify(retained)).toBe(true)
    const sourceId = retained.result?.result.id
    const sourceRevision = retained.result?.result.revision
    expect(typeof sourceId).toBe('string')
    expect(typeof sourceRevision).toBe('string')
    const recalled = await bridge.call({
      op: 'recall',
      configPath: path,
      cwd: workspace,
      root: true,
      query: 'Deletable',
    })
    expect(recalled.ok).toBe(true)
    const item = recalled.result?.result.items?.[0]
    expect(item?.text).toBe('Deletable synthetic fact')
    if (item === undefined) throw new Error('expected recalled item')
    const recordDelete = await bridge.call({
      op: 'memory_delete',
      configPath: path,
      cwd: workspace,
      root: true,
      targetId: item.id,
      revision: item.revision,
      target: 'record',
    })
    expect(recordDelete.ok, JSON.stringify(recordDelete)).toBe(true)
    expect(recordDelete.result?.result.status).toBe('partial')
    expect([...(remote.banks.get('test-bank')?.facts.values() ?? [])]).toHaveLength(1)
    const sourceDelete = await bridge.call({
      op: 'memory_delete',
      configPath: path,
      cwd: workspace,
      root: true,
      targetId: sourceId,
      revision: sourceRevision,
      target: 'source',
    })
    expect(sourceDelete.ok, JSON.stringify(sourceDelete)).toBe(true)
    expect(remote.deleted).toContain(sourceId)
    const after = await bridge.call({
      op: 'recall',
      configPath: path,
      cwd: workspace,
      root: true,
      query: 'Deletable',
    })
    expect(after.ok).toBe(true)
    expect(after.result?.result.items).toEqual([])
    await bridge.close()
  })
})
