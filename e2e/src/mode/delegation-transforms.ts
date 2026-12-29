import assert from 'node:assert/strict'
import net from 'node:net'

import type { ScriptedTransforms } from '../harness/scripted.ts'

let barrierId: string | undefined

export const transforms: ScriptedTransforms = {
  async startNoticeBarrier() {
    // Teardown closes the provider's sockets, so the fixture job cannot outlive the run.
    const server = net.createServer((socket) => {
      socket.on('error', () => socket.destroy())
    })
    const ready = Promise.withResolvers<void>()
    server.once('error', ready.reject)
    server.listen(0, '127.0.0.1', ready.resolve)
    await ready.promise
    const address = server.address()
    assert(address !== null && typeof address !== 'string')
    return {
      tool: 'shell',
      args: {
        target: '$OPEN_TARGET',
        command: `IFS= read -r line </dev/tcp/127.0.0.1/${address.port}`,
        workdir: '.',
        run_in_background: true,
      },
    }
  },
  delegateWithNoticeBarrier({ input, latest }) {
    const shell = latest.find(({ tool }) => tool === 'shell')
    barrierId = /^started (\S+) \(/u.exec(shell?.content ?? '')?.[1]
    assert(barrierId !== undefined, 'the parent notice barrier did not start')
    return { tool: 'subagent', args: input }
  },
  waitForManagedPair({ results }) {
    const ids = results
      .filter(({ tool }) => tool === 'subagent' || tool === 'subagent_fork')
      .flatMap(({ content }) => {
        const received = /^started subagent (session-[\w-]+) \(/u.exec(content)?.[1]
        return received === undefined ? [] : [received]
      })
    assert.equal(ids.length, 2, 'expected one fork and one clean delegation')
    return { tool: 'wait', args: { subagents: ids, timeout_ms: 12_000 } }
  },
  reportInheritedMarker({ input, messages, results }) {
    assert(typeof input === 'object' && input !== null)
    assert('marker' in input && typeof input.marker === 'string')
    assert('relay' in input && typeof input.relay === 'string')
    const { marker, relay } = input
    const history = messages.find(
      ({ role, content }) => role === 'user' && content.includes(marker),
    )
    if (history === undefined || !results.some(({ tool }) => tool === 'get_default_target')) {
      return { text: 'No shareable prefix reached the child.' }
    }
    const relayed = messages.some(({ role, content }) => role === 'user' && content.includes(relay))
    const received = history.content.match(/Earlier user marker: ([\w-]+)\./u)?.[1]
    return {
      text: `Inherited marker: ${received}. ${relayed ? 'Relay received.' : 'Relay absent.'}`,
    }
  },
  waitForGuardNotice({ messages, results }) {
    const shell = results.find(({ tool }) => tool === 'shell')
    const guard = /^started (\S+) \(/u.exec(shell?.content ?? '')?.[1]
    assert(guard !== undefined && barrierId !== undefined)
    const seen = messages.some(
      ({ role, content }) =>
        role === 'user' && content.startsWith(`[job finished] job ${guard} finished`),
    )
    // Waiting only for the guard can return before the host injects its notice.
    // The parent-owned job stays pending and sends no notices to the child.
    const jobs = [{ id: guard }]
    if (!seen) jobs.push({ id: barrierId })
    return { tool: 'wait', args: { jobs, mode: 'all', timeout_ms: 6000 } }
  },
}
