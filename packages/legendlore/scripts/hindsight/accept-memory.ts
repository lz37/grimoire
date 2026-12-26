import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

import { createMemoryService } from '#legendlore/index'

import type { LegendContext, MemoryItem, MemoryRequest, MemoryResult } from '#legendlore/index'

// Deliberately not a general-purpose provider CLI: only the private lab may run this.
const url = 'http://127.0.0.1:58888'
assert(existsSync('/tmp/memory-lab.sock') && process.env.GRIMOIRE_MEMORY_URL === url)
assert(
  Object.values(networkInterfaces())
    .flat()
    .every((ip) => ip?.internal),
)
const directory = mkdtempSync('/lab/accept-')
const bank = `lab-${randomUUID()}`
const config = {
  provider: 'hindsight',
  options: { url, bank, timeoutMs: 20000, singleTagGuard: true },
}
const signal = AbortSignal.timeout(480_000)
const ctx: LegendContext = {
  space: 'project:atlas',
  nodeId: 'lab',
  binding: 'lab-atlas',
  canWrite: true,
  signal,
  check: () => signal.throwIfAborted(),
  verify: async () => signal.throwIfAborted(),
}
let store = createMemoryService(directory, config)

async function call(request: MemoryRequest, scope = ctx) {
  const start = performance.now()
  const result = await store.execute(scope, request)
  console.log(
    JSON.stringify({
      action: request.action,
      ms: Math.round(performance.now() - start),
      source: result.source,
      status: result.status,
      kinds: result.items?.map((item) => item.kind),
    }),
  )
  return result
}

async function settle(saved: MemoryResult, expected: 'ready' | 'no_facts' | 'failed', scope = ctx) {
  assert.equal(saved.status, 'accepted')
  assert(saved.id && saved.revision)
  const deadline = Date.now() + 90_000
  let last: string | undefined
  for (;;) {
    const { status } = await store.status(scope, saved.id, saved.revision)
    if (last !== status) console.log(JSON.stringify({ receipt: status }))
    if (status === expected) return
    assert(status === 'accepted' || status === 'processing', `wanted ${expected}, got ${status}`)
    assert(Date.now() < deadline, `worker did not reach ${expected}`)
    last = status
    await delay(1000, undefined, { signal })
  }
}

// Independent evidence from the one synthetic bank. No input text, id, tags or embeddings in logs.
function aggregate() {
  const sql = `SELECT json_build_object(
    'embedded', count(*) FILTER (WHERE m.embedding IS NOT NULL AND m.fact_type <> 'observation'),
    'observations', count(*) FILTER (WHERE m.fact_type = 'observation'),
    'multiple', count(*) FILTER (WHERE m.fact_type = 'observation' AND
      (SELECT count(DISTINCT f.document_id) FROM memory_units f
       WHERE f.bank_id = m.bank_id AND f.tags = m.tags AND f.id = ANY(m.source_memory_ids)) > 1)
    ) FROM memory_units m WHERE m.bank_id = '${bank}'`
  const result = execFileSync(
    'psql',
    ['-h', '127.0.0.1', '-p', '55432', '-U', 'memory_lab', '-d', 'memory_lab', '-XAt', '-c', sql],
    { encoding: 'utf8', timeout: 5000 },
  )
  return JSON.parse(result) as { embedded: number; observations: number; multiple: number }
}

function forwards() {
  const data = execFileSync('memory-lab', ['evidence'], { encoding: 'utf8', timeout: 5000 })
  return JSON.parse(data) as Record<'embedding' | 'rerank', { calls: number; elapsed_ns: number }>
}

async function consolidation() {
  const base = `${url}/v1/default/banks/${bank}`
  const response = await fetch(`${base}/consolidate`, { method: 'POST', signal })
  assert(response.ok, `consolidation HTTP ${response.status}`)
  const operation = (await response.json()) as { operation_id: string }
  const deadline = Date.now() + 90_000
  for (;;) {
    const state = await fetch(`${base}/operations/${encodeURIComponent(operation.operation_id)}`, {
      signal,
    })
    assert(state.ok, `operation HTTP ${state.status}`)
    const { status } = (await state.json()) as { status: string }
    if (status === 'completed') break
    assert(status === 'pending' || status === 'processing', `consolidation ${status}`)
    assert(Date.now() < deadline, 'consolidation did not finish')
    await delay(1500, undefined, { signal })
  }
  const summary = aggregate()
  console.log(JSON.stringify(summary))
  assert(summary.embedded >= 3)
  const items = (await call({ action: 'recall', limit: 50 })).items ?? []
  return summary.multiple > 0 && items.some((item) => item.kind === 'observation' && !item.sourceId)
}

async function awaitFacts(ready: (facts: MemoryItem[]) => boolean) {
  const deadline = Date.now() + 90_000
  for (;;) {
    const result = await call({ action: 'recall', limit: 50 })
    assert.equal(result.source, 'hindsight')
    const facts = result.items?.filter((item) => item.kind === 'fact') ?? []
    if (ready(facts)) return facts
    assert(Date.now() < deadline, 'no verified matching facts before the deadline')
    await delay(1500, undefined, { signal })
  }
}

function service(verb: 'fault' | 'restore', name: 'hindsight' | 'model' = 'hindsight') {
  execFileSync('memory-lab', [verb, name], { stdio: 'inherit', timeout: 120_000 })
}

async function duringOutage(action: () => Promise<void>) {
  service('fault')
  try {
    await action()
  } finally {
    service('restore')
  }
}

try {
  const initial = forwards()
  const saved = await call({
    action: 'retain',
    text: 'Project Atlas publishes the manual on Tuesdays. The Atlas release owner is Miriam Chen.',
  })
  assert.equal(saved.status, 'accepted')
  assert(saved.id && saved.revision)
  await settle(saved, 'ready')
  const facts = await awaitFacts(
    (rows) => rows.filter((row) => row.sourceId === saved.id).length >= 2,
  )
  const day = facts.find((item) => /Tuesday/iu.test(item.text))
  const owner = facts.find((item) => /Miriam/iu.test(item.text) && item.id !== day?.id)
  assert(day && owner, 'one input must yield two separately addressable facts')
  const topic = await call({ action: 'recall', query: 'Who owns Atlas releases?' })
  assert(
    topic.items?.some((item) => item.id === owner.id),
    'ranked recall did not retrieve the owner',
  )
  const denied = { ...ctx, space: 'project:other', binding: 'lab-other' }
  assert.deepEqual((await call({ action: 'recall' }, denied)).items, [])
  assert.deepEqual((await call({ action: 'recall', query: 'Atlas' }, denied)).items, [])
  const chinese = await call({
    action: 'retain',
    text: 'Atlas 项目每周都要校对中文手册，发布负责人是 Miriam Chen。',
  })
  assert.equal(chinese.status, 'accepted')
  assert(chinese.id && chinese.revision)
  await settle(chinese, 'ready')
  await awaitFacts((rows) => rows.some((item) => item.sourceId === chinese.id))
  const translated = await call({ action: 'recall', query: '谁负责 Atlas 中文手册的发布？' })
  assert(translated.items?.some((item) => item.sourceId === chinese.id))
  const afterRecall = forwards()
  console.log(JSON.stringify({ initial, afterRecall }))
  for (const graph of ['embedding', 'rerank'] as const) {
    assert(afterRecall[graph].calls > initial[graph].calls, `no completed ${graph} forward`)
  }
  const multiSource = await consolidation()
  // Even a greeting can yield a fact about a speaker. A divider has no participants or event.
  const beforeDivider = aggregate().embedded
  const divider = await call({ action: 'retain', text: '---' }, denied)
  await settle(divider, 'no_facts', denied)
  assert.equal(aggregate().embedded, beforeDivider)
  assert.deepEqual((await call({ action: 'recall' }, denied)).items, [])
  const changed = await call({
    action: 'memory_edit',
    id: day.id,
    revision: day.revision,
    text: 'Atlas now publishes the manual on Fridays.',
  })
  assert.equal(changed.status, 'edited')
  const after = await awaitFacts((rows) => rows.some((item) => /Friday/iu.test(item.text)))
  assert(after.some((item) => item.id === owner.id && item.revision === owner.revision))
  assert(!after.some((item) => /Tuesday/iu.test(item.text)))
  assert.equal(
    (await call({ action: 'forget', id: owner.id, revision: owner.revision })).status,
    'forgotten',
  )
  assert.equal(
    (
      await call({
        action: 'memory_delete',
        scope: 'source',
        id: chinese.id,
        revision: chinese.revision,
      })
    ).status,
    'deleted',
  )
  store.close()
  store = createMemoryService(directory, config)
  await duringOutage(async () => {
    const fallback = await call({ action: 'recall' })
    assert.equal(fallback.source, 'fallback')
    assert.deepEqual(fallback.items, [], 'obsolete originals were delivered after restart')
    const pending = await call({
      action: 'retain',
      text: 'The Atlas temporary review location is Geneva.',
    })
    assert.equal(pending.status, 'pending_sync')
    assert(
      (await call({ action: 'recall', query: 'Geneva' })).items?.some(
        (item) => item.sourceId === pending.id,
      ),
    )
  })
  store.close()
  store = createMemoryService(directory, config)
  const restored = await awaitFacts((rows) => rows.some((item) => /Geneva/iu.test(item.text)))
  assert(
    !restored.some(
      (item) => item.id === owner.id || item.sourceId === chinese.id || /Tuesday/iu.test(item.text),
    ),
  )
  store.close()
  const external = { ...config, fallback: false }
  store = createMemoryService(directory, external)
  const strict = await call({ action: 'retain', text: 'The Aurora handbook is stored in Bergen.' })
  await settle(strict, 'ready')
  store.close()
  store = createMemoryService(directory, external)
  const strictResult = await call({ action: 'recall' })
  assert(strictResult.items && strictResult.items.some((item) => /Bergen/iu.test(item.text)))
  assert(!strictResult.items.some((item) => /Geneva|Atlas/iu.test(item.text)))
  service('fault', 'model')
  try {
    const interrupted = await call({ action: 'retain', text: 'The offline job belongs to Anna.' })
    await settle(interrupted, 'failed')
  } finally {
    service('restore', 'model')
  }
  const healthy = await call({ action: 'recall', query: 'Aurora handbook' })
  assert(healthy.items?.some((item) => /Bergen/iu.test(item.text)))
  assert(multiSource, 'no verified multi-document observation delivered')
  console.log(
    'Verified extraction, consolidation, ranking, isolation, curation, faults and recovery.',
  )
} finally {
  store.close()
}
