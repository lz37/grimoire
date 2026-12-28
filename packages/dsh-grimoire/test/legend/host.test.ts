import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { connectFakeNode, keypair, waitFor } from 'sigil/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { getGrimoireHost } from '#dsh-grimoire/contract'

import { managedStorage } from '../support/agent-storage.js'
import { asHostAgent, executeTool, startPlugin, toolExecution } from '../support/plugin.js'
import { sessionFixture } from '../support/session.js'

import type { UserMessage } from '@deepseek-ai/dsh-llm'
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
  const decision = await host.events.waterfall(
    'agent/pre-step',
    {
      agent: asHostAgent(agent),
      messages,
      turn: 1,
      step: messages.length ? 1 : 2,
      signal: new AbortController().signal,
      modelSelection: { provider: 'offline', model: 'scripted' },
    },
    async () => {
      if (beforeEnter) await beforeEnter()
      return { kind: 'enter' as const, messages: redact ? [] : messages }
    },
  )
  if (decision.kind !== 'enter') throw new Error('unexpected rejection')
  return decision.messages
    .filter((message) => message.source.kind === 'grimoire-memory')
    .flatMap((message) => message.content.map((block) => (block.type === 'text' ? block.text : '')))
    .join('')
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
    const saved = await call(root, 'retain', { target: 'global', text: 'orchard verified' })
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
        { target: 'global', text: 'orchard forged' },
        root.id,
      )
      expect(failure).toMatchObject({ isError: true, value: { code: 'target_denied' } })
      // oxlint-disable-next-line no-await-in-loop -- pre-step delivery is serial per agent
      expect(await step(agent, 'orchard')).toBe('')
    }
    expect(
      (await call(root, 'recall', { target: 'global' })).value.items?.map((item) => item.text),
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
      await call(root, 'retain', { target: 'node:alpha', text: 'orchard approved workflow' })
      await call(root, 'retain', { target: 'node:alpha', text: 'river unrelated workflow' })
      await call(root, 'retain', { target: 'global', text: 'orchard outside the child grant' })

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

      child.emit('compaction/end')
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
    const saved = await call(agent, 'retain', { target: 'global', text: 'orchard old rule' })
    expect(saved.value.id).toBeTruthy()
    expect(
      (await call(other, 'recall', { target: 'global', receipt: saved.value.id })).value,
    ).toMatchObject({ status: 'saved', id: saved.value.id, revision: saved.value.revision })
    expect((await call(other, 'recall', {})).value.code).toBe('target_invalid')
    await call(other, 'set_default_target', { target: 'global' })
    await expect(call(other, 'retain', { text: 'must never be saved' })).rejects.toThrow(
      'missing required property "target"',
    )
    expect((await call(other, 'recall', {})).value.items?.map((item) => item.text)).toEqual([
      'orchard old rule',
    ])
    expect(await step(other, 'hello!')).toBe('')
    expect(await step(other, 'orchard', true)).toBe('')
    expect(await step(other, 'orchard')).toContain('orchard old rule')
    expect(await step(other, 'orchard')).toBe('')
    const updated = await call(agent, 'memory_edit', {
      target: 'global',
      id: saved.value.id,
      revision: saved.value.revision,
      text: 'orchard new rule',
    })
    expect(updated.isError).toBe(false)
    other.emit('compaction/end')
    const refreshed = await step(other)
    expect(refreshed).toContain('orchard new rule')
    expect(refreshed).not.toContain('old rule')
    expect(other.wakes).toEqual([])
    expect(
      (
        await call(agent, 'forget', {
          target: 'global',
          id: saved.value.id,
          revision: updated.value.revision,
        })
      ).isError,
    ).toBe(false)
    other.emit('compaction/end')
    expect(await step(other)).toBe('')
  })

  it('skips private tasks and invalidates an old mode claim even if the same id returns', async () => {
    host = await startPlugin({ trusted: [] })
    const writer = host.createAgent('writer')
    await call(writer, 'retain', { target: 'global', text: 'orchard password policy' })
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

  it('shares only approved projects and fences reopens, directory changes and altered remotes', async () => {
    const keys = [keypair(), keypair()]
    const remote = 'forge.example/Team/Repo'
    const names = ['alpha', 'beta']
    const projects = names.map((node) => ({ node, path: '/work', project: 'atlas', remote }))
    host = await startPlugin({
      trusted: names.map((name, index) => ({ name, key: keys[index].publicKey })),
      memory: { projects },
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
        (await call(agent, 'retain', { target: 'ws:alpha', text: 'Atlas release manual' })).isError,
      ).toBe(false)
      const read = () => call(agent, 'recall', { target: 'ws:beta' })
      const shared = await read()
      expect(shared.value.items).toMatchObject([
        { text: 'Atlas release manual', differentEnvironment: true },
      ])
      expect(JSON.stringify(shared)).not.toContain('alpha')
      await refresh()
      expect((await read()).value.items?.[0].text).toBe('Atlas release manual')
      for (const changed of [
        { directory: 'beta', remote: 'forge.example/Fork/Repo' },
        { directory: 'beta', ambiguous: true },
        { directory: 'replacement', remote },
      ]) {
        identities[1] = changed
        // oxlint-disable-next-line no-await-in-loop -- each read observes the identity changed before it
        expect(await read()).toMatchObject({ isError: true, value: { code: 'target_denied' } })
      }
      expect((await call(agent, 'recall', { target: 'ws:alpha' })).value.items?.[0].text).toBe(
        'Atlas release manual',
      )
      expect((await call(agent, 'recall', { target: 'node:alpha' })).value.items).toEqual([])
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
      const result = await call(agent, 'retain', { target: 'global', text: 'sample' })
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
      expect(await call(root, 'retain', { target: 'global', text: 'sample' })).toMatchObject({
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
    const retained = await call(agent, 'retain', { target: 'global', text: 'orchard memo' })
    expect(retained.isError).toBe(false)
    expect(await step(agent, 'orchard')).toBe('')
    agent.emit('compaction/end')
    expect(await step(agent)).toBe('')
    expect((await call(agent, 'recall', { target: 'global' })).value.items).toMatchObject([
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
        (await call(root, 'retain', { target: 'node:alpha', text: 'orchard node fact' })).isError,
      ).toBe(false)
      expect(
        (await call(root, 'retain', { target: 'global', text: 'orchard global fact' })).isError,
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
