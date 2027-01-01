import { describe, expect, it } from 'vitest'

import { isRecord } from '#arcanist/domain/json'
import { MemoryObservationStore } from '#arcanist/ports/types'
import { ProgramBudget } from '#arcanist/runtime/budget'
import { fsSource } from '#arcanist/sources/fs'

import { makeRpc, scope } from './protocol-fixtures.js'

import type { CallContext } from '#arcanist/tools/spec'

describe('fs source wire shape', () => {
  it('crosses the selector, never a window or a page budget', async () => {
    const { port, request } = makeRpc((_node, method) => {
      if (method === 'fs.stat') return { kind: 'file' }
      return {
        path: '/roots/dev/proj/src/a.ts',
        text: '100:a\n101:b',
        first_line: 1,
        last_line: 101,
        total_lines: 120,
        truncated: false,
        version: 'v1',
        resolved_as: 'literal',
      }
    })
    const source = fsSource(port)

    const outcome = await source.read(scope, 'src/a.ts', {
      selector: ['100-200'],
      mode: 'text',
    })

    expect(outcome.text).toBe('100:a\n101:b')
    expect(request).toHaveBeenLastCalledWith('dev', 'fs.read', {
      path: 'src/a.ts',
      workspace: 'proj',
      selector: ['100-200'],
    })
    // The old window fields and the hidden page budget are gone from the
    // request, not merely unused.
    const params: unknown = request.mock.calls.at(-1)?.[2]
    if (!isRecord(params)) throw new Error('fs.read params is not a record')
    expect(Object.keys(params).toSorted()).toEqual(['path', 'selector', 'workspace'])
  })

  it.each([
    { target: 'node:dev', path: '/home/dev/.agents/commands/new.md', place: { node: 'dev' } },
    { target: 'ws:proj', path: '.agents/commands/new.md', place: scope },
  ])(
    'only creates parents for a guarded resource write on $target',
    async ({ target, path, place }) => {
      const { port, request } = makeRpc(() => ({ path, version: 'new-file' }))
      const observations = new MemoryObservationStore()
      const budget = new ProgramBudget({
        maxCalls: 4,
        maxBytes: 4096,
        perAgent: 1,
        perNode: 1,
        perService: 1,
      })
      const call: CallContext = {
        agentId: 'writer',
        signal: new AbortController().signal,
        log: () => {},
        bridge: {
          budget,
          checkOrigin: () => {},
          files: { observations, origin: { target }, version: null, createParents: true },
        },
      }
      try {
        await fsSource(port, undefined, observations, call).write(place, path, 'initial')
        expect(observations.get(place, path)).toBe('new-file')
        expect(request.mock.calls.at(-1)?.[2]).toMatchObject({
          path,
          precondition: { kind: 'resource_absent' },
        })

        await fsSource(port).write(place, path, 'ordinary')
        expect(request.mock.calls.at(-1)?.[2]).toMatchObject({
          path,
          precondition: { kind: 'observed' },
        })
      } finally {
        budget.close()
      }
    },
  )

  it('omits an unset search root so the node resolves the default', async () => {
    const page = { text: '', first_line: 1, last_line: 0, total_lines: 0, truncated: false }
    const { port, request } = makeRpc((_node, method) =>
      method === 'search.glob'
        ? { path: '/roots/dev/proj', matches: [], total: 0, page }
        : { path: '/roots/dev/proj', rows: { mode: 'content', matches: [] }, total: 0, page },
    )
    const source = fsSource(port)

    await source.glob(scope, undefined, '*.ts')
    expect(request).toHaveBeenLastCalledWith('dev', 'search.glob', {
      pattern: '*.ts',
      workspace: 'proj',
    })

    await source.grep({ node: 'dev' }, undefined, 'x', { mode: 'content' })
    expect(request).toHaveBeenLastCalledWith('dev', 'search.grep', { pattern: 'x' })
  })
})
