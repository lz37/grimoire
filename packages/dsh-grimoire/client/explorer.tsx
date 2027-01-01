import { useEffect, useRef, useState } from 'react'

import { DefinitionPanel } from './definition-panel.tsx'
import { TreeItem, locationKey } from './directory-tree.tsx'
import { failureText } from './rpc.ts'
import { useLiveRoot, useSessionView } from './session-view.ts'

import type { SidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'

import type {
  WebDefinitionEntry,
  WebDirectory,
  WebReference,
  WebSnapshot,
  WebWorkspace,
} from '#dsh-grimoire/web/contract'

import type { DefinitionArea } from './definition-panel.tsx'
import type { TreeContext } from './directory-tree.tsx'
import type { PathDrag } from './path-drag.ts'
import type { WebCall } from './rpc.ts'
import type { SessionSurface } from './session-view.ts'

export interface ExplorerInjected {
  readonly surface: SessionSurface
  readonly call: WebCall
  readonly drag: PathDrag
  readonly addPaths: (references: readonly WebReference[]) => boolean
  readonly chooseDefinition: (entry: WebDefinitionEntry, openAndUse?: boolean) => boolean
}

type ExplorerProps = PropsRuntime<'sidebar.right.pane.tab'> & InjectFace<ExplorerInjected>

export function ExplorerTab({
  sessionId,
  surface,
  call,
  drag,
  addPaths,
  chooseDefinition,
  useTabInfo,
  useSession,
}: ExplorerProps) {
  const { tab }: SidebarRightTabInfo = useTabInfo()
  const liveRoot = useLiveRoot(useSession)
  const view = useSessionView(surface, tab.visible && liveRoot)
  if (!tab.visible) return null
  if (view.kind === 'inactive')
    return <p>This explorer is available in live Grimoire root sessions.</p>
  if (view.kind === 'loading') return <p role="status">Loading Grimoire resources...</p>
  if (view.kind === 'error') {
    return (
      <section className="grimoire-explorer" aria-label="Grimoire resources">
        <p role="alert">{view.message}</p>
        <button type="button" onClick={surface.feed.restart}>
          Retry resource connection
        </button>
      </section>
    )
  }
  return (
    <ResourceExplorer
      key={sessionId}
      sessionId={sessionId}
      snapshot={view.snapshot}
      call={call}
      drag={drag}
      addPaths={addPaths}
      chooseDefinition={chooseDefinition}
    />
  )
}

interface ResourceExplorerProps extends Pick<
  ExplorerInjected,
  'call' | 'drag' | 'addPaths' | 'chooseDefinition'
> {
  readonly sessionId: string
  readonly snapshot: WebSnapshot
}

type PendingAction = (signal: AbortSignal) => Promise<string | undefined>
interface Feedback {
  readonly text: string
  readonly error?: boolean
}

function ResourceExplorer({
  sessionId,
  snapshot,
  call,
  drag,
  addPaths,
  chooseDefinition,
}: ResourceExplorerProps) {
  const [selected, setSelected] = useState<ReadonlyMap<string, WebReference>>(() => new Map())
  const [definitions, setDefinitions] = useState<DefinitionArea>()
  const [openDirectory, setOpenDirectory] = useState<WebDirectory>()
  const [openAlias, setOpenAlias] = useState('')
  const [service, setService] = useState<{ binding: string; summary: string }>()
  const [feedback, setFeedback] = useState<Feedback>()
  const [copyPath, setCopyPath] = useState<string>()
  const [busy, setBusy] = useState(false)
  const current = useRef<AbortController | undefined>(undefined)
  const lifetime = useRef<AbortController | undefined>(undefined)
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => controller.abort()
  }, [])
  const run = (operation: PendingAction): void => {
    if (current.current !== undefined) return
    const owner = lifetime.current
    if (owner === undefined || owner.signal.aborted) return
    current.current = owner
    setBusy(true)
    setFeedback(undefined)
    void operation(owner.signal)
      .then(
        (text) => {
          if (!owner.signal.aborted && text !== undefined) setFeedback({ text })
        },
        (error: unknown) => {
          if (!owner.signal.aborted) setFeedback({ text: failureText(error), error: true })
        },
      )
      .finally(() => {
        current.current = undefined
        if (!owner.signal.aborted) setBusy(false)
      })
  }

  function download(file: NonNullable<WebSnapshot['files']>[number]) {
    run(async (signal) => {
      const chunks: BlobPart[] = []
      let offset = 0
      for (;;) {
        // oxlint-disable-next-line no-await-in-loop -- The next request needs this page's offset and done flag.
        const page = await call(
          { op: 'download', sessionId, binding: file.binding, offset },
          signal,
        )
        signal.throwIfAborted()
        const bytes = Uint8Array.from(atob(page.data), (c) => c.charCodeAt(0))
        if (
          page.offset !== offset + bytes.length ||
          page.offset > file.bytes ||
          (!page.done && !bytes.length)
        )
          throw new Error('File changed while downloading')
        chunks.push(bytes)
        offset = page.offset
        if (page.done) break
      }
      if (offset !== file.bytes) throw new Error('Incomplete download')
      const link = document.createElement('a')
      link.download = file.path.split(/[\\/]/u).at(-1) || 'download'
      const url = URL.createObjectURL(new Blob(chunks, { type: 'application/octet-stream' }))
      try {
        link.href = url
        link.click()
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
      return `Download started: ${file.path}`
    })
  }

  const add = (references: readonly WebReference[]): void => {
    if (!addPaths(references)) {
      setFeedback({ text: 'The current composer cannot accept references.', error: true })
      return
    }
    setSelected(new Map())
    setFeedback({
      text: `${references.length} ${references.length === 1 ? 'reference' : 'references'} added to the composer.`,
    })
  }
  const select = (reference: WebReference): void => {
    setSelected((previous) => {
      const next = new Map(previous)
      if (!next.delete(reference.binding)) next.set(reference.binding, reference)
      return next
    })
  }
  const bookmark = (directory: WebDirectory, action: 'favorite' | 'unfavorite' | 'visit'): void => {
    if (action === 'visit') {
      const owner = lifetime.current
      if (owner === undefined || owner.signal.aborted) return
      void call({ op: 'bookmark', sessionId, action, directory }, owner.signal).catch(
        (error: unknown) => {
          if (!owner.signal.aborted) setFeedback({ text: failureText(error), error: true })
        },
      )
      return
    }
    run(async (signal) => {
      await call({ op: 'bookmark', sessionId, action, directory }, signal)
      return action === 'favorite' ? 'Saved to Favorites.' : 'Removed from Favorites.'
    })
  }
  const tree: TreeContext = {
    call,
    sessionId,
    selected,
    favorites: new Set(snapshot.favorites.map(({ directory }) => locationKey(directory))),
    actions: {
      select,
      add,
      drag,
      bookmark,
      definitions: setDefinitions,
      open(directory) {
        setOpenDirectory(directory)
        setOpenAlias('')
      },
      copy(path) {
        if (navigator.clipboard === undefined) {
          setCopyPath(path)
          return
        }
        run(async (signal) => {
          try {
            await navigator.clipboard.writeText(path)
          } catch (error) {
            if (!(error instanceof DOMException) || error.name !== 'NotAllowedError') throw error
            if (!signal.aborted) setCopyPath(path)
            return undefined
          }
          return 'Path copied.'
        })
      },
    },
  }
  const changeWorkspace = (
    workspace: WebWorkspace,
    op: 'closeWorkspace' | 'setDefault' | 'workspaceStatus',
  ): void => {
    const { binding } = workspace.directory
    run(async (signal) => {
      if (op === 'workspaceStatus') {
        const result = await call({ op, sessionId, binding }, signal)
        if (!signal.aborted) setService({ binding, summary: result.summary })
        return undefined
      }
      if (op === 'setDefault') {
        await call({ op, sessionId, binding }, signal)
        return `Default target is now ${workspace.target}.`
      }
      const closed = await call({ op, sessionId, binding }, signal)
      if (closed.status === 'retained')
        throw new Error('Workspace remains open because other Agents still hold it.')
      if (!signal.aborted) setService(undefined)
      return `${workspace.target} closed.`
    })
  }
  const openWorkspace = (directory: WebDirectory): void => {
    const alias = openAlias.trim()
    run(async (signal) => {
      // A returned unknown state is an open receipt, not permission to send another open.
      const opened = await call(
        { op: 'openWorkspace', sessionId, directory, ...(alias === '' ? {} : { alias }) },
        signal,
      )
      if (!signal.aborted) setOpenDirectory(undefined)
      return opened.status === 'unknown'
        ? `${opened.workspace.target} opened; service status unknown.`
        : `${opened.workspace.target} opened.`
    })
  }

  return (
    <section className="grimoire-explorer" aria-label="Grimoire resources">
      <header className="grimoire-row grimoire-wrap">
        <h2>Grimoire resources</h2>
        <span className="grimoire-muted">
          {snapshot.defaultTarget === undefined
            ? 'No default target'
            : `Default: ${snapshot.defaultTarget}`}
        </span>
      </header>
      {snapshot.files?.length ? (
        <section className="grimoire-deliveries" aria-label="Presented files">
          <h3>Presented files</h3>
          {snapshot.files.map((file) => (
            <div key={file.binding}>
              <span className="grimoire-muted">
                {file.target} · {file.bytes.toLocaleString()} bytes
              </span>
              <button type="button" disabled={busy} onClick={() => download(file)}>
                Download {file.path}
              </button>
              {file.description ? <span>{file.description}</span> : null}
            </div>
          ))}
        </section>
      ) : null}
      {feedback === undefined ? null : (
        <p role={feedback.error === true ? 'alert' : 'status'}>{feedback.text}</p>
      )}
      {copyPath === undefined ? null : (
        <div className="grimoire-row">
          <label className="grimoire-field">
            Copy this path
            <input readOnly value={copyPath} onFocus={(event) => event.currentTarget.select()} />
          </label>
          <button
            type="button"
            onClick={() => {
              setCopyPath(undefined)
            }}
          >
            Dismiss
          </button>
        </div>
      )}
      {definitions !== undefined ? (
        <DefinitionPanel
          call={call}
          sessionId={sessionId}
          area={definitions}
          choose={chooseDefinition}
          close={() => {
            setDefinitions(undefined)
          }}
        />
      ) : (
        <>
          {selected.size === 0 ? null : (
            <div className="grimoire-row grimoire-wrap">
              <button type="button" onClick={() => add([...selected.values()])}>
                Add selected to chat ({selected.size})
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelected(new Map())
                }}
              >
                Clear selection
              </button>
            </div>
          )}
          {openDirectory === undefined ? null : (
            <form
              className="grimoire-callout"
              onSubmit={(event) => {
                event.preventDefault()
                openWorkspace(openDirectory)
              }}
            >
              <p>
                Register workspace at{' '}
                <strong className="grimoire-path">
                  {openDirectory.target} {openDirectory.path}
                </strong>
              </p>
              <label className="grimoire-field">
                Alias (optional)
                <input
                  type="text"
                  value={openAlias}
                  disabled={busy}
                  onChange={(event) => {
                    setOpenAlias(event.target.value)
                  }}
                />
              </label>
              <div className="grimoire-row grimoire-wrap">
                <button type="submit" disabled={busy}>
                  {busy ? 'Opening...' : 'Register workspace'}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setOpenDirectory(undefined)
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
          <section aria-label="Global resources">
            <ul className="grimoire-roots">
              <TreeItem
                key={snapshot.global.binding}
                item={snapshot.global}
                label="Global"
                context={tree}
                root
              />
            </ul>
          </section>
          <section aria-label="Open workspaces">
            <h3>Open workspaces</h3>
            {snapshot.workspaces.length === 0 ? (
              <p className="grimoire-muted">No workspaces are open.</p>
            ) : null}
            <ul className="grimoire-roots">
              {snapshot.workspaces.map((workspace) => (
                <TreeItem
                  key={workspace.directory.binding}
                  item={workspace.directory}
                  label={workspace.alias}
                  context={tree}
                  workspaceRoot
                  online={workspace.online}
                  accessory={
                    <span className="grimoire-state">
                      {workspace.online
                        ? workspace.lifecycle === 'closing'
                          ? 'Closing'
                          : (workspace.status ?? 'Open')
                        : 'Offline'}
                    </span>
                  }
                  details={
                    <div className="grimoire-workspace">
                      <span className="grimoire-path" title={workspace.root}>
                        {workspace.node} {workspace.root}
                      </span>
                      <span className="grimoire-muted">
                        {workspace.lease === 'owned'
                          ? 'Held by this session'
                          : workspace.lease === 'shared'
                            ? 'Held by another session'
                            : 'Lease unknown'}
                        {workspace.holderCount === undefined
                          ? ''
                          : ` (${workspace.holderCount} holders)`}
                      </span>
                      <div className="grimoire-row grimoire-wrap">
                        <button
                          type="button"
                          disabled={!workspace.online || busy}
                          onClick={() => changeWorkspace(workspace, 'workspaceStatus')}
                        >
                          Services
                        </button>
                        <button
                          type="button"
                          disabled={
                            !workspace.online ||
                            busy ||
                            workspace.lifecycle === 'closing' ||
                            snapshot.defaultTarget === workspace.target
                          }
                          onClick={() => changeWorkspace(workspace, 'setDefault')}
                        >
                          Set default
                        </button>
                        <button
                          type="button"
                          disabled={
                            !workspace.online ||
                            busy ||
                            workspace.lifecycle === 'closing' ||
                            workspace.lease !== 'owned'
                          }
                          onClick={() => changeWorkspace(workspace, 'closeWorkspace')}
                        >
                          Close
                        </button>
                      </div>
                      {service?.binding === workspace.directory.binding && workspace.online ? (
                        <>
                          <span className="grimoire-muted">Last inspected services</span>
                          <pre>{service.summary}</pre>
                        </>
                      ) : null}
                    </div>
                  }
                />
              ))}
            </ul>
          </section>
          <section aria-label="Nodes">
            <h3>Nodes</h3>
            {snapshot.nodes.length === 0 ? (
              <p className="grimoire-muted">No nodes are configured.</p>
            ) : null}
            <ul className="grimoire-roots">
              {snapshot.nodes.map((node) => {
                const badge = (
                  <span className="grimoire-state">{node.online ? 'Online' : 'Offline'}</span>
                )
                return node.directory === undefined ? (
                  <li key={node.target} className="grimoire-row">
                    {node.name} {badge}
                  </li>
                ) : (
                  <TreeItem
                    key={node.directory.binding}
                    item={node.directory}
                    label={node.name}
                    context={tree}
                    root
                    online={node.online}
                    accessory={badge}
                  />
                )
              })}
            </ul>
          </section>
          {(['Favorites', 'Recent'] as const).map((label) => {
            const rows = label === 'Favorites' ? snapshot.favorites : snapshot.recent
            return rows.length === 0 ? null : (
              <section key={label} aria-label={label}>
                <h3>{label}</h3>
                <ul className="grimoire-roots">
                  {rows.map((row) => (
                    <TreeItem
                      key={row.directory.binding}
                      item={row.directory}
                      label={row.label}
                      context={tree}
                      favorite={label === 'Favorites'}
                    />
                  ))}
                </ul>
              </section>
            )
          })}
        </>
      )}
    </section>
  )
}
