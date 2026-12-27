import { expect, it } from 'vitest'

import { ActivationLedger } from '#arcanist/runtime/activation'
import { startDelegation } from '#arcanist/runtime/delegation'

import type { AgentAccess } from '#arcanist/domain/access'
import type { WorkspaceLocation } from '#arcanist/domain/target'

const CALL = {
  parentId: 'parent',
  permissions: { allow: ['node:alpha'] },
  defaultTarget: undefined,
  signal: new AbortController().signal,
}

function fixture(
  options: {
    readonly beforeRegister?: () => Promise<void>
    readonly startError?: Error
    readonly cleanupError?: Error
    readonly locateWorkspace?: (name: string) => WorkspaceLocation
  } = {},
) {
  const records = new Map<string, AgentAccess>([['parent', { permissions: {} }]])
  const collided = new Error('child access already exists')
  const cleanupFailures: { id: string; error: unknown }[] = []
  const launches: string[] = []
  const host = {
    ledger: new ActivationLedger(),
    access: { get: (id: string) => records.get(id) },
    admit: (id: string) => ({
      isOpen: () => true,
      async write(policy: AgentAccess) {
        await options.beforeRegister?.()
        if (records.has(id)) throw collided
        records.set(id, policy)
      },
      dispatched: () => {},
      async rollback() {
        if (options.cleanupError !== undefined) throw options.cleanupError
        records.delete(id)
      },
      close: () => Promise.resolve(),
    }),
    locateWorkspace: options.locateWorkspace ?? (() => ({ kind: 'unknown' }) as const),
    parentStatus: () => 'running' as const,
    prepare: () => ({
      childId: 'child',
      async start() {
        launches.push('child')
        if (options.startError !== undefined) throw options.startError
        return { result: Promise.resolve({ stopReason: 'completed' } as const) }
      },
    }),
    deliver: () => true,
    announce: () => {},
    cleanupFailed: (id: string, error: unknown) => cleanupFailures.push({ id, error }),
  }
  return { host, records, collided, cleanupFailures, launches }
}

it('does not roll back another registration when reserving a child was refused', async () => {
  const { host, collided, records, launches } = fixture()
  const existing = { permissions: { allow: [] } }
  records.set('child', existing)

  await expect(startDelegation(CALL, host)).rejects.toBe(collided)
  expect(records.get('child')).toBe(existing)
  expect(launches).toEqual([])
})

it('rechecks parent access when a pending durable write completes', async () => {
  const writing = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<void>()
  const { host, records, launches } = fixture({
    beforeRegister: () => {
      writing.resolve()
      return ready.promise
    },
  })
  const launch = startDelegation(CALL, host)
  await writing.promise
  records.delete('parent')
  ready.resolve()

  await expect(launch).rejects.toMatchObject({
    code: 'target_denied',
    data: { reason: 'agent_record_missing' },
  })
  expect(launches).toEqual([])
  expect(records.has('child')).toBe(false)
})

it('rejects a workspace default rebound outside the assigned grant while registration waited', async () => {
  const writing = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<void>()
  let node = 'alpha'
  const { host, records, launches } = fixture({
    beforeRegister: () => {
      writing.resolve()
      return ready.promise
    },
    locateWorkspace: () => ({ kind: 'unique', node, path: '/repo' }),
  })
  const launch = startDelegation({ ...CALL, defaultTarget: 'ws:repo' }, host)
  await writing.promise
  node = 'beta'
  ready.resolve()

  await expect(launch).rejects.toMatchObject({
    code: 'target_denied',
    data: { target: 'ws:repo' },
  })
  expect(launches).toEqual([])
  expect(records.has('child')).toBe(false)
})

it('keeps the launch failure as the caller error when rollback also fails', async () => {
  const startError = new Error('failed to launch')
  const cleanupError = new Error('failed to roll back access')
  const { host, cleanupFailures } = fixture({ startError, cleanupError })

  await expect(startDelegation(CALL, host)).rejects.toBe(startError)
  expect(cleanupFailures).toEqual([{ id: 'child', error: cleanupError }])
  expect(host.ledger.get('child')).toBeUndefined()
})
