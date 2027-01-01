import {
  METHOD_FS_LIST,
  METHOD_FS_READ,
  METHOD_FS_STAT,
  METHOD_SEARCH_GLOB,
  METHOD_WORKSPACE_STATUS,
} from 'sigil'

import { requireAgentAccess } from '#arcanist/domain/access'
import { CoreError } from '#arcanist/domain/errors'
import {
  GLOBAL_BODY_MAX_BYTES,
  GLOBAL_COMMANDS_PREFIX,
  GLOBAL_SKILLS_PREFIX,
  globalDefinitionPath,
  globalDirectoryPath,
  globalFilePath,
} from '#arcanist/domain/global'
import { assertTargetAllowed, authorizeTarget, evaluateTarget } from '#arcanist/domain/permissions'
import { formatTarget, parseTarget } from '#arcanist/domain/target'
import { truncateBytes } from '#arcanist/push/gather'
import {
  checkResourceSignal,
  isMissingResource,
  resourceBatches,
  staleResource,
  unavailableResource,
} from '#arcanist/resources/failures'
import {
  agentResourcePath,
  assertResourceSelector,
  resourcePathSpelling,
} from '#arcanist/resources/paths'

import type {
  FsListResult,
  FsReadResult,
  FsStatResult,
  SearchGlobResult,
  WorkspaceStatusResult,
} from 'sigil'

import type { Permissions } from '#arcanist/domain/permissions'
import type { ResolvedTarget } from '#arcanist/domain/target'
import type {
  ResourceSource,
  ResourceUnavailable,
  ScopedResourceOperations,
} from '#arcanist/resources/types'
import type { Arcanist, RuntimePorts } from '#arcanist/runtime/types'

export interface ScopedResourceOptions {
  readonly ports: Pick<RuntimePorts, 'registry' | 'rpc' | 'global' | 'access'>
  readonly core: Pick<Arcanist, 'locateWorkspace'>
  readonly agentId: string
  /** Known target names from registry metadata. Invoked only for aggregate discovery. */
  readonly targets: (signal?: AbortSignal) => Iterable<string> | Promise<Iterable<string>>
  /** Additional route window, such as the layers reachable from a Shell channel. */
  readonly allowTarget?: (target: ResolvedTarget) => boolean
  readonly checkOrigin?: () => void
  /** Authenticated management policy, checked live. Never populated from model arguments. */
  readonly userPermissions?: () => Permissions
}

type RemoteSource = Exclude<ResourceSource, { kind: 'global' }>
type Destination = Pick<RemoteSource, 'node' | 'nodeId' | 'generation'> & {
  readonly workspace?: string
  readonly registration?: string
}

const FAMILY = {
  skill: { dir: GLOBAL_SKILLS_PREFIX.slice(0, -1), pattern: '*/SKILL.md' },
  command: { dir: GLOBAL_COMMANDS_PREFIX.slice(0, -1), pattern: '*.md' },
} as const

function denied(target: ResolvedTarget): CoreError {
  const address = formatTarget(target)
  return new CoreError('target_denied', `${address} is outside the caller's resource scope`, {
    target: address,
  })
}

function notFound(path: string): CoreError {
  return new CoreError('path_invalid', `resource path does not exist: ${path}`, {
    reason: 'not_found',
    path,
  })
}

function notLocal(path: string): CoreError {
  return new CoreError(
    'path_invalid',
    `resource path is not a regular entry under its source: ${path}`,
    {
      reason: 'resource_path_outside_source',
      path,
    },
  )
}

function requireSamePath(source: RemoteSource, expected: string, actual: string): void {
  if (resourcePathSpelling(source.root, actual) !== resourcePathSpelling(source.root, expected)) {
    throw notLocal(expected)
  }
}

function relativeResourcePath(source: RemoteSource, path: string): string {
  const base = agentResourcePath(source, '')
  const full = resourcePathSpelling(source.root, path)
  const prefix = resourcePathSpelling(source.root, base)
  if (!full.startsWith(prefix)) throw notLocal(path)
  return full.slice(prefix.length)
}

export function createScopedResourceOperations(
  options: ScopedResourceOptions,
): ScopedResourceOperations {
  const { ports, core, agentId } = options
  const { registry, rpc, global, access } = ports
  const locator = { locate: (name: string) => core.locateWorkspace(name) }

  function permissions(signal?: AbortSignal): Permissions {
    checkResourceSignal(signal)
    options.checkOrigin?.()
    return options.userPermissions === undefined
      ? requireAgentAccess(access.get(agentId), agentId).permissions
      : options.userPermissions()
  }

  function ensureAllowed(target: ResolvedTarget, signal?: AbortSignal): void {
    assertTargetAllowed(
      permissions(signal),
      target,
      target.kind === 'workspace' ? target.node : undefined,
    )
    if (options.allowTarget?.(target) === false) throw denied(target)
  }

  function ensureDestination(destination: Destination): void {
    const { node, nodeId, generation } = destination
    if (registry.nodeId(node) !== nodeId || registry.onlineGeneration?.(nodeId) !== generation) {
      throw staleResource('node disconnected or changed')
    }
  }

  function checkBinding(source: ResourceSource, signal?: AbortSignal): void {
    if (source.kind === 'global') {
      ensureAllowed(source, signal)
      return
    }
    if (source.kind === 'workspace') {
      ensureAllowed(source, signal)
      const where = locator.locate(source.workspace)
      if (
        where.kind !== 'unique' ||
        where.node !== source.node ||
        where.nodeId !== source.nodeId ||
        where.path !== source.root ||
        where.registration !== source.registration
      ) {
        throw staleResource('workspace registration changed')
      }
    } else {
      ensureAllowed({ kind: 'node', node: source.node }, signal)
    }
    ensureDestination(source)
  }

  async function request<Result>(
    destination: Destination,
    method: string,
    params: unknown,
    beforeSend: () => void,
    signal?: AbortSignal,
  ): Promise<Result> {
    beforeSend()
    const result = await rpc.request<Result>(destination.node, method, params, {
      agent: agentId,
      signal,
      beforeSend,
      binding: {
        node_id: destination.nodeId,
        ...(destination.workspace === undefined ? {} : { workspace: destination.workspace }),
        ...(destination.registration === undefined
          ? {}
          : { registration: destination.registration }),
      },
    })
    beforeSend()
    return result
  }

  function fsRequest<Result>(
    source: RemoteSource,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Result> {
    return request<Result>(
      source,
      method,
      source.kind === 'workspace' ? { ...params, workspace: source.workspace } : params,
      () => checkBinding(source, signal),
      signal,
    )
  }

  async function check(source: ResourceSource, signal?: AbortSignal): Promise<void> {
    checkBinding(source, signal)
    if (source.kind === 'workspace') {
      const info = await request<WorkspaceStatusResult>(
        source,
        METHOD_WORKSPACE_STATUS,
        {
          name: source.workspace,
        },
        () => checkBinding(source, signal),
        signal,
      )
      if (
        info.lifecycle !== 'open' ||
        info.registration !== source.registration ||
        info.path !== source.root
      ) {
        throw staleResource('workspace is not open at that registration')
      }
    } else if (source.kind === 'directory') {
      const directory = await fsRequest<FsStatResult>(
        source,
        METHOD_FS_STAT,
        { path: source.from },
        signal,
      )
      if (
        directory.kind !== 'directory' ||
        directory.path !== source.root ||
        directory.version !== source.rootVersion
      ) {
        throw staleResource('selected directory changed')
      }
    } else if (source.kind === 'node') {
      try {
        const root = await fsRequest<FsStatResult>(
          source,
          METHOD_FS_STAT,
          { path: source.agentsRoot },
          signal,
        )
        if (root.kind !== 'directory' || root.path !== source.root) {
          throw staleResource('node agents directory changed')
        }
      } catch (error) {
        if (source.root !== source.agentsRoot || !isMissingResource(error)) throw error
      }
    }
  }

  async function bind(target: ResolvedTarget, from: string | undefined, signal?: AbortSignal) {
    ensureAllowed(target, signal)
    if (target.kind === 'global') return { kind: 'global', target: 'global' } as const

    const address = formatTarget(target)
    const { node } = target
    const nodeId = registry.nodeId(node)
    const generation = nodeId === undefined ? undefined : registry.onlineGeneration?.(nodeId)
    if (nodeId === undefined || generation === undefined) {
      throw new CoreError('node_offline', `resource source ${address} is offline`)
    }
    const destination = {
      node,
      nodeId,
      generation,
      storeId: registry.resultRetention?.(nodeId)?.store_id,
    }
    if (target.kind === 'workspace') {
      const where = locator.locate(target.workspace)
      if (
        where.kind !== 'unique' ||
        where.node !== node ||
        where.nodeId !== nodeId ||
        !where.registration
      ) {
        throw staleResource('workspace registration is unavailable')
      }
      return {
        ...destination,
        kind: 'workspace',
        target: address,
        workspace: target.workspace,
        root: where.path,
        registration: where.registration,
      } as const
    }

    const current = () => {
      ensureAllowed(target, signal)
      ensureDestination(destination)
    }
    if (from !== undefined) {
      const stat = await request<FsStatResult>(
        destination,
        METHOD_FS_STAT,
        { path: from },
        current,
        signal,
      )
      if (stat.kind !== 'directory') throw notLocal(from)
      return {
        ...destination,
        kind: 'directory',
        target: address,
        from,
        root: stat.path,
        rootVersion: stat.version,
      } as const
    }

    const info = await registry.info(node)
    current()
    if (info?.online !== true || info.nodeId !== nodeId) {
      throw new CoreError('node_offline', `resource source ${address} is offline`)
    }
    const agentsRoot = info.agentsRoot
    if (agentsRoot === undefined) return undefined
    // Canonicalize the published root, not the user's HOME or a guessed fallback.
    let root = agentsRoot
    try {
      const stat = await request<FsStatResult>(
        destination,
        METHOD_FS_STAT,
        { path: agentsRoot },
        current,
        signal,
      )
      if (stat.kind !== 'directory') throw notLocal(agentsRoot)
      root = stat.path
    } catch (error) {
      if (!isMissingResource(error)) throw error
    }
    return { ...destination, kind: 'node', target: address, agentsRoot, root } as const
  }

  /** A missing stat cannot distinguish an absent child from a dangling link. */
  async function plainPath(
    source: RemoteSource,
    base: string,
    segments: readonly string[],
    kind: 'dir' | 'file',
    signal?: AbortSignal,
  ): Promise<void> {
    let parent = base
    for (const [index, segment] of segments.entries()) {
      const expected = index === segments.length - 1 ? kind : 'dir'
      const path = parent === '.' ? segment : `${parent.replace(/\/+$/u, '')}/${segment}`
      let selector: readonly string[] = ['raw']
      for (;;) {
        // oxlint-disable-next-line no-await-in-loop -- The next selector and path decision come from this page.
        const listing = await fsRequest<FsListResult>(
          source,
          METHOD_FS_LIST,
          { path: parent, selector },
          signal,
        )
        requireSamePath(source, parent, listing.path)
        const entry = listing.entries.find(({ name }) => name === segment)
        if (entry !== undefined) {
          if (entry.kind !== expected) throw notLocal(path)
          break
        }
        const next = listing.page.next_selector
        if (next === undefined) {
          if (listing.page.truncated) throw notLocal(path)
          throw notFound(path)
        }
        selector = next
      }
      parent = path
    }
  }

  async function checkResourcePath(
    source: ResourceSource,
    path: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const relative = source.kind === 'global' ? path : relativeResourcePath(source, path)
    const file = globalFilePath(relative) !== undefined
    if (!file && (relative === '.' || globalDirectoryPath(relative) !== relative)) {
      throw notLocal(path)
    }
    await check(source, signal)
    if (source.kind === 'global') return
    const kind = file ? 'file' : 'dir'
    if (source.kind === 'workspace') {
      return plainPath(source, '.', ['.agents', ...relative.split('/')], kind, signal)
    }
    const segments = relative.split('/')
    if (source.kind === 'directory') segments.unshift('.agents')
    return plainPath(source, resourcePathSpelling(source.root, source.root), segments, kind, signal)
  }

  return {
    async sources(selector = {}, signal) {
      assertResourceSelector(selector)
      const granted = permissions(signal)
      const explicit = selector.target !== undefined
      const names =
        selector.target === undefined
          ? [...new Set(await options.targets(signal))]
          : [selector.target]
      const targets = names.flatMap<
        | { readonly name: string; readonly resolved: ResolvedTarget }
        | { readonly unavailable: ResourceUnavailable }
      >((name) => {
        const target = parseTarget(name)
        const where = target.kind === 'workspace' ? locator.locate(target.workspace) : undefined
        const node = where?.kind === 'unique' ? where.node : undefined
        if (!explicit && evaluateTarget(granted, target, node) !== 'allow') return []
        try {
          const resolved = authorizeTarget(granted, target, locator)
          if (options.allowTarget?.(resolved) === false) {
            if (explicit) throw denied(resolved)
            return []
          }
          return [{ name, resolved }]
        } catch (error) {
          if (explicit) throw error
          return [{ unavailable: unavailableResource({ target: name }, error) }]
        }
      })
      const found = await resourceBatches(targets, 4, async (candidate) => {
        if ('unavailable' in candidate) return candidate.unavailable
        try {
          return await bind(candidate.resolved, selector.from, signal)
        } catch (error) {
          checkResourceSignal(signal)
          if (error instanceof CoreError && error.code === 'target_denied') {
            if (explicit) throw error
            return undefined
          }
          return unavailableResource({ target: candidate.name, from: selector.from }, error)
        }
      })
      return found.filter((source) => source !== undefined)
    },
    async list(source, kind, maxResults, signal) {
      checkBinding(source, signal)
      const paths: string[] = []
      if (source.kind === 'global') {
        const all = await global.list()
        checkBinding(source, signal)
        for (const entry of all) {
          if (globalDefinitionPath(entry.file)?.kind !== kind) continue
          if (paths.length === maxResults) return { paths, truncated: true }
          paths.push(entry.file)
        }
        return { paths, truncated: false }
      }

      const family = FAMILY[kind]
      const path = agentResourcePath(source, family.dir)
      if (source.kind === 'workspace') {
        // The node projects escaped symlinks back to workspace-relative reply
        // paths. Check physical entry kinds before walking any workspace tree.
        await plainPath(source, '.', ['.agents', family.dir], 'dir', signal)
      } else {
        const stat = await fsRequest<FsStatResult>(source, METHOD_FS_STAT, { path }, signal)
        requireSamePath(source, path, stat.path)
        if (stat.kind !== 'directory') throw notLocal(path)
      }
      const result = await fsRequest<SearchGlobResult>(
        source,
        METHOD_SEARCH_GLOB,
        {
          path,
          pattern: family.pattern,
          max_results: maxResults,
          program_bytes: GLOBAL_BODY_MAX_BYTES,
        },
        signal,
      )
      requireSamePath(source, path, result.path)
      for (const match of result.matches) {
        if (match.kind !== 'file') continue
        const relative = relativeResourcePath(source, match.path)
        if (
          relative.startsWith(`${family.dir}/`) &&
          globalDefinitionPath(relative)?.kind === kind
        ) {
          paths.push(relative)
        }
      }
      return {
        paths,
        truncated:
          result.total >= maxResults ||
          result.page.truncated ||
          result.program?.status !== 'complete',
      }
    },
    async read(source, path, { maxBytes, maxLines, expectedVersion, signal }) {
      checkBinding(source, signal)
      if (source.kind === 'global') {
        if (globalDefinitionPath(path) === undefined) throw notLocal(path)
        const { body, updatedAt } = await global.read(path)
        checkBinding(source, signal)
        const version = String(updatedAt)
        if (expectedVersion !== undefined && version !== expectedVersion) {
          throw staleResource('file version changed')
        }
        let end = 0
        for (let line = 0; line < (maxLines ?? 0); line++) {
          end = body.indexOf('\n', end) + 1
          if (end === 0) break
        }
        const bounded = truncateBytes(end === 0 ? body : body.slice(0, end), maxBytes)
        return {
          text: bounded.text,
          version,
          complete: !bounded.truncated && (end === 0 || end === body.length),
        }
      }
      const relative = relativeResourcePath(source, path)
      if (globalDefinitionPath(relative) === undefined) throw notLocal(path)
      if (source.kind === 'workspace') {
        await plainPath(source, '.', ['.agents', ...relative.split('/')], 'file', signal)
      }
      const stat = await fsRequest<FsStatResult>(source, METHOD_FS_STAT, { path }, signal)
      requireSamePath(source, path, stat.path)
      if (stat.kind !== 'file') throw notLocal(path)
      if (expectedVersion !== undefined && stat.version !== expectedVersion) {
        throw staleResource('file version changed')
      }
      const limit = maxLines === undefined ? maxBytes : GLOBAL_BODY_MAX_BYTES
      if (stat.size > limit) return { text: '', version: stat.version, complete: false }
      const result = await fsRequest<FsReadResult>(
        source,
        METHOD_FS_READ,
        {
          path,
          selector: [`1-${maxLines ?? 1}`, 'raw'],
          // A zero program budget retains the rendered head but publishes no file evidence.
          program_bytes: maxLines === undefined ? maxBytes : 0,
        },
        signal,
      )
      requireSamePath(source, path, result.path)
      if (result.version !== stat.version) throw staleResource('file changed while it was read')
      if (maxLines !== undefined) {
        return {
          text: truncateBytes(result.text, maxBytes).text,
          version: result.version,
          complete: false,
        }
      }
      if (result.program?.status === 'limit')
        return { text: '', version: result.version, complete: false }
      if (result.program?.status !== 'complete' || typeof result.program.value !== 'string') {
        throw new CoreError('upstream_error', 'node did not return a complete resource body')
      }
      return { text: result.program.value, version: result.version, complete: true }
    },
    check,
    checkBinding,
    checkResourcePath,
  }
}
