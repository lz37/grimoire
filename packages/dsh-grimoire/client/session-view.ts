import { useCallback, useSyncExternalStore } from 'react'

import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { UseSession } from '@deepseek-ai/dsh-client-ui-session/client'

import type { SessionFeed, SessionView } from './session-feed.ts'

interface Visibility {
  readonly getSnapshot: () => boolean
  readonly subscribe: (listener: () => void) => () => void
}

/** The already-retained Client Session, not a request to activate a Host Agent. */
export interface SessionSurface {
  readonly feed: SessionFeed
  readonly visibility: Visibility
}

const INACTIVE: SessionView = { kind: 'inactive' }
const noSubscription = (): (() => void) => () => {}

export function useLiveRoot(useSession: UseSession): boolean {
  return useSession(
    (state: SessionSnapshot) =>
      state.openState === 'open' && !state.removed && state.subagent == null,
  )
}

export function useSessionView(surface: SessionSurface, active: boolean): SessionView {
  const visible = useSyncExternalStore(surface.visibility.subscribe, surface.visibility.getSnapshot)
  const enabled = active && visible
  const getSnapshot = useCallback(
    () => (enabled ? surface.feed.getSnapshot() : INACTIVE),
    [surface, enabled],
  )
  return useSyncExternalStore(enabled ? surface.feed.subscribe : noSubscription, getSnapshot)
}
