import { useSyncExternalStore } from 'react'

import { PATH_DRAG_TYPE } from './path-drag.ts'
import { useLiveRoot, useSessionView } from './session-view.ts'

import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'

import type { WebReference } from '#dsh-grimoire/web/contract'

import type { PathDrag } from './path-drag.ts'
import type { SessionSurface } from './session-view.ts'

export interface LauncherInjected {
  readonly surface: SessionSurface
  readonly openExplorer: () => void
}

type LauncherProps = PropsRuntime<'conversation.session.header.utilities'> &
  InjectFace<LauncherInjected>

export function ResourceLauncher({ surface, useSession, openExplorer }: LauncherProps) {
  const liveRoot = useLiveRoot(useSession)
  const view = useSessionView(surface, liveRoot)
  if (view.kind !== 'ready') return null
  return (
    <button type="button" className="grimoire-launcher" onClick={openExplorer}>
      Resources
    </button>
  )
}

export interface ComposerDropInjected {
  readonly surface: SessionSurface
  readonly drag: PathDrag
  readonly addPaths: (references: readonly WebReference[]) => boolean
}

type ComposerDropProps = PropsRuntime<'conversation.input.overlay'> &
  InjectFace<ComposerDropInjected>

export function ComposerDrop({ sessionId, surface, drag, addPaths }: ComposerDropProps) {
  const transfer = useSyncExternalStore(drag.subscribe, drag.getSnapshot)
  const shown = useSyncExternalStore(surface.visibility.subscribe, surface.visibility.getSnapshot)
  if (!shown || transfer?.sessionId !== sessionId) return null
  return (
    <div
      className="grimoire-path-drop"
      aria-label="Add Grimoire references to the composer"
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes(PATH_DRAG_TYPE)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes(PATH_DRAG_TYPE)) return
        event.preventDefault()
        event.stopPropagation()
        const references = drag.take(sessionId, event.dataTransfer)
        if (references !== undefined) addPaths(references)
      }}
    >
      Add {transfer.references.length}{' '}
      {transfer.references.length === 1 ? 'resource reference' : 'resource references'}
    </div>
  )
}
