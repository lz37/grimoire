import { Peer } from '@deepseek-ai/dsh-client-connection'
import { expect, it } from 'vitest'
import { z } from 'zod'

import { GLOBAL_FILES_DOMAIN } from '#dsh-grimoire/storage/global'
import { WEB_CHANNEL, WEB_ENDPOINT } from '#dsh-grimoire/web/contract'

import { startPlugin } from '../support/plugin.js'

import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'

import type { GlobalTableLike } from '#dsh-grimoire/storage/global'
import type { WebRequest } from '#dsh-grimoire/web/contract'

const definition = z.object({
  ok: z.literal(true),
  value: z.object({ entry: z.object({ binding: z.string() }), version: z.string() }),
})

async function explorer() {
  let handle: ConnectionRpcHandler | undefined
  const records = new Map<string, unknown>()
  const table: GlobalTableLike = {
    get: (key) => records.get(key),
    entries: () => records.entries(),
    put: async (key, value) => {
      records.set(key, value)
    },
    delete: async (key) => records.delete(key),
    deleteMany: async (keys) => {
      let count = 0
      for (const key of new Set(keys)) {
        if (records.delete(key)) count += 1
      }
      return count
    },
  }
  const files = { name: GLOBAL_FILES_DOMAIN, table: () => table }
  const host = await startPlugin({
    trusted: [],
    modePreset: 'grimoire',
    services: {
      storageDomain: {
        get: (name: string) => (name === GLOBAL_FILES_DOMAIN ? files : undefined),
        async open({ name }: { name: string }) {
          if (name !== GLOBAL_FILES_DOMAIN) throw new Error(`No fixture for ${name}`)
          return files
        },
      },
      connection: {
        rpc: {
          handle(channel: string, handler: ConnectionRpcHandler) {
            if (channel === WEB_CHANNEL) handle = handler
          },
        },
      },
    },
  })
  const peer = new Peer(host.events, { principal: { kind: 'owner' } })
  const root = host.createAgent('root', { agentPreset: 'grimoire' })
  return {
    host,
    root,
    peer,
    call: (request: WebRequest, signal = new AbortController().signal) => {
      if (!handle) throw new Error('No explorer endpoint')
      return handle(WEB_ENDPOINT, request, signal, peer)
    },
    close: async () => {
      await peer.dispose()
      await host.close()
    },
  }
}

const create: WebRequest = {
  sessionId: 'root',
  op: 'createDefinition',
  target: 'global',
  name: 'review',
  kind: 'command',
  text: 'Inspect <$1> once',
}

it('does not accept a Standard session, a child or a disposed connection as a managing Root', async () => {
  const { host, root, peer, call, close } = await explorer()
  try {
    host.createAgent('other', { agentPreset: 'standard' })
    host.createAgent('child', { agentPreset: 'grimoire', origin: 'subagent' })
    const denied = { ok: false, error: { code: 'grimoire/not-available' } }
    expect(await call({ ...create, sessionId: 'other' })).toMatchObject(denied)
    expect(await call({ ...create, sessionId: 'child' })).toMatchObject(denied)
    const snapshot = await call({ sessionId: root.id, op: 'snapshot' })
    const { revision } = z
      .object({ value: z.object({ revision: z.string() }) })
      .parse(snapshot).value
    const pending = call({ sessionId: root.id, op: 'watch', afterRevision: revision })
    await peer.dispose()
    expect(await pending).toMatchObject({ ok: false, error: { code: 'grimoire/cancelled' } })
    expect(await call(create)).toMatchObject({ ok: false, error: { code: 'remote-access/denied' } })
    expect(root.wakes).toEqual([])
  } finally {
    await close()
  }
})

it('preserves the draft after the last reference is removed without capturing built-ins', async () => {
  const { root, call, close } = await explorer()
  try {
    const send = (text: string) => call({ op: 'submit', sessionId: root.id, text, references: [] })
    expect(await send('  ')).toMatchObject({ ok: false })
    expect(await send('/clear')).toMatchObject({ ok: false })
    expect(await send('Keep the rest of my draft')).toMatchObject({ ok: true })
    expect(root.wakes.map(({ content }) => content)).toEqual([
      [{ type: 'text', text: 'Keep the rest of my draft' }],
    ])
  } finally {
    await close()
  }
})

it('keeps the submitted template immutable and refuses stale editors, foreign and reused seats', async () => {
  const { host, root, call, close } = await explorer()
  try {
    const { entry, version } = definition.parse(await call(create)).value
    const submit: WebRequest = {
      op: 'submit',
      sessionId: root.id,
      text: '/cmd:review "two words"',
      selection: { binding: entry.binding },
    }
    const other = host.createAgent('another', { agentPreset: 'grimoire' })
    const stale = { ok: false, error: { code: 'precondition_failed' } }
    expect(await call({ ...submit, sessionId: other.id })).toMatchObject(stale)
    expect(other.wakes).toEqual([])
    expect(await call(submit)).toMatchObject({ ok: true })
    const write: WebRequest = {
      sessionId: root.id,
      op: 'writeDefinition',
      binding: entry.binding,
      version,
      text: 'Replacement: $ARGUMENTS',
    }
    const saved = definition.parse(await call(write)).value
    expect(await call({ ...write, text: 'Stale edit' })).toMatchObject(stale)
    expect(await call(submit)).toMatchObject(stale)
    expect(root.wakes).toHaveLength(1)
    const [submitted, provenance, task] = root.wakes[0].content
    expect(root.wakes[0].content).toHaveLength(3)
    expect(submitted).toEqual({ type: 'text', text: submit.text })
    expect(provenance?.type === 'text' && provenance.text).toContain('commands/review.md')
    expect(task).toEqual({ type: 'text', text: 'Inspect <two words> once' })
    host.disposeAgent(root.id)
    const replacement = host.createAgent(root.id, { agentPreset: 'grimoire' })
    expect(await call({ ...submit, selection: { binding: saved.entry.binding } })).toMatchObject(
      stale,
    )
    expect(replacement.wakes).toEqual([])
  } finally {
    await close()
  }
})
