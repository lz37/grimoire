import { expect, it } from 'vitest'

import { webRequest } from '#dsh-grimoire/web/contract'

import { webClient } from './rpc.ts'
import { sessionFeed } from './session-feed.ts'

import type { WebRequest, WebSnapshot } from '#dsh-grimoire/web/contract'

function snapshot(revision: string): WebSnapshot {
  return {
    revision,
    global: { target: 'global', path: '.', type: 'directory', binding: 'root' },
    nodes: [],
    workspaces: [],
    favorites: [],
    recent: [],
  }
}

interface Pending {
  readonly request: WebRequest
  readonly signal?: AbortSignal
  answer(snapshot: WebSnapshot): void
}

it('ignores replies from a retired workspace watcher after a fresh baseline', async () => {
  const pending: Pending[] = []
  let onNext: ((call: Pending) => void) | undefined
  const take = (): Promise<Pending> => {
    const call = pending.shift()
    if (call !== undefined) return Promise.resolve(call)
    const { promise, resolve } = Promise.withResolvers<Pending>()
    onNext = resolve
    return promise
  }
  const web = webClient(
    {
      rpc: {
        call(_channel, _endpoint, payload, signal) {
          const request = webRequest.parse(payload)
          const { promise, resolve } = Promise.withResolvers<{ ok: true; value: WebSnapshot }>()
          const call: Pending = {
            request,
            signal,
            answer: (value) => resolve({ ok: true, value }),
          }
          if (onNext === undefined) pending.push(call)
          else {
            const accept = onNext
            onNext = undefined
            accept(call)
          }
          return promise
        },
      },
    },
    new AbortController().signal,
  )
  const feed = sessionFeed(web, 'root-session')
  const seen: string[] = []
  const release = feed.subscribe(() => {
    const view = feed.getSnapshot()
    if (view.kind === 'ready') seen.push(view.snapshot.revision)
  })
  const original = await take()
  original.answer(snapshot('old'))
  const obsolete = await take()
  feed.restart()
  expect(obsolete.signal?.aborted).toBe(true)
  const replacement = await take()
  replacement.answer(snapshot('new'))
  const follow = await take()
  obsolete.answer(snapshot('late'))
  follow.answer(snapshot('next'))
  const last = await take()
  release()
  expect(last.signal?.aborted).toBe(true)
  last.answer(snapshot('after-close'))
  expect(seen).toEqual(['old', 'new', 'next'])
})
