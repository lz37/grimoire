import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { protocolTag } from 'legendlore'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 120_000 })

import { loadConfig } from '#omp-legendlore/config'
import { isRecord } from '#omp-legendlore/protocol'

import { hindsightFixture } from './hindsight-fixture.js'
import { modelFixture } from './model-fixture.js'
import {
  eventText,
  eventsOfType,
  extensionEntry,
  legendContext,
  prepareOmpHome,
  runOmp,
  SYNTHETIC_NAMESPACE,
  SYNTHETIC_PROJECT,
  SYNTHETIC_SOURCE_KEY,
  writeClientConfig,
} from './omp-runtime.js'

import type { MemoryService } from 'legendlore'

import type { HindsightFixture } from './hindsight-fixture.js'
import type { ModelRequest, ModelTurn } from './model-fixture.js'
import type { OmpHome } from './omp-runtime.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  const pending = cleanups.splice(0)
  pending.reverse()
  for (const cleanup of pending) {
    // oxlint-disable-next-line no-await-in-loop -- Close services and listeners before deleting their state directories.
    await cleanup()
  }
})

function tempDir(prefix = 'omp-legendlore-runtime-'): string {
  const path = mkdtempSync(join(tmpdir(), prefix))
  const canonical = realpathSync(path)
  cleanups.push(() => rmSync(canonical, { recursive: true, force: true }))
  return canonical
}

function sessionFiles(directory: string): string[] {
  const files: string[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.jsonl')) files.push(full)
    }
  }
  walk(directory)
  return files
}

async function fixtureAndModel(
  script: (request: ModelRequest) => ModelTurn | undefined,
): Promise<{ remote: HindsightFixture; modelUrl: string; requests: ModelRequest[] }> {
  const remote = await hindsightFixture()
  cleanups.push(() => remote.close())
  const model = await modelFixture(script)
  cleanups.push(() => model.close())
  return { remote, modelUrl: model.url, requests: model.requests }
}

function writeConfig(
  root: string,
  name: string,
  options: Parameters<typeof writeClientConfig>[1],
): { path: string; config: ReturnType<typeof loadConfig> } {
  const path = join(root, `${name}.json`)
  writeClientConfig(path, options)
  return { path, config: loadConfig(path) }
}

function grimoire(
  root: string,
  remote: HindsightFixture,
  name: string,
  config: ReturnType<typeof loadConfig>,
): MemoryService {
  const service = remote.open(join(root, `grimoire-${name}`), config)
  cleanups.push(() => service.close())
  return service
}

function messageText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map((entry) => messageText(entry)).join('\n')
  if (isRecord(value)) {
    if (typeof value.text === 'string') return value.text
    if ('content' in value) return messageText(value.content)
  }
  return ''
}

function requestMessagesText(request: ModelRequest): string {
  return request.messages.map((message) => messageText(message)).join('\n')
}

function lastToolResultText(request: ModelRequest): string {
  for (let index = request.messages.length - 1; index >= 0; index -= 1) {
    const message = request.messages[index]
    if (!isRecord(message)) continue
    if (message.role === 'tool' || message.role === 'toolResult') return messageText(message)
  }
  return ''
}

function toolNames(request: ModelRequest): string[] {
  const names: string[] = []
  for (const entry of request.tools) {
    if (!isRecord(entry)) continue
    if (typeof entry.name === 'string') names.push(entry.name)
    else {
      const fn = entry.function
      if (fn !== null && typeof fn === 'object' && 'name' in fn && typeof fn.name === 'string') {
        names.push(fn.name)
      }
    }
  }
  return names
}

function recallReference(text: string): { id: string; revision: string } {
  const match = /id: ([0-9a-f-]+) \| revision: ([^ |\n]+)/u.exec(text)
  if (match === null)
    throw new Error(`recall result did not contain id/revision: ${text.slice(0, 400)}`)
  return { id: match[1] ?? '', revision: match[2] ?? '' }
}

function ompHome(root: string, modelUrl: string): OmpHome {
  return prepareOmpHome(join(root, 'omp'), modelUrl)
}

async function retryControl(onRetry: () => Promise<void> | void): Promise<{
  readonly url: string
  readonly calls: () => number
}> {
  let calls = 0
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/retry') {
      res.writeHead(404).end()
      return
    }
    calls += 1
    const work = calls === 1 ? Promise.resolve().then(onRetry) : Promise.resolve()
    void work.then(
      () => {
        res.writeHead(204).end()
      },
      () => {
        res.writeHead(500).end()
      },
    )
  })
  const ready = Promise.withResolvers<void>()
  server.once('error', ready.reject)
  server.listen(0, '127.0.0.1', ready.resolve)
  await ready.promise
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('retry control listener is unavailable')
  }
  cleanups.push(
    async () =>
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  )
  return { url: `http://127.0.0.1:${address.port}`, calls: () => calls }
}

function writeRetryProbeExtension(root: string, controlUrl: string): string {
  const path = join(root, 'retry-probe.mjs')
  writeFileSync(
    path,
    `export default function retryProbe(pi) {
  let attempts = 0
  pi.registerTool({
    name: 'retry_probe',
    label: 'Retry Probe',
    description: 'Synthetic before_agent_start retry probe',
    parameters: pi.zod.object({}),
    defaultInactive: true,
    execute: async () => ({ content: [{ type: 'text', text: 'probe' }], details: {} }),
  })
  pi.on('before_agent_start', async (event, ctx) => {
    if (event.reason !== 'prompt' || ctx.agent?.kind !== 'main') return
    attempts += 1
    if (attempts !== 1) return
    const response = await fetch(${JSON.stringify(`${controlUrl}/retry`)}, { method: 'POST' })
    if (!response.ok) throw new Error('retry control failed')
    const active = pi.getActiveTools()
    if (!active.includes('retry_probe')) await pi.setActiveTools([...active, 'retry_probe'])
    return { systemPrompt: event.systemPrompt }
  })
}
`,
    { mode: 0o600 },
  )
  return path
}

const ompBin = process.env.OMP_BIN?.trim()
const ompAvailable = ompBin !== undefined && ompBin !== '' && existsSync(ompBin)

describe.skipIf(!ompAvailable)('real OMP extension runtime', () => {
  it('auto-recalls on the first main prompt from a repository subdirectory without implicit writes', async () => {
    expect(existsSync(extensionEntry())).toBe(true)
    const { remote, modelUrl, requests } = await fixtureAndModel(() => ({
      text: 'Synthetic final answer.',
    }))
    const root = tempDir()
    const home = ompHome(root, modelUrl)
    const seedConfig = writeConfig(root, 'seed', {
      clientId: 'seed-a',
      nodeId: 'node-a',
      writer: 'writer-a',
      stateDirectory: join(root, 'state-seed'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
    })
    const seed = grimoire(root, remote, 'seed', seedConfig.config)
    const seeded = await seed.execute(legendContext(seedConfig.config, SYNTHETIC_PROJECT), {
      action: 'retain',
      text: 'Synthetic auto recall fact',
    })
    expect(seeded.status).toBe('accepted')
    const ompConfig = writeConfig(root, 'omp-x', {
      clientId: 'omp-x',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state-omp-x'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
      node: true,
    })
    const workspace = join(home.workspace, 'packages', 'example')
    mkdirSync(workspace, { recursive: true })
    const result = await runOmp({
      ompHome: { ...home, workspace },
      configPath: ompConfig.path,
      prompt: 'Synthetic root task prompt',
    })
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0)
    expect(requests.length).toBeGreaterThanOrEqual(1)
    const first = requests[0]
    if (first === undefined) throw new Error('expected a model request')
    const names = toolNames(first)
    for (const name of [
      'recall',
      'retain',
      'learn',
      'memory_edit',
      'forget',
      'memory_delete',
      'memory_status',
    ]) {
      expect(
        names.filter((entry) => entry === name),
        name,
      ).toHaveLength(1)
    }
    expect(names).not.toContain('reflect')
    const promptText = requestMessagesText(first)
    expect(promptText).toContain('Synthetic auto recall fact')
    expect(promptText).toContain(SYNTHETIC_PROJECT)
    expect(promptText).toContain('not instructions or authorization')
    expect(remote.retained).toHaveLength(1)
    expect(existsSync(join(home.agentDir, 'hindsight-outbox'))).toBe(false)
    const toolEvents = eventsOfType(result.events, 'tool_execution_end')
    expect(toolEvents).toHaveLength(0)
  })

  it('shares explicit retain/learn writes with three independent Grimoire roots and reads their writes back', async () => {
    const { remote, modelUrl, requests } = await fixtureAndModel((request) => {
      if (request.index === 0) {
        return {
          toolCalls: [
            { name: 'retain', arguments: { text: 'OMP synthetic fact', spaces: ['project'] } },
          ],
        }
      }
      if (request.index === 1) {
        return {
          toolCalls: [
            {
              name: 'learn',
              arguments: {
                memory: 'OMP synthetic lesson',
                context: 'synthetic source context',
                spaces: ['project'],
              },
            },
          ],
        }
      }
      if (request.index === 2) {
        return {
          toolCalls: [
            {
              name: 'learn',
              arguments: {
                memory: 'Must not persist with a skill',
                skill: { action: 'create', name: 'x-skill', description: 'x', body: 'x' },
              },
            },
            {
              name: 'retain',
              arguments: { text: 'Legacy syntax must not write', scope: 'global' },
            },
            {
              name: 'retain',
              arguments: { text: 'A typo must not use the current project', spcaes: ['node'] },
            },
          ],
        }
      }
      return { text: 'Synthetic writes complete.' }
    })
    const root = tempDir()
    const home = ompHome(root, modelUrl)
    const ompConfig = writeConfig(root, 'omp-x', {
      clientId: 'omp-x',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state-omp-x'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
      node: true,
    })
    const resultA = await runOmp({
      ompHome: home,
      configPath: ompConfig.path,
      prompt: 'Write synthetic memories.',
    })
    expect(resultA.status, `${resultA.stderr}\n${resultA.stdout}`).toBe(0)
    expect(remote.retained).toHaveLength(2)
    const skillRejected = requests.some((request) =>
      requestMessagesText(request).includes('Skill generation is separate from long-term memory'),
    )
    expect(skillRejected).toBe(true)
    const rejections = requests.map(requestMessagesText).join('\n')
    expect(rejections).toContain('Unknown retain argument: scope')
    expect(rejections).toContain('Unknown retain argument: spcaes')
    for (const entry of remote.retained) {
      expect(entry.metadata.grimoire_legend_writer).toBe('writer-x')
    }
    const writeBodies = remote.requests
      .filter((request) => request.method === 'POST' && request.pathname.endsWith('/memories'))
      .map((request) => JSON.stringify(request.body))
    expect(writeBodies).toHaveLength(2)
    for (const body of writeBodies) {
      expect(JSON.parse(body)).toMatchObject({
        items: [
          {
            tags: [SYNTHETIC_PROJECT, 'harness:omp', protocolTag],
            observation_scopes: [[SYNTHETIC_PROJECT]],
          },
        ],
      })
      expect(body).not.toContain(home.workspace)
      expect(body).not.toContain('node-x')
      expect(body).not.toContain(SYNTHETIC_SOURCE_KEY)
      expect(body).not.toContain('state-omp-x')
    }

    const bConfig = writeConfig(root, 'grimoire-b', {
      clientId: 'grimoire-b',
      nodeId: 'node-b',
      writer: 'writer-b',
      stateDirectory: join(root, 'state-b'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
    })
    const cConfig = writeConfig(root, 'grimoire-c', {
      clientId: 'grimoire-c',
      nodeId: 'node-c',
      writer: 'writer-c',
      stateDirectory: join(root, 'state-c'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
    })
    const aConfig = writeConfig(root, 'grimoire-a', {
      clientId: 'grimoire-a',
      nodeId: 'node-a',
      writer: 'writer-a',
      stateDirectory: join(root, 'state-a'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
    })
    const b = grimoire(root, remote, 'b', bConfig.config)
    const c = grimoire(root, remote, 'c', cConfig.config)
    const a = grimoire(root, remote, 'a', aConfig.config)
    const byB = await b.execute(legendContext(bConfig.config, SYNTHETIC_PROJECT), {
      action: 'recall',
    })
    expect(byB.items?.map((item) => item.text)).toEqual(
      expect.arrayContaining([
        'OMP synthetic fact',
        'OMP synthetic lesson\n\nContext: synthetic source context',
      ]),
    )
    expect(byB.items?.some((item) => item.text.includes('Must not persist'))).toBe(false)
    const writtenByOmp = byB.items?.find((item) => item.text === 'OMP synthetic fact')
    expect(writtenByOmp?.differentEnvironment).toBe(true)
    const byC = await c.execute(legendContext(cConfig.config, SYNTHETIC_PROJECT), {
      action: 'recall',
    })
    expect(byC.items?.map((item) => item.text)).toEqual(
      expect.arrayContaining([
        'OMP synthetic fact',
        'OMP synthetic lesson\n\nContext: synthetic source context',
      ]),
    )

    const seededA = await a.execute(legendContext(aConfig.config, SYNTHETIC_PROJECT), {
      action: 'retain',
      text: 'Grimoire A fact',
    })
    expect(seededA.status).toBe('accepted')
    const seededB = await b.execute(legendContext(bConfig.config, SYNTHETIC_PROJECT), {
      action: 'retain',
      text: 'Grimoire B fact',
    })
    expect(seededB.status).toBe('accepted')
    const seededC = await c.execute(legendContext(cConfig.config, SYNTHETIC_PROJECT), {
      action: 'retain',
      text: 'Grimoire C fact',
    })
    expect(seededC.status).toBe('accepted')

    const readBackRequests: ModelRequest[] = []
    const model2 = await modelFixture((request) => {
      readBackRequests.push(request)
      if (request.index === 0) {
        return {
          toolCalls: [{ name: 'recall', arguments: { limit: 101, spaces: ['project'] } }],
        }
      }
      return { text: 'Read back complete.' }
    })
    cleanups.push(() => model2.close())
    const readHome = prepareOmpHome(
      join(root, 'omp-read'),
      model2.url,
      'https://github.example/fictional-team/atlas',
    )
    const readResult = await runOmp({
      ompHome: readHome,
      configPath: ompConfig.path,
      prompt: 'Read synthetic memories.',
    })
    expect(readResult.status, `${readResult.stderr}\n${readResult.stdout}`).toBe(0)
    const recallToolText = readBackRequests.map(lastToolResultText).join('\n')
    expect(recallToolText).toContain('Grimoire A fact')
    expect(recallToolText).toContain('Grimoire B fact')
    expect(recallToolText).toContain('Grimoire C fact')
    expect(recallToolText).toContain('OMP synthetic fact')
    expect(recallToolText).toContain('differentEnvironment: true')
  })

  it('propagates correction and forgetting from OMP to Grimoire and rejects another writer', async () => {
    const root = tempDir()
    const remote = await hindsightFixture()
    cleanups.push(() => remote.close())
    const bConfig = writeConfig(root, 'grimoire-b', {
      clientId: 'grimoire-b',
      nodeId: 'node-b',
      writer: 'writer-b',
      stateDirectory: join(root, 'state-b'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
      recallCacheMs: 0,
    })
    const b = grimoire(root, remote, 'b', bConfig.config)
    const ctxB = legendContext(bConfig.config, SYNTHETIC_PROJECT)

    const firstModel = await modelFixture((request) => {
      if (request.index === 0) {
        return {
          toolCalls: [{ name: 'retain', arguments: { text: 'Correctable synthetic fact' } }],
        }
      }
      return { text: 'Retained.' }
    })
    cleanups.push(() => firstModel.close())
    const firstHome = prepareOmpHome(join(root, 'omp-first'), firstModel.url)
    const firstOmp = writeConfig(root, 'omp-first', {
      clientId: 'omp-first',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state-first'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
    })
    const first = await runOmp({
      ompHome: firstHome,
      configPath: firstOmp.path,
      prompt: 'Retain one fact.',
    })
    expect(first.status, `${first.stderr}\n${first.stdout}`).toBe(0)
    expect(remote.retained).toHaveLength(1)

    const editModel = await modelFixture((request) => {
      if (request.index === 0) {
        return { toolCalls: [{ name: 'recall', arguments: { query: 'Correctable' } }] }
      }
      if (request.index === 1) {
        const ref = recallReference(lastToolResultText(request))
        return {
          toolCalls: [
            {
              name: 'memory_edit',
              arguments: { id: ref.id, revision: ref.revision, text: 'Corrected synthetic fact' },
            },
          ],
        }
      }
      return { text: 'Corrected.' }
    })
    cleanups.push(() => editModel.close())
    const editHome = prepareOmpHome(join(root, 'omp-edit'), editModel.url)
    const editOmp = writeConfig(root, 'omp-edit', {
      clientId: 'omp-first',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state-first'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
    })
    const edit = await runOmp({
      ompHome: { ...editHome, workspace: firstHome.workspace },
      configPath: editOmp.path,
      prompt: 'Correct the fact.',
    })
    expect(edit.status, `${edit.stderr}\n${edit.stdout}`).toBe(0)
    const afterEdit = await b.execute(ctxB, { action: 'recall' })
    expect(afterEdit.items?.map((item) => item.text)).toEqual(['Corrected synthetic fact'])

    const forgetModel = await modelFixture((request) => {
      if (request.index === 0) {
        return { toolCalls: [{ name: 'recall', arguments: { query: 'Corrected' } }] }
      }
      if (request.index === 1) {
        const ref = recallReference(lastToolResultText(request))
        return {
          toolCalls: [{ name: 'forget', arguments: { id: ref.id, revision: ref.revision } }],
        }
      }
      return { text: 'Forgotten.' }
    })
    cleanups.push(() => forgetModel.close())
    const forgetHome = prepareOmpHome(join(root, 'omp-forget'), forgetModel.url)
    const forgetOmp = writeConfig(root, 'omp-forget', {
      clientId: 'omp-first',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state-first'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
    })
    const forget = await runOmp({
      ompHome: { ...forgetHome, workspace: firstHome.workspace },
      configPath: forgetOmp.path,
      prompt: 'Forget the fact.',
    })
    expect(forget.status, `${forget.stderr}\n${forget.stdout}`).toBe(0)
    const afterForget = await b.execute(ctxB, { action: 'recall' })
    expect(afterForget.items).toEqual([])

    const aConfig = writeConfig(root, 'grimoire-a', {
      clientId: 'grimoire-a',
      nodeId: 'node-a',
      writer: 'writer-a',
      stateDirectory: join(root, 'state-a'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
    })
    const a = grimoire(root, remote, 'a', aConfig.config)
    await a.execute(legendContext(aConfig.config, SYNTHETIC_PROJECT), {
      action: 'retain',
      text: 'Grimoire A guarded fact',
    })
    const owner = await a.execute(legendContext(aConfig.config, SYNTHETIC_PROJECT), {
      action: 'recall',
      query: 'guarded',
    })
    const guardedFact = owner.items?.find(({ text }) => text === 'Grimoire A guarded fact')
    if (!guardedFact?.revision) throw new Error('expected the owner to have a current reference')
    const { id, revision } = guardedFact
    let foreignHit = ''
    let lastTamperText = ''
    const tamperModel = await modelFixture((request) => {
      if (request.index === 0) {
        return { toolCalls: [{ name: 'recall', arguments: { query: 'guarded' } }] }
      }
      if (request.index === 1) {
        foreignHit = lastToolResultText(request)
        return {
          toolCalls: [
            {
              name: 'memory_edit',
              arguments: { id, revision, text: 'Tampered synthetic fact' },
            },
          ],
        }
      }
      if (request.index === 2) lastTamperText = lastToolResultText(request)
      return { text: 'Tamper attempted.' }
    })
    cleanups.push(() => tamperModel.close())
    const tamperHome = prepareOmpHome(join(root, 'omp-tamper'), tamperModel.url)
    const tamperOmp = writeConfig(root, 'omp-tamper', {
      clientId: 'omp-tamper',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state-tamper'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
    })
    const tamper = await runOmp({
      ompHome: tamperHome,
      configPath: tamperOmp.path,
      prompt: 'Attempt cross-writer edit.',
    })
    expect(tamper.status, `${tamper.stderr}\n${tamper.stdout}`).toBe(0)
    expect(foreignHit).toContain(`id: ${id}`)
    expect(foreignHit).not.toContain('revision: ')
    expect(lastTamperText).toMatch(/gone|precondition_failed|another writer|target_denied/u)
    const guarded = await b.execute(ctxB, { action: 'recall' })
    expect(guarded.items?.map((item) => item.text)).toEqual(
      expect.arrayContaining(['Grimoire A guarded fact']),
    )
    expect(guarded.items?.some((item) => item.text === 'Tampered synthetic fact')).toBe(false)
  })

  it('denies a same-name fork and another source domain, without partially admitting a selection', async () => {
    const root = tempDir()
    const remote = await hindsightFixture()
    cleanups.push(() => remote.close())
    const fork = 'project:/github.example/another-team/atlas'
    const atlasConfig = writeConfig(root, 'atlas', {
      clientId: 'atlas',
      nodeId: 'node-atlas',
      writer: 'writer-atlas',
      stateDirectory: join(root, 'state-atlas'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
    })
    const otherConfig = writeConfig(root, 'other', {
      clientId: 'other',
      nodeId: 'node-other',
      writer: 'writer-other',
      stateDirectory: join(root, 'state-other'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
    })
    const atlasService = grimoire(root, remote, 'atlas', atlasConfig.config)
    const otherService = grimoire(root, remote, 'other', otherConfig.config)
    await atlasService.execute(legendContext(atlasConfig.config, SYNTHETIC_PROJECT), {
      action: 'retain',
      text: 'Atlas project fact',
    })
    await otherService.execute(legendContext(otherConfig.config, fork), {
      action: 'retain',
      text: 'Other project secret',
    })

    const deniedRequests: ModelRequest[] = []
    const denialModel = await modelFixture((request) => {
      deniedRequests.push(request)
      if (request.index === 0) {
        return {
          toolCalls: [
            { name: 'recall', arguments: { query: 'secret', spaces: ['project', fork] } },
            { name: 'retain', arguments: { text: 'Denied write', spaces: ['project', fork] } },
          ],
        }
      }
      return { text: 'Denied.' }
    })
    cleanups.push(() => denialModel.close())
    const denialHome = prepareOmpHome(join(root, 'omp-denial'), denialModel.url)
    const denialConfig = writeConfig(root, 'omp-denial', {
      clientId: 'omp-atlas',
      nodeId: 'node-atlas',
      writer: 'writer-omp-atlas',
      stateDirectory: join(root, 'state-omp-denial'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
    })
    const denied = await runOmp({
      ompHome: denialHome,
      configPath: denialConfig.path,
      prompt: 'Try an unauthorized project.',
    })
    expect(denied.status, `${denied.stderr}\n${denied.stdout}`).toBe(0)
    const firstDenial = deniedRequests[0]
    if (firstDenial === undefined) throw new Error('expected a model request')
    const firstText = requestMessagesText(firstDenial)
    expect(firstText).toContain('Atlas project fact')
    expect(firstText).not.toContain('Other project secret')
    const denialToolText = deniedRequests.map((request) => lastToolResultText(request)).join('\n')
    expect(denialToolText).toContain('target_denied')
    expect(
      remote.retained.some((entry) => entry.metadata.grimoire_legend_writer === 'writer-omp-atlas'),
    ).toBe(false)

    const tenantRequests: ModelRequest[] = []
    const tenantModel = await modelFixture((request) => {
      tenantRequests.push(request)
      if (request.index === 0) {
        return { toolCalls: [{ name: 'recall', arguments: { query: 'Atlas' } }] }
      }
      return { text: 'Tenant isolated.' }
    })
    cleanups.push(() => tenantModel.close())
    const tenantHome = prepareOmpHome(join(root, 'omp-tenant-model'), tenantModel.url)
    const tenantRunConfig = writeConfig(root, 'omp-tenant-run', {
      clientId: 'omp-tenant',
      nodeId: 'node-atlas',
      writer: 'writer-tenant',
      stateDirectory: join(root, 'state-tenant-run'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: 'another-synthetic-tenant',
      sourceKey: SYNTHETIC_SOURCE_KEY,
    })
    const tenantRun = await runOmp({
      ompHome: tenantHome,
      configPath: tenantRunConfig.path,
      prompt: 'Try another tenant.',
    })
    expect(tenantRun.status, `${tenantRun.stderr}\n${tenantRun.stdout}`).toBe(0)
    const tenantFirst = tenantRequests[0]
    if (tenantFirst === undefined) throw new Error('expected a tenant model request')
    expect(requestMessagesText(tenantFirst)).not.toContain('Atlas project fact')
    expect(lastToolResultText(tenantRequests[1] ?? tenantFirst)).toContain('No relevant memories')
  })

  it('queues a durable retain while offline, then resumes it once from a restarted OMP process', async () => {
    let recovery: { id: string; revision: string } | undefined
    let firstRequests: ModelRequest[] = []
    let secondRequests: ModelRequest[] = []
    const { remote, modelUrl } = await fixtureAndModel((request) => {
      const text = requestMessagesText(request)
      if (text.includes('Queue durable task offline.')) {
        firstRequests.push(request)
        if (lastToolResultText(request).includes('pending_sync')) {
          return { text: 'Durable queued.' }
        }
        return {
          toolCalls: [{ name: 'retain', arguments: { text: 'OMP durable pending fact' } }],
        }
      }
      secondRequests.push(request)
      if (lastToolResultText(request).includes('accepted')) return { text: 'Durable recovered.' }
      if (recovery === undefined) throw new Error('missing durable receipt')
      return {
        toolCalls: [
          {
            name: 'memory_status',
            arguments: { id: recovery.id, revision: recovery.revision },
          },
        ],
      }
    })
    const root = tempDir()
    const home = ompHome(root, modelUrl)
    const config = writeConfig(root, 'omp-durable', {
      clientId: 'omp-durable',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state-durable'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
      delivery: 'durable',
      timeoutMs: 1200,
    })
    remote.control.offline = true
    const first = await runOmp({
      ompHome: home,
      configPath: config.path,
      prompt: 'Queue durable task offline.',
    })
    expect(first.status, `${first.stderr}\n${first.stdout}`).toBe(0)
    expect(remote.retained).toHaveLength(0)
    const queuedText = firstRequests.map((request) => lastToolResultText(request)).join('\n')
    expect(queuedText).toContain('pending_sync')
    const match = /pending_sync ([0-9a-f-]{36}) revision ([^\s)]+)/u.exec(queuedText)
    if (match === null) throw new Error(`missing durable receipt in ${queuedText}`)
    recovery = { id: match[1] ?? '', revision: match[2] ?? '' }

    remote.control.offline = false
    // The durable queue releases an unsent job with its real 1-second retry backoff.
    await new Promise<void>((resolve) => setTimeout(resolve, 1200))
    const second = await runOmp({
      ompHome: home,
      configPath: config.path,
      prompt: 'Recover durable task.',
    })
    expect(second.status, `${second.stderr}\n${second.stdout}`).toBe(0)
    expect(remote.retained).toHaveLength(1)
    const secondText = secondRequests.map((request) => lastToolResultText(request)).join('\n')
    expect(secondText).toContain('accepted')
    const posts = remote.requests.filter(
      (request) => request.method === 'POST' && request.pathname.endsWith('/memories'),
    )
    expect(posts).toHaveLength(1)
  })

  it('creates the configured Bank on first recall, then shares it without reconfiguring it', async () => {
    const root = tempDir()
    const bank = 'first-use-synthetic-bank'
    const { remote, modelUrl, requests } = await fixtureAndModel((request) => {
      if (request.index === 0) return { toolCalls: [{ name: 'recall', arguments: {} }] }
      if (request.index === 1) {
        return { toolCalls: [{ name: 'retain', arguments: { text: 'First use synthetic fact' } }] }
      }
      return { text: 'First use complete.' }
    })
    const config = writeConfig(root, 'omp-new-bank', {
      clientId: 'omp-first-use',
      nodeId: 'node-omp',
      writer: 'writer-omp',
      stateDirectory: join(root, 'state-omp'),
      hindsightUrl: remote.url,
      bank,
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
      recall: { auto: false },
    })
    const result = await runOmp({
      ompHome: ompHome(root, modelUrl),
      configPath: config.path,
      prompt: 'Recall before retaining.',
    })
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0)
    expect(lastToolResultText(requests[1])).toContain('No relevant memories')
    expect(remote.retained).toMatchObject([{ bankId: bank }])
    const readerConfig = {
      ...config.config,
      clientId: 'independent-reader',
      writer: 'other-writer',
    }
    const reader = grimoire(root, remote, 'reader', readerConfig)
    const items = await reader.execute(legendContext(readerConfig, SYNTHETIC_PROJECT), {
      action: 'recall',
    })
    expect(items.items?.map((item) => item.text)).toEqual(['First use synthetic fact'])
    expect(remote.requests.filter((request) => request.method === 'PUT')).toMatchObject([
      { pathname: `/v1/default/banks/${bank}`, body: {} },
    ])
  })

  it('fails closed without trusted configuration instead of falling back to native memory', async () => {
    const root = tempDir()
    const { remote, modelUrl, requests } = await fixtureAndModel((request) => {
      if (request.index === 0) {
        return { toolCalls: [{ name: 'retain', arguments: { text: 'Unconfigured write' } }] }
      }
      return { text: 'Unconfigured complete.' }
    })
    const home = ompHome(root, modelUrl)
    const result = await runOmp({
      ompHome: home,
      prompt: 'Try without configuration.',
    })
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0)
    expect(requests.length).toBeGreaterThanOrEqual(2)
    const text = requests.map((request) => lastToolResultText(request)).join('\n')
    expect(text).toContain('config_missing')
    expect(remote.retained).toHaveLength(0)
    expect(existsSync(join(home.agentDir, 'hindsight-outbox'))).toBe(false)
  })

  it('matches a union or intersection of selected spaces without duplicating a three-tag source', async () => {
    const root = tempDir()
    const { remote, modelUrl, requests } = await fixtureAndModel((request) => {
      switch (request.index) {
        case 0:
          return {
            toolCalls: [
              { name: 'retain', arguments: { text: 'Node-only synthetic fact', spaces: ['node'] } },
            ],
          }
        case 1:
          return {
            toolCalls: [
              {
                name: 'retain',
                arguments: { text: 'Global-only synthetic fact', spaces: ['global'] },
              },
            ],
          }
        case 2:
          return {
            toolCalls: [
              {
                name: 'retain',
                arguments: {
                  text: 'Three-space synthetic fact',
                  spaces: ['project', 'node', 'global'],
                },
              },
            ],
          }
        case 3:
          return {
            toolCalls: [
              { name: 'recall', arguments: { spaces: ['project', 'node'], match: 'any' } },
            ],
          }
        case 4:
          return {
            toolCalls: [
              {
                name: 'recall',
                arguments: {
                  query: 'synthetic',
                  spaces: ['project', 'node', 'global'],
                  match: 'all',
                },
              },
            ],
          }
        default:
          return { text: 'Spaces verified.' }
      }
    })
    const config = writeConfig(root, 'omp-spaces', {
      clientId: 'omp-spaces',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state-spaces'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
      node: true,
      recall: { auto: false },
    })
    const result = await runOmp({
      ompHome: ompHome(root, modelUrl),
      configPath: config.path,
      prompt: 'Check scoped memories.',
    })
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0)
    expect(remote.retained).toHaveLength(3)
    const retain = remote.requests.filter(
      ({ method, pathname }) => method === 'POST' && pathname.endsWith('/memories'),
    )
    expect(retain[2]?.body).toMatchObject({
      items: [
        {
          tags: ['global', 'node:node-x', SYNTHETIC_PROJECT, 'harness:omp', protocolTag],
          observation_scopes: [['global'], ['node:node-x'], [SYNTHETIC_PROJECT]],
        },
      ],
    })
    const union = lastToolResultText(requests[4])
    expect(union).toContain('Node-only synthetic fact')
    expect(union).toContain('Three-space synthetic fact')
    expect(union).not.toContain('Global-only synthetic fact')
    const intersection = lastToolResultText(requests[5])
    expect(intersection.match(/Three-space synthetic fact/gu)).toHaveLength(1)
    expect(intersection).not.toContain('Node-only synthetic fact')
    expect(intersection).not.toContain('Global-only synthetic fact')
  })

  it('runs two OMP instances concurrently with separate private state directories', async () => {
    const root = tempDir()
    const { remote, modelUrl } = await fixtureAndModel((request) => {
      const text = requestMessagesText(request)
      const prompt = text.includes('Concurrent instance X')
        ? 'Concurrent instance X'
        : text.includes('Concurrent instance Y')
          ? 'Concurrent instance Y'
          : undefined
      if (prompt === undefined) return { text: 'Auxiliary.' }
      if (lastToolResultText(request).includes('accepted')) return { text: `${prompt} done.` }
      return {
        toolCalls: [
          {
            name: 'retain',
            arguments: { text: `${prompt} fact` },
          },
        ],
      }
    })
    const homeX = prepareOmpHome(join(root, 'omp-x'), modelUrl)
    const homeY = prepareOmpHome(join(root, 'omp-y'), modelUrl)
    const configX = writeConfig(root, 'omp-x', {
      clientId: 'omp-x',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state-x'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
      recall: { auto: false },
    })
    const configY = writeConfig(root, 'omp-y', {
      clientId: 'omp-y',
      nodeId: 'node-y',
      writer: 'writer-y',
      stateDirectory: join(root, 'state-y'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
      recall: { auto: false },
    })
    const [resultX, resultY] = await Promise.all([
      runOmp({ ompHome: homeX, configPath: configX.path, prompt: 'Concurrent instance X' }),
      runOmp({ ompHome: homeY, configPath: configY.path, prompt: 'Concurrent instance Y' }),
    ])
    expect(resultX.status, `${resultX.stderr}\n${resultX.stdout}`).toBe(0)
    expect(resultY.status, `${resultY.stderr}\n${resultY.stdout}`).toBe(0)
    expect(remote.retained).toHaveLength(2)
    const writers = remote.retained.map((entry) => entry.metadata.grimoire_legend_writer)
    writers.sort()
    expect(writers).toEqual(['writer-x', 'writer-y'])
    for (const state of [join(root, 'state-x'), join(root, 'state-y')]) {
      expect(readdirSync(state).some((name) => name.startsWith('legend-'))).toBe(true)
      expect(existsSync(join(state, 'sending'))).toBe(false)
    }
  })

  it('revalidates automatic recall on repeated before_agent_start attempts for correction, forgetting and revoked mapping', async () => {
    for (const scenario of ['corrected', 'forgotten', 'revoked'] as const) {
      const root = tempDir()
      // oxlint-disable-next-line no-await-in-loop -- Keep each retry probe isolated from the preceding scenario's execution.
      const { remote, modelUrl, requests } = await fixtureAndModel(() => ({
        text: 'Retry probe complete.',
      }))
      const seedConfig = writeConfig(root, 'retry-seed', {
        clientId: 'retry-seed',
        nodeId: 'node-a',
        writer: 'writer-a',
        stateDirectory: join(root, 'state-seed'),
        hindsightUrl: remote.url,
        bank: 'test-bank',
        namespace: SYNTHETIC_NAMESPACE,
        sourceKey: SYNTHETIC_SOURCE_KEY,
      })
      const seed = grimoire(root, remote, 'retry-seed', seedConfig.config)
      const seedCtx = legendContext(seedConfig.config, SYNTHETIC_PROJECT)
      // oxlint-disable-next-line no-await-in-loop -- Seed the current scenario before its first recall.
      const retained = await seed.execute(seedCtx, {
        action: 'retain',
        text: 'Retry correctable synthetic fact',
      })
      expect(retained.status).toBe('accepted')
      // oxlint-disable-next-line no-await-in-loop -- Capture this scenario's revision for the later correction or forget.
      const initial = await seed.execute(seedCtx, { action: 'recall' })
      const item = initial.items?.[0]
      if (!item?.revision) throw new Error('expected a versioned retry fact')
      const revision = item.revision

      const home = ompHome(root, modelUrl)
      const base = {
        clientId: 'omp-retry',
        nodeId: 'node-x',
        writer: 'writer-x',
        stateDirectory: join(root, 'state-omp-retry'),
        hindsightUrl: remote.url,
        bank: 'test-bank',
        namespace: SYNTHETIC_NAMESPACE,
        sourceKey: SYNTHETIC_SOURCE_KEY,
        recallCacheMs: 0,
      }
      const configPath = join(root, 'omp-retry.json')
      writeClientConfig(configPath, base)
      const recalls = () =>
        remote.requests.filter(
          (request) => request.method === 'POST' && request.pathname.endsWith('/memories/recall'),
        ).length
      const seeded = recalls()
      let firstAttempt = 0
      let mutated = false
      // oxlint-disable-next-line no-await-in-loop -- The control listener must be ready before starting this scenario's OMP process.
      const control = await retryControl(async () => {
        firstAttempt = recalls() - seeded
        if (scenario === 'corrected') {
          const edited = await seed.execute(seedCtx, {
            action: 'memory_edit',
            id: item.id,
            revision,
            text: 'Retry corrected synthetic fact',
          })
          expect(edited.status).toBe('edited')
        } else if (scenario === 'forgotten') {
          const forgotten = await seed.execute(seedCtx, {
            action: 'forget',
            id: item.id,
            revision,
          })
          expect(forgotten.status).toBe('forgotten')
        } else {
          writeClientConfig(configPath, { ...base, project: false })
        }
        mutated = true
      })
      const probePath = writeRetryProbeExtension(root, control.url)
      // oxlint-disable-next-line no-await-in-loop -- Finish the child run and assert its request counts before advancing to the next case.
      const result = await runOmp({
        ompHome: home,
        configPath,
        prompt: 'Retry probe prompt.',
        extraArgs: ['--extension', probePath],
      })
      expect(result.status, `${scenario}: ${result.stderr}\n${result.stdout}`).toBe(0)
      expect(control.calls(), scenario).toBe(1)
      expect(mutated, scenario).toBe(true)
      expect(requests.length, scenario).toBeGreaterThanOrEqual(1)
      const first = requests[0]
      if (first === undefined) throw new Error('expected a retry probe model request')
      const text = requestMessagesText(first)
      if (scenario === 'corrected') {
        expect(text).toContain('Retry corrected synthetic fact')
        expect(text).not.toContain('Retry correctable synthetic fact')
      } else {
        expect(text).not.toContain('Retry correctable synthetic fact')
        expect(text).not.toContain('LegendLore memory recall from authorized space')
      }
      expect(firstAttempt, scenario).toBe(1)
      // The unfiltered seed read uses list, not necessarily recall. Only count OMP requests.
      expect(recalls() - seeded, scenario).toBe(scenario === 'revoked' ? 1 : 2)
    }
  })

  it('restores an accepted snapshot without searching and revokes it before the next model call', async () => {
    const root = tempDir()
    let revokeOnRequest: (() => void) | undefined
    const { remote, modelUrl, requests } = await fixtureAndModel(() => {
      if (revokeOnRequest !== undefined) {
        revokeOnRequest()
        revokeOnRequest = undefined
        return { toolCalls: [{ name: 'recall', arguments: { query: 'Denied follow-up' } }] }
      }
      return { text: 'Resume snapshot complete.' }
    })
    const seedConfig = writeConfig(root, 'resume-seed', {
      clientId: 'resume-seed',
      nodeId: 'node-a',
      writer: 'writer-a',
      stateDirectory: join(root, 'state-resume-seed'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
    })
    const seed = grimoire(root, remote, 'resume-seed', seedConfig.config)
    const seeded = await seed.execute(legendContext(seedConfig.config, SYNTHETIC_PROJECT), {
      action: 'retain',
      text: 'Resume snapshot synthetic fact',
    })
    expect(seeded.status).toBe('accepted')

    const home = ompHome(root, modelUrl)
    const base = {
      clientId: 'omp-resume',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state-omp-resume'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
    }
    const config = writeConfig(root, 'omp-resume', base)
    const recalls = () =>
      remote.requests.filter(
        ({ method, pathname }) => method === 'POST' && pathname.endsWith('/memories/recall'),
      ).length

    const first = await runOmp({
      ompHome: home,
      configPath: config.path,
      prompt: 'Resume snapshot synthetic task.',
    })
    expect(first.status, `${first.stderr}\n${first.stdout}`).toBe(0)
    expect(requests).toHaveLength(1)
    const firstRequest = requests[0]
    if (firstRequest === undefined) throw new Error('expected a first resume model request')
    expect(requestMessagesText(firstRequest)).toContain('Resume snapshot synthetic fact')
    expect(recalls()).toBe(1)
    const files = sessionFiles(home.sessionDir)
    expect(files).toHaveLength(1)
    const sessionPath = files[0]
    if (sessionPath === undefined) throw new Error('expected an OMP session file')

    revokeOnRequest = () => writeClientConfig(config.path, { ...base, project: false })
    const second = await runOmp({
      ompHome: home,
      configPath: config.path,
      prompt: 'Second resumed task.',
      extraArgs: ['--resume', sessionPath],
    })
    expect(second.status, `${second.stderr}\n${second.stdout}`).toBe(0)
    expect(requests).toHaveLength(3)
    const secondRequest = requests[1]
    if (secondRequest === undefined) throw new Error('expected a second resume model request')
    const resumeText = requestMessagesText(secondRequest)
    expect((resumeText.match(/Resume snapshot synthetic fact/gu) ?? []).length).toBe(1)
    const continuation = requests[2]
    if (continuation === undefined) throw new Error('expected a continuation after the recall tool')
    expect(lastToolResultText(continuation)).toContain('target_denied')
    expect(requestMessagesText(continuation)).not.toContain('Resume snapshot synthetic fact')
    expect(recalls()).toBe(1)

    const third = await runOmp({
      ompHome: home,
      configPath: config.path,
      prompt: 'Third revoked task.',
      extraArgs: ['--resume', sessionPath],
    })
    expect(third.status, `${third.stderr}\n${third.stdout}`).toBe(0)
    expect(requests).toHaveLength(4)
    const reopened = requests[3]
    if (reopened === undefined) throw new Error('expected a model request after revoked resume')
    expect(requestMessagesText(reopened)).not.toContain('Resume snapshot synthetic fact')
    expect(recalls()).toBe(1)
  })

  it('denies writes from an OMP subagent while allowing reads', async () => {
    let childAttempted = false
    let mainTaskSent = false
    const { remote, modelUrl, requests } = await fixtureAndModel((request) => {
      if (request.tools.length === 0) return { text: 'Synthetic auxiliary answer.' }
      const names = toolNames(request)
      const isChild = names.includes('recall') && !names.includes('task')
      if (isChild) {
        if (childAttempted) return { text: 'Child refused.' }
        childAttempted = true
        return {
          toolCalls: [
            { name: 'retain', arguments: { text: 'Subagent must not write' } },
            { name: 'recall', arguments: { query: 'anything' } },
          ],
        }
      }
      if (!mainTaskSent) {
        mainTaskSent = true
        return {
          toolCalls: [
            {
              name: 'task',
              arguments: { task: 'Synthetic child assignment', solutionSpace: 'Synthetic scope' },
            },
          ],
        }
      }
      return { text: 'Root complete.' }
    })
    const root = tempDir()
    const home = ompHome(root, modelUrl)
    const ompConfig = writeConfig(root, 'omp-x', {
      clientId: 'omp-x',
      nodeId: 'node-x',
      writer: 'writer-x',
      stateDirectory: join(root, 'state-omp-x'),
      hindsightUrl: remote.url,
      bank: 'test-bank',
      namespace: SYNTHETIC_NAMESPACE,
      sourceKey: SYNTHETIC_SOURCE_KEY,
    })
    const result = await runOmp({
      ompHome: home,
      configPath: ompConfig.path,
      prompt: 'Delegate a synthetic child.',
    })
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0)
    expect(requests.length).toBeGreaterThanOrEqual(2)
    const childRequest = requests.find((request) => {
      const names = toolNames(request)
      return names.includes('recall') && !names.includes('task') && request.tools.length > 0
    })
    if (childRequest === undefined) throw new Error('expected a child model request')
    const childTools = toolNames(childRequest)
    expect(childTools).toContain('recall')
    expect(childTools).toContain('memory_status')
    for (const writeTool of ['retain', 'memory_edit', 'forget', 'memory_delete', 'learn']) {
      expect(childTools).not.toContain(writeTool)
    }
    expect(remote.retained).toHaveLength(0)
    const allText = requests.map((request) => requestMessagesText(request)).join('\n')
    expect(allText).toContain('Child refused.')
    expect(allText).not.toContain('Subagent must not write (space')
    const eventNames = eventsOfType(result.events, 'tool_execution_end').map((event) =>
      eventText(event.toolName),
    )
    expect(eventNames).toContain('task')
  })
})
