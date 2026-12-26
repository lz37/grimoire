import assert from 'node:assert/strict'

import { ProgramBudget } from 'arcanist'

import { object } from '../harness/arguments.ts'

import type { Produced, ResultEntry, ResultIndexStore, RpcPort } from 'arcanist'

import type { ProgramContext } from './program-types.ts'

type Call = (
  agent: string,
  tool: string,
  args: Record<string, unknown>,
  program?: ProgramContext,
) => Promise<Produced>

function size(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value))
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return object(value) ? value : undefined
}

/** Measure decoded RPC payloads, not framing, TCP traffic or filesystem overhead. */
export function resultTransfer(transport: RpcPort) {
  const index = new Map<string, readonly ResultEntry[]>()
  const store: ResultIndexStore = {
    load: (agent) => index.get(agent) ?? [],
    save: (agent, entries) => {
      index.set(agent, entries)
    },
  }
  const requests: {
    node: string
    method: string
    selector?: unknown
    responseBytes: number
    bodyBytes: number
  }[] = []
  let recording = false
  const rpc: RpcPort = {
    async request<T>(
      node: string,
      method: string,
      params: unknown,
      options?: Parameters<RpcPort['request']>[3],
    ) {
      const reply = await transport.request<T>(node, method, params, options)
      if (recording) {
        const record = recordOf(reply)
        const text = record?.['text']
        requests.push({
          node,
          method,
          selector: recordOf(params)?.['selector'],
          responseBytes: size(reply),
          bodyBytes: typeof text === 'string' ? Buffer.byteLength(text) : 0,
        })
      }
      return reply
    },
  }
  async function exercise(call: Call) {
    const agent = 'program'
    const display: { kind: string; bytes: number }[] = []
    const budget = new ProgramBudget({
      maxCalls: 6,
      maxBytes: 128_000,
      perNode: 1,
      perAgent: 2,
      perService: 1,
    })
    const run = async (kind: string, tool: string, args: Record<string, unknown>) => {
      const page = tool === 'read' && args.path !== '.'
      const output = await call(agent, tool, args, page ? { budget, maxBytes: 32_000 } : undefined)
      if (page) assert.deepEqual(output.program, { status: 'complete', value: output.value })
      assert(!output.isError, `${kind}: ${output.text?.slice(0, 300)}`)
      display.push({ kind, bytes: Buffer.byteLength(output.text ?? '') })
      return output
    }
    recording = true
    try {
      const receipts: NonNullable<NonNullable<Produced['execution']>['stored']>[] = []
      const entriesBefore = store.load(agent)
      for (const workspace of ['alpha', 'beta']) {
        // oxlint-disable-next-line no-await-in-loop -- produce receipts in asserted request order
        const output = await run('produce', 'shell', {
          target: `ws:${workspace}`,
          command: `awk 'BEGIN { for (i=1;i<=4096;i++) printf "${workspace}-%05d-0123456789abcdef\\n",i }'`,
        })
        const receipt = output.execution?.stored
        assert(receipt && receipt.target === 'result')
        assert.deepEqual(receipt.selector, ['-200'])
        receipts.push(receipt)
      }
      assert.notEqual(receipts[0].path, receipts[1].path)
      const entries = store.load(agent)
      assert.equal(entries.length, entriesBefore.length + 2)
      const delta = entries.filter((row) => receipts.some((receipt) => row.path === receipt.path))
      assert.equal(delta.length, 2)
      for (const row of delta) assert.match(row.storeId ?? '', /^[0-9a-f]{32}$/u)
      assert.notEqual(delta[0].storeId, delta[1].storeId)
      const storedBytes = delta.reduce((total, row) => total + row.bytes, 0)
      assert(storedBytes > 200_000 && size(delta) < 4096)
      const before = requests.length
      const list = await run('list', 'read', { target: 'result', path: '.' })
      assert.equal(requests.length, before, 'listing fetched a remote body or catalog')
      for (const receipt of receipts) assert(list.text?.includes(receipt.path))
      for (const [i, receipt] of receipts.entries()) {
        const workspace = i === 0 ? 'alpha' : 'beta'
        // oxlint-disable-next-line no-await-in-loop -- read pages in the asserted request order
        const tail = await run('tail', 'read', receipt)
        assert(
          tail.text?.includes(`${workspace}-04096-`) && !tail.text.includes(`${workspace}-00001-`),
        )
        // oxlint-disable-next-line no-await-in-loop -- first page follows the tail page
        const first = await run('first', 'read', { ...receipt, selector: ['1-1'] })
        assert(
          first.text?.includes(`${workspace}-00001-`) &&
            !first.text.includes(`${workspace}-00002-`),
        )
        const next = recordOf(first.value)?.['next_selector']
        assert.deepEqual(next, ['2-2'])
        // oxlint-disable-next-line no-await-in-loop -- next page continues from the first page selector
        const second = await run('next', 'read', { ...receipt, selector: next })
        assert(
          second.text?.includes(`${workspace}-00002-`) &&
            !second.text.includes(`${workspace}-00001-`),
        )
      }
      assert.deepEqual(
        requests.map(({ node, method, selector }) => [node, method, selector]),
        [
          ['sem-a', 'shell.run', undefined],
          ['sem-b', 'shell.run', undefined],
          ...['sem-a', 'sem-b'].flatMap((node) =>
            ['-200', '1-1', '2-2'].map((s) => [node, 'result.read', [s]]),
          ),
        ],
      )
      const metered = budget.snapshot()
      for (const node of ['sem-a', 'sem-b']) {
        const pages = requests.filter((r) => r.node === node && r.method === 'result.read')
        assert.equal(metered.nodes[node].dispatched, 3)
        assert.equal(
          metered.nodes[node].bytes,
          pages.reduce((sum, r) => sum + r.responseBytes, 0),
        )
      }
      const bodyBytes = requests.reduce((sum, r) => sum + r.bodyBytes, 0)
      assert(bodyBytes > 0 && bodyBytes < storedBytes / 4)
      return {
        storedBytes,
        indexJsonBytes: size(delta),
        pageTextBytes: bodyBytes,
        programBytes: metered.bytes,
        requests,
        display,
      }
    } finally {
      recording = false
      budget.close()
    }
  }
  return { rpc, store, exercise }
}
