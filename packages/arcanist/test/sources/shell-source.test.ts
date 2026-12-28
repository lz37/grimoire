import { describe, expect, it } from 'vitest'

import { shellSource } from '#arcanist/sources/shell'

import { makeRpc, registerStored, scope, storedPath, storedReadHint } from './protocol-fixtures.js'

describe('shell source', () => {
  it('runs and starts jobs', async () => {
    const { port, request } = makeRpc((_node, method) => {
      if (method === 'shell.start') {
        return { resolved_as: 'bash', id: '3-1k', workdir: '/roots/dev/proj/src' }
      }
      return {
        resolved_as: 'bash',
        tail: { stdout: 'ok', stderr: '' },
        facts: {
          bytes_seen: 2,
          bytes_kept: 2,
          total_lines: 1,
          head_dropped: false,
          partial_first_line: false,
          source_complete: true,
          exit_code: 0,
        },
      }
    })
    const source = shellSource(port, registerStored)

    const run = await source.run(scope, {
      workdir: 'src',
      command: 'true',
      timeoutMs: 120_000,
    })
    expect(run.text).toBe('[exit 0]\nok\nShell state is not retained on this node/interpreter.')

    const bg = await source.run(scope, {
      workdir: 'src',
      command: 'sleep 1',
      runInBackground: true,
      timeoutMs: 120_000,
    })
    expect(bg.text).toContain('started 3-1k')
    expect(bg.text).toContain(`read with ${storedReadHint(['-200'])}`)
    // The id is the job's stored result: one name for `job`, `result` and the
    // `job_finished` notice.
    expect(bg.value).toMatchObject({ id: '3-1k', resolved_as: 'bash' })
    expect(bg.execution).toEqual({
      target: 'ws:proj',
      stored: { target: 'result', path: storedPath, selector: ['-200'] },
    })
    expect(run.execution).toEqual({ target: 'ws:proj' })

    // A description is job metadata: the background start carries it, while a
    // foreground run has no job to attach it to and its wire params stay as
    // they were.
    await source.run(scope, {
      workdir: 'src',
      command: 'sleep 2',
      runInBackground: true,
      timeoutMs: 120_000,
      description: 'wait a moment',
    })
    expect(request).toHaveBeenCalledWith('dev', 'shell.start', {
      command: 'sleep 2',
      workdir: 'src',
      max_bytes: 50 * 1024,
      workspace: 'proj',
      description: 'wait a moment',
    })

    // The foreground wire takes the operation's default budget explicitly.
    expect(request).toHaveBeenNthCalledWith(1, 'dev', 'shell.run', {
      command: 'true',
      workdir: 'src',
      timeout_ms: 120_000,
      max_bytes: 50 * 1024,
      workspace: 'proj',
    })

    await source.run(scope, {
      workdir: 'src',
      command: 'true',
      timeoutMs: 5,
      description: 'ignored by a foreground run',
    })
    expect(request).toHaveBeenLastCalledWith('dev', 'shell.run', {
      command: 'true',
      workdir: 'src',
      timeout_ms: 5,
      max_bytes: 50 * 1024,
      workspace: 'proj',
    })
  })

  it('keeps foreground facts without an address when registration is unavailable', async () => {
    const { port } = makeRpc((_node, method) =>
      method === 'shell.start'
        ? { resolved_as: 'bash', id: '3-1k', workdir: '/roots/dev/proj' }
        : {
            resolved_as: 'bash',
            id: '3-1k',
            tail: { stdout: 'ok', stderr: '' },
            facts: {
              bytes_seen: 2,
              bytes_kept: 2,
              total_lines: 1_200,
              head_dropped: false,
              partial_first_line: false,
              source_complete: true,
              exit_code: 0,
            },
          },
    )
    const source = shellSource(port)

    const run = await source.run(scope, { command: 'true', timeoutMs: 120_000 })
    expect(run.value).not.toHaveProperty('id')
    expect(run.execution).toMatchObject({
      target: 'ws:proj',
      storageError: 'result_unavailable',
    })
    expect(run.execution?.stored).toBeUndefined()
    expect(run.text).toContain('[exit 0]')
    expect(run.text).toContain(
      '1200 lines stored; execution accepted; result registration unavailable. Do not repeat the operation.',
    )
    expect(run.text).not.toContain('3-1k')

    const bg = await source.run(scope, {
      command: 'sleep 1',
      runInBackground: true,
      timeoutMs: 120_000,
    })
    expect(bg.value).toMatchObject({ id: '3-1k' })
    expect(bg.execution).toMatchObject({
      target: 'ws:proj',
      storageError: 'result_unavailable',
    })
    expect(bg.execution?.stored).toBeUndefined()
    expect(bg.text).not.toContain('read {')
  })

  it('leaves an omitted workdir absent for the node to resolve', async () => {
    const { port, request } = makeRpc(() => ({
      resolved_as: 'bash',
      tail: { stdout: 'ok', stderr: '' },
      facts: {
        bytes_seen: 2,
        bytes_kept: 2,
        total_lines: 1,
        head_dropped: false,
        partial_first_line: false,
        source_complete: true,
        exit_code: 0,
      },
    }))
    const source = shellSource(port)

    await source.run(scope, { command: 'true', timeoutMs: 120_000 })
    expect(request).toHaveBeenLastCalledWith('dev', 'shell.run', {
      command: 'true',
      timeout_ms: 120_000,
      max_bytes: 50 * 1024,
      workspace: 'proj',
    })

    await source.run({ node: 'dev' }, { command: 'true', timeoutMs: 120_000 })
    expect(request).toHaveBeenLastCalledWith('dev', 'shell.run', {
      command: 'true',
      timeout_ms: 120_000,
      max_bytes: 50 * 1024,
    })
  })
})
