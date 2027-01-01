import { describe, expect, it, vi } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { ProgramRunReceipts } from '#arcanist/program/receipts'
import { runTransfer } from '#arcanist/runtime/transfer-job'
import { UnseenServant } from '#arcanist/runtime/unseen-servant'

import { composedRuntime } from './target-stages-fixture.js'

import type { PreparedTransfer, TransferReceipt } from '#arcanist/runtime/arcanegate'
import type { ExecutionWindow } from '#arcanist/runtime/foreground'
import type { Produced } from '#arcanist/tools/produced'
import type { CallContext } from '#arcanist/tools/spec'

const HOST_PATH = 'fedcba9876543210fedcba9876543210'
const RECEIPT = `read { target: "result", path: "${HOST_PATH}", selector: ["1-200"] }`

function transfer(status: TransferReceipt['status']): TransferReceipt {
  return {
    from: { target: 'node:alpha', path: '/a' },
    to: { target: 'node:beta', path: '/b' },
    status,
    files: 1,
    bytes: 10,
    directories_created: 0,
    directories_reused: 0,
    skipped: 0,
    skip_reasons: {},
    conflicts: 0,
  }
}

function transferCall(): CallContext {
  const execution: ExecutionWindow = {
    start: () => {},
    remainingMs: 5_000,
    background: false,
    interact: () => () => {},
  }
  return {
    agentId: 'root',
    signal: new AbortController().signal,
    log: () => {},
    execution,
  }
}

function prepared(receipt: TransferReceipt, details?: string): PreparedTransfer {
  return {
    deadline: 0,
    check: () => 1,
    origins: [],
    run: async () => ({ receipt, ...(details === undefined ? {} : { details }) }),
  }
}

function publication(body: string, complete: boolean) {
  return {
    path: HOST_PATH,
    body: {
      bytes: Buffer.byteLength(body),
      lines: 1,
      source_complete: complete,
      head_dropped: false,
      partial_first_line: false,
    },
  }
}

describe('transfer history', () => {
  it('omits receipts for inline success and marks failed inline results', async () => {
    const ok = await runTransfer(prepared(transfer('completed')), transferCall(), () => undefined)
    expect(ok.history).toBeUndefined()

    const failed = await runTransfer(prepared(transfer('failed')), transferCall(), () => undefined)
    expect(failed.isError).toBe(true)
    expect(failed.history).toEqual({ failed: true, complete: false })
  })

  it('keeps the stored receipt for completed and partial reports', async () => {
    const details = 'd'.repeat(47_000)
    const done = await runTransfer(
      prepared(transfer('completed'), details),
      transferCall(),
      (_call, body) => publication(body, true),
    )
    expect(done.execution?.stored?.path).toBe(HOST_PATH)
    expect(done.history).toEqual({ receipt: RECEIPT, complete: true })

    const partial = await runTransfer(
      prepared(transfer('partial'), details),
      transferCall(),
      (_call, body) => publication(body, true),
    )
    expect(partial.isError).toBe(true)
    expect(partial.history).toEqual({ receipt: RECEIPT, failed: true, complete: false })

    const unavailable = await runTransfer(
      prepared(transfer('unknown'), details),
      transferCall(),
      () => undefined,
    )
    expect(unavailable.history).toEqual({ failed: true, complete: false })
  })
})

describe('code_mode history', () => {
  it('keeps receipts for complete, interrupted, failed, and reused output', () => {
    const complete = new ProgramRunReceipts(8, () => true).finish(
      { value: 'x'.repeat(20) },
      undefined,
      (body, whole) => publication(body, whole),
    )
    expect(complete.history).toEqual({ receipt: RECEIPT, complete: true })

    const interrupted = new ProgramRunReceipts(8, () => true).finish(
      { value: 'ignored', settled: { value: 'ignored', streamed: false } },
      { prefix: 'partial', bytes: 100 },
      (body, whole) => publication(body, whole),
    )
    expect(interrupted.isError).toBeUndefined()
    expect(interrupted.history).toEqual({ receipt: RECEIPT, complete: false, protect: true })

    const failed = new ProgramRunReceipts(8, () => true).finish(
      { error: { code: 'code_mode_crash', message: 'boom' } },
      undefined,
      (body, whole) => publication(body, whole),
    )
    expect(failed.isError).toBe(true)
    expect(failed.history).toEqual({ receipt: RECEIPT, failed: true, complete: false })

    const inline = new ProgramRunReceipts(100, () => true).finish(
      { error: { code: 'code_mode_crash', message: 'boom' } },
      undefined,
      () => undefined,
    )
    expect(inline.history).toEqual({ failed: true, complete: false })
  })

  it('reuses an observed result history instead of inventing a second receipt', () => {
    const body = 'y'.repeat(20)
    const receipts = new ProgramRunReceipts(8, () => true)
    const execution = {
      target: 'node:dev',
      stored: { target: 'result' as const, path: HOST_PATH, selector: ['1-1'] },
      facts: {
        bytes_seen: 20,
        bytes_kept: 20,
        total_lines: 1,
        head_dropped: false,
        partial_first_line: false,
        source_complete: true,
      },
    }
    const history = {
      receipt: `read { target: "result", path: "${HOST_PATH}", selector: ["1-1"] }`,
      complete: true,
    }
    receipts.observe('shell', {
      value: {},
      program: { status: 'complete', value: body },
      programReceipt: { body, facts: execution.facts },
      execution,
      history,
    })
    const reused = receipts.finish({ value: body }, undefined, () => {
      throw new Error('an observed complete result must be reused')
    })
    expect(reused.history).toEqual({ ...history, protect: true })
  })

  it('protects job control and inner receipts outside a separately stored program body', () => {
    const receipts = new ProgramRunReceipts(256, () => true)
    const inner = 'a'.repeat(32)
    receipts.observe('shell', {
      value: {},
      execution: {
        target: 'node:dev',
        stored: { target: 'result', path: inner, selector: ['-200'] },
      },
      programReceipt: { job: 'running-17' },
    })
    const body = 'independent program output\n'.repeat(60)
    const result = receipts.finish({ value: body }, undefined, (stored, whole) => {
      expect(stored).toBe(body)
      expect(whole).toBe(true)
      return publication(stored, whole)
    })
    expect(result.text).toContain('job running-17')
    expect(result.text).toContain(inner)
    expect(result.history).toEqual({ receipt: RECEIPT, complete: true, protect: true })
  })
})

describe('composed file read history', () => {
  it('wires the physical target resolved during the call into read metadata', async () => {
    const access = new MemoryAgentAccessStore()
    await access.registerManaged('parent', {
      permissions: { allow: [{ kind: 'node', node: 'alpha' }] },
    })
    const { call } = composedRuntime(access)
    await call('ws_ls', { target: 'node:alpha' }, 'parent')
    const read = await call(
      'read',
      { target: 'ws:repo', path: 'src/a.ts', selector: ['1-1'] },
      'parent',
    )
    expect(read.isError).toBeUndefined()
    expect(read.history).toMatchObject({
      version: 'v1',
      selector: '1-1',
      complete: true,
    })
    expect(read.history?.resource).toMatch(/^f1:[0-9a-f]{64}$/)
    expect(JSON.stringify(read.history)).not.toContain('/roots')
    expect(JSON.stringify(read.history)).not.toContain('registration')
  })
})

describe('background notice recovery', () => {
  it('keeps the actual stored result receipt, not the job id, in a controller completion', async () => {
    const notify = vi.fn()
    const controller = new UnseenServant(notify)
    const instance = {}
    controller.claim('root', instance)
    const output = Promise.withResolvers<Produced>()
    const started = Promise.withResolvers<CallContext>()
    const call: CallContext = {
      agentId: 'root',
      agentInstance: instance,
      signal: new AbortController().signal,
      log: () => {},
    }
    const pending = controller.run(
      call,
      'code_mode',
      { run_in_background: true },
      5_000,
      async (active) => {
        started.resolve(active)
        active.execution?.start()
        return output.promise
      },
    )
    const reference = await pending
    const active = await started.promise
    expect(active.execution).toBeDefined()
    const job = reference.programReceipt?.job
    if (job === undefined) throw new Error('background code_mode returned no job reference')
    expect(reference.history).toBeUndefined()

    output.resolve({
      value: { stored: true },
      text: 'done',
      execution: {
        target: 'code_mode',
        stored: { target: 'result', path: HOST_PATH, selector: ['-200'] },
      },
    })
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1))
    const notice = String(notify.mock.calls[0]?.[2])
    expect(notice).toContain(`read { target: "result", path: "${HOST_PATH}", selector: ["-200"] }`)
    expect(notice).not.toContain(`path: "${job}"`)
  })

  it('delivers actual completion content and explains a missing durable receipt', async () => {
    const notify = vi.fn()
    const controller = new UnseenServant(notify)
    const instance = {}
    controller.claim('root', instance)
    const call: CallContext = {
      agentId: 'root',
      agentInstance: instance,
      signal: new AbortController().signal,
      log: () => {},
    }
    const first = Promise.withResolvers<Produced>()
    const started = Promise.withResolvers<CallContext>()
    const pending = controller.run(
      call,
      'code_mode',
      { run_in_background: true },
      5_000,
      async (active) => {
        started.resolve(active)
        active.execution?.start()
        return first.promise
      },
    )
    await pending
    const active = await started.promise
    first.resolve({ value: null, text: 'actual completion body' })
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1))
    expect(String(notify.mock.calls[0]?.[2])).toContain('actual completion body')

    const second = Promise.withResolvers<Produced>()
    const next = controller.run(
      call,
      'code_mode',
      { run_in_background: true },
      5_000,
      async (inner) => {
        inner.execution?.start()
        return second.promise
      },
    )
    await next
    second.resolve({
      value: null,
      text: 'short',
      execution: { target: 'code_mode', storageError: 'result_unavailable' },
    })
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2))
    const unavailable = String(notify.mock.calls[1]?.[2])
    expect(unavailable).toContain('result registration unavailable')
    expect(unavailable).not.toContain('read { target: "result"')
    expect(active.execution).toBeDefined()
  })
})
