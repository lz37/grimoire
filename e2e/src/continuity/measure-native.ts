import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { inputItems } from '../compact/protocol.ts'
import { object } from '../harness/arguments.ts'

const cases = [
  { id: 'n1a-auto-replay-resume', restored: 4 },
  { id: 'n1b-explicit-ordered-window', restored: 6 },
  { id: 'n2-codex-compaction-resume', restored: 9 },
] as const

async function jsonl(path: string): Promise<unknown[]> {
  const text = await readFile(path, 'utf8')
  return text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as unknown)
}

/** Derived only from a known synthetic acceptance run, never a user's session or provider usage. */
export async function measureNative(root: string) {
  return Promise.all(
    cases.map(async ({ id, restored }) => {
      const dir = join(root, id)
      const checks: unknown = JSON.parse(await readFile(join(dir, 'checks.json'), 'utf8'))
      assert(
        Array.isArray(checks) &&
          checks.length > 0 &&
          checks.every((row: unknown) => object(row) && row['ok'] === true),
        'Native acceptance did not pass',
      )
      const requests = (await jsonl(join(dir, 'provider-requests.ndjson'))).map((row, seq) => {
        assert(
          object(row) &&
            row['seq'] === seq &&
            object(row['body']) &&
            typeof row['rawBody'] === 'string',
          'Invalid synthetic native capture',
        )
        return {
          items: inputItems(row['body']),
          endpoint: row['endpoint'],
          bytes: Buffer.byteLength(row['rawBody']),
        }
      })
      const first = requests[0]
      const replayed = requests[restored]
      assert(
        first && replayed && replayed.items.some((item) => item.type === 'compaction'),
        'Native restore row lacks an opaque checkpoint',
      )
      const checkpointEventMs: number[] = []
      const starts = new Map<string, number>()
      for (const row of await jsonl(join(dir, 'sdk-boot-1.jsonl'))) {
        if (!object(row) || row['method'] !== 'session.event' || !object(row['params'])) continue
        const event = row['params']['event']
        if (!object(event) || !object(event['data']) || typeof event['time'] !== 'number') continue
        const metadata = event['data']
        const key = metadata['compactionId']
        if (typeof key !== 'string') continue
        if (event['type'] === 'compaction/start') starts.set(key, event['time'])
        if (event['type'] === 'compaction/end' && metadata['error'] === undefined) {
          const start = starts.get(key)
          assert(
            start !== undefined && event['time'] >= start,
            'Native commit has no matching start',
          )
          checkpointEventMs.push(event['time'] - start)
          starts.delete(key)
        }
      }
      assert(checkpointEventMs.length > 0)
      let commonInputPrefixItems = 0
      while (
        commonInputPrefixItems < Math.min(first.items.length, replayed.items.length) &&
        JSON.stringify(first.items[commonInputPrefixItems]) ===
          JSON.stringify(replayed.items[commonInputPrefixItems])
      )
        commonInputPrefixItems++
      return {
        scenario: id,
        checks: checks.length,
        requestBytes: {
          first: first.bytes,
          afterRestart: replayed.bytes,
          total: requests.reduce((n, row) => n + row.bytes, 0),
        },
        requests: requests.length,
        dedicatedCompactRequests: requests.filter(
          ({ endpoint, items }) =>
            endpoint === 'compact' || items.some((item) => item.type === 'compaction_trigger'),
        ).length,
        restoredItems: replayed.items.length,
        commonInputPrefixItems,
        checkpointEventMs,
        estimatedTokens: null,
      }
    }),
  )
}
