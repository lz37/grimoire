import { describe, expect, it } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { PROGRAM_METHODS, RECEIVER_METHODS } from '#arcanist/program/methods'
import { ProgramSession, programValue } from '#arcanist/program/session'

import type { HostMethodView, HostPortView } from '#arcanist/program/host'
import type { Arcanist } from '#arcanist/runtime/types'
import type { Produced } from '#arcanist/tools/produced'
import type { CallContext, ToolContext, ToolSpec } from '#arcanist/tools/spec'

function callOf(overrides: Partial<CallContext> = {}): CallContext {
  return {
    agentId: 'parent',
    signal: new AbortController().signal,
    log: () => {},
    program: { maxBytes: 4096 },
    ...overrides,
  }
}

function fakeCore(toolSpecs: readonly ToolSpec[], hostTools?: HostPortView): Arcanist {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- ProgramSession touches only these narrow core surfaces.
  return {
    toolSpecs,
    contextFor: (call: CallContext) => ({ ...call, hostTools }),
    memoryTargets: () => [],
    checkMemory: () => {},
    targetStages: { resolveTarget: () => undefined, authorizeTarget: () => undefined },
  } as unknown as Arcanist
}

function hostPort(initial: readonly HostMethodView[]) {
  let methods = initial
  let listError: Error | undefined
  const lists: CallContext[] = []
  const attempts: Array<{ readonly name: string; readonly token: string | undefined }> = []
  const invokes: Array<{
    readonly call: CallContext
    readonly name: string
    readonly args: unknown
    readonly destination: string | undefined
    readonly token: string | undefined
  }> = []
  const port: HostPortView = {
    list(call) {
      lists.push(call)
      if (listError !== undefined) throw listError
      return methods
    },
    async invoke(call, name, args, destination, token) {
      attempts.push({ name, token })
      const current = methods.find((method) => method.name === name)
      if (current === undefined || (token !== undefined && current.token !== token)) {
        throw new CoreError('precondition_failed', 'Host tool registration changed', {
          reason: 'stale_registration',
          dispatched: false,
        })
      }
      invokes.push({ call, name, args, destination, token })
      return { value: { name, ok: true }, text: JSON.stringify({ name, ok: true }) }
    },
  }
  return {
    port,
    lists,
    attempts,
    invokes,
    setMethods(next: readonly HostMethodView[]): void {
      methods = next
    },
    setListError(error: Error | undefined): void {
      listError = error
    },
  }
}

function transferSpec(execute: (args: object, ctx: ToolContext) => Promise<Produced>): ToolSpec {
  return {
    name: 'transfer',
    description: 'Copy between explicit targets',
    parameters: { type: 'object', additionalProperties: true, properties: {}, required: [] },
    contract: {
      name: 'transfer',
      description: 'Copy between explicit targets',
      adapter: 'transfer.run',
      execution: 'by_parameter',
      executionParameter: 'run_in_background',
      interruptible: false,
      resultable: true,
      nextSelectable: false,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
        required: [],
      },
      advisories: [],
      targetKinds: [],
      selectorProfiles: [],
    },
    execute,
  }
}

describe('program host surface', () => {
  it('lists, describes and calls host methods without exposing registration tokens', async () => {
    const host = hostPort([
      {
        name: 'todo_write',
        description: 'Update todos',
        parameters: { type: 'object' },
        token: 'tok-a',
      },
      { name: 'tools', description: 'Reserved helper', parameters: {}, token: 'tok-reserved' },
    ])
    const session = new ProgramSession(fakeCore([], host.port))
    const call = callOf()
    const table = await session.methodTable(call)
    expect(table.host).toEqual(['todo_write'])
    expect(typeof table.hostGeneration).toBe('string')
    expect(table.hostGeneration).not.toBe('tok-a')

    const tools = await session
      .invoke(call, {
        handle: 1,
        target: 'host',
        method: 'tools',
        args: {},
        generation: table.hostGeneration!,
      })
      .then(programValue)
    expect(tools).toEqual({
      builtin: [{ name: 'todo_write', description: 'Update todos' }],
    })
    expect(JSON.stringify(tools)).not.toContain('tok-a')

    const described = await session
      .invoke(call, {
        handle: 1,
        target: 'host',
        method: 'describe',
        args: { name: 'todo_write' },
        generation: table.hostGeneration!,
      })
      .then(programValue)
    expect(described).toEqual({
      name: 'todo_write',
      description: 'Update todos',
      parameters: { type: 'object' },
    })

    const args = { todos: [{ id: 'one', content: 'finish' }] }
    const result = await session
      .invoke(call, {
        handle: 1,
        target: 'host',
        method: 'todo_write',
        args,
        generation: table.hostGeneration!,
      })
      .then(programValue)
    expect(result).toEqual({ name: 'todo_write', ok: true })
    expect(host.invokes).toHaveLength(1)
    expect(host.invokes[0]).toMatchObject({
      name: 'todo_write',
      args,
      destination: undefined,
      token: 'tok-a',
    })
    expect(host.invokes[0]?.args).not.toHaveProperty('target')
    await expect(
      session
        .invoke(call, {
          handle: 1,
          target: 'host',
          method: 'describe',
          args: { name: 'missing' },
          generation: table.hostGeneration!,
        })
        .then(programValue),
    ).rejects.toMatchObject({ code: 'bad_frame', data: { field: 'name' } })
    expect(host.invokes).toHaveLength(1)
  })

  it('rejects stale generations, replaced registrations and changed authority without invoking', async () => {
    const instance = {}
    const host = hostPort([
      { name: 'todo_write', description: 'Update todos', parameters: {}, token: 'tok-a' },
    ])
    const session = new ProgramSession(fakeCore([], host.port))
    const call = callOf({ agentInstance: instance })
    const first = await session.methodTable(call)
    expect(first.host).toEqual(['todo_write'])

    host.setMethods([
      { name: 'todo_write', description: 'Update todos', parameters: {}, token: 'tok-b' },
    ])
    await expect(
      session
        .invoke(call, {
          handle: 1,
          target: 'host',
          method: 'todo_write',
          args: { todos: [] },
          generation: first.hostGeneration!,
        })
        .then(programValue),
    ).rejects.toMatchObject({
      code: 'precondition_failed',
      data: { reason: 'stale_registration' },
    })
    expect(host.invokes).toHaveLength(0)
    expect(host.attempts).toHaveLength(1)

    const second = await session.methodTable(call)
    expect(second.hostGeneration).not.toBe(first.hostGeneration)
    const listsBefore = host.lists.length
    await expect(
      session
        .invoke(call, {
          handle: 2,
          target: 'host',
          method: 'todo_write',
          args: { todos: [] },
          generation: first.hostGeneration!,
        })
        .then(programValue),
    ).rejects.toMatchObject({ code: 'precondition_failed' })
    expect(host.lists).toHaveLength(listsBefore)
    expect(host.invokes).toHaveLength(0)
    expect(host.attempts).toHaveLength(1)

    const changed = callOf({ agentInstance: {} })
    await expect(
      session
        .invoke(changed, {
          handle: 3,
          target: 'host',
          method: 'todo_write',
          args: { todos: [] },
          generation: second.hostGeneration!,
        })
        .then(programValue),
    ).rejects.toMatchObject({ code: 'precondition_failed' })
    expect(host.invokes).toHaveLength(0)

    const denied = callOf({
      agentInstance: instance,
      checkOrigin: () => {
        throw new CoreError('target_denied', 'authority changed')
      },
    })
    const listsBeforeDenied = host.lists.length
    await expect(
      session
        .invoke(denied, {
          handle: 4,
          target: 'host',
          method: 'todo_write',
          args: { todos: [] },
          generation: second.hostGeneration!,
        })
        .then(programValue),
    ).rejects.toMatchObject({ code: 'target_denied' })
    expect(host.lists).toHaveLength(listsBeforeDenied)
    expect(host.invokes).toHaveLength(0)
    expect(host.attempts).toHaveLength(1)

    const fresh = await session.methodTable(changed)
    await expect(
      session
        .invoke(changed, {
          handle: 5,
          target: 'host',
          method: 'todo_write',
          args: {},
          generation: fresh.hostGeneration!,
        })
        .then(programValue),
    ).resolves.toEqual({ name: 'todo_write', ok: true })
    expect(host.invokes).toHaveLength(1)
    expect(host.attempts).toHaveLength(2)
    expect(host.invokes[0]?.token).toBe('tok-b')
  })

  it('fails closed when host discovery fails and keeps discovery usable without a port', async () => {
    const host = hostPort([
      { name: 'todo_write', description: 'Update todos', parameters: {}, token: 'tok-a' },
    ])
    host.setListError(new CoreError('target_denied', 'host tools unavailable'))
    const session = new ProgramSession(fakeCore([], host.port))
    const call = callOf()
    const table = await session.methodTable(call)
    expect(table.host).toEqual([])
    host.setListError(undefined)
    const listsBefore = host.lists.length
    await expect(
      session
        .invoke(call, {
          handle: 1,
          target: 'host',
          method: 'tools',
          args: {},
          generation: table.hostGeneration!,
        })
        .then(programValue),
    ).rejects.toMatchObject({ code: 'precondition_failed' })
    expect(host.lists).toHaveLength(listsBefore)
    expect(host.invokes).toHaveLength(0)
    expect(host.attempts).toHaveLength(0)

    const absent = new ProgramSession(fakeCore([]))
    const absentTable = await absent.methodTable(call)
    expect(absentTable.host).toEqual([])
    await expect(
      absent
        .invoke(call, {
          handle: 1,
          target: 'host',
          method: 'tools',
          args: {},
          generation: absentTable.hostGeneration!,
        })
        .then(programValue),
    ).resolves.toEqual({ builtin: [] })
  })
})

describe('program standalone transfer', () => {
  it('invokes the core transfer.run spec without a receiver and projects its receipt', async () => {
    const executed: Array<{ readonly args: object; readonly ctx: ToolContext }> = []
    const spec = transferSpec(async (args, ctx) => {
      executed.push({ args, ctx })
      return { value: { status: 'completed', files: 1, bytes: 3 }, text: 'copied' }
    })
    const session = new ProgramSession(fakeCore([spec]))
    const call = callOf()
    const table = await session.methodTable(call)
    expect(table.transfer).toBe(true)
    const args = {
      from: { target: 'ws:linux', path: 'candidate' },
      to: { target: 'ws:windows', path: 'incoming' },
      overwrite: false,
      gitignore: true,
    }
    const value = await session
      .invoke(call, {
        handle: 1,
        target: 'transfer',
        method: 'transfer',
        args,
        generation: '',
      })
      .then(programValue)
    expect(value).toEqual({ status: 'completed', files: 1, bytes: 3 })
    expect(executed).toHaveLength(1)
    expect(executed[0]?.args).toEqual(args)
    expect(executed[0]?.args).not.toHaveProperty('target')
    expect(executed[0]?.ctx.program?.maxBytes).toBe(4096)
    expect(executed[0]?.ctx.hostTools).toBeUndefined()

    await expect(
      session
        .invoke(call, {
          handle: 1,
          target: 'transfer',
          method: 'run',
          args,
          generation: '',
        })
        .then(programValue),
    ).rejects.toMatchObject({ code: 'bad_frame', data: { field: 'method' } })
    expect(executed).toHaveLength(1)
  })

  it('returns structured failed receipts but throws coded failure envelopes', async () => {
    let outcome: Produced = {
      value: { status: 'partial', files: 1, failed: 1 },
      text: 'partial',
      isError: true,
    }
    const spec: ToolSpec = {
      ...transferSpec(async () => outcome),
    }
    const session = new ProgramSession(fakeCore([spec]))
    const call = callOf()
    await session.methodTable(call)
    const request = {
      handle: 1,
      target: 'transfer',
      method: 'transfer',
      args: {},
      generation: '',
    }
    await expect(session.invoke(call, request).then(programValue)).resolves.toEqual({
      status: 'partial',
      files: 1,
      failed: 1,
    })
    outcome = {
      value: { code: 'target_denied', message: 'no access', data: { reason: 'denied' } },
      isError: true,
    }
    await expect(session.invoke(call, request).then(programValue)).rejects.toMatchObject({
      code: 'target_denied',
      message: 'no access',
      data: { reason: 'denied' },
    })
  })

  it('does not advertise transfer when the core spec is absent', async () => {
    const session = new ProgramSession(fakeCore([]))
    const call = callOf()
    const table = await session.methodTable(call)
    expect(table.transfer).toBeUndefined()
    await expect(
      session
        .invoke(call, {
          handle: 1,
          target: 'transfer',
          method: 'transfer',
          args: {},
          generation: '',
        })
        .then(programValue),
    ).rejects.toMatchObject({ code: 'overloaded' })
  })

  it('keeps session and control tools off target receivers', () => {
    const excluded: Readonly<Record<string, true>> = {
      'code_mode.run': true,
      'subagent.start': true,
      'subagent.fork': true,
      'default_target.set': true,
      'fs.apply_patch': true,
      'fs.present': true,
      'job.kill': true,
      'transfer.run': true,
    }
    for (const methods of Object.values(RECEIVER_METHODS)) {
      for (const { contract } of methods.values()) {
        expect(Object.hasOwn(excluded, contract.adapter)).toBe(false)
      }
    }
    expect(PROGRAM_METHODS.transfer).toBe(true)
  })
})
