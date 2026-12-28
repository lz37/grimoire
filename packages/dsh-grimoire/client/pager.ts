import { useEffect, useRef, useState } from 'react'

import { failureText } from './rpc.ts'

import type { WebPage } from '#dsh-grimoire/web/contract'

export interface DisplayPage<Entry> extends WebPage<Entry> {
  readonly warning?: string
}

type Load<Entry> = (cursor: string | undefined, signal: AbortSignal) => Promise<DisplayPage<Entry>>

interface PageState<Entry> extends DisplayPage<Entry> {
  readonly loading: boolean
  readonly error?: string
}

interface Cursor<Entry> {
  readonly load: Load<Entry>
  readonly read: () => void
}

const LOADING = { loading: true, entries: [] } satisfies PageState<never>

/** Pages are owned by one mounted directory or catalog; collapse and rebinding abort its read. */
export function usePaged<Entry>(load: Load<Entry>) {
  const [shown, setShown] = useState<{ owner: Cursor<Entry>; page: PageState<Entry> }>()
  const current = useRef<Cursor<Entry> | undefined>(undefined)
  useEffect(() => {
    const lifetime = new AbortController()
    const { signal } = lifetime
    let page: DisplayPage<Entry> = { entries: [] }
    let pending = false
    const read = (): void => {
      if (signal.aborted || pending) return
      pending = true
      setShown({ owner, page: { ...page, loading: true } })
      const next = page.next
      void load(next, signal)
        .then(
          (result) => {
            if (signal.aborted) return
            page =
              next === undefined
                ? result
                : { ...result, entries: [...page.entries, ...result.entries] }
            setShown({ owner, page: { ...page, loading: false } })
          },
          (error: unknown) => {
            if (signal.aborted) return
            setShown({ owner, page: { ...page, loading: false, error: failureText(error) } })
          },
        )
        .finally(() => {
          pending = false
        })
    }
    const owner: Cursor<Entry> = { load, read }
    current.current = owner
    read()
    return () => {
      lifetime.abort()
      current.current = undefined
    }
  }, [load])
  const page: PageState<Entry> = shown?.owner.load === load ? shown.page : LOADING
  return {
    ...page,
    more: () => {
      const owner = current.current
      if (owner?.load === load) owner.read()
    },
  }
}
