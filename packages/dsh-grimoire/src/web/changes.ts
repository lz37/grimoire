import { randomUUID } from 'node:crypto'

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { formatTarget } from 'arcanist'

import { refreshWorkspaceRegistrations } from '#dsh-grimoire/web/workspaces'

import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { WorkspaceSummary } from 'arcanist'

import type { WorkspaceChange, WorkspaceReadScope } from '#dsh-grimoire/web/session'

/** A watch is only an invalidation hint. Always answer with a new authoritative snapshot. */
export class Revisions {
  #revision = randomUUID()
  readonly #waiting = new Set<() => void>()

  get current(): string {
    return this.#revision
  }

  readonly changed = (): void => {
    this.#revision = randomUUID()
    for (const finish of this.#waiting) finish()
  }

  async wait(previous: string, signal: AbortSignal): Promise<void> {
    if (previous !== this.#revision) return
    signal.throwIfAborted()
    const { promise, resolve } = Promise.withResolvers<void>()
    const finish = () => resolve()
    const timer = setTimeout(finish, 20_000)
    signal.addEventListener('abort', finish, { once: true })
    this.#waiting.add(finish)
    await promise
    this.#waiting.delete(finish)
    clearTimeout(timer)
    signal.removeEventListener('abort', finish)
    signal.throwIfAborted()
  }
}

interface StagedNotices {
  readonly id: UserMessage['id']
  readonly changes: ReadonlyMap<string, WorkspaceChange>
}

interface RefreshedNode {
  readonly generation: number
  rows?: readonly WorkspaceSummary[]
}

/** Pending metadata never touches Agent.inbox and cannot create a turn. */
export class WorkspaceNotices {
  readonly #pending = new Map<string, WorkspaceChange>()
  #staged?: StagedNotices

  add(change: WorkspaceChange): void {
    const key = change.kind === 'default' ? 'default' : change.target
    const previous = this.#pending.get(key)
    // A second open of the same registration deduplicates its context push.
    if (
      change.kind === 'opened' &&
      change.details === undefined &&
      previous?.kind === 'opened' &&
      previous.nodeId === change.nodeId &&
      previous.registration === change.registration
    )
      return
    this.#pending.set(key, change)
  }

  async stage(scope: WorkspaceReadScope): Promise<UserMessage | undefined> {
    const {
      agentId,
      core,
      hub: { registry },
      signal,
    } = scope
    if (this.#pending.size === 0 || signal.aborted) return undefined
    scope.current()

    const refreshed = new Map<string, RefreshedNode>()
    const reads: Promise<void>[] = []
    for (const { node, nodeId, generation: origin } of this.#pending.values()) {
      const generation = registry.onlineGeneration(nodeId)
      if (
        generation === undefined ||
        generation === origin ||
        refreshed.has(nodeId) ||
        registry.findByName(node)?.node_id !== nodeId
      )
        continue
      const found: RefreshedNode = { generation }
      refreshed.set(nodeId, found)
      reads.push(
        refreshWorkspaceRegistrations(scope, node, nodeId, generation).then((rows) => {
          found.rows = rows
        }),
      )
    }
    if (reads.length) await Promise.all(reads)
    if (signal.aborted) return undefined
    scope.current()

    const rows = []
    const changes = new Map<string, WorkspaceChange>()
    for (const [key, change] of this.#pending) {
      const { target, kind, node, nodeId, generation, registration, details } = change
      if (kind === 'default') {
        const current = core.access.get(agentId)?.defaultTarget
        if (!current || formatTarget(current) !== target) {
          this.#pending.delete(key)
          continue
        }
      }
      const workspace = target.slice('ws:'.length)
      const location = core.locateWorkspace(workspace)
      const admission =
        registry.findByName(node)?.node_id === nodeId
          ? registry.onlineGeneration(nodeId)
          : undefined
      const reading = refreshed.get(nodeId)
      const currentRows = reading && reading.generation === admission ? reading.rows : undefined
      if (
        kind === 'closed' &&
        location.kind === 'unknown' &&
        (admission === generation || currentRows?.every(({ name }) => name !== workspace))
      ) {
        rows.push({ kind, target })
      } else if (
        kind !== 'closed' &&
        location.kind === 'unique' &&
        location.node === node &&
        location.nodeId === nodeId &&
        location.registration === registration &&
        (admission === generation ||
          currentRows?.some(
            (row) =>
              row.name === workspace &&
              row.path === location.path &&
              row.registration === registration &&
              row.lifecycle === 'open',
          ))
      ) {
        rows.push({ kind, target, node, root: location.path, details })
      } else {
        rows.push({ target, status: 'changed; check current workspace status' })
      }
      changes.set(key, change)
    }
    if (!rows.length) return undefined
    const message = createUserMessage({
      source: { kind: 'grimoire-notice', form: 'notice' },
      content: [
        {
          type: 'text',
          text: `User workspace changes (environment, not a task): ${JSON.stringify(rows)}`,
        },
      ],
    })
    // RC1 serializes a live Agent's step admissions. A prior proposal that
    // did not emit its committed user message must not consume the queue.
    this.#staged = { id: message.id, changes }
    return message
  }

  acknowledge(id: UserMessage['id']): void {
    const staged = this.#staged
    if (staged?.id !== id) return
    this.#staged = undefined
    for (const [key, change] of staged.changes) {
      if (this.#pending.get(key) === change) this.#pending.delete(key)
    }
  }
}
