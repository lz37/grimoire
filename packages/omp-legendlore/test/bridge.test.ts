import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { projectSpace } from 'legendlore'
import { afterEach, describe, expect, it } from 'vitest'

import { isBridgeResponse } from '#omp-legendlore/protocol'

import { hindsightFixture } from './hindsight-fixture.js'
import {
  initProject,
  repoRoot,
  SYNTHETIC_PROJECT,
  SYNTHETIC_REMOTE,
  writeClientConfig,
} from './omp-runtime.js'

import type { ChildProcessWithoutNullStreams } from 'node:child_process'

import type { BridgeErrorPayload, BridgeResponse, BridgeResult } from '#omp-legendlore/protocol'

import type { FixtureFact } from './hindsight-fixture.js'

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
    'resumes one unsent task from the exact non-Git path tag after restart without a second queue owner',
    async () => {
      const remote = await hindsightFixture()
      cleanups.push(() => remote.close())
      const root = tempDir()
      const workspace = join(root, 'workspace')
      mkdirSync(workspace)
      const project = projectSpace('node-x', workspace)
      const path = join(root, 'bridge.json')
      writeClientConfig(path, {
        clientId: 'bridge-x',
        nodeId: 'node-x',
        writer: 'writer-x',
        stateDirectory: join(root, 'state'),
        hindsightUrl: remote.url,
        bank: 'test-bank',
        namespace: 'atlas-synthetic-team',
        sourceKey: 'synthetic-source-domain-key-0001',
        node: true,
        extraSpaces: [project],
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
        spaces: ['project', 'global', 'node'],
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
      const receipt = {
        op: 'status',
        configPath: path,
        cwd: workspace,
        root: true,
        targetId: sourceId,
        revision,
      }
      const subset = await second.call({ ...receipt, spaces: ['project', 'node'] })
      expect(subset).toMatchObject({ ok: false, error: { code: 'gone' } })
      expect(remote.retained).toHaveLength(0)
      const status = await second.call({
        ...receipt,
        spaces: ['node:node-x', 'global', project],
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
    'rechecks all selected spaces after restart and refuses to resume if one was revoked',
    async () => {
      const remote = await hindsightFixture()
      cleanups.push(() => remote.close())
      const root = tempDir()
      const workspace = join(root, 'workspace')
      initProject(workspace, SYNTHETIC_REMOTE)
      const path = join(root, 'bridge.json')
      const base = {
        clientId: 'bridge-x',
        nodeId: 'node-x',
        writer: 'writer-x',
        stateDirectory: join(root, 'state'),
        hindsightUrl: remote.url,
        bank: 'test-bank',
        namespace: 'atlas-synthetic-team',
        sourceKey: 'synthetic-source-domain-key-0001',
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
        spaces: ['project', 'global'],
        text: 'Revoked pending fact',
      })
      expect(queued.ok).toBe(true)
      const sourceId = queued.result?.result.id
      const revision = queued.result?.result.revision
      await first.close()

      writeClientConfig(path, { ...base, project: false })
      remote.control.offline = false
      const second = new BridgeProcess()
      const status = await second.call({
        op: 'status',
        configPath: path,
        cwd: workspace,
        root: true,
        ...(sourceId === undefined ? {} : { targetId: sourceId }),
        ...(revision === undefined ? {} : { revision }),
        spaces: ['project', 'global'],
      })
      expect(status.ok).toBe(false)
      expect(status.error?.code).toBe('target_denied')
      expect(remote.retained).toHaveLength(0)
      await second.close()
    },
    durableRestartTimeout,
  )

  it.each(['checkout replacement', 'upstream change'] as const)(
    'never dispatches an old write after %s with identical selected spaces',
    async (change) => {
      const remote = await hindsightFixture()
      cleanups.push(() => remote.close())
      const root = tempDir()
      const workspace = join(root, 'workspace')
      initProject(workspace, SYNTHETIC_REMOTE)
      const spaces = [SYNTHETIC_PROJECT, 'project:/github.example/another-team/atlas']
      const path = join(root, 'bridge.json')
      const base = {
        clientId: 'bridge-x',
        nodeId: 'node-x',
        writer: 'writer-x',
        stateDirectory: join(root, 'state'),
        hindsightUrl: remote.url,
        bank: 'test-bank',
        namespace: 'atlas-synthetic-team',
        sourceKey: 'synthetic-source-domain-key-0001',
        extraSpaces: spaces,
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
        spaces,
        text: 'Workspace-bound pending fact',
      })
      expect(queued.ok, JSON.stringify(queued)).toBe(true)
      expect(queued.result?.result.status).toBe('pending_sync')
      const sourceId = queued.result?.result.id
      const revision = queued.result?.result.revision
      await closeForRetry(first)

      if (change === 'checkout replacement') {
        renameSync(workspace, `${workspace}-old`)
        initProject(workspace, SYNTHETIC_REMOTE)
      } else {
        // Both project tags stay authorized; only their link to this cwd changes.
        const gitConfig = join(workspace, '.git', 'config')
        const oldConfig = readFileSync(gitConfig, 'utf8')
        writeFileSync(
          gitConfig,
          oldConfig.replace(SYNTHETIC_REMOTE, 'https://github.example/another-team/atlas.git'),
        )
      }
      remote.control.offline = false
      const replacement = new BridgeProcess()
      const binding = {
        configPath: path,
        cwd: workspace,
        root: true,
        spaces,
      }
      const oldStatus = await replacement.call({
        ...binding,
        op: 'status',
        targetId: sourceId,
        revision,
      })
      expect(oldStatus.ok, JSON.stringify(oldStatus)).toBe(true)
      expect(oldStatus.result?.result.status).toBe('pending_sync')
      expect(remote.retained).toHaveLength(0)
      const fresh = await replacement.call({
        ...binding,
        op: 'retain',
        text: 'Replacement checkout new fact',
      })
      expect(fresh.result?.result.status, JSON.stringify(fresh)).toBe('accepted')
      const remoteFacts = remote.banks.get('test-bank')?.facts.values()
      expect(Array.from(remoteFacts ?? [], (fact) => fact.text)).toEqual([
        'Replacement checkout new fact',
      ])
      await replacement.close()
    },
    durableRestartTimeout,
  )

  it('recalls native facts by a semantic tag with or without descriptive tags, but cannot edit them', async () => {
    const bank = 'test-bank'
    const remote = await hindsightFixture(bank)
    cleanups.push(() => remote.close())
    const root = tempDir()
    const workspace = join(root, 'workspace')
    initProject(workspace, SYNTHETIC_REMOTE)
    const updatedAt = '2026-12-01T00:00:00.000Z'
    const namespace = 'atlas-synthetic-team'
    const tag = SYNTHETIC_PROJECT
    const fact: FixtureFact = {
      id: '0cf7cde2-8b54-4d40-9e22-6e51d24bc9a1',
      text: 'Ordinary external OMP fact',
      fact_type: 'world',
      document_id: 'omp-document',
      metadata: {},
      tags: [tag],
      state: 'valid',
      updated_at: updatedAt,
      mentioned_at: updatedAt,
    }
    const facts = remote.banks.get(bank)?.facts
    if (facts === undefined) throw new Error('Expected seeded Bank')
    facts.set(fact.id, fact)
    const wrongTagId = '0cf7cde2-8b54-4d40-9e22-6e51d24bc9a2'
    facts.set(wrongTagId, {
      ...fact,
      id: wrongTagId,
      document_id: 'wrong-tag-document',
      tags: ['unrelated-tag'],
    })
    const mixedTagsId = '0cf7cde2-8b54-4d40-9e22-6e51d24bc9a3'
    facts.set(mixedTagsId, {
      ...fact,
      id: mixedTagsId,
      document_id: 'mixed-tags-document',
      tags: [tag, 'unrelated-tag'],
    })

    const path = join(root, 'bridge.json')
    writeClientConfig(path, {
      clientId: 'bridge-x',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state'),
      hindsightUrl: remote.url,
      bank,
      namespace,
      sourceKey: 'short-key',
    })
    const bridge = new BridgeProcess()
    const request = { op: 'recall', configPath: path, cwd: workspace, root: true }
    const query = `${'ordinary OMP fact '.repeat(70)}full search term`
    const recalled = await bridge.call({ ...request, query, limit: 101 })
    expect(recalled.ok, JSON.stringify(recalled)).toBe(true)
    expect(recalled.result?.result.source).toBe('hindsight')
    const items = recalled.result?.result.items ?? []
    expect(items.map((item) => item.id).toSorted()).toEqual([fact.id, mixedTagsId].toSorted())
    expect(items.every((item) => item.text === fact.text && item.actions.length === 0)).toBe(true)
    const search = remote.requests.find(({ pathname }) => pathname.endsWith('/memories/recall'))
    expect(search?.body).toMatchObject({ query, tags: [tag], tags_match: 'any_strict' })
    expect(
      remote.requests.some(
        (req) => req.pathname.includes('/documents') || req.query.has('document_id'),
      ),
    ).toBe(false)
    const edit = await bridge.call({
      ...request,
      op: 'memory_edit',
      targetId: fact.id,
      revision: updatedAt,
      text: 'Not its writer',
    })
    expect(edit.ok).toBe(false)
    expect(facts.get(fact.id)?.text).toBe('Ordinary external OMP fact')
    expect(remote.requests.some(({ method }) => method === 'PATCH')).toBe(false)
  })

  it('keeps a plain cwd on Global unless that directory is explicitly selected as a project', async () => {
    const remote = await hindsightFixture()
    cleanups.push(() => remote.close())
    const root = tempDir()
    const cwd = join(root, 'plain')
    mkdirSync(cwd)
    const configPath = join(root, 'bridge.json')
    writeClientConfig(configPath, {
      clientId: 'bridge-x',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: 'atlas-synthetic-team',
      sourceKey: 'synthetic-source-domain-key-0001',
    })
    const bridge = new BridgeProcess()
    const request = { configPath, cwd, root: true }
    const global = await bridge.call({ ...request, op: 'retain', text: 'Plain cwd global memory' })
    expect(global.result?.space, JSON.stringify(global)).toBe('global')
    const local = await bridge.call({
      ...request,
      op: 'retain',
      spaces: ['project'],
      text: 'Explicit path project memory',
    })
    expect(local.result?.space, JSON.stringify(local)).toBe(projectSpace('node-x', cwd))
    const recalled = await bridge.call({ ...request, op: 'recall' })
    expect(recalled.result?.result.items?.map((item) => item.text)).toEqual([
      'Plain cwd global memory',
    ])
    const localRecall = await bridge.call({ ...request, op: 'recall', spaces: ['project'] })
    expect(localRecall.result?.result.items?.map((item) => item.text)).toEqual([
      'Explicit path project memory',
    ])
  })

  it('revalidates an automatic snapshot without searching and replaces it when it mismatches', async () => {
    const remote = await hindsightFixture()
    cleanups.push(() => remote.close())
    const root = tempDir()
    const workspace = join(root, 'workspace')
    initProject(workspace, SYNTHETIC_REMOTE)
    const path = join(root, 'bridge.json')
    writeClientConfig(path, {
      clientId: 'bridge-x',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: 'atlas-synthetic-team',
      sourceKey: 'synthetic-source-domain-key-0001',
    })
    const bridge = new BridgeProcess()
    const request = { configPath: path, cwd: workspace, root: true }
    const retained = await bridge.call({
      ...request,
      op: 'retain',
      text: 'Restorable automatic snapshot fact',
    })
    expect(retained.ok, JSON.stringify(retained)).toBe(true)
    const recalls = () =>
      remote.requests.filter(
        ({ method, pathname }) => method === 'POST' && pathname.endsWith('/memories/recall'),
      ).length
    const first = await bridge.call({
      ...request,
      op: 'recall',
      query: 'Restorable snapshot',
      automatic: true,
    })
    expect(first.ok, JSON.stringify(first)).toBe(true)
    expect(first.result?.result.items?.map(({ text }) => text)).toEqual([
      'Restorable automatic snapshot fact',
    ])
    const snapshotKey = first.result?.snapshotKey
    const binding = first.result?.binding
    expect(typeof snapshotKey).toBe('string')
    expect(typeof binding).toBe('string')
    expect(first.result?.reused).toBeUndefined()
    const afterFirst = recalls()
    expect(afterFirst).toBe(1)

    const snapshot = { snapshotKey, space: first.result?.space, binding }
    const reused = await bridge.call({
      ...request,
      op: 'recall',
      query: 'Restorable snapshot',
      automatic: true,
      restore: snapshot,
    })
    expect(reused.ok, JSON.stringify(reused)).toBe(true)
    expect(reused.result?.reused).toBe(true)
    expect(reused.result?.snapshotKey).toBe(snapshotKey)

    const providerCalls = remote.requests.length
    const valid = await bridge.call({ ...request, op: 'validate_snapshot', snapshot })
    expect(valid.result?.reused).toBe(true)
    const invalid = await bridge.call({
      ...request,
      op: 'validate_snapshot',
      snapshot: { ...snapshot, snapshotKey: 'another-snapshot' },
    })
    expect(invalid.result?.reused).toBe(false)
    expect(invalid.result?.result.items).toEqual([])
    const denied = await bridge.call({ ...request, root: false, op: 'validate_snapshot', snapshot })
    expect(denied.error?.code).toBe('target_denied')
    expect(remote.requests).toHaveLength(providerCalls)
    expect(recalls()).toBe(afterFirst)

    const changed = await bridge.call({
      ...request,
      op: 'recall',
      query: 'Restorable snapshot',
      automatic: true,
      restore: { snapshotKey: 'another-snapshot', space: first.result?.space, binding },
    })
    expect(changed.ok, JSON.stringify(changed)).toBe(true)
    expect(changed.result?.reused).toBeUndefined()
    expect(changed.result?.result.items?.map(({ text }) => text)).toEqual([
      'Restorable automatic snapshot fact',
    ])
    await bridge.close()
  })

  it('keeps ordinary automatic recall when enhancement exceeds its earlier deadline', async () => {
    const remote = await hindsightFixture()
    cleanups.push(() => remote.close())
    const root = tempDir()
    const workspace = join(root, 'workspace')
    initProject(workspace, SYNTHETIC_REMOTE)
    remote.control.before = ({ pathname }, response) => {
      if (!pathname.endsWith('/mental-models')) return false
      response.writeHead(200, { 'content-type': 'application/json' }).write('{')
      return true
    }
    const configPath = join(root, 'bridge.json')
    writeClientConfig(configPath, {
      clientId: 'bridge-x',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: 'atlas-synthetic-team',
      sourceKey: 'synthetic-source-domain-key-0001',
      recallCacheMs: 0,
      recall: { enhance: 'mental_models', timeoutMs: 900 },
    })
    const bridge = new BridgeProcess()
    const seeded = await bridge.call({
      op: 'retain',
      configPath,
      cwd: workspace,
      root: true,
      text: 'Deadline synthetic fact',
    })
    expect(seeded.ok, JSON.stringify(seeded)).toBe(true)
    const automatic = await bridge.call({
      op: 'recall',
      configPath,
      cwd: workspace,
      root: true,
      automatic: true,
      query: 'Deadline automatic query',
    })
    expect(automatic.ok, JSON.stringify(automatic)).toBe(true)
    expect(automatic.result?.result.items?.map(({ text }) => text)).toEqual([
      'Deadline synthetic fact',
    ])
    expect(automatic.result?.result.context).toBeUndefined()
    await bridge.close()
  })

  it('applies configured automatic enhancement only to automatic recall with a query', async () => {
    const remote = await hindsightFixture()
    cleanups.push(() => remote.close())
    const root = tempDir()
    const workspace = join(root, 'workspace')
    initProject(workspace, SYNTHETIC_REMOTE)
    const configPath = join(root, 'bridge.json')
    writeClientConfig(configPath, {
      clientId: 'bridge-x',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: 'atlas-synthetic-team',
      sourceKey: 'synthetic-source-domain-key-0001',
      recall: { enhance: 'mental_models' },
    })
    const bridge = new BridgeProcess()
    const seeded = await bridge.call({
      op: 'retain',
      configPath,
      cwd: workspace,
      root: true,
      text: 'Enhanced synthetic fact',
    })
    expect(seeded.ok, JSON.stringify(seeded)).toBe(true)
    const automatic = await bridge.call({
      op: 'recall',
      configPath,
      cwd: workspace,
      root: true,
      automatic: true,
      query: 'Enhanced automatic query',
    })
    expect(automatic.ok, JSON.stringify(automatic)).toBe(true)
    expect(automatic.result?.result.items?.map(({ text }) => text)).toEqual([
      'Enhanced synthetic fact',
    ])
    const models = () =>
      remote.requests.filter(({ pathname }) => pathname.endsWith('/mental-models')).length
    expect(models()).toBeGreaterThan(0)
    const afterAutomatic = models()
    const manual = await bridge.call({
      op: 'recall',
      configPath,
      cwd: workspace,
      root: true,
      query: 'Enhanced manual query',
      limit: 5,
    })
    expect(manual.ok, JSON.stringify(manual)).toBe(true)
    expect(manual.result?.result.items?.map(({ text }) => text)).toEqual([
      'Enhanced synthetic fact',
    ])
    expect(models()).toBe(afterAutomatic)
    await bridge.close()
  })

  it('uses the default recall cache but bypasses it when recallCacheMs is zero', async () => {
    const remote = await hindsightFixture()
    cleanups.push(() => remote.close())
    const root = tempDir()
    const workspace = join(root, 'workspace')
    initProject(workspace, SYNTHETIC_REMOTE)
    const configPath = join(root, 'bridge.json')
    const base = {
      clientId: 'bridge-x',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: 'atlas-synthetic-team',
      sourceKey: 'synthetic-source-domain-key-0001',
    }
    writeClientConfig(configPath, base)
    const first = new BridgeProcess()
    const seeded = await first.call({
      op: 'retain',
      configPath,
      cwd: workspace,
      root: true,
      text: 'Cached synthetic fact',
    })
    expect(seeded.ok, JSON.stringify(seeded)).toBe(true)
    const request = {
      op: 'recall',
      configPath,
      cwd: workspace,
      root: true,
      query: 'cached synthetic',
      limit: 5,
    }
    const recalled = await first.call(request)
    expect(recalled.ok, JSON.stringify(recalled)).toBe(true)
    const recalls = () =>
      remote.requests.filter(
        ({ method, pathname }) => method === 'POST' && pathname.endsWith('/memories/recall'),
      ).length
    const afterFirst = recalls()
    expect(afterFirst).toBe(1)
    const cached = await first.call(request)
    expect(cached.ok, JSON.stringify(cached)).toBe(true)
    expect(recalls()).toBe(afterFirst)
    await first.close()

    writeClientConfig(configPath, { ...base, recallCacheMs: 0 })
    const second = new BridgeProcess()
    const one = await second.call(request)
    expect(one.ok, JSON.stringify(one)).toBe(true)
    const afterOne = recalls()
    expect(afterOne).toBe(afterFirst + 1)
    const two = await second.call(request)
    expect(two.ok, JSON.stringify(two)).toBe(true)
    expect(recalls()).toBe(afterOne + 1)
    await second.close()
  })

  it('correlates malformed request errors without affecting another pending request', async () => {
    const bridge = new BridgeProcess()
    const request = {
      op: 'recall',
      configPath: join(tempDir(), 'absent.json'),
      cwd: '/',
      root: true,
    }
    const replies = await Promise.all([
      bridge.call({ ...request, query: 'invalid\0query' }),
      bridge.call({ ...request, spaces: [] }),
      bridge.call({ ...request, space: 'global' }),
      bridge.call({ ...request, spaces: ['global'], match: 'exact' }),
      bridge.call(request),
    ])
    expect(replies.slice(0, 4)).toMatchObject(
      Array.from({ length: 4 }, () => ({
        ok: false,
        error: { code: 'invalid_arguments' },
      })),
    )
    expect(replies[4]).toMatchObject({ ok: false, error: { code: 'scope_invalid' } })
  })

  it('requires the full original space set for source deletion and keeps record deletion distinct', async () => {
    const remote = await hindsightFixture()
    cleanups.push(() => remote.close())
    const root = tempDir()
    const workspace = join(root, 'workspace')
    initProject(workspace, SYNTHETIC_REMOTE)
    const path = join(root, 'bridge.json')
    writeClientConfig(path, {
      clientId: 'bridge-x',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: 'atlas-synthetic-team',
      sourceKey: 'synthetic-source-domain-key-0001',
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
      spaces: ['project', 'global'],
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
    const hit = recalled.result?.result.items?.[0]
    expect(hit?.text).toBe('Deletable synthetic fact')
    expect(hit?.revision).toBeUndefined()
    expect(hit?.actions).toEqual([])
    const subset = await bridge.call({
      op: 'memory_delete',
      configPath: path,
      cwd: workspace,
      root: true,
      spaces: ['project'],
      targetId: sourceId,
      revision: sourceRevision,
      target: 'source',
    })
    expect(subset.ok).toBe(false)
    expect(remote.deleted).toEqual([])
    const owned = await bridge.call({
      op: 'recall',
      configPath: path,
      cwd: workspace,
      root: true,
      spaces: ['project', 'global'],
      query: 'Deletable',
    })
    const item = owned.result?.result.items?.[0]
    expect(item?.id).toBe(hit?.id)
    if (!item?.revision) throw new Error('expected a full-space management reference')
    const recordDelete = await bridge.call({
      op: 'memory_delete',
      configPath: path,
      cwd: workspace,
      root: true,
      spaces: ['project', 'global'],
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
      spaces: ['global', 'project'],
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
      spaces: ['global', 'project'],
      query: 'Deletable',
    })
    expect(after.ok).toBe(true)
    expect(after.result?.result.items).toEqual([])
    await bridge.close()
  })
})
