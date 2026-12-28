import { randomUUID } from 'node:crypto'

import {
  CoreError,
  DIRECTORY_PAGE_SIZE,
  checkBrowseDestination,
  childPath,
  globalDirectoryPath,
  inspectGlobalPath,
  isAbsoluteTargetPath,
  isWorkspaceRelativePath,
  listDestination,
  listGlobalDirectory,
  staleBrowse,
  statDestination,
} from 'arcanist'
import { isSigilError } from 'sigil'

import { RECENT_LIMIT, readBookmarks, updateBookmarks } from '#dsh-grimoire/web/bookmarks'

import type { BrowseDestination, BrowseListing, BrowseOptions, GlobalBrowseListing } from 'arcanist'
import type { FsStatResult } from 'sigil'

import type { BookmarkData, StoredBookmark, StoredDirectory } from '#dsh-grimoire/web/bookmarks'
import type {
  WebBookmark,
  WebDirectory,
  WebDirectoryEntry,
  WebNode,
  WebPage,
  WebReference,
  WebRequestOf,
  WebResults,
  WebSnapshot,
  WebTarget,
  WebWorkspace,
} from '#dsh-grimoire/web/contract'
import type { WebSession } from '#dsh-grimoire/web/session'

/** The workspace rows and default target Leases owns; names are already bound. */
export interface WorkspaceListing {
  readonly workspaces: readonly WebWorkspace[]
  readonly defaultTarget?: WebTarget
}

/** The workspace facts a bound root directory needs. */
export interface WorkspaceDirectoryRow {
  readonly alias: string
  readonly node: string
  readonly root: string
  readonly registration: string
  readonly nodeId: string
  readonly generation?: number
}

/** A directory resolved against live node and workspace authority. */
export interface BoundDirectory {
  readonly target: WebTarget
  readonly node: string
  readonly nodeId: string
  readonly generation?: number
  /** Canonical target-native absolute path; for a workspace this includes its root. */
  readonly path: string
  readonly workspace?: string
  readonly registration?: string
}

/** The persistent roots a snapshot projects; the endpoint owns revision/default target. */
export type TreeRoots = Pick<
  WebSnapshot,
  'global' | 'nodes' | 'workspaces' | 'favorites' | 'recent'
>

type Authority =
  | { readonly kind: 'global' }
  | {
      readonly kind: 'node'
      readonly node: string
      readonly nodeId: string
      readonly generation?: number
    }
  | {
      readonly kind: 'workspace'
      readonly node: string
      readonly nodeId: string
      readonly generation?: number
      readonly workspace: string
      readonly registration?: string
      readonly root: string
    }

interface LocationRecord {
  readonly token: string
  readonly key: string
  readonly target: WebTarget
  readonly path: string
  readonly type: 'file' | 'directory'
  readonly authority: Authority
  readonly version?: string
}

interface TreeState {
  readonly tokens: Map<string, LocationRecord>
  readonly keys: Map<string, string>
}

const MAX_TOKENS = 4096
const states = new WeakMap<object, TreeState>()

function stateOf(session: WebSession): TreeState {
  let state = states.get(session.state)
  if (state === undefined) {
    state = { tokens: new Map(), keys: new Map() }
    states.set(session.state, state)
  }
  return state
}

function authorityKey(authority: Authority): string {
  if (authority.kind === 'global') return 'global'
  const fields = [authority.kind, authority.node, authority.nodeId, authority.generation ?? null]
  if (authority.kind === 'workspace')
    fields.push(authority.workspace, authority.registration ?? null, authority.root)
  return JSON.stringify(fields)
}

function tokenFor(
  session: WebSession,
  target: WebTarget,
  path: string,
  type: 'file' | 'directory',
  authority: Authority,
  version?: string,
): string {
  const state = stateOf(session)
  const key = JSON.stringify([authorityKey(authority), target, path, type, version ?? null])
  const existing = state.keys.get(key)
  if (existing !== undefined && state.tokens.has(existing)) return existing
  if (state.tokens.size >= MAX_TOKENS) {
    const oldest = state.tokens.keys().next()
    if (!oldest.done) {
      const record = state.tokens.get(oldest.value)
      state.tokens.delete(oldest.value)
      if (record !== undefined && state.keys.get(record.key) === record.token) {
        state.keys.delete(record.key)
      }
    }
  }
  const token = randomUUID()
  const record: LocationRecord = {
    token,
    key,
    target,
    path,
    type,
    authority,
    ...(version === undefined ? {} : { version }),
  }
  state.tokens.set(token, record)
  state.keys.set(key, token)
  return token
}

function directoryOf(
  session: WebSession,
  target: WebTarget,
  path: string,
  authority: Authority,
): WebDirectory {
  return {
    target,
    path,
    binding: tokenFor(session, target, path, 'directory', authority),
    type: 'directory',
  }
}

function recordFor(
  session: WebSession,
  ref: Pick<WebReference, 'target' | 'path' | 'binding'> & { readonly type: string },
  expectedType?: 'file' | 'directory',
): LocationRecord {
  const record = stateOf(session).tokens.get(ref.binding)
  if (
    record === undefined ||
    record.target !== ref.target ||
    record.path !== ref.path ||
    record.type !== ref.type ||
    (expectedType !== undefined && record.type !== expectedType)
  ) {
    throw staleBrowse('this selection no longer matches its source')
  }
  return record
}

function destinationOf(
  authority: Exclude<Authority, { readonly kind: 'global' }>,
): BrowseDestination {
  if (authority.kind === 'node') {
    return {
      node: authority.node,
      nodeId: authority.nodeId,
      ...(authority.generation === undefined ? {} : { generation: authority.generation }),
    }
  }
  return {
    node: authority.node,
    nodeId: authority.nodeId,
    ...(authority.generation === undefined ? {} : { generation: authority.generation }),
    workspace: authority.workspace,
    ...(authority.registration === undefined ? {} : { registration: authority.registration }),
    root: authority.root,
  }
}

function browseOptions(session: WebSession): BrowseOptions {
  return {
    ports: { registry: session.ports.registry, rpc: session.ports.rpc },
    core: session.core,
    signal: session.signal,
    check: () => session.current(),
  }
}

function asStalePath(error: unknown): unknown {
  const failure = error instanceof CoreError || isSigilError(error) ? error : undefined
  if (failure?.code !== 'path_invalid') return error
  const data = failure.data
  const reason =
    typeof data === 'object' && data !== null && !Array.isArray(data) && 'reason' in data
      ? data.reason
      : undefined
  if (reason === 'not_found' || reason === 'not_a_directory' || reason === 'illegal_on_target') {
    return staleBrowse(failure.message)
  }
  return error
}

function encodeCursor(binding: string, offset: number): string {
  return Buffer.from(JSON.stringify({ b: binding, o: offset }), 'utf8').toString('base64url')
}

function cursorOffset(cursor: string | undefined, binding: string): number {
  if (cursor === undefined) return 0
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      'b' in parsed &&
      parsed.b === binding &&
      'o' in parsed &&
      typeof parsed.o === 'number' &&
      Number.isSafeInteger(parsed.o) &&
      parsed.o >= 0 &&
      parsed.o <= Number.MAX_SAFE_INTEGER - DIRECTORY_PAGE_SIZE
    ) {
      return parsed.o
    }
  } catch {
    // Fall through to the one stale failure.
  }
  throw staleBrowse('directory cursor belongs to another listing')
}

function labelFor(target: WebTarget, path: string): string {
  if (target === 'global') {
    if (path === '.') return 'Global'
    const parts = path.split('/')
    return parts[parts.length - 1] ?? path
  }
  const name = target.slice(target.indexOf(':') + 1)
  if (path === '.' || path === '/') return name
  const parts = path
    .replaceAll('\\', '/')
    .split('/')
    .filter((part) => part.length > 0)
  return parts[parts.length - 1] ?? name
}

function storedOf(record: LocationRecord, path: string): StoredDirectory {
  const { authority } = record
  if (authority.kind === 'global') return { target: 'global', path }
  if (authority.kind === 'node') {
    return {
      target: record.target,
      path,
      node: authority.node,
      nodeId: authority.nodeId,
    }
  }
  return {
    target: record.target,
    path,
    node: authority.node,
    nodeId: authority.nodeId,
    workspace: authority.workspace,
    ...(authority.registration === undefined ? {} : { registration: authority.registration }),
    root: authority.root,
  }
}

function bookmarkKey(directory: StoredDirectory): string {
  return JSON.stringify([
    directory.target,
    directory.path,
    directory.node ?? '',
    directory.nodeId ?? '',
    directory.workspace ?? '',
    directory.registration ?? '',
    directory.root ?? '',
  ])
}

function openGeneration(session: WebSession, node: string, nodeId: string): number | undefined {
  if (session.ports.registry.nodeId(node) !== nodeId) return undefined
  return session.ports.registry.onlineGeneration?.(nodeId)
}

function bookmarkDirectory(session: WebSession, stored: StoredDirectory): WebDirectory {
  if (stored.target === 'global') {
    return directoryOf(session, 'global', stored.path, { kind: 'global' })
  }
  const node = stored.node ?? stored.target.slice(stored.target.indexOf(':') + 1)
  const nodeId = stored.nodeId ?? ''
  const generation = openGeneration(session, node, nodeId)
  if (stored.target.startsWith('node:')) {
    return directoryOf(session, stored.target, stored.path, {
      kind: 'node',
      node,
      nodeId,
      ...(generation === undefined ? {} : { generation }),
    })
  }
  const workspace = stored.workspace ?? stored.target.slice('ws:'.length)
  return directoryOf(session, stored.target, stored.path, {
    kind: 'workspace',
    node,
    nodeId,
    ...(generation === undefined ? {} : { generation }),
    workspace,
    ...(stored.registration === undefined ? {} : { registration: stored.registration }),
    root: stored.root ?? '',
  })
}

/** Project the authoritative roots for one authenticated owner session. */
export async function treeRoots(
  session: WebSession,
  listing: WorkspaceListing,
): Promise<TreeRoots> {
  session.current()
  const global = directoryOf(session, 'global', '.', { kind: 'global' })
  const nodes: WebNode[] = []
  for (const info of await session.ports.registry.list()) {
    session.current()
    const nodeId = info.nodeId ?? session.ports.registry.nodeId(info.name) ?? ''
    const generation =
      info.online && nodeId.length > 0
        ? session.ports.registry.onlineGeneration?.(nodeId)
        : undefined
    const target: `node:${string}` = `node:${info.name}`
    const directory = directoryOf(session, target, '/', {
      kind: 'node',
      node: info.name,
      nodeId,
      ...(generation === undefined ? {} : { generation }),
    })
    nodes.push({ target, name: info.name, online: info.online, directory })
  }
  const data = await readBookmarks()
  session.current()
  const project = (bookmarks: readonly StoredBookmark[]): WebBookmark[] =>
    bookmarks.map(({ label, directory }) => ({
      label,
      directory: bookmarkDirectory(session, directory),
    }))
  return {
    global,
    nodes,
    workspaces: listing.workspaces,
    favorites: project(data.favorites),
    recent: project(data.recent),
  }
}

/** List one bounded page of an already-bound directory. */
export async function listDirectory(
  session: WebSession,
  request: WebRequestOf<'listDirectory'>,
): Promise<WebPage<WebDirectoryEntry>> {
  session.current()
  const record = recordFor(session, request.directory, 'directory')
  const authority = record.authority
  const offset = cursorOffset(request.cursor, record.token)
  if (authority.kind === 'global') {
    let page: GlobalBrowseListing
    try {
      page = await listGlobalDirectory(
        session.ports.global,
        record.path,
        offset,
        DIRECTORY_PAGE_SIZE,
      )
    } catch (error) {
      throw asStalePath(error)
    }
    session.current()
    const entries: WebDirectoryEntry[] = page.entries.map((entry) => ({
      name: entry.name,
      target: 'global',
      path: entry.path,
      type: entry.type,
      binding: tokenFor(session, 'global', entry.path, entry.type, authority, entry.version),
    }))
    const nextOffset = offset + page.entries.length
    return {
      entries,
      ...(page.entries.length > 0 && nextOffset < page.total
        ? { next: encodeCursor(record.token, nextOffset) }
        : {}),
    }
  }
  if (authority.kind === 'workspace' && !isWorkspaceRelativePath(record.path)) {
    throw staleBrowse('workspace path is outside its root')
  }
  const destination = destinationOf(authority)
  checkBrowseDestination(session.ports.registry, session.core, destination)
  let page: BrowseListing
  try {
    page = await listDestination(
      browseOptions(session),
      destination,
      record.path,
      offset,
      DIRECTORY_PAGE_SIZE,
    )
  } catch (error) {
    throw asStalePath(error)
  }
  session.current()
  const entries: WebDirectoryEntry[] = []
  for (const entry of page.entries) {
    // fs.list never follows a link, and a reference has no link type to bind.
    if (entry.kind === 'link') continue
    const type = entry.kind
    const path = childPath(record.target, record.path, entry.name)
    entries.push({
      name: entry.name,
      target: record.target,
      path,
      type,
      binding: tokenFor(session, record.target, path, type, authority),
    })
  }
  const nextOffset = offset + page.entries.length
  return {
    entries,
    ...(page.entries.length > 0 && nextOffset < page.total
      ? { next: encodeCursor(record.token, nextOffset) }
      : {}),
  }
}

/** Persist one owner-level favorite or recent visit, or remove a favorite. */
export async function bookmark(
  session: WebSession,
  request: WebRequestOf<'bookmark'>,
): Promise<WebResults['bookmark']> {
  session.current()
  const record = recordFor(session, request.directory, 'directory')
  if (request.action === 'unfavorite') {
    const stored = storedOf(record, record.path)
    const key = bookmarkKey(stored)
    await updateBookmarks((current) => ({
      favorites: current.favorites.filter((entry) => bookmarkKey(entry.directory) !== key),
      recent: current.recent,
    }))
    session.current()
    session.changed()
    return {}
  }
  let path = record.path
  let directory = request.directory
  if (record.authority.kind === 'global') {
    const state = await inspectGlobalPath(session.ports.global, record.path)
    session.current()
    if (state === undefined || state.type !== 'directory' || state.path !== record.path) {
      throw staleBrowse('global directory no longer exists')
    }
  } else {
    const bound = await validateDirectory(session, request.directory)
    if (record.target.startsWith('node:') && bound.path !== record.path) {
      const binding = tokenFor(session, record.target, bound.path, 'directory', record.authority)
      path = bound.path
      directory = { target: record.target, path: bound.path, binding, type: 'directory' }
    }
  }
  const stored = storedOf(record, path)
  const entry: StoredBookmark = { label: labelFor(record.target, path), directory: stored }
  const key = bookmarkKey(stored)
  await updateBookmarks((current): BookmarkData => {
    if (request.action === 'favorite') {
      return {
        favorites: [
          entry,
          ...current.favorites.filter((item) => bookmarkKey(item.directory) !== key),
        ],
        recent: current.recent,
      }
    }
    return {
      favorites: current.favorites,
      recent: [
        entry,
        ...current.recent.filter((item) => bookmarkKey(item.directory) !== key),
      ].slice(0, RECENT_LIMIT),
    }
  })
  session.current()
  session.changed()
  return { directory }
}

/** Revalidate one selected file or directory against live authority and path. */
export async function checkReference(
  session: WebSession,
  ref: WebReference | WebDirectory,
): Promise<void> {
  session.current()
  const record = recordFor(session, ref)
  const authority = record.authority
  if (authority.kind === 'global') {
    const canonical = ref.type === 'directory' ? globalDirectoryPath(ref.path) : ref.path
    if (canonical === undefined || canonical !== record.path) {
      throw staleBrowse('global path spelling changed')
    }
    const state = await inspectGlobalPath(session.ports.global, ref.path)
    session.current()
    if (state === undefined || state.type !== ref.type || state.path !== record.path) {
      throw staleBrowse('global path no longer exists')
    }
    if (record.version !== undefined && state.version !== record.version) {
      throw staleBrowse('global file changed')
    }
    return
  }
  if (authority.kind === 'workspace' && !isWorkspaceRelativePath(ref.path)) {
    throw staleBrowse('workspace path is outside its root')
  }
  if (authority.kind === 'node' && !isAbsoluteTargetPath(ref.path)) {
    throw staleBrowse('reference path is not absolute')
  }
  const destination = destinationOf(authority)
  checkBrowseDestination(session.ports.registry, session.core, destination)
  let stat: FsStatResult
  try {
    stat = await statDestination(browseOptions(session), destination, ref.path)
  } catch (error) {
    throw asStalePath(error)
  }
  session.current()
  const expected = ref.type === 'file' ? 'file' : 'directory'
  if (stat.kind !== expected) throw staleBrowse('path changed type')
  if (record.version !== undefined && stat.version !== record.version) {
    throw staleBrowse('file changed')
  }
}

/** Resolve and check one selected directory, canonicalizing its absolute path. */
export async function validateDirectory(
  session: WebSession,
  directory: WebDirectory,
): Promise<BoundDirectory> {
  session.current()
  const record = recordFor(session, directory, 'directory')
  const authority = record.authority
  if (authority.kind === 'global') {
    throw new CoreError(
      'target_invalid',
      'a Global virtual directory cannot be opened as a workspace',
      { reason: 'not_a_workspace' },
    )
  }
  if (authority.kind === 'workspace' && !isWorkspaceRelativePath(record.path)) {
    throw staleBrowse('workspace path is outside its root')
  }
  if (authority.kind === 'node' && !isAbsoluteTargetPath(record.path)) {
    throw staleBrowse('directory path is not absolute')
  }
  const destination = destinationOf(authority)
  checkBrowseDestination(session.ports.registry, session.core, destination)
  let stat: FsStatResult
  try {
    stat = await statDestination(browseOptions(session), destination, record.path)
  } catch (error) {
    throw asStalePath(error)
  }
  session.current()
  if (stat.kind !== 'directory') throw staleBrowse('path is no longer a directory')
  const generation = session.ports.registry.onlineGeneration?.(authority.nodeId)
  return {
    target: record.target,
    node: authority.node,
    nodeId: authority.nodeId,
    ...(generation === undefined ? {} : { generation }),
    path: stat.path,
    ...(authority.kind === 'workspace'
      ? {
          workspace: authority.workspace,
          ...(authority.registration === undefined ? {} : { registration: authority.registration }),
        }
      : {}),
  }
}

/** Recheck a directory and return its canonical bound handle. */
export async function refreshDirectory(
  session: WebSession,
  directory: WebDirectory,
): Promise<WebDirectory> {
  session.current()
  const record = recordFor(session, directory, 'directory')
  if (record.authority.kind === 'global') {
    await checkReference(session, directory)
    return directory
  }
  const bound = await validateDirectory(session, directory)
  if (record.target.startsWith('node:') && bound.path !== record.path) {
    return directoryOf(session, record.target, bound.path, record.authority)
  }
  return directory
}

/** Mint the bound root directory for one retained or live workspace row. */
export function workspaceDirectory(session: WebSession, row: WorkspaceDirectoryRow): WebDirectory {
  session.current()
  const generation = row.generation ?? openGeneration(session, row.node, row.nodeId)
  const target: `ws:${string}` = `ws:${row.alias}`
  return directoryOf(session, target, '.', {
    kind: 'workspace',
    node: row.node,
    nodeId: row.nodeId,
    ...(generation === undefined ? {} : { generation }),
    workspace: row.alias,
    registration: row.registration,
    root: row.root,
  })
}

/** Mint a bound directory for one already validated canonical node path. */
export function nodeDirectory(session: WebSession, node: string, path: string): WebDirectory {
  session.current()
  if (!isAbsoluteTargetPath(path)) {
    throw new CoreError('path_invalid', `node directory path must be absolute: ${path}`, {
      reason: 'illegal_on_target',
      path,
    })
  }
  const nodeId = session.ports.registry.nodeId(node)
  if (nodeId === undefined) {
    throw new CoreError('precondition_failed', `node ${node} is not registered`, {
      reason: 'stale_binding',
      detail: 'node_unknown',
    })
  }
  const generation = session.ports.registry.onlineGeneration?.(nodeId)
  const target: `node:${string}` = `node:${node}`
  return directoryOf(session, target, path, {
    kind: 'node',
    node,
    nodeId,
    ...(generation === undefined ? {} : { generation }),
  })
}

/** Resolve a workspace-root binding minted in this session for open/close/status. */
export function resolveWorkspaceBinding(
  session: WebSession,
  binding: string,
): BoundDirectory | undefined {
  session.current()
  const record = stateOf(session).tokens.get(binding)
  if (record === undefined || record.type !== 'directory') return undefined
  const authority = record.authority
  if (authority.kind !== 'workspace' || record.path !== '.') return undefined
  return {
    target: record.target,
    node: authority.node,
    nodeId: authority.nodeId,
    ...(authority.generation === undefined ? {} : { generation: authority.generation }),
    path: authority.root,
    workspace: authority.workspace,
    ...(authority.registration === undefined ? {} : { registration: authority.registration }),
  }
}
