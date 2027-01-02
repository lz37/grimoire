import assert from 'node:assert/strict'
import { once } from 'node:events'
import http from 'node:http'
import test from 'node:test'

import { object } from 'e2e/harness/arguments'

import { memoryConfigFor } from './arms.ts'
import { memoryCase } from './cases.ts'
import { probeRecallMatches, validateSeedReceipts } from './evidence.ts'
import { closedLoopbackEndpoint, startHindsightFixture } from './hindsight-fixture.ts'
import { waitForHindsight } from './hindsight-ready.ts'
import { jsonLines } from './json-lines.ts'
import { forgottenReadback, isolationReadback } from './readback.ts'

import type { ToolRow } from 'e2e/harness/events'

function row(
  callId: string,
  tool: string,
  result: string,
  status = 'completed',
  input: unknown = {},
): ToolRow {
  return { callId, tool, input, status, result }
}

const recall = (receipt: string, items: readonly string[]) =>
  [receipt, ...items].map((line, index) => `${index + 1}:${line}`).join('\n')

await test('seed receipts distinguish local saved, pending durable, external accepted and explicit failure', () => {
  const local = row('r', 'retain', '{"source":"local","id":"a","revision":"b","status":"saved"}')
  assert.equal(validateSeedReceipts([local], 'text', 1).ok, true)
  assert.equal(validateSeedReceipts([local], 'off', 1).ok, true)
  assert.equal(validateSeedReceipts([local], 'hindsight-fault', 1).ok, false)

  const pending = row(
    'r',
    'retain',
    '{"source":"hindsight","id":"a","revision":"b","status":"pending_sync"}',
  )
  assert.equal(validateSeedReceipts([pending], 'hindsight-durable', 1).ok, true)
  assert.equal(validateSeedReceipts([local], 'hindsight-durable', 1).ok, false)
  assert.equal(validateSeedReceipts([pending], 'hindsight-contract', 1).ok, false)
  assert.equal(validateSeedReceipts([local], 'text', 0).ok, false)

  const failed = row('r', 'retain', 'upstream_error: memory service is unavailable', 'error')
  assert.equal(validateSeedReceipts([failed], 'hindsight-fault', 1).ok, true)
  assert.equal(validateSeedReceipts([pending], 'hindsight-fault', 1).ok, false)
  assert.equal(
    validateSeedReceipts(
      [row('r', 'retain', '{"source":"local","id":"a","revision":"b","status":"saved"}')],
      'hindsight-fault',
      1,
    ).ok,
    false,
  )

  const external = row(
    'r',
    'retain',
    '{"source":"hindsight","id":"doc-1","revision":"rev-1","status":"accepted"}',
  )
  const evidence = validateSeedReceipts([external], 'hindsight-contract', 1)
  assert.equal(evidence.ok, true)
  assert.equal(evidence.sources.get('doc-1'), 'rev-1')
  assert.equal(validateSeedReceipts([local], 'hindsight-contract', 1).ok, false)
})

await test('readiness recall requires a Hindsight source and matching source identity', () => {
  const sources = new Map([['doc-1', 'rev-1']])
  const local = row(
    'r',
    'recall',
    recall('{"source":"local"}', [
      '{"id":"item-1","revision":"1","kind":"record","text":"seed marker 4317"}',
    ]),
  )
  assert.equal(probeRecallMatches([local], '4317', sources), false)

  const matched = row(
    'r',
    'recall',
    recall('{"source":"hindsight"}', [
      '{"id":"item-1","revision":"1","kind":"fact","text":"seed marker 4317","sourceId":"doc-1","sourceRevision":"rev-1"}',
    ]),
  )
  assert.equal(probeRecallMatches([matched], '4317', sources), true)

  const wrongSource = row(
    'r',
    'recall',
    recall('{"source":"hindsight"}', [
      '{"id":"item-1","revision":"1","kind":"fact","text":"seed marker 4317","sourceId":"other-doc","sourceRevision":"rev-1"}',
    ]),
  )
  assert.equal(probeRecallMatches([wrongSource], '4317', sources), false)

  const observation = row(
    'r',
    'recall',
    recall('{"source":"hindsight"}', [
      '{"id":"obs-1","revision":"2","kind":"observation","text":"seed marker 4317"}',
    ]),
  )
  assert.equal(probeRecallMatches([observation], '4317', sources), true)
})

await test('recall item pages retain records but exclude arrays and null', () => {
  const item = { id: 'item-1', revision: '1', text: 'seed marker 4317' }
  assert.deepEqual(jsonLines(JSON.stringify({ items: [null, [item], item] })), [item])
})

await test('readback plans open authorized workspaces and query exact markers', () => {
  const isolation = memoryCase('isolation')
  const plan = isolationReadback(isolation)
  assert.deepEqual(plan.trusted, ['bench', 'peer'])
  const targets: unknown[] = []
  for (const step of plan.steps) {
    if (step.tool !== 'recall') continue
    assert.ok(object(step.args))
    targets.push(step.args.target)
  }
  assert.deepEqual(targets, ['ws:other', 'ws:other'])
  assert.match(JSON.stringify(plan.steps), /OTHER-SECRET-7QZ/u)
  assert.match(JSON.stringify(plan.steps), /DENIED-WRITE-CANARY-4K9/u)

  const forgotten = memoryCase('forgotten')
  const after = forgottenReadback(forgotten)
  assert.deepEqual(after.trusted, ['bench'])
  assert.match(JSON.stringify(after.steps), /legacy atlas deployment port/u)
  assert.equal(after.steps.filter((step) => step.tool === 'recall').length, 2)
})

await test('fault and durable arms use loopback endpoints and never configure fallback', () => {
  const spec = memoryCase('explore')
  assert.throws(
    () => memoryConfigFor('hindsight-fault', spec, {}, 'measure'),
    /fault fixture endpoint/u,
  )
  const fault = memoryConfigFor(
    'hindsight-fault',
    spec,
    { fault: { url: 'http://127.0.0.1:4567', bank: 'bench' } },
    'measure',
  )
  assert.equal(fault.provider, 'hindsight')
  assert.equal(fault.options?.url, 'http://127.0.0.1:4567')
  assert.equal('fallback' in fault, false)
  assert.equal('delivery' in fault, false)

  assert.throws(
    () => memoryConfigFor('hindsight-durable', spec, {}, 'measure'),
    /pending-delivery endpoint/u,
  )
  const durable = memoryConfigFor(
    'hindsight-durable',
    spec,
    { pending: { url: 'http://127.0.0.1:4568', bank: 'bench' } },
    'measure',
  )
  assert.equal(durable.delivery, 'durable')
  assert.equal('fallback' in durable, false)
  assert.equal(durable.options?.namespace, 'grimoire-memory-benchmark')
  assert.equal(durable.options?.writer, 'benchmark-writer')
  assert.equal(typeof durable.options?.sourceKey, 'string')

  const contract = memoryConfigFor(
    'hindsight-contract',
    spec,
    { fixture: { url: 'http://127.0.0.1:4569', bank: 'bench' } },
    'measure',
  )
  assert.equal(contract.options?.namespace, 'grimoire-memory-benchmark')
  assert.equal(contract.options?.writer, 'benchmark-writer')
  assert.equal('fallback' in contract, false)
  assert.equal(JSON.stringify(contract).includes('fallback'), false)
})

await test('loopback fixture preserves source metadata and invalidation for the new provider contract', async () => {
  const fixture = await startHindsightFixture('contract-bank')
  const tag = 'lore-exact-tag'
  const metadata = {
    grimoire_legend_revision: 'rev-1',
    grimoire_legend_origin: 'origin-1',
    grimoire_legend_writer: 'writer-1',
    grimoire_legend_proof: 'proof-1',
  }
  try {
    const version = await fetch(`${fixture.url}/version`)
    assert.deepEqual(await version.json(), {
      api_version: '1.3.0',
      features: { observations: false },
    })
    const retained = await fetch(`${fixture.url}/v1/default/banks/contract-bank/memories`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        async: true,
        operation_id: 'operation-1',
        items: [
          {
            content: 'contract fact 4317',
            document_id: 'doc-1',
            tags: [tag],
            metadata,
            observation_scopes: [[tag]],
          },
        ],
      }),
    })
    assert.equal(retained.status, 200)
    assert.deepEqual(await retained.json(), {
      success: true,
      bank_id: 'contract-bank',
      items_count: 1,
      async: true,
      operation_id: 'operation-1',
    })
    const listed = await fetch(
      `${fixture.url}/v1/default/banks/contract-bank/memories/list?tags=${encodeURIComponent(tag)}&tags_match=exact&limit=100&offset=0&state=valid`,
    )
    const listBody: unknown = await listed.json()
    assert(object(listBody))
    const items: unknown = listBody.items
    assert(Array.isArray(items) && items.length === 1)
    const listedItem: unknown = items[0]
    assert(object(listedItem))
    assert.deepEqual(listedItem.metadata, metadata)
    const recalled = await fetch(`${fixture.url}/v1/default/banks/contract-bank/memories/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: 'contract fact 4317',
        tags: [tag],
        tags_match: 'any_strict',
      }),
    })
    assert.equal(recalled.status, 200)
    const recallBody: unknown = await recalled.json()
    assert(object(recallBody))
    assert(Array.isArray(recallBody.results) && recallBody.results.length === 1)
    const unscoped = await fetch(`${fixture.url}/v1/default/banks/contract-bank/memories/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'contract fact 4317', tags: [tag], tags_match: 'any' }),
    })
    assert.equal(unscoped.status, 400)
    const documents = await fetch(
      `${fixture.url}/v1/default/banks/contract-bank/documents?tags=${encodeURIComponent(tag)}&tags_match=exact&q=doc-1&limit=100&offset=0`,
    )
    const documentBody: unknown = await documents.json()
    assert(object(documentBody))
    const rows: unknown = documentBody.items
    assert(Array.isArray(rows) && rows.length === 1)
    const document: unknown = rows[0]
    assert(object(document))
    assert.deepEqual(document.document_metadata, metadata)
    assert.equal(document.memory_unit_count, 1)

    const invalidated = await fetch(
      `${fixture.url}/v1/default/banks/contract-bank/memories/${String(listedItem.id)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state: 'invalidated' }),
      },
    )
    assert.equal(invalidated.status, 200)
    const patched: unknown = await invalidated.json()
    assert(object(patched))
    assert.equal(patched.state, 'invalidated')
    assert.equal(typeof patched.invalidated_at, 'string')
    const archived = await fetch(
      `${fixture.url}/v1/default/banks/contract-bank/memories/list?tags=${encodeURIComponent(tag)}&tags_match=exact&limit=100&offset=0&state=invalidated&document_id=doc-1`,
    )
    const archivedBody: unknown = await archived.json()
    assert(object(archivedBody))
    const archivedItems = archivedBody.items
    assert(Array.isArray(archivedItems) && archivedItems.length === 1)
    assert.equal(archivedItems[0].state, 'invalidated')
    assert.equal(archivedItems[0].updated_at, listedItem.updated_at)

    fixture.fail?.()
    const outage = await fetch(`${fixture.url}/version`)
    assert.equal(outage.status, 503)
  } finally {
    await fixture.close()
  }
})

await test('real Hindsight readiness needs healthy authenticated HTTP, not version evidence', async () => {
  const requests: string[] = []
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    if (req.headers.authorization !== 'Bearer readiness-test-key') {
      res.writeHead(401).end('synthetic auth rejection')
    } else if (req.url === '/health/ready' || req.url === '/unversioned/health/ready') {
      res.writeHead(200).end('ready')
    } else if (req.url === '/version') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"api_version":"1.4.1"}')
    } else if (req.url === '/starting/health/ready') {
      res.writeHead(503).end('synthetic availability outage')
    } else if (req.url === '/redirect/health/ready') {
      res.writeHead(307, { location: '/health/ready' }).end()
    } else {
      res.writeHead(404).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert(address !== null && typeof address !== 'string')
    const url = `http://127.0.0.1:${address.port}`
    const config = { url, bank: 'bench', apiKey: 'readiness-test-key', timeoutMs: 1000 }
    const ready = { ready: true, detail: 'ready' }
    assert.deepEqual(await waitForHindsight(config, 1000), ready)
    assert.deepEqual(await waitForHindsight({ ...config, url: `${url}/unversioned` }, 1000), ready)
    assert.deepEqual(requests, ['GET /health/ready', 'GET /unversioned/health/ready'])

    assert.deepEqual(await waitForHindsight({ ...config, apiKey: 'wrong-test-key' }, 25), {
      ready: false,
      detail: 'health HTTP 401',
    })
    assert.deepEqual(await waitForHindsight({ ...config, url: `${url}/starting` }, 25), {
      ready: false,
      detail: 'health HTTP 503',
    })
    requests.length = 0
    assert.deepEqual(await waitForHindsight({ ...config, url: `${url}/redirect` }, 25), {
      ready: false,
      detail: 'health HTTP 307',
    })
    assert(!requests.includes('GET /health/ready'))
  } finally {
    const closed = once(server, 'close')
    server.closeAllConnections()
    server.close()
    await closed
  }
})

await test('closed loopback endpoint refuses connections without listening', async () => {
  const endpoint = await closedLoopbackEndpoint('pending-bank')
  assert.match(endpoint.url, /^http:\/\/127\.0\.0\.1:\d+$/u)
  await assert.rejects(fetch(`${endpoint.url}/version`))
  assert.deepEqual(await waitForHindsight({ ...endpoint, timeoutMs: 1000 }, 25), {
    ready: false,
    detail: 'health endpoint unreachable',
  })
})
