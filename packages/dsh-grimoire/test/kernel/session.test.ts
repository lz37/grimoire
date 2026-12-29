import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { connectFakeNode, keypair, waitFor } from 'sigil/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { asHostAgent, executeTool, startPlugin, toolExecution } from '../support/plugin.js'

import type { Json } from 'arcanist'
import type { FakeNode } from 'sigil/testing'

import type { PluginHost, PluginHostOptions, ToolResult } from '../support/plugin.js'

// Windows boots a fresh AppContainer kernel in ~2.5s per agent in the VM.
const windows = process.platform === 'win32'
const nativeTimeout = windows ? 30_000 : 5_000
const heavyTimeout = windows ? 30_000 : 15_000
const kernelWait = windows ? 10_000 : 2_000

let host: PluginHost
let node: FakeNode | undefined

async function setup(codeMode?: PluginHostOptions['codeMode']) {
  const keys = keypair()
  host = await startPlugin({
    trusted: [{ name: 'alpha', key: keys.publicKey }],
    agents: ['a', 'b', 'c'],
    codeMode,
  })
  return keys
}

afterEach(async () => {
  node?.close()
  node = undefined
  await host?.close()
}, nativeTimeout)

async function invoke(
  agent: string,
  name: string,
  args: object,
  signal = new AbortController().signal,
): Promise<ToolResult<Json>> {
  const tool = host.tool(agent, name)!
  return executeTool<Json>(tool, args, toolExecution(host.agent(agent), signal))
}

function run(
  code: string,
  agent = 'a',
  options: { timeout_ms?: number; reset?: boolean } = {},
  signal?: AbortSignal,
) {
  return invoke(agent, 'code_mode', { code, ...options }, signal)
}

async function step(owner: string) {
  const agent = asHostAgent(host.agent(owner)!)
  const prompt = createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'continue' }],
  })
  const decision = await host.events.waterfall(
    'agent/pre-step',
    {
      agent,
      messages: [prompt],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
      modelSelection: { provider: 'offline', model: 'scripted' },
    },
    async () => ({ kind: 'enter' as const, messages: [prompt] }),
  )
  if (decision.kind === 'reject') throw new Error('step rejected')
  return decision.messages.filter((message) => message.source.kind === 'grimoire-notice')
}

const shell = `target('node:alpha').shell({command:'count'})`
const facts = {
  bytes_seen: 1,
  bytes_kept: 1,
  total_lines: 1,
  head_dropped: false,
  partial_first_line: false,
  source_complete: true,
  exit_code: 0,
}

function answer(which: FakeNode, index: number) {
  const request = which.requests[index]
  expect(request.method).toBe('shell.run')
  const stdout = String(index + 1)
  which.send({
    type: 'response',
    id: request.id,
    ok: true,
    result: {
      resolved_as: 'bash',
      tail: { stdout, stderr: '' },
      facts,
      program: { status: 'complete', value: { stdout, stderr: '', exit_code: 0 } },
    },
  })
}

// The plugin, Arcanist, wire, isolated executable, compiler, and storage are real.
// Only the remote RPC clock is controlled, to fix admission and settlement order.
describe('Code Mode through the installed agent tool', { timeout: nativeTimeout }, () => {
  it('still refuses a new worker if isolation disappears after required startup', async () => {
    await setup({ enabled: true })
    const missing = mkdtempSync(join(tmpdir(), 'grimoire-kernel-missing-'))
    vi.stubEnv('PATH', '')
    if (process.platform === 'win32') vi.stubEnv('CARGO_TARGET_DIR', missing)
    try {
      const reply = await run('return 42')
      expect(reply.isError).toBe(true)
      expect(reply.value).toMatchObject({ code: 'code_mode_unavailable' })
    } finally {
      vi.unstubAllEnvs()
      rmSync(missing, { recursive: true, force: true })
    }
  })

  it('preserves lexical scope through exceptions, compaction, target changes and erased types', async () => {
    await setup()
    const first = await run(
      'type N = number; let x: N = 2; const old = () => x; function f<T>(v:T) { return v }; return f<N>(x)',
    )
    expect(first.value, JSON.stringify(first.content)).toBe(2)
    host.agent('a')!.emit('compaction/end')
    await invoke('a', 'set_default_target', { target: 'global' })
    expect((await run('x += 2; const y: N = f<N>(x); throw Error("after mutation")')).isError).toBe(
      true,
    )
    expect((await run('const x = 10; return [old(), x, y]')).value).toEqual([4, 10, 4])
    expect((await run('let x = 2; let x = 3; return x')).isError).toBe(true)
    expect((await run('const x = x; return x')).isError).toBe(true)
    expect((await run('return typeof old', 'b')).value).toBe('undefined')
    expect((await run('return typeof old', 'a', { reset: true })).value).toBe('undefined')
    const opaque = await run('return {result_id: "not-a-handle",next_selector:["2-"]}')
    expect(opaque.value).toEqual({ result_id: 'not-a-handle', next_selector: ['2-'] })
    expect(opaque.execution).toBeUndefined()
  })

  it(
    'counts over 256 actual effects both within one script and across cells without replay',
    async () => {
      const keys = await setup()
      const peer: FakeNode = (node = connectFakeNode({
        url: host.url,
        keys,
        answer: () => answer(peer, peer.requests.length - 1),
      }))
      await peer.welcome
      expect(
        (
          await run(
            `let n = 0; for(let i=0;i<257;i++){n = Number((await ${shell}).stdout)}; return n`,
          )
        ).value,
      ).toBe(257)
      for (let i = 0; i < 257; ++i) {
        // oxlint-disable-next-line no-await-in-loop -- each cell observes the state advanced by the previous one
        const result = await run(`n += 1; return [n,(await ${shell}).stdout]`)
        expect(result.value).toEqual([i + 258, String(i + 258)])
      }
      expect(peer.requests).toHaveLength(514)
    },
    heavyTimeout,
  )

  it('drains outstanding calls before the next cell, expires queued work, and isolates independent agents', async () => {
    const keys = await setup({ totalMiB: 512, concurrency: 2 })
    const peer = (node = connectFakeNode({ url: host.url, keys, answer: () => {} }))
    await peer.welcome
    const first = run(`let phase = 1; ${shell}.then(() => {phase = 9}); return 'first'`)
    await waitFor(() => peer.requests.length === 1, kernelWait)
    const expired = run(`phase = -1; await ${shell}`, 'a', { timeout_ms: 15 })
    const next = run('return ++phase')
    expect((await run('return 123', 'b')).value).toBe(123)
    expect((await expired).value).toMatchObject({ code: 'timeout', dispatched: false })
    answer(peer, 0)
    expect((await first).content[0].text).toContain('1 outstanding')
    expect((await next).value).toBe(2)
    expect(peer.requests).toHaveLength(1)
  })

  it('withdraws the fifth same-service call still waiting for a host slot when the script returns', async () => {
    const keys = await setup()
    const peer = (node = connectFakeNode({ url: host.url, keys, answer: () => {} }))
    await peer.welcome
    const result = run(`for (let i = 0; i < 5; ++i) ${shell}; return 'sent'`)
    await waitFor(() => peer.requests.length === 4, kernelWait)
    for (let i = 0; i < 4; ++i) answer(peer, i)
    expect((await result).content[0].text).toContain('1 queued calls not started')
    expect(peer.requests.map((request) => request.method)).toEqual(Array(4).fill('shell.run'))
  })

  it('preserves a produced outer body when draining a slow unawaited call times out', async () => {
    const keys = await setup()
    const peer = (node = connectFakeNode({ url: host.url, keys, answer: () => {} }))
    await peer.welcome
    await run('return 1')
    const result = await run(`${shell}; return 'body\\n'.repeat(14000) + 'drain-tail'`, 'a', {
      timeout_ms: 350,
    })
    expect(result.value).toMatchObject({ code: 'code_mode_timeout', stored: true })
    const path = result.execution!.stored!.path
    const tail = await invoke('a', 'read', { target: 'result', path, selector: ['-1'] })
    expect(tail.content[0].text).toContain('drain-tail')
    expect(peer.requests).toHaveLength(1)
    await waitFor(() => peer.cancels.length === 1, kernelWait)
  })

  it('keeps cleanup deadlines on the originating cell rather than charging the following one', async () => {
    await setup()
    await run('const ready = true')
    const previous = run(`Promise.resolve().then(() => { while(true){} }); return 4`, 'a', {
      timeout_ms: 150,
    })
    const next = run('return ready')
    expect((await previous).isError).toBe(true)
    expect((await next).value).toMatchObject({ code: 'code_mode_state_lost', dispatched: false })
    expect(await step('a')).toHaveLength(1)
    expect((await run('return typeof ready')).value).toBe('undefined')
  })

  it('cancels sent work on withdrawal, rejects the old queue and never evicts a busy kernel', async () => {
    const keys = await setup({ totalMiB: 256 })
    const peer = (node = connectFakeNode({ url: host.url, keys, answer: () => {} }))
    await peer.welcome
    const controller = new AbortController()
    const first = run(`await ${shell}`, 'a', {}, controller.signal)
    await waitFor(() => peer.requests.length === 1, kernelWait)
    const queued = run(`await ${shell}`)
    expect((await run('return 1', 'b')).value).toMatchObject({
      code: 'overloaded',
      dispatched: false,
    })
    controller.abort()
    expect((await first).value).toMatchObject({ code: 'cancelled' })
    expect((await queued).value).toMatchObject({ code: 'code_mode_state_lost', dispatched: false })
    await waitFor(() => peer.cancels.length === 1, kernelWait)
    expect(peer.requests).toHaveLength(1)
  })

  it('evicts only the least recently used idle owner, delivers a single notice and preserves results', async () => {
    await setup({ totalMiB: 512 })
    const stored = await run(
      `const saved = 41; return 'before\\n' + 'content\\n'.repeat(9000) + 'after'`,
    )
    const path = stored.execution!.stored!.path
    expect(stored.content[0].text).toContain(path)
    expect((await run('let healthy = 11; return healthy', 'b')).value).toBe(11)
    expect((await run('return 3', 'c')).value).toBe(3)
    expect((await run('return ++healthy', 'b')).value).toBe(12)
    expect((await run('return saved')).value).toMatchObject({
      code: 'code_mode_state_lost',
      dispatched: false,
    })
    expect(host.agent('a')!.wakes).toEqual([])
    expect(await step('b')).toEqual([])
    expect(JSON.stringify(await step('a'))).toMatch(/memory pressure.*variables.*jobs.*results/)
    expect(await step('a')).toEqual([])
    expect((await run('return typeof saved')).value).toBe('undefined')
    const read = { target: 'result', path, selector: ['9002'] }
    expect((await invoke('a', 'read', read)).content[0].text).toContain('after')
    expect((await invoke('b', 'read', read)).isError).toBe(true)
    host.disposeAgent('a')
    host.createAgent('a')
    expect((await run('return typeof saved')).value).toBe('undefined')
  })

  it('interrupts runaway code, invalidates already submitted work and permits a clean recovery', async () => {
    await setup()
    await run('const initial = 1')
    const spinning = run('while(true) {}', 'a', { timeout_ms: 100 })
    const queued = run('return initial')
    expect((await spinning).value).toMatchObject({ code: 'code_mode_timeout' })
    expect((await queued).value).toMatchObject({ code: 'code_mode_state_lost', dispatched: false })
    expect(await step('a')).toHaveLength(1)
    expect((await run('return typeof initial')).value).toBe('undefined')
  })

  it('allows an explicit fresh session before notice delivery, without suppressing the notice', async () => {
    await setup({ totalMiB: 256 })
    expect((await run('let old = 1; return old')).value).toBe(1)
    expect((await run('return 2', 'b')).value).toBe(2)
    expect((await run('let fresh = 3; return typeof old', 'a', { reset: true })).value).toBe(
      'undefined',
    )
    expect((await run('return ++fresh')).value).toBe(4)
    expect(await step('a')).toHaveLength(1)
    expect(await step('a')).toEqual([])
  })

  it('keeps remote job and large result receipts after a throw and kernel reset', async () => {
    const keys = await setup()
    const peer: FakeNode = (node = connectFakeNode({
      url: host.url,
      keys,
      resultRetention: {
        idle_ttl_ms: 60_000,
        max_lifetime_ms: 120_000,
        store_id: '0123456789abcdef'.repeat(2),
      },
      answer(request) {
        const { params } = request
        const id =
          typeof params === 'object' && params !== null && 'id' in params ? params.id : undefined
        const result =
          request.method === 'shell.start'
            ? { id: '1234-1', resolved_as: 'bash', workdir: '/home/test' }
            : request.method === 'shell.run'
              ? {
                  id: '1234-2',
                  resolved_as: 'bash',
                  facts: { ...facts, bytes_seen: 60_000, bytes_kept: 64_000 },
                  tail: { stdout: 'tail', stderr: '' },
                  program: {
                    status: 'complete',
                    value: { exit_code: 0, stdout: 'z'.repeat(60_000), stderr: '' },
                  },
                }
              : {
                  text: `stored ${String(id)}`,
                  closed: true,
                  first_line: 1,
                  last_line: 1,
                  total_lines: 1,
                  truncated: false,
                  facts,
                }
        peer.send({ type: 'response', id: request.id, ok: true, result })
      },
    }))
    await peer.welcome
    const outcome = await run(`
      await target('node:alpha').shell({command:'start',run_in_background:true});
      await ${shell};
      throw Error('after registration');`)
    expect(outcome.isError).toBe(true)
    const text = outcome.content[0].text
    expect(text).toContain('job 1234-1')
    expect(text).toContain('after registration')
    const paths = [...text.matchAll(/path: "([0-9a-f]{32})"/gu)].map((match) => match[1])
    expect(paths).toHaveLength(2)
    await run('return 0', 'a', { reset: true })
    for (const [i, path] of paths.entries()) {
      // oxlint-disable-next-line no-await-in-loop -- result reads follow their stored receipt order
      const output = await invoke('a', 'read', { target: 'result', path })
      expect(output.content[0].text).toContain(`stored 1234-${i + 1}`)
    }
    expect(peer.requests.map((request) => request.method)).toEqual([
      'shell.start',
      'shell.run',
      'result.read',
      'result.read',
    ])
    const repeated = await run(`return (await ${shell}).stdout`)
    expect(repeated.execution?.stored?.path).toBe(paths[1])
    const oversized = await run(
      `await target('node:alpha').shell({command:'start',run_in_background:true}); return 'b'.repeat(62000)`,
    )
    expect(oversized.content[0].text).toContain('job 1234-1')
    expect(oversized.content[0].text).toContain(paths[0])
    expect(oversized.content[0].text).toContain(oversized.execution!.stored!.path)
    expect(Buffer.byteLength(oversized.content[0].text)).toBeLessThan(50_000)
    expect(peer.requests).toHaveLength(6)
  })

  it('keeps a failed and incomplete shell result readable after the caller catches it', async () => {
    const keys = await setup()
    const partial = {
      ...facts,
      bytes_seen: 60_004,
      bytes_kept: 60_000,
      source_complete: false,
      incomplete_reason: 'disconnect',
    }
    const peer: FakeNode = (node = connectFakeNode({
      url: host.url,
      keys,
      resultRetention: {
        idle_ttl_ms: 60_000,
        max_lifetime_ms: 120_000,
        store_id: '0123456789abcdef'.repeat(2),
      },
      answer(request) {
        if (request.method === 'shell.run') {
          peer.send({
            type: 'response',
            id: request.id,
            ok: false,
            error: {
              code: 'timeout',
              message: 'deadline',
              data: {
                reason: 'command_timeout',
                timeout_ms: 5000,
                id: 'partial-1',
                stdout: 'tail',
                stderr: '',
                facts: partial,
              },
            },
          })
          return
        }
        peer.send({
          type: 'response',
          id: request.id,
          ok: true,
          result: {
            text: 'retained output',
            closed: true,
            first_line: 1,
            last_line: 1,
            total_lines: 1,
            truncated: false,
            facts: partial,
          },
        })
      },
    }))
    await peer.welcome
    const output = await run(`try { await ${shell} } catch (e) { return e.code }`)
    expect(output.value).toBe('timeout')
    const text = output.content[0].text
    expect(text).toContain('incomplete: disconnect')
    expect(text).not.toContain('partial-1')
    const path = /path: "([0-9a-f]{32})"/u.exec(text)![1]
    expect((await invoke('b', 'read', { target: 'result', path })).isError).toBe(true)
    const read = await run(`return await target('result').read({ path: '${path}' })`)
    expect(read.content[0].text).toContain('retained output')
    expect(peer.requests.map((request) => request.method)).toEqual(['shell.run', 'result.read'])
  })

  it('isolates memory exhaustion from other kernels and invalidates old work', async () => {
    await setup({ memoryMiB: 128 })
    expect((await run('const other = 7; return other', 'b')).value).toBe(7)
    expect((await run('let old = 1; return old')).value).toBe(1)
    const busy = run('const all = []; while (true) all.push(new Uint8Array(1024 * 1024))', 'a', {
      timeout_ms: 3000,
    })
    const waiting = run('return old')
    expect((await busy).value).toMatchObject({
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- Vitest asymmetric matchers are untyped
      code: expect.stringMatching(/^code_mode_(memory|crash)$/u),
    })
    expect((await waiting).value).toMatchObject({ code: 'code_mode_state_lost', dispatched: false })
    expect((await run('return other', 'b')).value).toBe(7)
    expect(await step('a')).toHaveLength(1)
    expect((await run('return typeof old')).value).toBe('undefined')
  })
  it(
    'publishes a return larger than the IPC frame without losing its last line',
    async () => {
      await setup()
      const result = await run(`return ('a'.repeat(1023)+'\\n').repeat(16385)+'stream-terminal'`)
      expect(result.isError, JSON.stringify(result.value)).toBe(false)
      const path = result.execution!.stored!.path
      expect(result.execution!.facts?.bytes_seen).toBeGreaterThan(16 * 1024 * 1024)
      expect(result.content[0].text).toContain(path)
      const tail = await invoke('a', 'read', { target: 'result', path, selector: ['-1'] })
      expect(tail.content[0].text).toContain('stream-terminal')
      expect((await run('return 42')).value).toBe(42)
    },
    heavyTimeout,
  )

  it('retains an oversized exception without creating a second small-output record', async () => {
    await setup()
    const thrown = await run(`throw Error('begin\\n' + 'failure\\n'.repeat(9000) + 'terminal')`)
    expect(thrown.isError).toBe(true)
    const path = thrown.execution!.stored!.path
    const page = await invoke('a', 'read', { target: 'result', path, selector: ['8999-9004'] })
    expect(page.content[0].text).toContain('terminal')
    expect((await run('return 4')).execution).toBeUndefined()
  })
})
