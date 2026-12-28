import { ComposerDrop, ResourceLauncher } from './composer-ui.tsx'
import { addPaths, chooseDefinition, composerDraft, registerPathSource } from './composer.ts'
import { ExplorerTab } from './explorer.tsx'
import { pathDrag } from './path-drag.ts'
import { webClient } from './rpc.ts'
import { sessionFeed } from './session-feed.ts'
import { grimoireSlash } from './slash.ts'

import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

import type { WebDefinitionEntry, WebReference } from '#dsh-grimoire/web/contract'

import type { WebCall } from './rpc.ts'
import type { SessionSurface } from './session-view.ts'

const TAB_KIND = 'grimoire-resources'
const TAB_ID = 'dsh-grimoire/resources'

export const inject = ['connection', 'inputTriggers', 'sessions']

export function apply(ctx: Context): void {
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort(), 'Grimoire Web lifetime')
  const call = webClient(ctx.connection, lifetime.signal)
  const sessions: ISessions = ctx.sessions
  const inputFor = (session: Context) =>
    sessions.sessionOf(session) === undefined
      ? undefined
      : ctx.get('conversation')?.input.for(session)
  const draft = composerDraft(ctx.inputTriggers, inputFor)
  ctx.effect(
    () => ctx.inputTriggers.registerSource(grimoireSlash(call, (id) => sessions.scope(id), draft)),
    'Grimoire slash source',
  )
  ctx.effect(() => registerPathSource(ctx.inputTriggers), 'Grimoire path source')
  ctx.inject(['slots', 'sidebarRight', 'sidebarRightTabs', 'conversation'], (scope) => {
    installExplorer(scope, call)
  })
}

function installExplorer(ctx: Context, call: WebCall): void {
  const drag = pathDrag()
  const sidebar = ctx.sidebarRight
  const slots: SlotRegistry = ctx.slots
  const sessions: ISessions = ctx.sessions
  const surfaces = new WeakMap<Context, SessionSurface>()
  const readDraft = composerDraft(ctx.inputTriggers, (scope) => ctx.conversation.input.for(scope))
  const surfaceFor = (sessionId: SessionId): SessionSurface => {
    const binding = sessions.binding(sessionId)
    if (binding === undefined) throw new Error('Grimoire explorer requires a retained Session.')
    const scope = binding.ctx
    const held = surfaces.get(scope)
    if (held !== undefined) return held
    const preset = binding.session.projections.faceOf('agentPreset')
    const feed = sessionFeed(call, sessionId, (restart) => preset.subscribe(restart))
    const surface: SessionSurface = {
      feed,
      visibility: {
        getSnapshot: () => sidebar.mounted.getSnapshot() === sessionId,
        subscribe: (listener) => sidebar.mounted.subscribe(listener),
      },
    }
    surfaces.set(scope, surface)
    return surface
  }
  ctx.on('connection/reset', () => {
    const sessionId = sidebar.mounted.getSnapshot()
    if (sessionId === undefined) return
    const scope = sessions.scope(sessionId)
    if (scope !== undefined) surfaces.get(scope)?.feed.restart()
  })
  const reportInsertion = (sessionId: SessionId, references: readonly WebReference[]): boolean => {
    const scope = sessions.scope(sessionId)
    if (scope === undefined || sidebar.mounted.getSnapshot() !== sessionId) return false
    const input = ctx.conversation.input.for(scope)
    if (!addPaths(call, scope, sessionId, input, references, readDraft)) {
      input.notify('error', 'The composer could not accept these Grimoire references.')
      return false
    }
    if (sidebar.isFullscreen() && sidebar.isExpanded()) sidebar.toggleExpanded()
    return true
  }
  const useDefinition = (
    sessionId: SessionId,
    entry: WebDefinitionEntry,
    openAndUse?: boolean,
  ): boolean => {
    const scope = sessions.scope(sessionId)
    if (scope === undefined || sidebar.mounted.getSnapshot() !== sessionId) return false
    const accepted = chooseDefinition(
      call,
      scope,
      sessionId,
      ctx.conversation.input.for(scope),
      entry,
      openAndUse,
      readDraft,
    )
    if (accepted && sidebar.isFullscreen() && sidebar.isExpanded()) sidebar.toggleExpanded()
    return accepted
  }

  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: TAB_ID,
        kind: TAB_KIND,
        title: () => 'Grimoire resources',
      }),
    'Grimoire resources tab type',
  )
  slots.inject('sidebar.right.pane.tab', () =>
    slots.register(
      {
        name: 'sidebar.right.pane.tab',
        key: TAB_ID,
        inject: (sessionId) => ({
          surface: surfaceFor(sessionId),
          call,
          drag,
          addPaths: (references: readonly WebReference[]) => reportInsertion(sessionId, references),
          chooseDefinition: (entry: WebDefinitionEntry, openAndUse?: boolean) =>
            useDefinition(sessionId, entry, openAndUse),
        }),
      },
      ExplorerTab,
    ),
  )
  slots.inject('conversation.session.header.utilities', () =>
    slots.register(
      {
        name: 'conversation.session.header.utilities',
        id: TAB_KIND,
        inject: (sessionId) => ({
          surface: surfaceFor(sessionId),
          openExplorer: () => {
            sidebar.openTabIn(sessionId, TAB_KIND)
          },
        }),
      },
      ResourceLauncher,
    ),
  )
  slots.inject('conversation.input.overlay', () =>
    slots.register(
      {
        name: 'conversation.input.overlay',
        id: 'grimoire-path-drop',
        inject: (sessionId) => ({
          surface: surfaceFor(sessionId),
          drag,
          addPaths: (references: readonly WebReference[]) => reportInsertion(sessionId, references),
        }),
      },
      ComposerDrop,
    ),
  )
}
