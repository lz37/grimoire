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
    return { tool: 'wait', args: { jobs, mode: 'all', timeout: 6000 } }
  },
}
