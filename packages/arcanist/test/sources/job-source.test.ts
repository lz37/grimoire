import { describe, expect, it, vi } from 'vitest'

import { jobSource } from '#arcanist/sources/job'

import { makeRpc } from './protocol-fixtures.js'

import type { RequestBinding } from 'sigil'

import type { RpcPort } from '#arcanist/ports/types'

describe('job source', () => {
  it('asks for neutral facts once, forwards one node view, and kills by id', async () => {
    const listed = {
      id: '3-1k',
      kind: 'bash',
      label: 'x',
      status: 'running',
      started_at: 1,
      bytes: 64,
      lines: 2,
    }
    const page = {
      text: '| Target | Job | Status |\n| --- | --- | --- |\n| ws:proj | 3-1k | running |',
      first_line: 1,
      last_line: 3,
      total_lines: 3,
      truncated: true,
      next_selector: ['folded:3-'],
    }
    const { port, request } = makeRpc((_node, method, params) => {
      if (method === 'job.list') {
        // A view request names the target and the selector; the neutral request
        // carries neither and answers the complete retained facts.
        return params !== null && typeof params === 'object' && 'view' in params
          ? { jobs: [listed], total: 9, page }
          : { jobs: [listed], total: 9 }
      }
      return { outcome: 'cancellation-requested', job: listed }
    })
    const source = jobSource(port)

    const jobs = await source.list({ node: 'dev' })
    expect(jobs.map((row) => row.id)).toEqual(['3-1k'])
    expect(request).toHaveBeenNthCalledWith(1, 'dev', 'job.list', {})

    // The node's page is the answer: the source forwards its rows and fields
    // without re-rendering or re-selecting anything.
    const viewed = await source.view({ node: 'dev', target: 'ws:proj', selector: ['folded:1-3'] })
    expect(viewed).toEqual({ jobs: [listed], total: 9, page })
    expect(request).toHaveBeenNthCalledWith(2, 'dev', 'job.list', {
      view: { target: 'ws:proj', selector: ['folded:1-3'] },
    })

    // The id is the job's result, so killing is addressed by it and the node
    // travels in the scope rather than inside the id.
    const killed = await source.kill({ node: 'dev', id: '3-1k' })
    expect(killed.text).toBe('cancellation requested for 3-1k')
    expect(killed.value).toMatchObject({ outcome: 'cancellation-requested', job: { id: '3-1k' } })
    expect(request).toHaveBeenLastCalledWith('dev', 'job.kill', { id: '3-1k' })
  })

  it('keeps the captured binding in transport options and leaves wire params untouched', async () => {
    const listed = {
      id: '3-1k',
      kind: 'bash',
      label: 'x',
      status: 'running',
      started_at: 1,
      bytes: 64,
      lines: 2,
    }
    const page = {
      text: '1:No jobs.',
      first_line: 1,
      last_line: 1,
      total_lines: 1,
      truncated: false,
    }
    const request = vi.fn(async (_node: string, method: string) => {
      if (method === 'job.kill') {
        return { outcome: 'cancellation-requested', job: listed }
      }
      return { jobs: [listed], total: 1, page }
    })
    const source = jobSource({ request } as unknown as RpcPort)
    const binding: RequestBinding = {
      node_id: 'node-1',
      workspace: 'proj',
      registration: 'reg-1',
    }

    await source.list({ node: 'dev' }, binding)
    expect(request).toHaveBeenLastCalledWith('dev', 'job.list', {}, { binding })

    await source.view({ node: 'dev', target: 'ws:proj', selector: ['folded:1-3'] }, binding)
    expect(request).toHaveBeenLastCalledWith(
      'dev',
      'job.list',
      { view: { target: 'ws:proj', selector: ['folded:1-3'] } },
      { binding },
    )

    await source.kill({ node: 'dev', id: '3-1k' }, binding)
    expect(request).toHaveBeenLastCalledWith('dev', 'job.kill', { id: '3-1k' }, { binding })
  })

  it('reports an already finished job without claiming it was signalled', async () => {
    const finished = {
      id: '3-2k',
      kind: 'bash',
      label: 'x',
      status: 'completed',
      started_at: 1,
      finished_at: 2,
      bytes: 64,
      lines: 2,
      detail: 'exit 0',
    }
    const { port, request } = makeRpc(() => ({ outcome: 'already-finished', job: finished }))
    const source = jobSource(port)

    const result = await source.kill({ node: 'dev', id: '3-2k' })

    expect(result.text).toBe('3-2k had already finished; nothing was signalled — exit 0')
    expect(result.value).toEqual({ outcome: 'already-finished', job: finished })
    expect(request).toHaveBeenCalledExactlyOnceWith('dev', 'job.kill', { id: '3-2k' })
  })
})
