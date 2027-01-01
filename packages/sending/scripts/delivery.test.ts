import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { createMemoryService, pendingMemoryReceipts } from 'legendlore'
import { Pool } from 'pg'

import { concurrentRecovery, identity, interrupt, open, settings } from './client.ts'

import type { MemoryResult } from 'legendlore'

async function endpoint() {
  const writes = new Set<string>()
  const control = { drop: false, down: false, submitted: 0, status: 'processing', versions: 0 }
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const reply = (data: unknown) =>
      res.setHeader('content-type', 'application/json').end(JSON.stringify(data))
    if (control.down) {
      res.writeHead(503).end()
      return
    }
    if (url.pathname === '/version') {
      control.versions++
      res.setHeader('connection', 'close')
      reply({ api_version: '1.3.0', features: { observations: false } })
      return
    }
    if (req.method === 'POST' && url.pathname === '/v1/default/banks/continuity/memories') {
      let input = ''
      req
        .setEncoding('utf8')
        .on('data', (chunk) => {
          input += chunk
        })
        .on('end', () => {
          const payload: unknown = JSON.parse(input)
          assert(
            typeof payload === 'object' &&
              payload !== null &&
              'operation_id' in payload &&
              typeof payload.operation_id === 'string',
          )
          const operationId = payload.operation_id
          writes.add(operationId)
          control.submitted++
          if (control.drop) {
            res.destroy()
            return
          }
          reply({
            success: true,
            bank_id: 'continuity',
            async: true,
            items_count: 1,
            operation_id: operationId,
          })
        })
      return
    }
    const id = url.pathname.split('/').at(-1)
    if (id && url.pathname.includes('/operations/') && writes.has(id)) {
      reply({ operation_id: id, operation_type: 'retain', status: control.status })
      return
    }
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address === 'object')
  return {
    url: 'http://127.0.0.1:' + address.port,
    control,
    writes,
    async pause() {
      const stopped = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await stopped
    },
    async resume() {
      server.listen(address.port, '127.0.0.1')
      await once(server, 'listening')
    },
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}

function receipt(result: MemoryResult) {
  assert(result.id && result.revision)
  return { id: result.id, revision: result.revision }
}
const postgres = process.env.SENDING_TEST_POSTGRES_URL
const child = { ...identity, canWrite: false }
const retain = { action: 'retain', text: 'non-indexed delivery payload' } as const
const disconnect = (): never => {
  throw new Error('Connection interrupted')
}

for (const backend of ['pglite', 'postgres']) {
  const connectionString = backend === 'postgres' ? postgres : undefined
  void test(
    'durable retain, recovery and fenced dispatch: ' + backend,
    { skip: backend === 'postgres' && !connectionString, timeout: 60000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'continuity-'))
      const deployment = 'Acceptance-' + randomUUID()
      const remote = await endpoint()
      const config = settings(remote.url)
      const receipts = () => pendingMemoryReceipts(root)
      const drained = () => !receipts().length
      const queue = await open(root, deployment, connectionString)
      const admin = connectionString && new Pool({ connectionString })
      t.after(async () => {
        remote.close()
        await queue.stop()
        if (admin) {
          await admin.query('DROP SCHEMA IF EXISTS "gq' + deployment + '" CASCADE')
          await admin.end()
        }
        await rm(root, { recursive: true, force: true })
      })
      const refused = createMemoryService(root, config, interrupt(queue, 'offline', disconnect))
      await assert.rejects(refused.execute(identity, retain), { code: 'upstream_error' })
      refused.close()
      assert.deepEqual(receipts(), [])
      const submitting = createMemoryService(root, config, interrupt(queue, 'lost', disconnect))
      const accepted = await submitting.execute(identity, retain)
      assert.equal(accepted.status, 'accepted')
      assert.equal(remote.control.submitted, 1)
      submitting.close()
      const store = createMemoryService(root, config, queue)
      assert.equal((await store.status(identity, receipt(accepted).id)).status, 'processing')
      remote.control.drop = true
      const lost = await store.execute(identity, retain)
      assert.equal(lost.status, 'pending_verify')
      remote.control.drop = false
      assert.equal((await store.status(identity, receipt(lost).id)).status, 'processing')
      remote.control.status = 'failed'
      for (const { id } of receipts())
        // oxlint-disable-next-line no-await-in-loop -- Each receipt status reconciles in order against the shared provider state.
        assert.equal((await store.status(identity, id)).status, 'failed')
      assert.equal(remote.control.submitted, 2)
      assert(drained())
      remote.control.down = true
      const pending = await store.execute(identity, retain)
      assert.equal(pending.status, 'pending_sync')
      const { id, revision } = receipt(pending)
      await assert.rejects(queue.prepareSwitch(drained), { code: 'switch_blocked' })
      assert.equal((await store.status(child, id)).status, 'pending_sync')
      await assert.rejects(store.execute(child, retain), { code: 'target_denied' })
      await assert.rejects(store.status({ ...identity, space: 'other' }, id), { code: 'gone' })
      await assert.rejects(store.status(identity, id, randomUUID()), {
        code: 'precondition_failed',
      })
      const deletion = { action: 'memory_delete', scope: 'source', id, revision } as const
      const direct = createMemoryService(root, config)
      try {
        assert.equal((await direct.execute(identity, deletion)).status, 'pending_delete')
        assert.equal((await direct.status(identity, id)).status, 'pending_delete')
      } finally {
        direct.close()
      }
      const interrupted = createMemoryService(root, config, interrupt(queue, 'cancel', disconnect))
      try {
        assert.equal((await interrupted.execute(identity, deletion)).status, 'pending_delete')
      } finally {
        interrupted.close()
      }
      assert(!drained())
      store.close()
      await queue.stop()
      const cleanupQueue = await open(root, deployment, connectionString)
      const cleanup = createMemoryService(root, config, cleanupQueue)
      try {
        assert.equal((await cleanup.status(identity, id)).status, 'deleted')
        assert.equal((await cleanup.execute(identity, deletion)).status, 'deleted')
        assert(drained())
        await cleanupQueue.prepareSwitch(drained)
      } finally {
        cleanup.close()
        await cleanupQueue.stop()
      }
      remote.control.down = false
      assert.equal(remote.control.submitted, 2)
      for (const stage of ['admission', 'claim', 'ack']) {
        const before: number = remote.control.submitted
        const exiting = spawn(
          process.execPath,
          [
            fileURLToPath(new URL('./client.ts', import.meta.url)),
            root,
            deployment,
            remote.url,
            stage,
          ],
          {
            env: {
              PATH: process.env.PATH,
              HOME: root,
              TMPDIR: root,
              SENDING_TEST_POSTGRES_URL: connectionString,
            },
            stdio: ['ignore', 'ignore', 'inherit'],
          },
        )
        // oxlint-disable-next-line no-await-in-loop -- The interrupted client must exit before the next stage reopens the queue.
        const code: unknown = (await once(exiting, 'close'))[0]
        assert.equal(code, 77, stage)
        const queued = receipts()
        assert.equal(queued.length, 1)
        const entry = queued[0]
        assert(entry)
        // oxlint-disable-next-line no-await-in-loop -- Reopen the queue only after the interrupted client process has exited.
        const next = await open(root, deployment, connectionString)
        const resumed = createMemoryService(root, config, next)
        try {
          if (stage !== 'ack') {
            const untrusted = createMemoryService(
              root,
              {
                ...config,
                options: { ...config.options, sourceKey: 'unrelated-test-domain' },
              },
              next,
            )
            try {
              // oxlint-disable-next-line no-await-in-loop -- The untrusted authorization check must settle before resuming the valid receipt.
              await assert.rejects(untrusted.status(identity, entry.id), { code: 'gone' })
            } finally {
              untrusted.close()
            }
            // oxlint-disable-next-line no-await-in-loop -- Each resumed status check advances the same pending receipt before the next check.
            assert.equal((await resumed.status(child, entry.id)).status, 'pending_sync')
            assert.equal(
              // oxlint-disable-next-line no-await-in-loop -- The replacement binding check follows the same receipt transition.
              (await resumed.status({ ...identity, binding: 'replacement' }, entry.id)).status,
              'pending_sync',
            )
            assert.equal(remote.control.submitted, before)
            if (stage === 'claim') {
              const concurrent = createMemoryService(root, config, concurrentRecovery(next))
              try {
                // oxlint-disable-next-line no-await-in-loop -- Both concurrent recovery probes settle before advancing this stage.
                const replies = await Promise.all([
                  concurrent.status(identity, entry.id),
                  concurrent.status(identity, entry.id),
                ])
                assert(replies.every(({ status }) => status === 'pending_sync'))
              } finally {
                concurrent.close()
              }
              // oxlint-disable-next-line no-await-in-loop -- Wait out the retry delay before checking that the recovered claim advanced.
              await delay(1100)
            }
            // oxlint-disable-next-line no-await-in-loop -- The accepted status follows the retry delay and concurrent probe assertions.
            assert.equal((await resumed.status(identity, entry.id)).status, 'accepted')
          }
          // oxlint-disable-next-line no-await-in-loop -- The final failed status follows the claimed and accepted transitions for this stage.
          assert.equal((await resumed.status(identity, entry.id)).status, 'failed')
          assert.equal(remote.control.submitted, before + 1)
          assert.equal(remote.writes.size, remote.control.submitted)
          assert(drained())
          if (admin) {
            // oxlint-disable-next-line no-await-in-loop -- The admin cleanup query runs after the resumed receipt reaches its terminal status.
            const result = await admin.query('SELECT data, output FROM "gq' + deployment + '".job')
            assert.deepEqual(result.rows, [])
          }
          // oxlint-disable-next-line no-await-in-loop -- The drained switch check runs after the queue has no receipt rows for this stage.
          await next.prepareSwitch(drained)
        } finally {
          resumed.close()
          // oxlint-disable-next-line no-await-in-loop -- Stop the reopened queue before the next interrupted stage starts.
          await next.stop()
        }
      }
    },
  )

  void test(
    'proven refusal, cancelled preflight, and an offline acknowledgement: ' + backend,
    { skip: backend === 'postgres' && !connectionString, timeout: 25000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'continuity-faults-'))
      const deployment = 'Delivery-' + randomUUID()
      const remote = await endpoint()
      const queue = await open(root, deployment, connectionString)
      const config = settings(remote.url)
      const store = createMemoryService(root, config, queue)
      const admin = connectionString && new Pool({ connectionString })
      t.after(async () => {
        store.close()
        remote.close()
        await queue.stop()
        if (admin) {
          await admin.query('DROP SCHEMA IF EXISTS "gq' + deployment + '" CASCADE')
          await admin.end()
        }
        await rm(root, { recursive: true, force: true })
      })

      let stopped = false
      const refuse = {
        ...identity,
        async verify() {
          this.check()
          if (!stopped && remote.control.versions > 0) {
            // Discovery succeeded; stop listening before the SDK dispatches its write.
            stopped = true
            await remote.pause()
          }
        },
      }
      const pending = await store.execute(refuse, retain)
      assert(stopped)
      assert.equal(pending.status, 'pending_sync')
      const { id } = receipt(pending)
      assert.equal(remote.control.submitted, 0)
      await remote.resume()
      await delay(1100)
      for (let index = 0; index < 3; index++) {
        const cancelled = new AbortController()
        let verified = 0
        // oxlint-disable-next-line no-await-in-loop -- Each cancelled preflight iteration settles before resetting its abort controller.
        await assert.rejects(
          store.status(
            {
              ...identity,
              signal: cancelled.signal,
              async verify() {
                if (++verified === 2) cancelled.abort()
                this.check()
              },
            },
            id,
          ),
          { code: 'cancelled' },
        )
        // oxlint-disable-next-line no-await-in-loop -- The unauthorized status check follows the cancelled preflight and observes the same pending receipt.
        assert.equal((await store.status(child, id)).status, 'pending_sync')
        assert.equal(remote.control.submitted, 0)
      }
      assert.equal((await store.status(identity, id)).status, 'accepted')
      assert.equal(remote.control.submitted, 1)

      const ackOffline = createMemoryService(
        root,
        config,
        interrupt(queue, 'ack', async () => {
          await queue.stop()
          return disconnect()
        }),
      )
      let offlineId: string
      try {
        const result = await ackOffline.execute(identity, retain)
        assert.equal(result.status, 'accepted')
        offlineId = receipt(result).id
        assert.equal(remote.control.submitted, 2)
        assert.equal((await ackOffline.status(identity, offlineId)).status, 'processing')
      } finally {
        ackOffline.close()
      }

      const reopened = await open(root, deployment, connectionString)
      const resumed = createMemoryService(root, config, reopened)
      try {
        remote.control.status = 'failed'
        assert.equal((await resumed.status(identity, id)).status, 'failed')
        assert.equal((await resumed.status(identity, offlineId)).status, 'failed')
        assert.equal(remote.control.submitted, 2)
        assert.equal(remote.writes.size, 2)
        await reopened.prepareSwitch(() => !pendingMemoryReceipts(root).length)
      } finally {
        resumed.close()
        await reopened.stop()
      }
    },
  )
}
