import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

import { object } from '../harness/arguments.ts'
import { correlatedResults } from '../harness/scripted.ts'
import { providerInputs } from '../harness/surface.ts'
import { assertSdk, memoryBlocks } from '../mode/memory-evidence.ts'

import { script } from './kit.ts'
import { logRoot } from './profile.ts'

import type { Case } from './profile.ts'

interface Hit {
  readonly path: string | undefined
  readonly method: string | undefined
  body?: Record<string, unknown>
  cancelledMs?: number
}

/** Exercise the production HTTP adapter, not Hindsight's inference or storage. */
export async function memoryFaults(test: Case) {
  const task = 'Inspect the synthetic memory timeout fixture.'
  const denied = 'permission fixture'
  const unavailable = 'availability fixture'
  const empty = 'no matching memory'
  const upstreamPrivate = 'UPSTREAM_PRIVATE_DIAGNOSTIC_6910'
  const bank = 'legend-e2e'
  const config = `/v1/default/banks/${bank}/config`
  const endpoint = `/v1/default/banks/${bank}/memories/recall`
  const hits: Hit[] = []
  const peer = http.createServer((request, response) => {
    const hit: Hit = { path: request.url, method: request.method }
    hits.push(hit)
    response.setHeader('content-type', 'application/json')
    if (request.method === 'GET' && request.url === '/version') {
      response.end('{"api_version":"1.4.1"}')
      return
    }
    if (request.method === 'GET' && request.url === config) {
      response.end(JSON.stringify({ bank_id: bank, config: {}, overrides: {} }))
      return
    }
    if (request.method !== 'POST' || request.url !== endpoint) {
      response.writeHead(404).end('{}')
      return
    }
    let raw = ''
    request.setEncoding('utf8').on('data', (chunk: string) => {
      raw += chunk
    })
    request.on('end', () => {
      const parsed: unknown = JSON.parse(raw)
      assert(object(parsed), 'memory recall request body must be an object')
      const body = parsed
      hit.body = body
      const query = body.query
      if (query === task) {
        const received = performance.now()
        response.once('close', () => {
          if (!response.writableFinished) hit.cancelledMs = performance.now() - received
        })
        // Never respond: dsh must cancel its own automatic-recall request.
        return
      }
      if (query === denied) response.writeHead(401).end(JSON.stringify({ detail: upstreamPrivate }))
      else if (query === unavailable) response.writeHead(503).end('{}')
      else if (query === empty) response.end('{"results":[]}')
      else response.writeHead(400).end('{}')
    })
  })
  const listening = Promise.withResolvers<void>()
  peer.once('error', listening.reject)
  peer.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  const address = peer.address()
  assert(address && typeof address !== 'string')
  test.task = task
  const timeoutMs = 2000
  test.memory = {
    provider: 'hindsight',
    options: { url: `http://127.0.0.1:${address.port}`, bank, timeoutMs },
  }
  const plan = script(test)
  plan.step('get_default_target', {}, ['default target not set'])
  for (const [query, expected] of [
    [denied, /upstream_error|rejected/iu],
    [unavailable, /upstream_error|memory_unavailable|unavailable/iu],
    [empty, /"source":"hindsight"/u],
  ] as const) {
    const args = {
      targets: ['global'],
      query,
      selector: ['raw'],
      ...(query === empty ? { match: 'all' } : {}),
    }
    plan.step('recall', args, (row) => {
      assert.match(row.result, expected)
      assert(!row.result.includes(upstreamPrivate), 'upstream diagnostic leaked')
      assert(!row.result.includes('"source":"local"'), 'external memory returned a local fallback')
      assert(!row.result.includes('"source":"fallback"'), 'removed fallback source reappeared')
      if (query === empty) {
        assert.match(row.result, /"source":"hindsight"/u)
        assert(!row.result.includes('"items":['), 'healthy zero hits must be an empty result')
      } else {
        assert.match(row.result, /upstream_error|memory_unavailable/iu)
        assert(
          !row.result.includes('"items"'),
          'explicit failure must not be disguised as a result',
        )
      }
    })
  }
  plan.step('recall', { targets: ['result'], query: 'cannot reach provider' }, (row) => {
    assert.match(row.result, /kind_not_allowed|target_invalid|execution target/iu)
  })
  plan.step('recall', { targets: [] }, (row) => {
    assert.match(row.result, /targets/iu)
    assert(!row.result.includes('"source":"hindsight"'), 'empty targets ran a provider search')
  })
  plan.step('memory_delete', { targets: ['global'], id: 'fixture', revision: 'fixture' }, (row) => {
    assert.match(row.result, /scope/iu, 'source-capable deletion did not require a scope')
  })
  const logDir = path.join(logRoot, test.id)
  try {
    const rows = await plan.verify()
    const requests = providerInputs(logDir, test.id)
    for (const { body } of requests) {
      assert.deepEqual(memoryBlocks(body.messages), [])
      assert(!JSON.stringify(body).includes(upstreamPrivate))
    }
    const calls = correlatedResults(requests.at(-1)?.body.messages ?? [])
    const healthy = calls.find(({ args }) => args.query === empty)
    assert(healthy, 'missing healthy recall result on the wire')
    assertSdk(rows, healthy)
    const failed = calls.filter(({ args }) => args.query === denied || args.query === unavailable)
    assert.equal(failed.length, 2, 'missing failed recall results on the wire')
    for (const call of failed) {
      const row = rows.find(
        (candidate) => object(candidate.input) && candidate.input.query === call.args.query,
      )
      assert(row, `missing SDK row for ${String(call.args.query)}`)
      assert.equal(row.result, call.content)
      assert.match(row.result, /upstream_error|memory_unavailable/iu)
    }
    const queryHits = hits.filter(
      ({ method, path: requestPath }) => method === 'POST' && requestPath === endpoint,
    )
    assert.deepEqual(
      queryHits.map(({ body }) => body?.query),
      [task, denied, unavailable, empty],
    )
    const versionHits = hits.filter(
      ({ method, path: requestPath }) => method === 'GET' && requestPath === '/version',
    )
    assert(versionHits.length > 0 && versionHits.length <= queryHits.length)
    const checks = hits.filter((hit) => hit.method === 'GET' && hit.path === config)
    assert.equal(checks.length, 1, 'the existing Bank must be discovered once')
    assert(hits.indexOf(checks[0]) < hits.indexOf(queryHits[0]), 'recall preceded Bank discovery')
    assert.equal(
      hits.length,
      queryHits.length + versionHits.length + checks.length,
      'unexpected upstream retry, list, write, or invalid-route request',
    )
    for (const { body } of queryHits) {
      assert.deepEqual(body?.types, ['world', 'experience'])
      assert.equal(body?.tags_match, body?.query === empty ? 'all_strict' : 'any_strict')
      assert.deepEqual(body?.tags, ['global'], 'recall must only select requested semantic tags')
    }
    const cancelled = queryHits[0].cancelledMs
    assert(
      cancelled !== undefined && cancelled > timeoutMs / 2 && cancelled < timeoutMs + 1000,
      `automatic recall ignored the configured ${timeoutMs} ms timeout (cancelled after ${cancelled} ms)`,
    )
  } finally {
    fs.writeFileSync(
      path.join(logDir, 'memory-service.ndjson'),
      `${hits.map((hit) => JSON.stringify(hit)).join('\n')}\n`,
    )
    const closed = Promise.withResolvers<void>()
    peer.close(() => closed.resolve())
    peer.closeAllConnections()
    await closed.promise
  }
}
