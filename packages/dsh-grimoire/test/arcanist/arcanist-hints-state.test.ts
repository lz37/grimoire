/**
 * The hint notifier's delivery rules, driven by a scripted link.
 *
 * These are the cases a socket-level test cannot time reliably: a probe still in
 * flight when the workspace is closed and re-opened, an agent disposed while its
 * probe waits, a node identity replaced under the same alias, and an append that
 * failed. Delivery is scoped to `agent × node × workspace × group` and
 * survives close/re-open until the agent or node is forgotten or that agent's
 * compaction ends; a failed, empty or stale probe consumes nothing.
 */
import { describe, expect, it } from 'vitest'
import type { Logger } from '@deepseek-ai/cordis'
import {
  type LinkRequestOptions,
  SigilError,
  METHOD_SEARCH_GLOB,
  METHOD_WORKSPACE_STATUS,
} from 'sigil'
import type { RemoteLink } from '#src/tools/remote'
import { LspConfigHints } from '#src/arcanist/lsp-hints'
import type { MutationSucceededEvent, WorkspaceOpenedEvent } from '#src/tools/hooks'

const ROOT = '/home/zero/proj'

const log = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as unknown as Logger

const STATUS = { name: 'proj', path: ROOT, status: 'stopped', lsp: [], mcp: [] }

/** One held `search.glob`, released by the test. */
interface HeldGlob {
  readonly resolve: (value: unknown) => void
}

/** One request the scripted link saw, with the roots it was confined to. */
interface ScriptedCall {
  readonly method: string
  readonly grantRoots: readonly string[] | undefined
}

/** A link that holds every marker glob and rejects every stat as a missing path. */
class ScriptedLink implements RemoteLink {
  readonly globs: HeldGlob[] = []
  readonly calls: ScriptedCall[] = []

  request<Result = unknown>(
    method: string,
    _params: unknown,
    options: LinkRequestOptions,
  ): Promise<Result> {
    this.calls.push({ method, grantRoots: options.grantRoots })
    if (method === METHOD_SEARCH_GLOB) {
      const held = Promise.withResolvers<unknown>()
      this.globs.push({ resolve: held.resolve })
      return held.promise as Promise<Result>
    }
    if (method === METHOD_WORKSPACE_STATUS) return Promise.resolve(STATUS as Result)
    return Promise.reject(
      new SigilError('path_invalid', 'no such file', { data: { reason: 'not_found' } }),
    )
  }
}

/** One `search.glob` answer naming root-level entries. */
function glob(entries: readonly string[], root = ROOT): unknown {
  return {
    path: root,
    matches: entries.map((entry) => ({ path: `${root}/${entry}`, kind: 'file' })),
    truncated: false,
  }
}

/** Let every pending promise chain settle; the scripted link never uses timers. */
async function flush(turns = 50): Promise<void> {
  if (turns === 0) return
  await Promise.resolve()
  return flush(turns - 1)
}

/** One notifier whose append door records successful deliveries only. */
function notifier(results: readonly boolean[] = []): {
  readonly hints: LspConfigHints
  readonly appended: Array<{ readonly agent: string; readonly text: string }>
  readonly attempts: () => number
} {
  const appended: Array<{ agent: string; text: string }> = []
  let call = 0
  const hints = new LspConfigHints({
    enabled: true,
    append: (agent, text) => {
      const allowed = results[call] ?? true
      call += 1
      if (allowed) appended.push({ agent, text })
      return allowed
    },
    log,
  })
  return { hints, appended, attempts: () => call }
}

function openedEvent(
  link: RemoteLink,
  agentId: string,
  options: {
    readonly nodeId?: string
    readonly workspace?: string
    readonly root?: string
    readonly grantRoots?: readonly string[]
  } = {},
): WorkspaceOpenedEvent {
  return {
    agentId,
    node: 'alpha',
    nodeId: options.nodeId ?? 'n1',
    link,
    workspace: options.workspace ?? 'proj',
    root: options.root ?? ROOT,
    grantRoots: options.grantRoots ?? [ROOT],
  }
}

function mutationEvent(
  link: RemoteLink,
  agentId: string,
  fileName: string,
  workspace = 'proj',
  grantRoots: readonly string[] = [ROOT],
): MutationSucceededEvent {
  // Only the last segment of the node's result path picks the file type, so the
  // helper names the file directly and gives the path that segment came from.
  return {
    agentId,
    node: 'alpha',
    nodeId: 'n1',
    link,
    workspace,
    resultPath: `${ROOT}/${fileName}`,
    grantRoots,
  }
}

describe('LSP hint delivery', () => {
  it('never repeats a delivered group after close and re-open', async () => {
    const link = new ScriptedLink()
    const { hints, appended } = notifier()
    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(1)

    hints.workspaceClosed('n1', 'proj')
    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    expect(link.globs).toHaveLength(2)
    link.globs[1]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(1)
  })

  it('delivers a group again after its agent context is compacted', async () => {
    const link = new ScriptedLink()
    const { hints, appended } = notifier()
    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(1)

    hints.compacted('agent-1')
    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    expect(link.globs).toHaveLength(2)
    link.globs[1]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(2)
  })

  it('keeps an in-flight probe alive when compaction clears delivered history', async () => {
    const link = new ScriptedLink()
    const { hints, appended } = notifier()
    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(1)

    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    expect(link.globs).toHaveLength(2)
    hints.compacted('agent-1')
    link.globs[1]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(2)
  })

  it('clears delivered history only for the compacted agent', async () => {
    const link = new ScriptedLink()
    const { hints, appended } = notifier()
    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(1)
    hints.workspaceOpened(openedEvent(link, 'agent-2'))
    await flush()
    link.globs[1]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(2)

    hints.compacted('agent-1')
    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    expect(link.globs).toHaveLength(3)
    link.globs[2]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(3)
    expect(appended[2]?.agent).toBe('agent-1')

    hints.workspaceOpened(openedEvent(link, 'agent-2'))
    await flush()
    expect(link.globs).toHaveLength(4)
    link.globs[3]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(3)
  })

  it('retries a probe a close interrupted, exactly once', async () => {
    const link = new ScriptedLink()
    const { hints, appended } = notifier()
    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    expect(link.globs).toHaveLength(1)

    hints.workspaceClosed('n1', 'proj')
    // The stale probe answers after the close: it must not deliver or consume.
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(0)

    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    expect(link.globs).toHaveLength(2)
    link.globs[1]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(1)
  })

  it('shares the group key between open and mutation in either order', async () => {
    const link = new ScriptedLink()
    const { hints, appended } = notifier()
    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(1)

    // open -> mutation: the Rust group is already delivered.
    hints.mutationSucceeded(mutationEvent(link, 'agent-1', 'main.rs'))
    await flush()
    link.globs[1]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(1)

    // mutation -> open, in a fresh workspace: mutation delivers first, open is silent.
    const other = new ScriptedLink()
    const mutationFirst = notifier()
    mutationFirst.hints.mutationSucceeded(mutationEvent(other, 'agent-2', 'main.rs', 'other'))
    await flush()
    other.globs[0]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(mutationFirst.appended).toHaveLength(1)
    mutationFirst.hints.workspaceOpened(
      openedEvent(other, 'agent-2', { workspace: 'other', root: '/home/zero/other' }),
    )
    await flush()
    other.globs[1]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(mutationFirst.appended).toHaveLength(1)
  })

  it('delivers each group once per workspace and once per agent', async () => {
    const link = new ScriptedLink()
    const { hints, appended } = notifier()
    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    hints.workspaceOpened(
      openedEvent(link, 'agent-1', { workspace: 'other', root: '/home/zero/other' }),
    )
    await flush()
    expect(link.globs).toHaveLength(2)
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    link.globs[1]?.resolve(glob(['Cargo.toml'], '/home/zero/other'))
    await flush()
    expect(appended).toHaveLength(2)

    // A different agent on the same workspace and group delivers once more.
    hints.workspaceOpened(openedEvent(link, 'agent-2'))
    await flush()
    link.globs[2]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(3)
    expect(appended.map((entry) => entry.agent).toSorted()).toEqual([
      'agent-1',
      'agent-1',
      'agent-2',
    ])

    // Repeating the same scopes delivers nothing.
    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    hints.workspaceOpened(
      openedEvent(link, 'agent-1', { workspace: 'other', root: '/home/zero/other' }),
    )
    hints.workspaceOpened(openedEvent(link, 'agent-2'))
    await flush()
    for (const index of [3, 4, 5]) link.globs[index]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(3)
  })

  it('invalidates an unopened mutation on close without recreating its scope', async () => {
    const link = new ScriptedLink()
    const { hints, appended } = notifier()
    hints.mutationSucceeded(mutationEvent(link, 'agent-1', 'main.rs'))
    await flush()
    expect(link.globs).toHaveLength(1)

    hints.workspaceClosed('n1', 'proj')
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(0)

    hints.mutationSucceeded(mutationEvent(link, 'agent-1', 'main.rs'))
    await flush()
    expect(link.globs).toHaveLength(2)
    link.globs[1]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(1)
  })

  it('keeps a mutation-only scope alive until concurrent probes finish', async () => {
    const link = new ScriptedLink()
    const { hints, appended } = notifier()
    hints.mutationSucceeded(mutationEvent(link, 'agent-1', 'main.rs'))
    hints.mutationSucceeded(mutationEvent(link, 'agent-1', 'main.go'))
    await flush()
    expect(link.globs).toHaveLength(2)

    link.globs[0]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(1)
    link.globs[1]?.resolve(glob(['go.mod']))
    await flush()
    expect(appended).toHaveLength(2)
    expect(appended[0]?.text).toContain('rust-analyzer')
    expect(appended[1]?.text).toContain('gopls')
  })

  it('delivers an alternative group once in total', async () => {
    const link = new ScriptedLink()
    const { hints, appended } = notifier()
    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['tsconfig.json']))
    await flush()
    expect(appended).toHaveLength(1)
    expect(appended[0]?.text).toContain('typescript-language-server')
    expect(appended[0]?.text).toContain('typescript-native')

    hints.mutationSucceeded(mutationEvent(link, 'agent-1', 'main.tsx'))
    await flush()
    link.globs[1]?.resolve(glob(['tsconfig.json']))
    await flush()
    expect(appended).toHaveLength(1)
  })

  it('marks every group one append contained', async () => {
    const link = new ScriptedLink()
    const { hints, appended } = notifier()
    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml', 'go.mod']))
    await flush()
    expect(appended).toHaveLength(1)
    expect(appended[0]?.text).toContain('"rust-analyzer"')
    expect(appended[0]?.text).toContain('"gopls"')

    hints.mutationSucceeded(mutationEvent(link, 'agent-1', 'main.rs'))
    await flush()
    link.globs[1]?.resolve(glob(['Cargo.toml', 'go.mod']))
    await flush()
    hints.mutationSucceeded(mutationEvent(link, 'agent-1', 'main.go'))
    await flush()
    link.globs[2]?.resolve(glob(['Cargo.toml', 'go.mod']))
    await flush()
    expect(appended).toHaveLength(1)
  })

  it('consumes nothing when append fails, and delivers on the retry', async () => {
    const link = new ScriptedLink()
    const { hints, appended, attempts } = notifier([false, true])
    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(attempts()).toBe(1)
    expect(appended).toHaveLength(0)

    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    link.globs[1]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(attempts()).toBe(2)
    expect(appended).toHaveLength(1)

    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    link.globs[2]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(attempts()).toBe(2)
  })

  it('forgetAgent clears delivery history and invalidates its probes', async () => {
    const link = new ScriptedLink()
    const { hints, appended } = notifier()
    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(1)

    // A probe still in flight when the agent is forgotten must not deliver.
    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    hints.forgetAgent('agent-1')
    link.globs[1]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(1)

    // The same id starts with a clean history and may be prompted once.
    hints.workspaceOpened(openedEvent(link, 'agent-1'))
    await flush()
    link.globs[2]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(2)
  })

  it('forgetNode clears delivery history, including a node id with NUL', async () => {
    const link = new ScriptedLink()
    const { hints, appended } = notifier()
    const oldId = 'node\u0000old'
    hints.workspaceOpened(openedEvent(link, 'agent-1', { nodeId: oldId }))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(1)

    // In flight when the identity is forgotten: no delivery, no history.
    hints.workspaceOpened(openedEvent(link, 'agent-1', { nodeId: oldId }))
    await flush()
    hints.forgetNode(oldId)
    link.globs[1]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(1)

    // The same identity used again has no delivery history.
    hints.workspaceOpened(openedEvent(link, 'agent-1', { nodeId: oldId }))
    await flush()
    link.globs[2]?.resolve(glob(['Cargo.toml']))
    await flush()
    expect(appended).toHaveLength(2)
  })

  it('confines every path probe to the roots the trigger proved', async () => {
    const link = new ScriptedLink()
    const { hints } = notifier()
    const roots = ['/home/zero/proj']
    // A mutation has no root on the event, so the probe asks `workspace.status`
    // first; that lookup is name-addressed and the rest are path-targeted.
    hints.mutationSucceeded(mutationEvent(link, 'agent-1', 'main.rs', 'proj', roots))
    await flush()
    link.globs[0]?.resolve(glob(['Cargo.toml']))
    await flush()

    expect(link.calls.some((call) => call.method === METHOD_WORKSPACE_STATUS)).toBe(true)
    const pathCalls = link.calls.filter((call) => call.method !== METHOD_WORKSPACE_STATUS)
    expect(pathCalls.length).toBeGreaterThan(0)
    for (const call of pathCalls) expect(call.grantRoots).toEqual(roots)
    // The lookup is addressed by node, workspace and name, never by path.
    const statusCalls = link.calls.filter((call) => call.method === METHOD_WORKSPACE_STATUS)
    for (const call of statusCalls) expect(call.grantRoots).toBeUndefined()
  })

  it('abandons a trigger that carries no roots snapshot', async () => {
    const link = new ScriptedLink()
    const { hints, appended } = notifier()
    hints.workspaceOpened(openedEvent(link, 'agent-1', { grantRoots: [] }))
    hints.mutationSucceeded(mutationEvent(link, 'agent-1', 'main.rs', 'proj', []))
    await flush()

    // No probe, no append, and above all no request the node would read as
    // unrestricted.
    expect(link.calls).toHaveLength(0)
    expect(appended).toHaveLength(0)
  })
})
