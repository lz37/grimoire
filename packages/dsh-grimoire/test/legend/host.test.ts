import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createUserMessage, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { connectFakeNode, keypair, waitFor } from 'sigil/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { getGrimoireHost } from '#dsh-grimoire/contract'

import { managedStorage } from '../support/agent-storage.js'
import { asHostAgent, executeTool, startPlugin, toolExecution } from '../support/plugin.js'
import { sessionFixture } from '../support/session.js'

import type { RequestMessage, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEventInput, TurnEndReason } from '@deepseek-ai/dsh-session'
import type { MemoryResult } from 'arcanist'
import type { WorkspaceIdentityResult } from 'sigil'
import type { FakeNode } from 'sigil/testing'

import type { FakeAgent, PluginHost } from '../support/plugin.js'

let host: PluginHost

afterEach(async () => {
  await host?.close()
})

async function call(agent: FakeAgent, name: string, args: object, installedBy = agent.id) {
  const tool = host.tool(installedBy, name)
  if (!tool) throw new Error(`missing ${name}`)
  return executeTool<MemoryResult & { code?: string }>(tool, args, toolExecution(agent))
}

async function step(
  agent: FakeAgent,
  input?: string | UserMessage[],
  redact = false,
  beforeEnter?: () => Promise<void>,
  outcome: { readonly reason?: TurnEndReason; readonly dropRecall?: boolean } = {},
) {
  const messages =
    typeof input === 'string'
      ? input
        ? [
            createUserMessage({
              source: { kind: 'user' },
              content: [{ type: 'text', text: input }],
            }),
          ]
        : []
      : (input ?? [])
  const session = agent.session
  const previous = (await session.readEvents()).findLast((event) => event.type === 'turn/start')
  const turn = (previous?.data.turn ?? 0) + 1
  session.append('turn/start', { turn })
  const decision = await host.events.waterfall(
    'agent/pre-step',
    {
      agent: asHostAgent(agent),
      messages,
      turn,
      step: 1,
      signal: new AbortController().signal,
      modelSelection: { provider: 'offline', model: 'scripted' },
    },
    async () => {
      if (beforeEnter) await beforeEnter()
      return { kind: 'enter' as const, messages: redact ? [] : messages }
    },
  )
  if (decision.kind !== 'enter') throw new Error('unexpected rejection')
  const admitted = outcome.dropRecall
    ? decision.messages.filter(({ source }) => source.kind !== 'grimoire-memory')
    : decision.messages
  if (admitted.length > 0) {
    session.append('step/start', { turn, step: 1 })
    for (const message of admitted) session.append('user/message', message, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
  }
  session.append('turn/end', { turn, reason: outcome.reason ?? { kind: 'completed' } })
  return memoryText(admitted).join('')
}

function memoryText(
  messages: readonly { source: UserMessage['source']; content: UserMessage['content'] }[],
) {
  return messages
    .filter((message) => message.source.kind === 'grimoire-memory')
    .flatMap((message) =>
      message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])),
    )
}

function compact(agent: FakeAgent, error?: string): void {
  const data = { compactionId: `compaction-${agent.session.seq}`, turn: null }
  const start: readonly [string, object] = ['compaction/start', data]
  const end: readonly [string, object] = [
    'compaction/end',
    error === undefined ? data : { ...data, error },
  ]
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Compaction is an optional host plugin; these are its pinned release event shapes.
  agent.session.append([start as SessionEventInput, end as SessionEventInput])
}

function beforeCompact(
  agent: FakeAgent,
  options: {
    readonly session?: FakeAgent['session']
    readonly messages?: readonly RequestMessage[]
    readonly signal?: AbortSignal
  } = {},
): Promise<void> {
  return host.events.serial('modify-memory/before-compact', {
    session: options.session ?? agent.session,
    messages: options.messages ?? agent.session.deriveMessages(),
    signal: options.signal ?? new AbortController().signal,
    method: 'native',
    trigger: 'manual',
  })
}

async function expectVeto(request: Promise<void>, reason: string) {
  await expect(request).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
  await expect(request).rejects.toThrow(reason)
}

function relay(sender: string, task: string): UserMessage {
  return createUserMessage({
    source: { kind: 'agent-message', form: 'relay', senderSessionId: SessionId(sender) },
    content: [
      { type: 'text', text: 'opaque attribution=not a recall query' },
      { type: 'text', text: task },
    ],
  })
}

describe('host memory', () => {
  it('never promotes a resumed child or a standard session and refuses a captured write definition', async () => {
    host = await startPlugin({ trusted: [], modePreset: 'grimoire' })
    const root = host.createAgent('root', { agentPreset: 'grimoire' })
    const resumed = host.createAgent('child', { agentPreset: 'grimoire', origin: 'subagent' })
    const standard = host.createAgent('local', { agentPreset: 'standard' })
    const saved = await call(root, 'retain', { targets: ['global'], text: 'orchard verified' })
    expect(saved.isError).toBe(false)
    expect(host.tool(resumed.id, 'recall')).toBeDefined()
    expect(host.tool(standard.id, 'recall')).toBeUndefined()
    for (const action of ['retain', 'memory_edit', 'forget', 'memory_delete']) {
      expect(host.tool(resumed.id, action)).toBeUndefined()
      expect(host.tool(standard.id, action)).toBeUndefined()
    }
    for (const agent of [resumed, standard]) {
      // oxlint-disable-next-line no-await-in-loop -- each denial and pre-step observe the same host state
      const failure = await call(
        agent,
        'retain',
        { targets: ['global'], text: 'orchard forged' },
        root.id,
      )
      expect(failure).toMatchObject({ isError: true, value: { code: 'target_denied' } })
      // oxlint-disable-next-line no-await-in-loop -- pre-step delivery is serial per agent
      expect(await step(agent, 'orchard')).toBe('')
    }
    expect(
      (await call(root, 'recall', { targets: ['global'] })).value.items?.map((item) => item.text),
    ).toEqual(['orchard verified'])
  })

  it('recalls from the first trusted task relay without using later or restored relays', async () => {
    const keys = keypair()
    const row = { permissions: { allow: ['node:alpha'] } }
    const { storageDomain, attached } = managedStorage(
      new Map([
        ['child', row],
        ['nested', row],
        ['other', row],
      ]),
    )
    host = await startPlugin({
      trusted: [{ name: 'alpha', key: keys.publicKey }],
      services: { storageDomain },
    })
    await attached
    const root = host.createAgent('root')
    const childHeader = buildSessionHeader(SessionId('child'), {
      origin: 'subagent',
      parentSession: SessionId(root.id),
    })
    const child = host.createAgent('child', { session: sessionFixture(childHeader) })
    const nested = host.createAgent('nested', {
      session: sessionFixture(
        buildSessionHeader(SessionId('nested'), {
          origin: 'subagent',
          parentSession: SessionId(child.id),
        }),
      ),
    })
    const onlyWrongSender = host.createAgent('other', {
      session: sessionFixture(
        buildSessionHeader(SessionId('other'), {
          origin: 'subagent',
          parentSession: SessionId(root.id),
        }),
      ),
    })
    const node = connectFakeNode({ url: host.url, keys, name: 'alpha', nodeId: 'memory-node' })
    try {
      await node.welcome
      await call(root, 'retain', { targets: ['node:alpha'], text: 'orchard approved workflow' })
      await call(root, 'retain', { targets: ['node:alpha'], text: 'river unrelated workflow' })
      await call(root, 'retain', { targets: ['global'], text: 'orchard outside the child grant' })

      const task = relay(root.id, 'orchard')
      const unrelated = relay(root.id, 'river')
      expect(await step(child, [unrelated, task], true)).toBe('')
      const notice = createUserMessage({
        source: {
          kind: 'subagent-settled',
          form: 'notice',
          summary: 'river',
          senderSessionId: SessionId(root.id),
        },
        content: [{ type: 'text', text: 'river' }],
      })
      const recalled = await step(child, [unrelated, notice, task])
      expect(recalled).toContain('orchard approved workflow')
      expect(recalled).not.toMatch(/unrelated workflow|outside the child grant/u)
      expect(await step(nested, [relay(child.id, 'orchard')])).toContain(
        'orchard approved workflow',
      )
      expect(
        await step(onlyWrongSender, [relay(root.id, 'orchard'), relay('unrelated', 'orchard')]),
      ).toBe('')
      expect(await step(onlyWrongSender, [relay(root.id, 'orchard')])).toBe('')

      compact(child)
      const refreshed = await step(child, [relay(root.id, 'river'), notice])
      expect(refreshed).toContain('orchard approved workflow')
      expect(refreshed).not.toContain('river unrelated workflow')
      host.disposeAgent(child.id)
      const restored = host.createAgent(child.id, {
        session: sessionFixture(childHeader, { mode: 'restore' }),
        source: 'resume',
      })
      expect(await step(restored, [relay(root.id, 'orchard')])).toBe('')
    } finally {
      node.close()
    }
  })

  it('keeps defaults read-only and only changes the next injected revision after compaction', async () => {
    host = await startPlugin({ trusted: [] })
    const agent = host.createAgent('writer')
    const other = host.createAgent('reader')
    const saved = await call(agent, 'retain', { targets: ['global'], text: 'orchard old rule' })
    expect(saved.value.id).toBeTruthy()
    expect(
      (await call(other, 'recall', { targets: ['global'], receipt: saved.value.id })).value,
    ).toMatchObject({ status: 'saved', id: saved.value.id, revision: saved.value.revision })
    expect((await call(other, 'recall', {})).value.code).toBe('target_invalid')
    await call(other, 'set_default_target', { target: 'global' })
    await expect(call(other, 'retain', { text: 'must never be saved' })).rejects.toThrow(
      'missing required property "targets"',
    )
    expect((await call(other, 'recall', {})).value.items?.map((item) => item.text)).toEqual([
      'orchard old rule',
    ])
    expect(await step(other, 'hello!')).toBe('')
    expect(await step(other, 'orchard', true)).toBe('')
    expect(await step(other, 'orchard')).toContain('orchard old rule')
    expect(await step(other, 'orchard')).toBe('')
    const updated = await call(agent, 'memory_edit', {
      targets: ['global'],
      id: saved.value.id,
      revision: saved.value.revision,
      text: 'orchard new rule',
    })
    expect(updated.isError).toBe(false)
    expect(await step(other, 'continue')).toBe('')
    expect(memoryText(other.session.deriveMessages()).join('')).toContain('orchard old rule')
    compact(other)
    const refreshed = await step(other, 'continue')
    expect(refreshed).toContain('orchard new rule')
    expect(refreshed).not.toContain('old rule')
    expect(memoryText(other.session.deriveMessages())).toEqual([refreshed])
    expect(other.wakes).toEqual([])
    expect(
      (
        await call(agent, 'forget', {
          targets: ['global'],
          id: saved.value.id,
          revision: updated.value.revision,
        })
      ).isError,
    ).toBe(false)
    compact(other)
    expect(await step(other, 'continue')).toBe('')
    expect(memoryText(other.session.deriveMessages())).toEqual([])
  })

  it('skips private tasks and invalidates an old mode claim even if the same id returns', async () => {
    host = await startPlugin({ trusted: [] })
    const writer = host.createAgent('writer')
    await call(writer, 'retain', { targets: ['global'], text: 'orchard password policy' })
    expect(await step(writer, 'orchard password=private')).toBe('')
    const agent = host.createAgent('same', { origin: 'subagent' })
    const service = getGrimoireHost()!
    const port = service.contextFor({
      agentId: agent.id,
      signal: new AbortController().signal,
      log: () => {},
    }).memory!
    const grant = port.capture!(agent.id)
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const stale = step(agent, 'orchard', false, () => {
      entered.resolve()
      return resume.promise
    })
    await entered.promise
    host.disposeAgent(agent.id)
    const back = host.createAgent(agent.id)
    resume.resolve()
    expect(() => grant()).toThrow(/grant/u)
    expect(await stale).toBe('')
    expect(await step(back, 'orchard')).toContain('orchard password policy')
  })

  it('restores the same admitted box once, but will not restore it across a ledger change', async () => {
    host = await startPlugin({ trusted: [] })
    const agent = host.createAgent('root')
    const saved = await call(agent, 'retain', {
      targets: ['global'],
      text: 'orchard original phrase',
    })
    const original = await step(agent, 'orchard')
    expect(original).toContain('orchard original phrase')

    const restart = async (from: FakeAgent) => {
      const seed = await from.session.readEvents()
      host.disposeAgent(from.id)
      return host.createAgent(from.id, {
        session: sessionFixture(from.session.header, { mode: 'restore', seed }),
        source: 'resume',
      })
    }
    const restored = await restart(agent)
    compact(restored, 'summary did not land')
    expect(await step(restored, 'orchard')).toBe('')
    expect(memoryText(restored.session.deriveMessages())).toEqual([original])

    const edit = await call(restored, 'memory_edit', {
      targets: ['global'],
      id: saved.value.id,
      revision: saved.value.revision,
      text: 'orchard corrected phrase',
    })
    expect(edit.isError).toBe(false)
    const stale = await restart(restored)
    const frozen = markAgentLoopRequest({
      provider: 'offline',
      model: 'scripted',
      sessionId: stale.session.id,
      messages: stale.session.deriveMessages(),
    })
    const provider = vi.fn(() => {
      throw new Error('provider must not receive stale memory')
    })
    const stream = host.events.waterfall('llm/stream', frozen, provider)
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    })
    expect(provider).not.toHaveBeenCalled()
    expect(
      await step(stale, 'orchard', false, async () => {
        // A downstream compactor can inspect the surface before it delegates.
        expect(memoryText(stale.session.deriveMessages())).toEqual([])
      }),
    ).toBe('')
    expect(memoryText(stale.session.deriveMessages())).toEqual([])
    // The application only shadows the model-facing box; the audited input stays logged.
    const log = await stale.session.readEvents()
    const recorded = log.filter((event) => event.type === 'user/message').map(({ data }) => data)
    expect(memoryText(recorded)).toEqual([original])
    compact(stale)
    const refreshed = await step(stale, 'continue')
    expect(refreshed).toContain('orchard corrected phrase')
    const again = await restart(stale)
    expect(await step(again, 'orchard')).toBe('')
    expect(memoryText(again.session.deriveMessages())).toEqual([refreshed])
  })

  it('authorizes compaction history memory and skips listeners without grimoire fragments', async () => {
    host = await startPlugin({ trusted: [] })
    const agent = host.createAgent('compact-valid')
    const saved = await call(agent, 'retain', {
      targets: ['global'],
      text: 'orchard compaction policy',
    })
    expect(saved.isError).toBe(false)
    const original = await step(agent, 'orchard')
    expect(original).toContain('orchard compaction policy')
    const before = agent.session.seq
    const messages = agent.session.deriveMessages()
    await beforeCompact(agent, { messages })
    expect(agent.session.seq).toBe(before)
    expect(memoryText(agent.session.deriveMessages())).toEqual([original])
    const frozen = markAgentLoopRequest({
      provider: 'offline',
      model: 'scripted',
      sessionId: agent.session.id,
      messages,
    })
    const provider = vi.fn(async function* () {})
    const stream = host.events.waterfall('llm/stream', frozen, provider)
    await expect(stream[Symbol.asyncIterator]().next()).resolves.toMatchObject({ done: true })
    expect(provider).toHaveBeenCalledOnce()
    const missing = sessionFixture(buildSessionHeader(SessionId('missing-compact')))
    const plain = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'plain input' }],
    })
    await beforeCompact(agent, { session: missing, messages: [plain] })
  })

  it('rejects compaction history with stale restored memory without touching the session', async () => {
    host = await startPlugin({ trusted: [] })
    const agent = host.createAgent('compact-stale')
    const saved = await call(agent, 'retain', {
      targets: ['global'],
      text: 'orchard original compaction phrase',
    })
    expect(saved.isError).toBe(false)
    const original = await step(agent, 'orchard')
    expect(original).toContain('orchard original compaction phrase')
    const seed = await agent.session.readEvents()
    const edit = await call(agent, 'memory_edit', {
      targets: ['global'],
      id: saved.value.id,
      revision: saved.value.revision,
      text: 'orchard corrected compaction phrase',
    })
    expect(edit.isError).toBe(false)
    host.disposeAgent(agent.id)
    const restored = host.createAgent(agent.id, {
      session: sessionFixture(agent.session.header, { mode: 'restore', seed }),
      source: 'resume',
    })
    const before = restored.session.seq
    const messages = restored.session.deriveMessages()
    expect(memoryText(messages)).toEqual([original])
    await expectVeto(beforeCompact(restored, { messages }), 'Refresh the session memory')
    expect(restored.session.seq).toBe(before)
    expect(memoryText(restored.session.deriveMessages())).toEqual([original])
  })

  it('rejects compaction history for a disposed or replaced session before recall', async () => {
    host = await startPlugin({ trusted: [] })
    const agent = host.createAgent('compact-replaced')
    await call(agent, 'retain', { targets: ['global'], text: 'orchard revoked policy' })
    const original = await step(agent, 'orchard')
    expect(original).toContain('orchard revoked policy')
    const staleSession = agent.session
    const staleMessages = staleSession.deriveMessages()
    host.disposeAgent(agent.id)
    await expectVeto(
      beforeCompact(agent, { session: staleSession, messages: staleMessages }),
      'unavailable or was replaced',
    )
    const replacement = host.createAgent(agent.id)
    const before = replacement.session.seq
    await expectVeto(
      beforeCompact(replacement, { session: staleSession, messages: staleMessages }),
      'unavailable or was replaced',
    )
    expect(replacement.session.seq).toBe(before)
    expect(memoryText(replacement.session.deriveMessages())).toEqual([])
  })

  it('drops an unsuccessful or discarded proposal across restore and queries the next accepted prompt', async () => {
    host = await startPlugin({ trusted: [] })
    const agent = host.createAgent('root')
    await call(agent, 'retain', { targets: ['global'], text: 'orchard first candidate' })
    await call(agent, 'retain', { targets: ['global'], text: 'vineyard next candidate' })
    const reason = {
      kind: 'error',
      error: { code: 'SERVER', message: 'offline test failure' },
    } as const
    expect(await step(agent, 'orchard', false, undefined, { reason })).toContain(
      'orchard first candidate',
    )
    const dropped = await step(agent, 'orchard', false, undefined, { dropRecall: true })
    expect(dropped).toBe('')
    const seed = await agent.session.readEvents()
    host.disposeAgent(agent.id)
    const restored = host.createAgent(agent.id, {
      session: sessionFixture(agent.session.header, { mode: 'restore', seed }),
      source: 'resume',
    })
    const accepted = await step(restored, 'vineyard')
    expect(accepted).toContain('vineyard next candidate')
    expect(memoryText(restored.session.deriveMessages())).toEqual([accepted])
    expect(seed.find((entry) => entry.type === 'turn/end')?.data.reason).toEqual(reason)
  })

  it('keeps covered history unchanged across a Native Responses checkpoint and avoids reinjecting it', async () => {
    host = await startPlugin({ trusted: [] })
    const agent = host.createAgent('native')
    await call(agent, 'retain', { targets: ['global'], text: 'orchard native coverage' })
    const original = await step(agent, 'orchard')
    expect(original).toContain('orchard native coverage')
    const { session } = agent
    const covered = [...session.surface.nodes]
    const owner = { turn: null, compactionId: 'native-window' }
    const receipt: readonly [string, object] = [
      'compaction/summary',
      {
        ...owner,
        summary: [],
        shadowedRange: { start: covered[0], end: covered.at(-1) },
        shadowedSeqs: covered,
        shadowedTokenCount: 50,
        provider: 'offline',
        model: 'scripted',
      },
    ]
    const start: readonly [string, object] = ['compaction/start', owner]
    const end: readonly [string, object] = ['compaction/end', owner]
    const events = [start, receipt, end]
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The optional compaction plugin supplies these event types to the host.
    session.append(events as SessionEventInput[])
    expect(await step(agent, 'continue')).toBe('')
    expect(session.surface.nodes.slice(0, covered.length)).toEqual(covered)
    expect(memoryText(session.deriveMessages())).toEqual([original])
  })

  it('does not inherit the old box in a fork or an empty replacement of the original session', async () => {
    host = await startPlugin({ trusted: [] })
    const source = host.createAgent('root')
    await call(source, 'retain', { targets: ['global'], text: 'orchard original branch' })
    await call(source, 'retain', { targets: ['global'], text: 'vineyard changed prompt' })
    const original = await step(source, 'orchard')
    const seed = await source.session.readEvents()
    const fork = host.createAgent('fork', {
      session: sessionFixture(buildSessionHeader(SessionId('fork'), { isSeeded: true }), {
        seed,
        inheritedEventCount: SessionLogOffset(seed.length),
      }),
    })
    const changed = await step(fork, 'vineyard')
    expect(changed).toContain('vineyard changed prompt')
    expect(memoryText(fork.session.deriveMessages())).toEqual([changed])
    expect(memoryText(source.session.deriveMessages())).toEqual([original])

    host.disposeAgent(source.id)
    const cleared = host.createAgent(source.id, { source: 'clear' })
    const fresh = await step(cleared, 'vineyard')
    expect(fresh).toContain('vineyard changed prompt')
    expect(memoryText(cleared.session.deriveMessages())).toEqual([fresh])
  })

  it('shares a project automatically across machines and fences identity changes', async () => {
    const keys = [keypair(), keypair()]
    const remote = 'forge.example/Team/Repo'
    const names = ['alpha', 'beta']
    host = await startPlugin({
      trusted: names.map((name, index) => ({ name, key: keys[index].publicKey })),
    })
    const agent = host.createAgent('root')
    const identities: WorkspaceIdentityResult[] = names.map((directory) => ({ directory, remote }))
    let sequence = 0
    const links: FakeNode[] = []
    try {
      for (const [index, name] of names.entries()) {
        const link = connectFakeNode({
          url: host.url,
          keys: keys[index],
          name,
          nodeId: `node-${index}`,
          answer(request) {
            const result =
              request.method === 'workspace.list'
                ? {
                    workspaces: [
                      {
                        name,
                        path: '/work',
                        registration: `${name}-${sequence}`,
                        status: 'running',
                        mcp: [],
                        lsp: [],
                      },
                    ],
                  }
                : identities[index]
            link.send({ type: 'response', id: request.id, ok: true, result })
          },
        })
        links.push(link)
      }
      await waitFor(
        () => host.logs.filter((line) => line.message.includes('is online')).length >= 2,
      )
      const refresh = async () => {
        sequence++
        for (const name of names) {
          // oxlint-disable-next-line no-await-in-loop -- node registrations must refresh in list order
          expect((await call(agent, 'ws_ls', { target: `node:${name}` })).isError).toBe(false)
        }
      }
      await refresh()
      expect(
        (await call(agent, 'retain', { targets: ['ws:alpha'], text: 'Atlas release manual' }))
          .isError,
      ).toBe(false)
      const read = () => call(agent, 'recall', { targets: ['ws:beta'] })
      const shared = await read()
      expect(shared.value.items).toMatchObject([
        { text: 'Atlas release manual', differentEnvironment: true },
      ])
      expect(JSON.stringify(shared)).not.toContain('alpha')
      await refresh()
      expect((await read()).value.items?.[0].text).toBe('Atlas release manual')

      identities[1] = { directory: 'beta', remote: 'forge.example/Fork/Repo' }
      expect((await read()).value.items).toEqual([])
      expect((await call(agent, 'recall', { targets: ['ws:alpha'] })).value.items?.[0].text).toBe(
        'Atlas release manual',
      )
      identities[1] = { directory: 'beta', remote, ambiguous: true }
      expect(await read()).toMatchObject({ isError: true, value: { code: 'target_denied' } })

      identities[1] = { directory: 'replacement', remote }
      expect((await read()).value.items?.[0].text).toBe('Atlas release manual')
      expect((await call(agent, 'recall', { targets: ['node:alpha'] })).value.items).toEqual([])
    } finally {
      for (const link of links) link.close()
    }
  })

  it('does not expose the private home or throw a raw filesystem error if storage fails', async () => {
    const home = await mkdtemp(join(tmpdir(), 'private-memory-storage-'))
    vi.stubEnv('DSH_HOME', home)
    try {
      await mkdir(join(home, 'grimoire'))
      await writeFile(join(home, 'grimoire', 'memory'), 'a file cannot host a database')
      const isolated = await startPlugin({ trusted: [], results: false })
      host = isolated
      const agent = host.createAgent('root')
      const result = await call(agent, 'retain', { targets: ['global'], text: 'sample' })
      expect(result).toMatchObject({ isError: true, value: { code: 'upstream_error' } })
      expect(JSON.stringify(result)).not.toContain(home)
      expect(await step(agent, 'sample')).toBe('')
    } finally {
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
    }
  })

  it.each([
    { name: 'an unknown provider', memory: { provider: 'not-installed' } },
    { name: 'unrecognized provider options', memory: { options: { url: 'unused' } } },
  ])(
    'rejects $name at first authorized use instead of falling back to local',
    async ({ memory }) => {
      host = await startPlugin({ trusted: [], memory })
      const root = host.createAgent('root')
      expect(await call(root, 'retain', { targets: ['global'], text: 'sample' })).toMatchObject({
        isError: true,
        value: { code: 'scope_invalid' },
      })
    },
  )

  it('can disable local automatic recall without disabling explicit reads and writes', async () => {
    host = await startPlugin({
      trusted: [],
      memory: {
        autoRecall: false,
        rootRecall: 'reflect',
        childRecall: 'reflect',
        mentalModels: true,
        options: {},
      },
    })
    const agent = host.createAgent('root')
    const retained = await call(agent, 'retain', { targets: ['global'], text: 'orchard memo' })
    expect(retained.isError).toBe(false)
    expect(await step(agent, 'orchard')).toBe('')
    compact(agent)
    expect(await step(agent, 'continue')).toBe('')
    expect((await call(agent, 'recall', { targets: ['global'] })).value.items).toMatchObject([
      { text: 'orchard memo' },
    ])
  })

  it('keeps the root automatic context on Global while a child recalls its granted node', async () => {
    const keys = keypair()
    const row = { permissions: { allow: ['node:alpha'] } }
    const { storageDomain, attached } = managedStorage(new Map([['child', row]]))
    host = await startPlugin({
      trusted: [{ name: 'alpha', key: keys.publicKey }],
      services: { storageDomain },
      memory: {
        rootRecall: 'reflect',
        childRecall: 'reflect',
        mentalModels: true,
        options: {},
      },
    })
    await attached
    const root = host.createAgent('root')
    const child = host.createAgent('child', {
      session: sessionFixture(
        buildSessionHeader(SessionId('child'), {
          origin: 'subagent',
          parentSession: SessionId(root.id),
        }),
      ),
    })
    const node = connectFakeNode({
      url: host.url,
      keys,
      name: 'alpha',
      nodeId: 'memory-node',
    })
    try {
      await node.welcome
      expect(
        (await call(root, 'retain', { targets: ['node:alpha'], text: 'orchard node fact' }))
          .isError,
      ).toBe(false)
      expect(
        (await call(root, 'retain', { targets: ['global'], text: 'orchard global fact' })).isError,
      ).toBe(false)
      const rootContext = await step(root, 'orchard')
      expect(rootContext).toContain('orchard global fact')
      expect(rootContext).not.toContain('orchard node fact')
      const childContext = await step(child, 'orchard')
      expect(childContext).toContain('orchard node fact')
      expect(childContext).not.toContain('orchard global fact')
    } finally {
      node.close()
    }
  })

  it('does not advertise or read memory when the host explicitly disables it', async () => {
    host = await startPlugin({ trusted: [], memory: { enabled: false } })
    const agent = host.createAgent('off')
    expect(host.tool(agent.id, 'recall')).toBeUndefined()
    expect(host.tool(agent.id, 'retain')).toBeUndefined()
    expect(host.tool(agent.id, 'read')).toBeDefined()
    expect(await step(agent, 'orchard')).toBe('')
  })
})
