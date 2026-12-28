import { failureText, unavailable } from './rpc.ts'

import type { WebRequestOf, WebSnapshot } from '#dsh-grimoire/web/contract'

import type { WebCall } from './rpc.ts'

export type SessionView =
  | { readonly kind: 'loading' }
  | { readonly kind: 'inactive' }
  | { readonly kind: 'ready'; readonly snapshot: WebSnapshot }
  | { readonly kind: 'error'; readonly message: string }

const LOADING: SessionView = { kind: 'loading' }

export interface SessionFeed {
  readonly getSnapshot: () => SessionView
  readonly subscribe: (listener: () => void) => () => void
  readonly restart: () => void
}

/** One authoritative baseline and one follow request, owned by the visible Session viewers. */
export function sessionFeed(
  call: WebCall,
  sessionId: string,
  onPresetChanged?: (listener: () => void) => () => void,
): SessionFeed {
  const listeners = new Set<() => void>()
  let view: SessionView = LOADING
  let generation: AbortController | undefined
  let stopPreset: (() => void) | undefined
  const publish = (next: SessionView): void => {
    if (view === next) return
    view = next
    for (const listener of listeners) listener()
  }
  const restart = (): void => {
    if (listeners.size === 0) return
    generation?.abort()
    const current = new AbortController()
    generation = current
    const { signal } = current
    publish(LOADING)
    const follow = async (request: WebRequestOf<'snapshot' | 'watch'>): Promise<void> => {
      if (signal.aborted) return
      try {
        const snapshot = await call(request, signal)
        if (signal.aborted) return
        // A timeout also carries fresh state if a Host event was missed.
        publish({ kind: 'ready', snapshot })
        void follow({ op: 'watch', sessionId, afterRevision: snapshot.revision })
      } catch (error) {
        if (!signal.aborted) {
          publish(
            unavailable(error)
              ? { kind: 'inactive' }
              : { kind: 'error', message: failureText(error) },
          )
        }
      }
    }
    void follow({ op: 'snapshot', sessionId })
  }
  return {
    getSnapshot: () => view,
    subscribe: (listener) => {
      listeners.add(listener)
      if (listeners.size === 1) {
        stopPreset = onPresetChanged?.(restart)
        restart()
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size !== 0) return
        stopPreset?.()
        stopPreset = undefined
        generation?.abort()
        generation = undefined
        view = LOADING
      }
    },
    restart,
  }
}
