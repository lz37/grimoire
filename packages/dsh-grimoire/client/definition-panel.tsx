import { useCallback, useEffect, useRef, useState } from 'react'

import { usePaged } from './pager.ts'
import { failureText, WebFailure } from './rpc.ts'
import { invocationName } from './slash.ts'

import type { SubmitEvent } from 'react'

import type {
  WebDefinition,
  WebDefinitionEntry,
  WebDefinitionKind,
  WebDirectory,
  WebTarget,
} from '#dsh-grimoire/web/contract'

import type { WebCall } from './rpc.ts'

export interface DefinitionArea {
  readonly target: WebTarget
  readonly from?: WebDirectory
}

interface DefinitionPanelProps {
  readonly call: WebCall
  readonly sessionId: string
  readonly area: DefinitionArea
  readonly close: () => void
  readonly choose: (entry: WebDefinitionEntry, openAndUse?: boolean) => boolean
}

type EditorTarget =
  | { readonly kind: 'new'; readonly definitionKind: WebDefinitionKind }
  | { readonly kind: 'existing'; readonly entry: WebDefinitionEntry }

export function DefinitionPanel({ call, sessionId, area, choose, close }: DefinitionPanelProps) {
  const [editor, setEditor] = useState<EditorTarget>()
  const [query, setQuery] = useState('')
  const [saved, setSaved] = useState<string>()
  if (editor !== undefined) {
    return (
      <DefinitionEditor
        call={call}
        sessionId={sessionId}
        area={area}
        target={editor}
        back={() => {
          setEditor(undefined)
        }}
        saved={(definition) => {
          setSaved(`Saved ${definition.entry.name}.`)
          setEditor(undefined)
        }}
      />
    )
  }
  return (
    <section aria-label="Skill and Command definitions">
      <div className="grimoire-row grimoire-wrap">
        <h3>Skills and Commands</h3>
        <button type="button" onClick={close}>
          Back to resources
        </button>
      </div>
      <p className="grimoire-path">
        {area.target}
        {area.from === undefined ? '' : ` / ${area.from.path}`}
      </p>
      {saved === undefined ? null : <p role="status">{saved}</p>}
      <label className="grimoire-field">
        Find a definition
        <input
          type="search"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
          }}
        />
      </label>
      <div className="grimoire-row grimoire-wrap">
        <button
          type="button"
          onClick={() => {
            setEditor({ kind: 'new', definitionKind: 'skill' })
          }}
        >
          New Skill
        </button>
        <button
          type="button"
          onClick={() => {
            setEditor({ kind: 'new', definitionKind: 'command' })
          }}
        >
          New Command
        </button>
      </div>
      <DefinitionList
        call={call}
        sessionId={sessionId}
        area={area}
        query={query}
        choose={choose}
        edit={(entry) => {
          setEditor({ kind: 'existing', entry })
        }}
      />
    </section>
  )
}

interface DefinitionListProps extends Pick<
  DefinitionPanelProps,
  'area' | 'call' | 'choose' | 'sessionId'
> {
  readonly query: string
  readonly edit: (entry: WebDefinitionEntry) => void
}

function DefinitionList({ call, sessionId, area, query, choose, edit }: DefinitionListProps) {
  const load = useCallback(
    async (cursor: string | undefined, signal: AbortSignal) => {
      const found = await call({ op: 'discover', sessionId, ...area, query, cursor }, signal)
      const warning =
        found.unavailable.length > 0
          ? `Unavailable sources: ${found.unavailable.join(', ')}`
          : found.incomplete
            ? 'Not all definitions could be listed.'
            : undefined
      return { ...found, warning }
    },
    [call, sessionId, area, query],
  )
  const list = usePaged(load)
  const [notice, setNotice] = useState<string>()
  const select = (entry: WebDefinitionEntry, openAndUse: boolean): void => {
    setNotice(
      choose(entry, openAndUse)
        ? openAndUse
          ? 'Choice added. Send to open the workspace and use this definition.'
          : 'Choice added to the composer. Send to use it.'
        : 'The current composer cannot accept this choice. Finish or clear its current submission first.',
    )
  }
  return (
    <>
      {notice === undefined ? null : <p role="status">{notice}</p>}
      {list.warning === undefined ? null : <p role="status">{list.warning}</p>}
      {list.error === undefined ? null : <p role="alert">{list.error}</p>}
      {list.loading ? <p role="status">Loading definitions...</p> : null}
      {!list.loading &&
      list.error === undefined &&
      list.entries.length === 0 &&
      list.warning === undefined ? (
        <p>No definitions match.</p>
      ) : null}
      <ul className="grimoire-definitions">
        {list.entries.map((entry) => (
          <li key={entry.binding}>
            <strong>/{invocationName(entry)}</strong>
            <p className="grimoire-path">
              {entry.target}
              {entry.root === undefined ? '' : ` / ${entry.root}`} / {entry.path}
            </p>
            {entry.description === '' ? null : <p>{entry.description}</p>}
            <div className="grimoire-row grimoire-wrap">
              <button
                type="button"
                onClick={() => {
                  edit(entry)
                }}
              >
                Edit
              </button>
              <button
                type="button"
                onClick={() => {
                  select(entry, false)
                }}
              >
                Use only
              </button>
              {entry.canOpenAndUse === true ? (
                <button
                  type="button"
                  onClick={() => {
                    select(entry, true)
                  }}
                >
                  Open and use
                </button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      {!list.loading && (list.next !== undefined || list.error !== undefined) ? (
        <button type="button" onClick={list.more}>
          {list.error === undefined ? 'Load more' : 'Retry'}
        </button>
      ) : null}
    </>
  )
}

interface DefinitionEditorProps extends Pick<DefinitionPanelProps, 'area' | 'call' | 'sessionId'> {
  readonly target: EditorTarget
  readonly back: () => void
  readonly saved: (definition: WebDefinition) => void
}

function DefinitionEditor({ call, sessionId, area, target, back, saved }: DefinitionEditorProps) {
  const [entry, setEntry] = useState<WebDefinition>()
  const [name, setName] = useState('')
  const [text, setText] = useState('')
  const [loadError, setLoadError] = useState<string>()
  const [writeError, setWriteError] = useState<string>()
  const [conflict, setConflict] = useState(false)
  const [saving, setSaving] = useState(false)
  const [revision, setRevision] = useState(0)
  const lifetime = useRef<AbortController | undefined>(undefined)
  const pending = useRef(false)
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    if (target.kind === 'existing') {
      void call(
        { op: 'readDefinition', sessionId, binding: target.entry.binding },
        controller.signal,
      ).then(
        (result) => {
          if (controller.signal.aborted) return
          setEntry(result)
          setText(result.text)
          setLoadError(undefined)
        },
        (error: unknown) => {
          if (!controller.signal.aborted) setLoadError(failureText(error))
        },
      )
    }
    return () => {
      controller.abort()
    }
  }, [call, sessionId, target, revision])

  const save = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const signal = lifetime.current?.signal
    if (pending.current || conflict || signal === undefined || signal.aborted) return
    const request =
      target.kind === 'new'
        ? ({
            op: 'createDefinition',
            sessionId,
            ...area,
            kind: target.definitionKind,
            name,
            text,
          } as const)
        : entry === undefined
          ? undefined
          : ({
              op: 'writeDefinition',
              sessionId,
              binding: entry.entry.binding,
              version: entry.version,
              text,
            } as const)
    if (request === undefined) return
    pending.current = true
    setSaving(true)
    setWriteError(undefined)
    void call(request, signal)
      .then(
        (definition) => {
          if (!signal.aborted) saved(definition)
        },
        (error: unknown) => {
          if (signal.aborted) return
          setWriteError(failureText(error))
          setConflict(
            target.kind === 'existing' &&
              error instanceof WebFailure &&
              error.code === 'precondition_failed',
          )
        },
      )
      .finally(() => {
        pending.current = false
        if (!signal.aborted) setSaving(false)
      })
  }
  const reload = (): void => {
    setEntry(undefined)
    setLoadError(undefined)
    setWriteError(undefined)
    setRevision((value) => value + 1)
  }
  const title =
    target.kind === 'existing'
      ? `Edit ${target.entry.name}`
      : `New ${target.definitionKind === 'skill' ? 'Skill' : 'Command'}`
  const ready = target.kind === 'new' || entry !== undefined
  return (
    <section aria-label={title}>
      <div className="grimoire-row grimoire-wrap">
        <h3>{title}</h3>
        <button type="button" disabled={saving} onClick={back}>
          Back to definitions
        </button>
      </div>
      <p className="grimoire-path">
        {target.kind === 'existing' ? target.entry.path : (area.from?.path ?? area.target)}
      </p>
      {loadError === undefined ? (
        !ready && <p role="status">Loading definition...</p>
      ) : (
        <>
          <p role="alert">{loadError}</p>
          <button type="button" onClick={reload}>
            Retry
          </button>
        </>
      )}
      {ready ? (
        <form onSubmit={save}>
          {target.kind === 'new' ? (
            <label className="grimoire-field">
              Name
              <input
                required
                value={name}
                disabled={saving}
                onChange={(event) => {
                  setName(event.target.value)
                }}
              />
            </label>
          ) : null}
          <label className="grimoire-field">
            Definition Markdown
            <textarea
              rows={14}
              value={text}
              readOnly={saving}
              onChange={(event) => {
                setText(event.target.value)
              }}
            />
          </label>
          {writeError === undefined ? null : <p role="alert">{writeError}</p>}
          <div className="grimoire-row grimoire-wrap">
            <button type="submit" disabled={saving || conflict}>
              {saving ? 'Saving...' : 'Save definition'}
            </button>
          </div>
          {conflict ? (
            <p role="status">
              Your edits are still in the text box. Return to the list and reopen the definition
              before saving against its latest version.
            </p>
          ) : null}
        </form>
      ) : null}
    </section>
  )
}
