import { useCallback, useEffect, useId, useRef, useState } from 'react'

import { usePaged } from './pager.ts'

import type { DragEvent, ReactNode } from 'react'

import type { WebDirectory, WebReference } from '#dsh-grimoire/web/contract'

import type { DefinitionArea } from './definition-panel.tsx'
import type { PathDrag } from './path-drag.ts'
import type { WebCall } from './rpc.ts'

export interface TreeActions {
  readonly select: (reference: WebReference) => void
  readonly add: (references: readonly WebReference[]) => void
  readonly drag: PathDrag
  readonly definitions: (area: DefinitionArea) => void
  readonly bookmark: (directory: WebDirectory, action: 'favorite' | 'unfavorite' | 'visit') => void
  readonly open: (directory: WebDirectory) => void
  readonly copy: (path: string) => void
}

export interface TreeContext {
  readonly call: WebCall
  readonly sessionId: string
  readonly selected: ReadonlyMap<string, WebReference>
  readonly favorites: ReadonlySet<string>
  readonly actions: TreeActions
}

export function locationKey({ target, path }: Pick<WebDirectory, 'target' | 'path'>): string {
  return JSON.stringify([target, path])
}

interface TreeItemProps {
  readonly item: WebReference
  readonly label: string
  readonly context: TreeContext
  readonly root?: boolean
  readonly online?: boolean
  readonly workspaceRoot?: boolean
  readonly accessory?: ReactNode
  readonly details?: ReactNode
  readonly favorite?: boolean
}

export function TreeItem({
  item,
  label,
  context,
  root,
  online = true,
  workspaceRoot,
  accessory,
  details,
  favorite,
}: TreeItemProps) {
  const { sessionId, selected, actions } = context
  const branchId = useId()
  const controlsId = useId()
  const [expanded, setExpanded] = useState(false)
  const [actionsOpen, setActionsOpen] = useState(false)
  const actionButton = useRef<HTMLButtonElement>(null)
  const stopDrag = useRef<(() => void) | undefined>(undefined)
  useEffect(() => () => stopDrag.current?.(), [])
  const { target, path, binding, type } = item
  const directory: WebDirectory | undefined =
    type === 'directory' ? { target, path, binding, type } : undefined
  const starred =
    directory !== undefined && (favorite === true || context.favorites.has(locationKey(directory)))
  const open = online && expanded
  const toggle = (): void => {
    if (directory === undefined || !online) return
    if (!expanded) actions.bookmark(directory, 'visit')
    setExpanded(!expanded)
  }
  const withActions = (action: () => void): void => {
    setActionsOpen(false)
    actionButton.current?.focus()
    action()
  }
  const onDrag = (event: DragEvent): void => {
    if (!online) return
    const references = selected.has(item.binding) ? [...selected.values()] : [item]
    stopDrag.current?.()
    stopDrag.current = actions.drag.start(sessionId, references, event.dataTransfer)
  }
  return (
    <li
      className="grimoire-tree-item"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !actionsOpen) return
        event.stopPropagation()
        setActionsOpen(false)
        actionButton.current?.focus()
      }}
    >
      <div
        className="grimoire-tree-row"
        onContextMenu={(event) => {
          event.preventDefault()
          setActionsOpen(true)
          actionButton.current?.focus()
        }}
      >
        <input
          aria-label={`Select ${label}`}
          type="checkbox"
          checked={selected.has(item.binding)}
          disabled={!online}
          onChange={() => {
            actions.select(item)
          }}
        />
        {directory === undefined ? (
          <span
            className="grimoire-item-name"
            title={item.path}
            draggable={online}
            onDragStart={onDrag}
            onDragEnd={() => stopDrag.current?.()}
          >
            {label}
          </span>
        ) : (
          <button
            type="button"
            className="grimoire-item-name"
            title={item.path}
            aria-expanded={open}
            aria-controls={open ? branchId : undefined}
            disabled={!online}
            draggable={online}
            onDragStart={onDrag}
            onDragEnd={() => stopDrag.current?.()}
            onClick={toggle}
          >
            <span aria-hidden="true">{open ? '-' : '+'}</span> {label}
          </button>
        )}
        {accessory}
        <button
          ref={actionButton}
          type="button"
          className="grimoire-icon-button"
          title={`Actions for ${label}`}
          aria-label={`Actions for ${label}`}
          aria-expanded={actionsOpen}
          aria-controls={actionsOpen ? controlsId : undefined}
          onClick={() => {
            setActionsOpen(!actionsOpen)
          }}
        >
          ...
        </button>
      </div>
      {actionsOpen ? (
        <div
          id={controlsId}
          className="grimoire-row grimoire-actions grimoire-wrap"
          aria-label={`Actions for ${label}`}
        >
          <button
            type="button"
            disabled={!online}
            onClick={() => withActions(() => actions.add([item]))}
          >
            Add to chat
          </button>
          <button type="button" onClick={() => withActions(() => actions.copy(item.path))}>
            Copy path
          </button>
          {directory === undefined ? null : (
            <>
              <button
                type="button"
                disabled={!online}
                onClick={() =>
                  withActions(() =>
                    actions.definitions({
                      target: directory.target,
                      ...(directory.target.startsWith('node:') && root !== true
                        ? { from: directory }
                        : {}),
                    }),
                  )
                }
              >
                Skills & Commands
              </button>
              <button
                type="button"
                disabled={!online && !starred}
                onClick={() =>
                  withActions(() =>
                    actions.bookmark(directory, starred ? 'unfavorite' : 'favorite'),
                  )
                }
              >
                {starred ? 'Remove favorite' : 'Favorite'}
              </button>
              {directory.target !== 'global' && workspaceRoot !== true ? (
                <button
                  type="button"
                  disabled={!online}
                  onClick={() => withActions(() => actions.open(directory))}
                >
                  Register workspace
                </button>
              ) : null}
            </>
          )}
        </div>
      ) : null}
      {details}
      {open && directory !== undefined ? (
        <DirectoryChildren id={branchId} directory={directory} context={context} />
      ) : null}
    </li>
  )
}

function DirectoryChildren({
  id,
  directory,
  context,
}: {
  id: string
  directory: WebDirectory
  context: TreeContext
}) {
  const { call, sessionId } = context
  const { target, path, binding } = directory
  const load = useCallback(
    (cursor: string | undefined, signal: AbortSignal) =>
      call(
        {
          op: 'listDirectory',
          sessionId,
          directory: { target, path, binding, type: 'directory' },
          cursor,
        },
        signal,
      ),
    [call, sessionId, target, path, binding],
  )
  const page = usePaged(load)
  return (
    <ul className="grimoire-branch" id={id}>
      {page.entries.map(
        ({ name, target: entryTarget, path: entryPath, binding: entryBinding, type }) => (
          <TreeItem
            key={entryBinding}
            item={{ target: entryTarget, path: entryPath, binding: entryBinding, type }}
            label={name}
            context={context}
          />
        ),
      )}
      {page.loading ? <li role="status">Loading directory...</li> : null}
      {page.error === undefined ? null : <li role="alert">{page.error}</li>}
      {!page.loading && page.error === undefined && page.entries.length === 0 ? (
        <li>Empty directory</li>
      ) : null}
      {!page.loading && (page.next !== undefined || page.error !== undefined) ? (
        <li>
          <button type="button" onClick={page.more}>
            {page.error === undefined ? 'Load more' : 'Retry'}
          </button>
        </li>
      ) : null}
    </ul>
  )
}
