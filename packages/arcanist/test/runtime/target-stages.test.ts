import { describe, expect, it, vi } from 'vitest'

import { CONTRACTS } from '#arcanist/contracts/catalog'
import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { setDefaultTarget } from '#arcanist/operations/scope'
import { WorkspaceCatalog } from '#arcanist/runtime/bindings'
import { createTargetStages } from '#arcanist/runtime/target-stages'
import { executeContract } from '#arcanist/tools/pipeline'

import { makeContext } from '../support/context.js'

import type { ToolContract } from '#arcanist/contracts/types'
import type { Operation } from '#arcanist/tools/pipeline'
import type { ToolContext } from '#arcanist/tools/spec'

function contract(name: string): ToolContract {
  const found = CONTRACTS.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(`missing contract ${name}`)
  return found
}

const ok: Operation = async () => ({ value: { ok: true } })

function catalogWithRepo(): WorkspaceCatalog {
  const catalog = new WorkspaceCatalog()
  catalog.upsert('dev', 'node-1', { name: 'repo', path: '/repo' })
  return catalog
}

function contextFor(store: MemoryAgentAccessStore, agentId = 'child'): ToolContext {
  return makeContext({
    agentId,
    access: store.get(agentId),
    setDefaultTarget: (target) => store.setDefaultTarget(agentId, target),
  })
}

describe('production target stages', () => {
  it('uses the default workspace with its authorized node, and an explicit target replaces it', async () => {
    const store = new MemoryAgentAccessStore()
    await store.registerManaged('child', {
      permissions: { deny: [] },
      defaultTarget: { kind: 'workspace', workspace: 'repo' },
    })
    const stages = createTargetStages(catalogWithRepo())
    const seen: unknown[] = []
    const capture: Operation = async (_args, ctx) => {
      seen.push(ctx.target)
      return { value: { ok: true } }
    }

    await executeContract(contract('read'), capture, { path: 'README' }, contextFor(store), stages)
    await executeContract(
      contract('read'),
      capture,
      { target: 'node:other', path: '/tmp/a' },
      contextFor(store),
      stages,
    )

    expect(seen).toEqual([
      { kind: 'workspace', node: 'dev', workspace: 'repo' },
      { kind: 'node', node: 'other' },
    ])
  })

  it('requires a default and applies the contract kind restriction to it', async () => {
    const store = new MemoryAgentAccessStore()
    await store.registerManaged('child', {
      permissions: { deny: [] },
      defaultTarget: { kind: 'global' },
    })
    const stages = createTargetStages(catalogWithRepo())

    const missing = await executeContract(
      contract('read'),
      ok,
      { path: '/tmp/a' },
      makeContext(),
      stages,
    )
    const wrongKind = await executeContract(
      contract('ws_open'),
      ok,
      { path: '/repo' },
      contextFor(store),
      stages,
    )

    expect(missing.value).toMatchObject({
      code: 'target_invalid',
      data: { reason: 'target_missing' },
    })
    expect(wrongKind.value).toMatchObject({
      code: 'target_invalid',
      data: { reason: 'kind_not_allowed' },
    })
  })

  it('persists whole default replacement and omission clears it for later calls', async () => {
    const store = new MemoryAgentAccessStore()
    await store.registerManaged('child', { permissions: { deny: [] } })
    const stages = createTargetStages(catalogWithRepo())
    const set = contract('set_default_target')

    const replaced = await executeContract(
      set,
      setDefaultTarget,
      { target: 'ws:repo' },
      contextFor(store),
      stages,
    )
    expect(replaced.isError).toBeUndefined()
    expect(store.get('child')?.defaultTarget).toEqual({ kind: 'workspace', workspace: 'repo' })

    const cleared = await executeContract(set, setDefaultTarget, {}, contextFor(store), stages)
    expect(cleared.value).toMatchObject({ target: null })
    expect(store.get('child')?.defaultTarget).toBeUndefined()
  })

  it('does not change the default when the requested target is denied', async () => {
    const store = new MemoryAgentAccessStore()
    await store.registerManaged('child', {
      permissions: { allow: [{ kind: 'node', node: 'dev' }], deny: [] },
      defaultTarget: { kind: 'node', node: 'dev' },
    })
    const stages = createTargetStages(catalogWithRepo())

    const produced = await executeContract(
      contract('set_default_target'),
      setDefaultTarget,
      { target: 'node:secret' },
      contextFor(store),
      stages,
    )

    expect(produced.value).toMatchObject({ code: 'target_denied' })
    expect(store.get('child')?.defaultTarget).toEqual({ kind: 'node', node: 'dev' })
  })

  it('fails closed for a missing record even for target-free listing and clearing', async () => {
    const store = new MemoryAgentAccessStore()
    const stages = createTargetStages(catalogWithRepo())
    const operation = vi.fn(ok)
    const ctx = contextFor(store, 'missing')

    const listed = await executeContract(contract('node_ls'), operation, {}, ctx, stages)
    const cleared = await executeContract(
      contract('set_default_target'),
      operation,
      {},
      ctx,
      stages,
    )

    for (const produced of [listed, cleared]) {
      expect(produced.value).toMatchObject({
        code: 'target_denied',
        data: { reason: 'agent_record_missing' },
      })
    }
    expect(operation).not.toHaveBeenCalled()
  })

  it('returns the identical denial for an existing hidden workspace and after it disappears', async () => {
    const store = new MemoryAgentAccessStore()
    await store.registerManaged('child', {
      permissions: { deny: [{ kind: 'node', node: 'dev' }] },
    })
    const catalog = catalogWithRepo()
    catalog.upsert('dev', 'node-1', { name: 'secret', path: '/secret' })
    const stages = createTargetStages(catalog)
    const operation = vi.fn(ok)
    const input = { target: 'ws:secret', path: 'README' }

    const existing = await executeContract(
      contract('read'),
      operation,
      input,
      contextFor(store),
      stages,
    )
    catalog.remove('dev', 'secret')
    const missing = await executeContract(
      contract('read'),
      operation,
      input,
      contextFor(store),
      stages,
    )

    expect(missing).toEqual(existing)
    expect(missing.value).toMatchObject({
      code: 'target_denied',
      data: { target: 'ws:secret' },
    })
    expect(operation).not.toHaveBeenCalled()
  })

  it('reports an allowed nonexistent workspace only after authorization', async () => {
    const store = new MemoryAgentAccessStore()
    await store.registerManaged('child', { permissions: { deny: [] } })
    const stages = createTargetStages(catalogWithRepo())

    const produced = await executeContract(
      contract('read'),
      ok,
      { target: 'ws:missing', path: 'README' },
      contextFor(store),
      stages,
    )

    expect(produced.value).toMatchObject({
      code: 'target_invalid',
      data: { reason: 'workspace_unknown' },
    })
  })

  it('leaves array-item targets to the operation instead of inventing a call target', async () => {
    const store = new MemoryAgentAccessStore()
    store.registerRoot('child')
    const stages = createTargetStages(catalogWithRepo())
    const seen: unknown[] = []
    const capture: Operation = async (_args, ctx) => {
      seen.push(ctx.target)
      return { value: { ok: true } }
    }

    // No default target exists, so a declaration treated as the call target
    // would fail resolution before either operation could authorize its items.
    await executeContract(
      contract('wait'),
      capture,
      { jobs: [{ id: 'j1', target: 'node:dev' }] },
      contextFor(store),
      stages,
    )
    await executeContract(
      contract('job_ls'),
      capture,
      { targets: ['ws:repo'] },
      contextFor(store),
      stages,
    )

    expect(seen).toEqual([undefined, undefined])
  })
})
