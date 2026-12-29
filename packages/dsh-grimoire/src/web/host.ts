import { SessionId } from '@deepseek-ai/dsh-session'
import { CoreError } from 'arcanist'
import {
  NOTIFY_CONFIG_CHANGED,
  NOTIFY_LSP_EXITED,
  NOTIFY_MCP_CATALOG_CHANGED,
  NOTIFY_MCP_IDLE_STOPPED,
  SigilError,
} from 'sigil'

import { Revisions, WorkspaceNotices } from '#dsh-grimoire/web/changes'
import { WEB_CHANNEL, WEB_ENDPOINT, webRequest } from '#dsh-grimoire/web/contract'
import { discover, editDefinition } from '#dsh-grimoire/web/definitions'
import { ownerSession } from '#dsh-grimoire/web/session'
import { submit } from '#dsh-grimoire/web/submit'
import { bookmark, listDirectory, treeRoots } from '#dsh-grimoire/web/tree'
import {
  closeWorkspace,
  openWorkspace,
  setDefault,
  workspaceListing,
  workspaceStatus,
} from '#dsh-grimoire/web/workspaces'

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ConnectionRpcHandlerResult } from '@deepseek-ai/dsh-client-connection'
import type { CommandRuntime } from '@deepseek-ai/dsh-commands'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Arcanist, RuntimePorts } from 'arcanist'
import type { SigilHub } from 'sigil'

import type { WebRequest, WebResults } from '#dsh-grimoire/web/contract'
import type { WebSession } from '#dsh-grimoire/web/session'

interface Host {
  readonly ctx: Context
  readonly core: Arcanist
  readonly hub: SigilHub
  readonly ports: RuntimePorts
  readonly broker: { announce(agentId: string): void }
  readonly access: { isRoot(agentId: string): boolean }
  readonly modeAgents: ReadonlyMap<string, symbol>
}

interface Seat {
  readonly agent: Agent
  readonly grant: symbol
  readonly lifetime: AbortController
  readonly notices: WorkspaceNotices
}

function failure(code: string, message: string): ConnectionRpcHandlerResult {
  return { ok: false, error: { code, message, details: {} } }
}

async function dispatch(
  ctx: Context,
  changes: Revisions,
  session: WebSession,
  request: WebRequest,
  peer: AbortSignal,
): Promise<WebResults[keyof WebResults]> {
  switch (request.op) {
    case 'download':
      return session.core.presentations.fetch(
        {
          agentId: session.agentId,
          agentInstance: session.agent,
          checkOrigin: session.current,
          signal: session.signal,
          log: (line) => ctx.logger('grimoire.web').debug(line),
        },
        request.binding,
        request.offset,
        peer,
      )
    case 'snapshot':
    case 'watch': {
      if (request.op === 'watch') await changes.wait(request.afterRevision, session.signal)
      const revision = changes.current
      const listing = await workspaceListing(session)
      const roots = await treeRoots(session, listing)
      const commands: CommandRuntime | undefined = ctx.get('commands')
      return {
        ...roots,
        files: session.core.presentations.list(session.agent),
        revision,
        defaultTarget: listing.defaultTarget,
        builtinCommands: commands?.list(session.agent).map(({ name }) => name),
      }
    }
    case 'discover':
      return discover(session, request)
    case 'listDirectory':
      return listDirectory(session, request)
    case 'readDefinition':
    case 'writeDefinition':
    case 'createDefinition':
      return editDefinition(session, request)
    case 'openWorkspace':
      return openWorkspace(session, request.directory, request.alias)
    case 'closeWorkspace':
      return closeWorkspace(session, request.binding)
    case 'workspaceStatus':
      return workspaceStatus(session, request.binding)
    case 'setDefault':
      return setDefault(session, request.binding)
    case 'bookmark':
      return bookmark(session, request)
  }
  const commands: CommandRuntime | undefined = ctx.get('commands')
  return submit(session, request, (name) => commands?.find(session.agent, name) !== undefined)
}

export function installExplorer({ ctx, core, hub, ports, broker, access, modeAgents }: Host) {
  const seats = new Map<string, Seat>()
  const changes = new Revisions()
  function release(agentId: string) {
    const previous = seats.get(agentId)
    if (!previous) return
    seats.delete(agentId)
    previous.lifetime.abort()
  }
  function currentSeat(id: string, seat: Seat): boolean {
    return (
      seats.get(id) === seat &&
      ctx.agents.get(seat.agent.id) === seat.agent &&
      modeAgents.get(id) === seat.grant &&
      access.isRoot(id)
    )
  }
  async function stageNotice(agent: Agent, signal: AbortSignal): Promise<UserMessage | undefined> {
    const id = String(agent.id)
    const seat = seats.get(id)
    if (seat?.agent !== agent || signal.aborted || !currentSeat(id, seat)) return undefined
    const lifetime = AbortSignal.any([signal, seat.lifetime.signal])
    const admitted = () => !lifetime.aborted && currentSeat(id, seat)
    try {
      const notice = await seat.notices.stage({
        agentId: id,
        core,
        hub,
        signal: lifetime,
        current() {
          lifetime.throwIfAborted()
          if (!currentSeat(id, seat))
            throw new CoreError('target_denied', 'Grimoire session changed')
        },
      })
      return admitted() ? notice : undefined
    } catch (error) {
      if (!admitted()) return undefined
      throw error
    }
  }
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'user/message') return
    const id = String(session.id)
    const seat = seats.get(id)
    if (seat?.agent.session !== session || !currentSeat(id, seat)) return
    seat.notices.acknowledge(event.data.id)
  })
  ctx.inject(['connection'], (scope) => {
    const { changed } = changes
    scope.effect(() => hub.onAdmitted(changed))
    scope.effect(() => hub.onClosed(changed))
    scope.effect(() =>
      hub.onNotify((_, { kind }) => {
        if (
          kind === NOTIFY_CONFIG_CHANGED ||
          kind === NOTIFY_LSP_EXITED ||
          kind === NOTIFY_MCP_CATALOG_CHANGED ||
          kind === NOTIFY_MCP_IDLE_STOPPED
        )
          changed()
      }),
    )
    scope.on('tools/result', ({ name }) => {
      if (
        name === 'present' ||
        name === 'ws_open' ||
        name === 'ws_close' ||
        name === 'set_default_target' ||
        name === 'code_mode'
      )
        changed()
    })
    scope.effect(() => () => {
      for (const id of seats.keys()) release(id)
    })
    // Gateway owns the single /api interceptor. A dedicated Connection channel still
    // inherits the host's peer admission and Origin checks, without replacing it.
    scope.connection.rpc.handle(WEB_CHANNEL, async (endpoint, payload, request, peer) => {
      if (endpoint !== WEB_ENDPOINT || peer.principal.kind !== 'owner' || peer.signal.aborted) {
        return failure('remote-access/denied', 'Only the instance owner may manage resources')
      }
      const parsed = webRequest.safeParse(payload)
      if (!parsed.success) return failure('grimoire/invalid-input', 'Invalid explorer request')
      const { sessionId: id } = parsed.data
      const grant = modeAgents.get(id)
      const agent = ctx.agents.get(SessionId(id))
      if (!agent || !grant || !access.isRoot(id)) {
        return failure('grimoire/not-available', 'Select a live Grimoire root session')
      }
      const previous = seats.get(id)
      if (previous && (previous.agent !== agent || previous.grant !== grant)) release(id)
      const state = seats.get(id) ?? {
        agent,
        grant,
        lifetime: new AbortController(),
        notices: new WorkspaceNotices(),
      }
      seats.set(id, state)
      const signal = AbortSignal.any([request, peer.signal, state.lifetime.signal])
      const current = () => {
        signal.throwIfAborted()
        if (!currentSeat(id, state))
          throw new CoreError('target_denied', 'Grimoire session changed')
      }
      try {
        current()
        const session = ownerSession({
          agent,
          core,
          hub,
          ports,
          signal,
          state,
          current,
          changed,
          notify(change) {
            if (seats.get(id) !== state) return
            state.notices.add(change)
            broker.announce(id)
            changed()
          },
        })
        const value = await dispatch(ctx, changes, session, parsed.data, peer.signal)
        current()
        return { ok: true, value }
      } catch (error) {
        if (signal.aborted) return failure('grimoire/cancelled', 'Explorer request cancelled')
        if (error instanceof CoreError || error instanceof SigilError)
          return failure(error.code, error.message)
        ctx.logger('grimoire.web').warn('Explorer operation failed: %s', error)
        return failure('grimoire/unavailable', 'Explorer operation unavailable; check the host log')
      }
    })
  })
  return { release, stageNotice }
}
