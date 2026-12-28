import { METHOD_FS_LIST, METHOD_FS_STAT } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import {
  GLOBAL_AGENTS_PATH,
  globalDirectoryPath,
  globalFilePath,
  isGlobalSkillName,
} from '#arcanist/domain/global'

import type { FsListResult, FsStatResult, RequestBinding } from 'sigil'

import type { WorkspaceLocation } from '#arcanist/domain/target'
import type { GlobalEntry, NodeRegistryPort, RpcPort } from '#arcanist/ports/types'

/** How many immediate children one directory page serves. */
export const DIRECTORY_PAGE_SIZE = 200

/** One node/workspace route a directory listing or reference is pinned to. */
export interface BrowseDestination {
  readonly node: string
  readonly nodeId: string
  readonly generation?: number
  readonly workspace?: string
  readonly registration?: string
  readonly root?: string
}

/** The transport and locator a browse operation needs. */
export interface BrowseOptions {
  readonly ports: {
    readonly registry: NodeRegistryPort
    readonly rpc: RpcPort
  }
  readonly core: { locateWorkspace(name: string, expectedNodeId?: string): WorkspaceLocation }
  readonly signal?: AbortSignal
  /** Recheck the owning authenticated session/instance before and after transport. */
  readonly check?: () => void
}

/** One immediate entry of a node or workspace directory. */
export interface BrowseEntry {
  readonly name: string
  readonly kind: 'file' | 'directory' | 'link'
}

/** One page of immediate entries from a real node/workspace directory. */
export interface BrowseListing {
  readonly entries: readonly BrowseEntry[]
  readonly total: number
  readonly path: string
}

/** One immediate entry of the virtual Global directory. */
export interface GlobalBrowseEntry {
  readonly name: string
  readonly path: string
  readonly type: 'file' | 'directory'
  readonly version?: string
}

/** One page of immediate Global entries. */
export interface GlobalBrowseListing {
  readonly path: string
  readonly entries: readonly GlobalBrowseEntry[]
  readonly total: number
}

/** What one path currently is in the virtual Global layer. */
export interface GlobalPathState {
  readonly path: string
  readonly type: 'file' | 'directory'
  readonly version?: string
}

/** A stale source binding, path, or cursor; callers re-list and re-select. */
export function staleBrowse(detail: string): CoreError {
  return new CoreError('precondition_failed', `stale binding: ${detail}`, {
    reason: 'stale_binding',
    detail,
  })
}

function invalidPath(message: string, path: string, reason: string): CoreError {
  return new CoreError('path_invalid', message, { reason, path })
}

/** Whether a string is an absolute target-native path. */
export function isAbsoluteTargetPath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(path) || path.startsWith('\\\\')
}

/** Whether a string is a canonical workspace-relative path (`.` or child segments). */
export function isWorkspaceRelativePath(path: string): boolean {
  if (path === '.') return true
  if (path.length === 0 || path.startsWith('/') || path.includes('\\') || path.includes('\0')) {
    return false
  }
  return path
    .split('/')
    .every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

/** Join one listed child name onto a model-facing path of any target. */
export function childPath(target: string, parent: string, name: string): string {
  if (target === 'global' || target.startsWith('ws:')) {
    return parent === '.' || parent === '' ? name : `${parent}/${name}`
  }
  if (parent === '' || parent === '/') return `/${name}`
  if (parent.endsWith('/') || parent.endsWith('\\')) return `${parent}${name}`
  const separator = parent.includes('\\') && !parent.includes('/') ? '\\' : '/'
  return `${parent}${separator}${name}`
}

/** Turn one workspace-relative path into the node's absolute path spelling. */
export function absoluteWorkspacePath(root: string, relative: string): string {
  if (relative === '.' || relative === '') return root
  const separator = root.includes('\\') && !root.includes('/') ? '\\' : '/'
  const rest = relative.replaceAll('/', separator)
  if (root.endsWith('/') || root.endsWith('\\')) return `${root}${rest}`
  return `${root}${separator}${rest}`
}

/** The wire binding that pins one destination against replacement. */
export function destinationBinding(destination: BrowseDestination): RequestBinding {
  return {
    node_id: destination.nodeId,
    ...(destination.workspace === undefined ? {} : { workspace: destination.workspace }),
    ...(destination.registration === undefined ? {} : { registration: destination.registration }),
  }
}

/** Refuse a stale node/connection/workspace registration before any work. */
export function checkBrowseDestination(
  registry: Pick<NodeRegistryPort, 'nodeId' | 'onlineGeneration'>,
  core: BrowseOptions['core'],
  destination: BrowseDestination,
): void {
  if (registry.nodeId(destination.node) !== destination.nodeId) {
    throw staleBrowse('node identity changed')
  }
  if (
    destination.generation !== undefined &&
    registry.onlineGeneration?.(destination.nodeId) !== destination.generation
  ) {
    throw staleBrowse('node connection changed')
  }
  if (destination.workspace === undefined) return
  const where = core.locateWorkspace(destination.workspace, destination.nodeId)
  if (
    where.kind !== 'unique' ||
    where.node !== destination.node ||
    where.nodeId !== destination.nodeId ||
    where.path !== destination.root ||
    where.registration !== destination.registration
  ) {
    throw staleBrowse('workspace registration changed')
  }
}

function checked(options: BrowseOptions, destination: BrowseDestination): () => void {
  return () => {
    options.check?.()
    checkBrowseDestination(options.ports.registry, options.core, destination)
  }
}

async function destinationRequest<Result>(
  options: BrowseOptions,
  destination: BrowseDestination,
  method: string,
  params: unknown,
): Promise<Result> {
  const recheck = checked(options, destination)
  recheck()
  const result = await options.ports.rpc.request<Result>(destination.node, method, params, {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    binding: destinationBinding(destination),
    beforeSend: recheck,
  })
  recheck()
  return result
}

/**
 * `fs.stat` one path under the destination's pinned node binding.
 *
 * A workspace call stays workspace-scoped with a relative path so the native
 * admission gate checks its registration; the answer is normalized back to an
 * absolute path for callers that open or recheck a directory.
 */
export async function statDestination(
  options: BrowseOptions,
  destination: BrowseDestination,
  path: string,
): Promise<FsStatResult> {
  const workspace = destination.workspace
  if (workspace === undefined) {
    if (!isAbsoluteTargetPath(path)) {
      throw invalidPath(`expected an absolute path, got ${path}`, path, 'illegal_on_target')
    }
    return destinationRequest<FsStatResult>(options, destination, METHOD_FS_STAT, { path })
  }
  if (!isWorkspaceRelativePath(path)) {
    throw invalidPath(`expected a workspace-relative path, got ${path}`, path, 'illegal_on_target')
  }
  const root = destination.root
  if (root === undefined || !isAbsoluteTargetPath(root)) {
    throw staleBrowse('workspace root is unknown')
  }
  const result = await destinationRequest<FsStatResult>(options, destination, METHOD_FS_STAT, {
    path,
    workspace,
  })
  if (isAbsoluteTargetPath(result.path)) return result
  return { ...result, path: absoluteWorkspacePath(root, result.path) }
}

function checkedWindow(offset: number, limit: number): void {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new CoreError('bad_frame', 'directory offset must be a non-negative integer')
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > DIRECTORY_PAGE_SIZE) {
    throw new CoreError('bad_frame', `directory page must be 1..${DIRECTORY_PAGE_SIZE} entries`)
  }
}

/**
 * List one bounded page of immediate entries from a real node/workspace.
 *
 * The selector stays in logical coordinates (`raw`) so one rendered table row
 * equals one entry, even when a very long name folds in the display. The node
 * still owns path resolution, workspace routing and the bounded page.
 */
export async function listDestination(
  options: BrowseOptions,
  destination: BrowseDestination,
  path: string,
  offset = 0,
  limit = DIRECTORY_PAGE_SIZE,
): Promise<BrowseListing> {
  checkedWindow(offset, limit)
  const first = offset + 3
  const last = offset + limit + 2
  const selector = [`${first}-${last}`, 'raw']
  const result = await destinationRequest<FsListResult>(options, destination, METHOD_FS_LIST, {
    path,
    ...(destination.workspace === undefined ? {} : { workspace: destination.workspace }),
    selector,
  })
  return {
    path: result.path,
    total: result.total,
    entries: result.entries.map((entry) => ({
      name: entry.name,
      kind: entry.kind === 'dir' ? 'directory' : entry.kind === 'link' ? 'link' : 'file',
    })),
  }
}

function byName<Entry extends { readonly name: string }>(left: Entry, right: Entry): number {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
}

/**
 * List one bounded page of immediate entries in the virtual Global layer.
 *
 * `commands` and `skills` are structural directories even while empty, so a
 * user can create the first definition through the browser. Files carry the
 * store's `updatedAt` version token; directories are virtual.
 */
export async function listGlobalDirectory(
  store: { list(): Promise<readonly GlobalEntry[]> },
  path: string,
  offset = 0,
  limit = DIRECTORY_PAGE_SIZE,
): Promise<GlobalBrowseListing> {
  checkedWindow(offset, limit)
  const canonical = globalDirectoryPath(path)
  if (canonical === undefined) {
    if (globalFilePath(path) !== undefined) {
      throw invalidPath(`${path} is a file, not a directory`, path, 'not_a_directory')
    }
    throw invalidPath(`global directory ${path} is not stored`, path, 'not_found')
  }
  const rows = (await store.list())
    .filter(
      (row) =>
        globalFilePath(row.file) !== undefined &&
        row.file.startsWith(canonical === '.' ? '' : `${canonical}/`),
    )
    .toSorted((left, right) => (left.file < right.file ? -1 : left.file > right.file ? 1 : 0))
  if (canonical.startsWith('skills/') && rows.length === 0) {
    throw invalidPath(`global directory ${canonical} is not stored`, canonical, 'not_found')
  }
  const entries: GlobalBrowseEntry[] = []
  if (canonical === '.') {
    entries.push(
      { name: 'commands', path: 'commands', type: 'directory' },
      { name: 'skills', path: 'skills', type: 'directory' },
    )
    const agents = rows.find((row) => row.file === GLOBAL_AGENTS_PATH)
    if (agents !== undefined) {
      entries.push({
        name: GLOBAL_AGENTS_PATH,
        path: GLOBAL_AGENTS_PATH,
        type: 'file',
        version: String(agents.updatedAt),
      })
    }
  } else if (canonical === 'commands') {
    for (const row of rows) {
      const name = row.file.slice('commands/'.length)
      if (name.length === 0) continue
      entries.push({ name, path: row.file, type: 'file', version: String(row.updatedAt) })
    }
  } else if (canonical === 'skills') {
    const names = new Set<string>()
    for (const row of rows) {
      const rest = row.file.slice('skills/'.length)
      const name = rest.split('/')[0]
      if (name !== undefined && isGlobalSkillName(name)) names.add(name)
    }
    for (const name of [...names].toSorted()) {
      entries.push({ name, path: `skills/${name}`, type: 'directory' })
    }
  } else {
    const prefix = `${canonical}/`
    const children = new Map<string, GlobalBrowseEntry>()
    for (const row of rows) {
      if (!row.file.startsWith(prefix)) continue
      const rest = row.file.slice(prefix.length)
      const segment = rest.split('/')[0]
      if (segment === undefined || segment.length === 0) continue
      const child = `${canonical}/${segment}`
      if (rest.includes('/')) {
        children.set(segment, { name: segment, path: child, type: 'directory' })
      } else if (!children.has(segment)) {
        children.set(segment, {
          name: segment,
          path: child,
          type: 'file',
          version: String(row.updatedAt),
        })
      }
    }
    entries.push(...children.values())
  }
  entries.sort(byName)
  const total = entries.length
  return {
    path: canonical,
    entries: entries.slice(offset, offset + limit),
    total,
  }
}

/** Observe what one Global virtual path currently names, or `undefined` when absent. */
export async function inspectGlobalPath(
  store: { list(): Promise<readonly GlobalEntry[]> },
  path: string,
): Promise<GlobalPathState | undefined> {
  const all = (await store.list()).filter((row) => globalFilePath(row.file) !== undefined)
  if (globalFilePath(path) !== undefined) {
    const row = all.find((entry) => entry.file === path)
    if (row !== undefined) {
      return { path, type: 'file', version: String(row.updatedAt) }
    }
  }
  const directory = globalDirectoryPath(path)
  if (directory === undefined || directory !== path) return undefined
  if (directory === '.' || directory === 'commands' || directory === 'skills') {
    return { path: directory, type: 'directory' }
  }
  const prefix = `${directory}/`
  return all.some((row) => row.file.startsWith(prefix))
    ? { path: directory, type: 'directory' }
    : undefined
}
