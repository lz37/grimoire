import {
  CoreError,
  checkBrowseDestination,
  formatTarget,
  programValue,
  staleBrowse,
  truncateBytes,
} from 'arcanist'
import { isSigilError } from 'sigil'

import { webTarget } from '#dsh-grimoire/web/contract'
import {
  resolveWorkspaceBinding,
  validateDirectory,
  workspaceDirectory,
} from '#dsh-grimoire/web/tree'

import type { CallContext, Json, Produced, WorkspaceSummary } from 'arcanist'

import type { WebDirectory, WebResults, WebWorkspace } from '#dsh-grimoire/web/contract'
import type { WebSession, WorkspaceReadScope } from '#dsh-grimoire/web/session'
import type {
  BoundDirectory,
  WorkspaceDirectoryRow,
  WorkspaceListing,
} from '#dsh-grimoire/web/tree'

const NOTIFICATION_BYTES = 32_768
const NOTICE_REFRESH_MS = 1_000
const STATUS_SERVICES = 12
// Keep only identities for offline display, never cached lease or service facts.
const lastKnownRoots = new WeakMap<object, Map<string, readonly WorkspaceDirectoryRow[]>>()

type WorkspaceOpen = NonNullable<CallContext['onWorkspaceOpen']>
type WorkspaceTool = 'ws_open' | 'ws_close' | 'ws_stat' | 'set_default_target'

interface SelectedWorkspace {
  readonly check: () => void
  readonly target: `ws:${string}`
  readonly node: string
  readonly nodeId: string
  readonly generation: number
  readonly registration: string
}

function knownRoots(session: WebSession) {
  let roots = lastKnownRoots.get(session.state)
  if (roots === undefined) {
    roots = new Map()
    lastKnownRoots.set(session.state, roots)
  }
  return roots
}

function isCurrent(session: WebSession, row: WorkspaceDirectoryRow): boolean {
  const location = session.core.locateWorkspace(row.alias, row.nodeId)
  return (
    location.kind === 'unique' &&
    location.node === row.node &&
    location.path === row.root &&
    location.registration === row.registration &&
    session.ports.registry.nodeId(row.node) === row.nodeId
  )
}

function knownStatus(value: Json | undefined): value is 'stopped' | 'running' | 'degraded' {
  return value === 'stopped' || value === 'running' || value === 'degraded'
}

function workspaceRow(
  session: WebSession,
  row: WorkspaceDirectoryRow,
  status: NonNullable<WebWorkspace['status']>,
  lease: WebWorkspace['lease'],
  facts?: Pick<WebWorkspace, 'lifecycle' | 'holderCount'>,
): WebWorkspace {
  const directory = workspaceDirectory(session, row)
  const { alias, node, nodeId, root } = row
  return {
    target: `ws:${alias}`,
    alias,
    node,
    root,
    lease,
    online:
      session.ports.registry.nodeId(node) === nodeId &&
      session.hub.registry.onlineGeneration(nodeId) !== undefined,
    status,
    ...facts,
    directory,
  }
}

/** Read the live registration table under this Root's own lease identity. */
export async function workspaceListing(session: WebSession): Promise<WorkspaceListing> {
  session.current()
  const registry = session.hub.registry
  const remembered = knownRoots(session)
  const ctx = session.core.contextFor({
    agentId: session.agentId,
    signal: session.signal,
    checkOrigin: session.current,
    log: () => {},
  })
  const pages = await Promise.all(
    registry.list().map(async ({ name: node, node_id: nodeId }) => {
      const generation = registry.onlineGeneration(nodeId)
      const current = () =>
        registry.findByName(node)?.node_id === nodeId &&
        registry.onlineGeneration(nodeId) === generation
      const lastKnown = () =>
        (remembered.get(node) ?? [])
          .filter((row) => isCurrent(session, row))
          .map((row) => workspaceRow(session, row, 'unknown', 'unknown'))
      if (generation === undefined) return lastKnown()
      let answer: readonly WorkspaceSummary[]
      try {
        answer = await ctx.bindings.list(node, current, { includeHeld: true })
      } catch (error) {
        session.current()
        if (!current() || (isSigilError(error) && error.code === 'timeout')) return lastKnown()
        throw error
      }
      session.current()
      if (!current()) return lastKnown()
      const identities: WorkspaceDirectoryRow[] = []
      const rows: WebWorkspace[] = []
      for (const info of answer) {
        if (info.registration === undefined) continue
        const row = {
          alias: info.name,
          node,
          nodeId,
          generation,
          root: info.path,
          registration: info.registration,
        }
        if (!isCurrent(session, row)) continue
        identities.push(row)
        const { heldByCaller: owned, status, lifecycle, holderCount } = info
        rows.push(
          workspaceRow(
            session,
            row,
            knownStatus(status) ? status : 'unknown',
            owned === undefined ? 'unknown' : owned ? 'owned' : 'shared',
            {
              ...(lifecycle === 'open' || lifecycle === 'closing' ? { lifecycle } : {}),
              holderCount,
            },
          ),
        )
      }
      remembered.set(node, identities)
      return rows
    }),
  )
  session.current()
  const target = session.core.access.get(session.agentId)?.defaultTarget
  return {
    workspaces: pages.flat(),
    ...(target === undefined ? {} : { defaultTarget: webTarget.parse(formatTarget(target)) }),
  }
}

/** Confirm one node's registrations without accepting an offline or replaced link. */
export async function refreshWorkspaceRegistrations(
  session: WorkspaceReadScope,
  node: string,
  nodeId: string,
  generation: number,
): Promise<readonly WorkspaceSummary[] | undefined> {
  const registry = session.hub.registry
  const current = () =>
    registry.onlineGeneration(nodeId) === generation &&
    registry.findByName(node)?.node_id === nodeId
  if (!current() || session.signal.aborted) return undefined
  const signal = AbortSignal.any([session.signal, AbortSignal.timeout(NOTICE_REFRESH_MS)])
  const ctx = session.core.contextFor({
    agentId: session.agentId,
    signal,
    checkOrigin: session.current,
    log: () => {},
  })
  try {
    const rows = await ctx.bindings.list(node, current, { includeHeld: true })
    return !signal.aborted && current() ? rows : undefined
  } catch (error) {
    // A missing confirmation is never authority for old context.
    if (signal.aborted || !current() || isSigilError(error)) return undefined
    throw error
  }
}

function guard(session: WebSession, directory: BoundDirectory, root?: string): () => void {
  const destination = { ...directory, root }
  return () => {
    session.current()
    checkBrowseDestination(session.ports.registry, session.core, destination)
  }
}

function workspaceBinding(session: WebSession, binding: string): SelectedWorkspace {
  session.current()
  const directory = resolveWorkspaceBinding(session, binding)
  if (
    directory?.workspace === undefined ||
    directory.registration === undefined ||
    directory.generation === undefined
  ) {
    throw staleBrowse('workspace selection expired')
  }
  const check = guard(session, directory, directory.path)
  check()
  return {
    check,
    target: `ws:${directory.workspace}`,
    node: directory.node,
    nodeId: directory.nodeId,
    generation: directory.generation,
    registration: directory.registration,
  }
}

function invoke(
  session: WebSession,
  tool: WorkspaceTool,
  args: object,
  checkOrigin: () => void,
  onWorkspaceOpen?: WorkspaceOpen,
): Promise<Produced> {
  const spec = session.core.toolSpecs.find(({ name }) => name === tool)
  if (spec === undefined) throw new Error(`missing tool spec ${tool}`)
  return spec.execute(
    args,
    session.core.contextFor({
      agentId: session.agentId,
      agentInstance: session.agent,
      signal: session.signal,
      checkOrigin,
      onWorkspaceOpen,
      log: () => {},
    }),
  )
}

function workspaceFacts(value: Json): Readonly<Record<string, Json>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('workspace contract did not return a record')
  }
  return value
}

/** Acquire the real lease once; status is a separate observation, never another open. */
export async function openWorkspace(
  session: WebSession,
  directory: WebDirectory,
  alias?: string,
): Promise<WebResults['openWorkspace']> {
  const bound = await validateDirectory(session, directory)
  const { generation } = bound
  if (generation === undefined) throw staleBrowse('select a live directory')
  const location =
    bound.workspace === undefined
      ? undefined
      : session.core.locateWorkspace(bound.workspace, bound.nodeId)
  const check = guard(session, bound, location?.kind === 'unique' ? location.path : undefined)
  let receipt: Parameters<WorkspaceOpen>[0] | undefined
  const outcome = await invoke(
    session,
    'ws_open',
    {
      target: `node:${bound.node}`,
      path: bound.path,
      ...(alias === undefined ? {} : { name: alias }),
    },
    check,
    (opened) => {
      receipt = opened
    },
  )
  const { status: observed } = workspaceFacts(programValue(outcome))
  session.current()
  if (receipt === undefined) {
    throw new CoreError(
      'precondition_failed',
      'Workspace opened but the node did not report its registration; check the workspace list',
    )
  }
  const { workspace: opened, node, nodeId, registration, root } = receipt
  const row = { alias: opened, node, nodeId, registration, root, generation }
  const remembered = knownRoots(session)
  remembered.set(node, [
    ...(remembered.get(node) ?? []).filter((known) => known.alias !== opened),
    row,
  ])
  const status =
    knownStatus(observed) &&
    session.hub.registry.onlineGeneration(nodeId) === generation &&
    isCurrent(session, row)
      ? observed
      : 'unknown'
  const workspace = workspaceRow(session, row, status, 'owned')
  const part = outcome.parts?.find(({ type }) => type === 'text')
  session.notify({
    kind: 'opened',
    target: workspace.target,
    node,
    nodeId,
    generation,
    registration,
    ...(part?.type === 'text'
      ? { details: truncateBytes(part.text, NOTIFICATION_BYTES).text }
      : {}),
  })
  return { workspace, status: status === 'unknown' ? 'unknown' : 'ready' }
}

export async function closeWorkspace(
  session: WebSession,
  token: string,
): Promise<WebResults['closeWorkspace']> {
  const { check, ...location } = workspaceBinding(session, token)
  const outcome = await invoke(session, 'ws_close', { target: location.target }, check)
  session.current()
  try {
    programValue(outcome)
  } catch (error) {
    if (error instanceof CoreError && error.code === 'precondition_failed') {
      const { data } = error
      if (
        data &&
        typeof data === 'object' &&
        !Array.isArray(data) &&
        data['reason'] === 'ws_in_use'
      ) {
        return { status: 'retained' }
      }
    }
    throw error
  }
  session.notify({ kind: 'closed', ...location })
  return { status: 'closed' }
}

async function readStatus(session: WebSession, { check, target }: SelectedWorkspace) {
  const outcome = await invoke(session, 'ws_stat', { target, selector: ['1'] }, check)
  const facts = workspaceFacts(programValue(outcome))
  check()
  return facts
}

export async function workspaceStatus(
  session: WebSession,
  token: string,
): Promise<WebResults['workspaceStatus']> {
  const { status, lifecycle, holder_count, lsp, mcp } = await readStatus(
    session,
    workspaceBinding(session, token),
  )
  if (
    !knownStatus(status) ||
    (lifecycle !== 'open' && lifecycle !== 'closing') ||
    typeof holder_count !== 'number'
  ) {
    throw new Error('workspace status contract did not return lifecycle facts')
  }
  const rows = [`${status} (${lifecycle}; holders: ${holder_count})`]
  for (const [family, services] of [
    ['LSP', lsp],
    ['MCP', mcp],
  ] as const) {
    if (!Array.isArray(services))
      throw new Error('workspace status contract did not return services')
    const shown = Math.min(services.length, STATUS_SERVICES)
    for (let index = 0; index < shown; index++) {
      const { server, status: serviceStatus } = workspaceFacts(services[index])
      if (typeof server !== 'string' || !knownStatus(serviceStatus)) {
        throw new Error('workspace status contract did not return service status')
      }
      rows.push(`${family} ${server}: ${serviceStatus}`)
    }
    if (services.length > STATUS_SERVICES) {
      rows.push(`${family}: ${services.length - STATUS_SERVICES} more services`)
    }
  }
  return { summary: rows.join('\n') }
}

export async function setDefault(
  session: WebSession,
  token: string,
): Promise<WebResults['setDefault']> {
  const binding = workspaceBinding(session, token)
  const { check, ...location } = binding
  const { target } = location
  const prior = session.core.access.get(session.agentId)?.defaultTarget
  if (prior !== undefined && formatTarget(prior) === target) return null
  // A remembered alias may already be closing (including after a timed-out close).
  if ((await readStatus(session, binding)).lifecycle === 'closing') {
    throw staleBrowse('cannot set a closing workspace as default')
  }
  programValue(await invoke(session, 'set_default_target', { target }, check))
  session.current()
  session.notify({ kind: 'default', ...location })
  return null
}
