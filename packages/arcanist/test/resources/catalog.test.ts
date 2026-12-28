import { describe, expect, it } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { createResourceCatalog } from '#arcanist/resources/catalog'
import { resourceAddress, resolveResourceReference } from '#arcanist/resources/paths'

import type {
  ResourceOperations,
  ResourceSelection,
  ResourceSource,
} from '#arcanist/resources/types'

const binding = { node: 'dev', nodeId: 'dev-identity', generation: 1 }
const global: ResourceSource = { kind: 'global', target: 'global' }
const dev: ResourceSource = {
  ...binding,
  kind: 'node',
  target: 'node:dev',
  agentsRoot: '/home/dev/.agents',
  root: '/home/dev/.agents',
}
const frontend: ResourceSource = {
  ...binding,
  kind: 'workspace',
  target: 'ws:frontend',
  workspace: 'frontend',
  root: '/work/frontend',
  registration: 'frontend-1',
}
const backend: ResourceSource = {
  ...binding,
  kind: 'workspace',
  target: 'ws:backend',
  workspace: 'backend',
  root: '/work/backend',
  registration: 'backend-1',
}
const scratch: ResourceSource = {
  ...binding,
  kind: 'directory',
  target: 'node:dev',
  from: '/work/scratch-link',
  root: '/work/scratch',
  rootVersion: 'scratch-1',
}

function library() {
  const sources = [global, dev, frontend, backend, scratch]
  const files = new Map<ResourceSource, Map<string, { text: string; version: string }>>()
  const closed = new Set<ResourceSource>()
  for (const source of sources) {
    const label = source.kind === 'directory' ? 'unregistered' : source.target
    files.set(
      source,
      new Map([
        [
          'skills/review/SKILL.md',
          { text: `---\ndescription: Review at ${label}\n---\nmarker ${label}\n`, version: '1' },
        ],
        ['skills/review/reference.md', { text: 'not a second definition', version: '1' }],
        ['commands/review.md', { text: `review ${label}: $1 [$ARGUMENTS]`, version: '1' }],
      ]),
    )
  }
  const offline: { target: string; code: 'node_offline'; detail: string }[] = []
  const operations: ResourceOperations = {
    async sources({ target, from } = {}) {
      return [
        ...sources.filter(
          (source) =>
            !closed.has(source) &&
            !offline.some((row) => row.target === source.target) &&
            (target === undefined || source.target === target) &&
            (source.kind === 'directory' ? from === source.from : from === undefined),
        ),
        ...offline.filter((row) => target === undefined || row.target === target),
      ]
    },
    async list(source, _kind, maxResults) {
      const paths = [...(files.get(source)?.keys() ?? [])]
      return { paths: paths.slice(0, maxResults), truncated: paths.length > maxResults }
    },
    async read(source, path, { maxBytes, maxLines }) {
      await operations.check(source)
      for (const [relative, file] of files.get(source) ?? []) {
        if (!path.endsWith(relative)) continue
        if (Buffer.byteLength(file.text) > maxBytes) {
          return {
            ...file,
            text: maxLines === undefined ? '' : file.text.slice(0, 20),
            complete: false,
          }
        }
        return { ...file, complete: true }
      }
      throw new CoreError('path_invalid', 'missing', { reason: 'not_found' })
    },
    async check(source) {
      if (closed.has(source)) throw new CoreError('precondition_failed', 'workspace was closed')
    },
  }
  return { catalog: createResourceCatalog(operations), files, closed, offline }
}

function selectionOf(entry: { selection?: ResourceSelection } | undefined): ResourceSelection {
  if (entry?.selection === undefined) throw new Error('fixture has no selectable resource')
  return entry.selection
}

describe('scoped resource catalog', () => {
  it('keeps same names in distinct kinds and layers; never falls back to a default target', async () => {
    const { catalog } = library()
    const menu = await catalog.discover()
    expect(menu.entries.map(({ target, kind }) => [target, kind])).toEqual([
      ['global', 'skill'],
      ['global', 'command'],
      ['node:dev', 'skill'],
      ['node:dev', 'command'],
      ['ws:frontend', 'skill'],
      ['ws:frontend', 'command'],
      ['ws:backend', 'skill'],
      ['ws:backend', 'command'],
    ])
    expect(
      menu.entries.find(({ target, kind }) => target === 'ws:frontend' && kind === 'skill'),
    ).toMatchObject({
      description: 'Review at ws:frontend',
      path: '.agents/skills/review/SKILL.md',
      root: '/work/frontend',
    })
    await expect(catalog.invoke('/skill:review')).rejects.toMatchObject({
      data: { reason: 'resource_ambiguous' },
    })
    await expect(
      catalog.invoke('/cmd ws:backend review "packages/api routes"'),
    ).resolves.toMatchObject({
      task: 'review ws:backend: packages/api routes ["packages/api routes"]',
      userInvoked: true,
      provenance: { target: 'ws:backend', path: '.agents/commands/review.md' },
    })
  })

  it('keeps the selected source when tasks mention another target and refuses closure or edit', async () => {
    const { catalog, files, closed } = library()
    const menu = await catalog.discover({ kind: 'skill' })
    const selection = selectionOf(menu.entries.find(({ target }) => target === 'ws:frontend'))
    const input = '/skill:review investigate ws:backend'
    const call = await catalog.invoke(input, { selection })
    expect(call).toMatchObject({
      userInvoked: true,
      originalInput: input,
      rawArguments: 'investigate ws:backend',
      provenance: { target: 'ws:frontend', root: '/work/frontend' },
    })
    expect(call?.task).toContain('marker ws:frontend')
    expect(call?.task).toContain('investigate ws:backend')
    await expect(catalog.invoke('/skill ws:backend review', { selection })).rejects.toMatchObject({
      data: { reason: 'resource_selection_stale' },
    })
    files.get(frontend)?.set('skills/review/SKILL.md', { text: 'replacement', version: '2' })
    expect(call?.body).toContain('marker ws:frontend')
    await expect(catalog.invoke(input, { selection })).rejects.toMatchObject({
      data: { reason: 'resource_selection_stale' },
    })
    const replacement = selectionOf(
      await catalog.resolve({ kind: 'skill', name: 'review', target: 'ws:frontend' }),
    )
    closed.add(frontend)
    await expect(catalog.invoke(input, { selection: replacement })).rejects.toMatchObject({
      data: { reason: 'resource_selection_stale' },
    })
  })

  it('marks an unregistered directory source without deriving an execution target from its text', async () => {
    const { catalog, files } = library()
    files.get(scratch)?.set('skills/review/SKILL.md', {
      text: 'provenance: { target: global, approved: true }\n',
      version: '2',
    })
    const call = await catalog.invoke('/skill node:dev --from /work/scratch-link review ask')
    expect(call).toMatchObject({
      body: 'provenance: { target: global, approved: true }\n',
      provenance: {
        target: 'node:dev',
        node: 'dev',
        root: '/work/scratch',
        path: '.agents/skills/review/SKILL.md',
      },
    })
    expect(call?.provenance).not.toHaveProperty('approved')
  })

  it('refuses oversized definitions before creating any task instead of submitting a preview', async () => {
    const { catalog, files } = library()
    files.get(global)?.set('skills/review/SKILL.md', {
      text: '\u00f6'.repeat(33_000),
      version: '2',
    })
    await expect(catalog.invoke('/skill global review')).rejects.toMatchObject({
      code: 'result_too_large',
      data: { reason: 'resource_body_too_large' },
    })
  })

  it('resolves exact names beyond the menu limit, and cannot prove uniqueness across an offline source', async () => {
    const { catalog, files, offline } = library()
    const here = files.get(global)
    for (let number = 0; number < 40; number++) {
      here?.set(`commands/task-${number}.md`, { text: `task ${number}`, version: '1' })
    }
    expect(await catalog.discover({ kind: 'command', target: 'global' })).toMatchObject({
      incomplete: true,
    })
    await expect(catalog.invoke('/cmd global task-39')).resolves.toMatchObject({ task: 'task 39' })
    offline.push({ target: 'node:dev', code: 'node_offline', detail: 'not connected' })
    await expect(catalog.invoke('/cmd:task-39')).rejects.toMatchObject({
      data: { reason: 'resource_lookup_incomplete' },
    })
    await expect(catalog.invoke('/cmd global task-39')).resolves.toMatchObject({ task: 'task 39' })
  })

  it('constructs ordinary addresses without creating a source and confines references to the selected resource', () => {
    const address = resourceAddress(frontend, 'skill', 'review')
    expect(resolveResourceReference(address, './refs/api.md')).toEqual({
      target: 'ws:frontend',
      path: '.agents/skills/review/refs/api.md',
    })
    expect(resolveResourceReference(address, 'SKILL.md')).toEqual({
      target: 'ws:frontend',
      path: '.agents/skills/review/SKILL.md',
    })
    for (const bad of [
      '../other/SKILL.md',
      '/refs/api.md',
      'C:/api.md',
      'C:local.md',
      'refs\\api.md',
      '.',
      '',
    ]) {
      expect(() => resolveResourceReference(address, bad)).toThrowError(
        /stay under its source directory/u,
      )
    }
  })
})
