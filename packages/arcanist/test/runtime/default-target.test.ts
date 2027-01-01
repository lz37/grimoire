import { describe, expect, it, vi } from 'vitest'

import { MemoryAgentAccessStore } from '#arcanist/domain/access'
import { getDefaultTarget, setDefaultTarget } from '#arcanist/operations/scope'
import { WorkspaceCatalog } from '#arcanist/runtime/bindings'
import { createTargetStages } from '#arcanist/runtime/target-stages'
import { executeContract } from '#arcanist/tools/pipeline'

import { catalogWithRepo, contract, contextFor, ok } from './target-stages-fixture.js'

import type { Operation } from '#arcanist/tools/pipeline'

describe('production default target', () => {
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

  it('reads the saved default as a structured value and text at every state', async () => {
    const store = new MemoryAgentAccessStore()
    await store.registerManaged('child', { permissions: { deny: [] } })
    const stages = createTargetStages(catalogWithRepo())
    const getter = contract('get_default_target')
    const setter = contract('set_default_target')
    const read = () => executeContract(getter, getDefaultTarget, {}, contextFor(store), stages)

    const initial = await read()
    expect(initial.isError).toBeUndefined()
    expect(initial.value).toEqual({ target: null })
    expect(initial.text).toBe('default target not set')

    const explicitWithoutDefault = await executeContract(
      contract('read'),
      ok,
      { target: 'node:other', path: '/tmp/a' },
      contextFor(store),
      stages,
    )
    expect(explicitWithoutDefault.isError).toBeUndefined()
    expect(await read()).toMatchObject({
      value: { target: null },
      text: 'default target not set',
    })

    for (const target of ['global', 'node:dev', 'ws:repo']) {
      // oxlint-disable-next-line no-await-in-loop -- each target is stored before the next replaces it
      const set = await executeContract(
        setter,
        setDefaultTarget,
        { target },
        contextFor(store),
        stages,
      )
      expect(set.isError).toBeUndefined()
      // oxlint-disable-next-line no-await-in-loop -- reads back the target stored in this iteration
      expect(await read()).toMatchObject({
        value: { target },
        text: `default target: ${target}`,
      })
    }

    const seen: unknown[] = []
    const capture: Operation = async (_args, opCtx) => {
      seen.push(opCtx.target)
      return { value: { ok: true } }
    }
    const explicit = await executeContract(
      contract('read'),
      capture,
      { target: 'node:other', path: '/tmp/a' },
      contextFor(store),
      stages,
    )
    expect(explicit.isError).toBeUndefined()
    expect(seen).toEqual([{ kind: 'node', node: 'other' }])
    expect(await read()).toMatchObject({ value: { target: 'ws:repo' } })

    const cleared = await executeContract(setter, setDefaultTarget, {}, contextFor(store), stages)
    expect(cleared.value).toEqual({ target: null })
    expect(await read()).toMatchObject({
      value: { target: null },
      text: 'default target not set',
    })
    expect(store.get('child')).toEqual({ permissions: { deny: [] } })
  })

  it('keeps each Agent default independent and refuses a denied replacement', async () => {
    const store = new MemoryAgentAccessStore()
    store.registerRoot('parent')
    await store.registerManaged('child', {
      permissions: { allow: [{ kind: 'node', node: 'dev' }] },
      defaultTarget: { kind: 'node', node: 'dev' },
    })
    await store.registerManaged('bare', { permissions: { deny: [] } })
    const stages = createTargetStages(catalogWithRepo())
    const getter = contract('get_default_target')
    const setter = contract('set_default_target')
    const parent = () => contextFor(store, 'parent')
    const child = () => contextFor(store, 'child')
    const bare = () => contextFor(store, 'bare')

    expect((await executeContract(getter, getDefaultTarget, {}, child(), stages)).value).toEqual({
      target: 'node:dev',
    })
    const denied = await executeContract(
      setter,
      setDefaultTarget,
      { target: 'node:secret' },
      child(),
      stages,
    )
    expect(denied.value).toMatchObject({
      code: 'target_denied',
      data: { target: 'node:secret' },
    })
    expect((await executeContract(getter, getDefaultTarget, {}, child(), stages)).value).toEqual({
      target: 'node:dev',
    })

    expect((await executeContract(getter, getDefaultTarget, {}, parent(), stages)).value).toEqual({
      target: null,
    })
    await executeContract(setter, setDefaultTarget, { target: 'ws:repo' }, parent(), stages)
    expect((await executeContract(getter, getDefaultTarget, {}, parent(), stages)).value).toEqual({
      target: 'ws:repo',
    })
    expect((await executeContract(getter, getDefaultTarget, {}, child(), stages)).value).toEqual({
      target: 'node:dev',
    })
    expect((await executeContract(getter, getDefaultTarget, {}, bare(), stages)).value).toEqual({
      target: null,
    })

    const operation = vi.fn(ok)
    const missing = await executeContract(
      contract('read'),
      operation,
      { path: 'README' },
      bare(),
      stages,
    )
    expect(missing.value).toMatchObject({
      code: 'target_invalid',
      data: { reason: 'target_missing' },
    })
    expect(operation).not.toHaveBeenCalled()
  })

  it('keeps the saved address across a close, rebind, and permission narrowing', async () => {
    const store = new MemoryAgentAccessStore()
    await store.registerManaged('child', {
      permissions: { deny: [] },
      defaultTarget: { kind: 'workspace', workspace: 'repo' },
    })
    const catalog = new WorkspaceCatalog()
    catalog.upsert('dev', 'id-dev', { name: 'repo', path: '/dev/repo' })
    const stages = createTargetStages(catalog)
    const seen: unknown[] = []
    const capture: Operation = async (_args, ctx) => {
      seen.push(ctx.target)
      return { value: { ok: true } }
    }

    await executeContract(contract('read'), capture, { path: 'README' }, contextFor(store), stages)
    catalog.remove('dev', 'repo')
    catalog.upsert('prod', 'id-prod', { name: 'repo', path: '/prod/repo' })
    expect(
      (
        await executeContract(
          contract('get_default_target'),
          getDefaultTarget,
          {},
          contextFor(store),
          stages,
        )
      ).value,
    ).toEqual({ target: 'ws:repo' })
    await executeContract(contract('read'), capture, { path: 'README' }, contextFor(store), stages)
    expect(seen).toEqual([
      { kind: 'workspace', node: 'dev', workspace: 'repo' },
      { kind: 'workspace', node: 'prod', workspace: 'repo' },
    ])

    await store.registerManaged('child', {
      permissions: { allow: [{ kind: 'node', node: 'dev' }] },
      defaultTarget: { kind: 'workspace', workspace: 'repo' },
    })
    const denied = await executeContract(
      contract('read'),
      capture,
      { path: 'README' },
      contextFor(store),
      stages,
    )
    expect(denied.value).toMatchObject({
      code: 'target_denied',
      data: { target: 'ws:repo' },
    })
    expect(
      (
        await executeContract(
          contract('get_default_target'),
          getDefaultTarget,
          {},
          contextFor(store),
          stages,
        )
      ).value,
    ).toEqual({ target: 'ws:repo' })
  })

  it('reads a stored address without resolving it or consulting a node', async () => {
    const store = new MemoryAgentAccessStore()
    await store.registerManaged('child', {
      permissions: { deny: [] },
      defaultTarget: { kind: 'workspace', workspace: 'closed' },
    })
    const catalog = new WorkspaceCatalog()
    const locate = vi.spyOn(catalog, 'locate')
    const list = vi.spyOn(catalog, 'list')
    const setDefault = vi.fn((target) => store.setDefaultTarget('child', target))
    const ctx = { ...contextFor(store), setDefaultTarget: setDefault }
    const stages = createTargetStages(catalog)

    const produced = await executeContract(
      contract('get_default_target'),
      getDefaultTarget,
      {},
      ctx,
      stages,
    )

    expect(produced).toMatchObject({
      value: { target: 'ws:closed' },
      text: 'default target: ws:closed',
    })
    expect(locate).not.toHaveBeenCalled()
    expect(list).not.toHaveBeenCalled()
    expect(setDefault).not.toHaveBeenCalled()
    expect(store.get('child')).toEqual({
      permissions: { deny: [] },
      defaultTarget: { kind: 'workspace', workspace: 'closed' },
    })
  })

  it('rejects every undeclared getter argument before the operation runs', async () => {
    const store = new MemoryAgentAccessStore()
    store.registerRoot('root')
    const stages = createTargetStages(catalogWithRepo())
    const ctx = contextFor(store, 'root')

    for (const args of [
      { target: 'node:dev' },
      { agent_id: 'other' },
      { selector: ['1'] },
      { timeout_ms: 1000 },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- each undeclared argument is rejected through the same contract
      const produced = await executeContract(
        contract('get_default_target'),
        getDefaultTarget,
        args,
        ctx,
        stages,
      )
      expect(produced.value).toMatchObject({
        code: 'bad_frame',
        data: {
          reason: 'invalid_arguments',
          field: Object.keys(args)[0],
          problem: 'unknown_property',
        },
      })
    }
    expect(store.get('root')).toEqual({ permissions: { deny: [] } })
  })
})
