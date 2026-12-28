import type { WebReference } from '#dsh-grimoire/web/contract'

export const PATH_DRAG_TYPE = 'application/x-grimoire-resource-paths'

interface DragSelection {
  readonly sessionId: string
  readonly references: readonly WebReference[]
  readonly token: string
}

export interface PathDrag {
  readonly getSnapshot: () => DragSelection | undefined
  readonly subscribe: (listener: () => void) => () => void
  start(sessionId: string, references: readonly WebReference[], transfer: DataTransfer): () => void
  take(sessionId: string, transfer: DataTransfer): readonly WebReference[] | undefined
}

/** DataTransfer carries only the in-app gesture identity, never paths or file bodies. */
export function pathDrag(): PathDrag {
  let active: DragSelection | undefined
  let sequence = 0
  const listeners = new Set<() => void>()
  const publish = (selection: DragSelection | undefined): void => {
    active = selection
    for (const listener of listeners) listener()
  }
  return {
    getSnapshot: () => active,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    start(sessionId, references, transfer) {
      sequence += 1
      const selection = { sessionId, references, token: String(sequence) }
      transfer.effectAllowed = 'copy'
      transfer.setData(PATH_DRAG_TYPE, selection.token)
      publish(selection)
      return () => {
        if (active === selection) publish(undefined)
      }
    },
    take(sessionId, transfer) {
      const selection = active
      if (
        selection?.sessionId !== sessionId ||
        selection.token !== transfer.getData(PATH_DRAG_TYPE)
      ) {
        return undefined
      }
      publish(undefined)
      return selection.references
    },
  }
}
