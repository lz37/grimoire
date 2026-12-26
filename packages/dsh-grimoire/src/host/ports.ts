import { imagePort } from 'arcanist'
import { METHOD_FS_EDIT, METHOD_FS_WRITE, METHOD_WORKSPACE_OPEN, SigilError } from 'sigil'

import { dshImageStore } from '#dsh-grimoire/host/attachments'
import {
  GLOBAL_REMOVE_MAX_KEYS,
  GLOBAL_SKILL_FILE,
  globalRemovalTarget,
  globalStorageUnavailable,
  storageGlobalStore,
} from '#dsh-grimoire/storage/global'

import type { Context } from '@deepseek-ai/cordis'
import type {
  AdviceProvider,
  AgentAccessStore,
  GlobalStorePort,
  HostMcpPort,
  HostResultPort,
  ResultIndexStore,
  NodeInfo,
  NodeRegistryPort,
  PushPort,
  RpcPort,
  RuntimePorts,
  WaitSource,
} from 'arcanist'
import type { NodeMeta, SigilHub } from 'sigil'

import type { AgentWorkspaceReleaser } from '#dsh-grimoire/host/release'

/**
 * Options a dsh deployment adds to the core ports.
 */
export interface HostPortOptions {
  /** Agent target policies and their durable defaults. */
  readonly access: AgentAccessStore
  /** Ask the node to format `write`/`edit` inside the mutation. */
  readonly formatOnWrite: boolean
  /** Advice for the facts a successful `workspace open`, `write` or `edit` offers. */
  readonly advice?: AdviceProvider
  /** `workspace open` context push. */
  readonly push?: PushPort
  /**
   * The host's own stored execution results, when this host opened a provider.
   *
   * Absent means reads of host-owned results refuse rather than
   * reading a node or a global file.
   */
  readonly hostResults?: HostResultPort
  readonly resultIndex?: ResultIndexStore | null
  /**
   * The host plane's own MCP servers, when this deployment configured them.
   *
   * Absent means `mcp_ls` / `mcp_tool_call` on `global` answer `mcp_unavailable`
   * rather than addressing a node the caller never named.
   */
  readonly hostMcp?: HostMcpPort
  /**
   * The Agent-lease fan-out the `workspace.open` gate consults.
   *
   * A disposed Agent's id can be reused before its release reaches the node,
   * and the node keys a lease by that string alone. The gate holds the open
   * behind the pending release so the two cannot cross in either order.
   */
  readonly releases: AgentWorkspaceReleaser
  /**
   * Waiting for background jobs and subagents.
   *
   * The host owns the per-node `job.wait` fan-out and the subagent ledger, so
   * the core never learns a node method or a dsh type.
   */
  readonly wait: WaitSource
}

/** A record view of a JSON value, for the fields a projection reads. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** The params as the wire should carry them, adding format-on-write only. */
function wireParams(method: string, params: unknown, formatOnWrite: boolean): unknown {
  if (!formatOnWrite) return params
  if (method !== METHOD_FS_WRITE && method !== METHOD_FS_EDIT) return params
  const body = recordOf(params)
  return body === undefined ? params : { ...body, format: true }
}

/** Project one admitted node into the core's listing shape. */
function projectNode(hub: SigilHub, meta: NodeMeta): NodeInfo {
  return {
    name: meta.name,
    online: meta.status === 'online',
    // The operator's grouping, not a guess from os/arch.
    machine: meta.machine.length === 0 ? undefined : meta.machine,
    nodeId: meta.node_id,
    // The full notes, not the listing summary: a named read gets the prose.
    description: hub.registry.description(meta.name),
    agentsRoot: hub.registry.agentsRoot(meta.node_id),
    capabilities: [...meta.capabilities],
  }
}

/** The registry projection the core uses for online-node enumeration. */
function registryPort(hub: SigilHub): NodeRegistryPort {
  return {
    async list() {
      return hub.registry.list().map((meta) => projectNode(hub, meta))
    },
    async info(name) {
      const meta = hub.registry.findByName(name)
      return meta === undefined ? undefined : projectNode(hub, meta)
    },
    aliases: () => hub.registry.list().map(({ name }) => name),
    nodeId(name) {
      return hub.registry.findByName(name)?.node_id
    },
    onlineGeneration: (nodeId) => hub.registry.onlineGeneration(nodeId),
    resultRetention: (nodeId) => hub.registry.resultRetention(nodeId),
  }
}

/** The global layer, resolved per call so a late-mounted domain is reachable. */
function globalPort(ctx: Context): GlobalStorePort {
  const store = () => {
    const opened = storageGlobalStore(ctx)
    if (opened === undefined) throw globalStorageUnavailable('the global layer')
    return opened
  }
  return {
    async list() {
      const rows = await store().list('')
      return rows.map((row) => ({
        file: row.path,
        bytes: row.bytes,
        updatedAt: Number(row.version),
      }))
    },
    async read(file) {
      const found = await store().read(file)
      if (found === undefined) {
        throw new SigilError('path_invalid', `global file ${file} is not stored`, {
          data: { reason: 'not_found' },
        })
      }
      return { body: found.body, updatedAt: Number(found.version) }
    },
    async write(file, body, expected) {
      const written = await store().write(file, body, expected)
      return { updatedAt: Number(written.version) }
    },
    async delete(file, proofFor) {
      const global = store()
      const target = globalRemovalTarget(file)
      if (target === undefined) {
        throw new SigilError('path_invalid', `global file ${file} is not a removable path`, {
          data: { reason: 'not_found' },
        })
      }
      if (proofFor !== undefined) {
        // The manifest is the only file key the global skill namespace supports.
        const key = target.kind === 'file' ? target.key : `${target.prefix}${GLOBAL_SKILL_FILE}`
        await global.remove(key, proofFor(key))
        return
      }
      if (target.kind === 'file') {
        await global.remove(target.key)
        return
      }
      const keys = await global.list(target.prefix)
      if (keys.length > GLOBAL_REMOVE_MAX_KEYS) {
        throw new SigilError(
          'path_invalid',
          `skill ${target.name} has ${keys.length} files, above the ${GLOBAL_REMOVE_MAX_KEYS}-file removal budget`,
          { data: { reason: 'too_many_entries' } },
        )
      }
      for (const key of keys) await global.remove(key.path)
    },
  }
}

/**
 * Build the one runtime-port set the host hands to arcanist.
 *
 * The dsh side of every arcanist port. Each port answers one question the core
 * is not allowed to know: which service holds global files, where result
 * snapshots live, how an image is saved, how a node is projected, and which
 * transport carries a request. Nothing here owns a tool, a prompt, an Agent, or
 * a workspace mirror.
 */
export function buildPorts(ctx: Context, hub: SigilHub, options: HostPortOptions): RuntimePorts {
  const rpc: RpcPort = {
    async request(node, method, params, requestOptions) {
      // An open labelled with an Agent acquires that Agent's holder. It must not
      // overtake a release the same id still owes this node, or the release
      // would drop the lease the open is about to record.
      if (method === METHOD_WORKSPACE_OPEN && requestOptions?.agent !== undefined) {
        await options.releases.beforeOpen(requestOptions.agent, node, requestOptions.signal)
        requestOptions.beforeSend?.()
      }
      return hub.request(node, method, wireParams(method, params, options.formatOnWrite), {
        ...(requestOptions?.binding === undefined ? {} : { binding: requestOptions.binding }),
        ...(requestOptions?.deadlineMs === undefined
          ? {}
          : { deadlineMs: requestOptions.deadlineMs }),
        ...(requestOptions?.signal === undefined ? {} : { signal: requestOptions.signal }),
        ...(requestOptions?.agent === undefined ? {} : { agent: requestOptions.agent }),
        ...(requestOptions?.onEvent === undefined ? {} : { onEvent: requestOptions.onEvent }),
      })
    },
  }
  return {
    access: options.access,
    rpc,
    registry: registryPort(hub),
    global: globalPort(ctx),
    image: {
      read: (scope, path, readOptions) => {
        const store = dshImageStore(ctx)
        return imagePort({ rpc, ...(store === undefined ? {} : { store }) }).read(
          scope,
          path,
          readOptions,
        )
      },
    },
    clock: { now: Date.now },
    wait: options.wait,
    metrics: {
      observe: (tool, milliseconds, agentId) =>
        ctx.logger('grimoire.metrics').debug(`${tool} ${milliseconds}ms ${agentId}`),
    },
    ...(options.advice === undefined ? {} : { advice: options.advice }),
    ...(options.push === undefined ? {} : { push: options.push }),
    ...(options.hostResults === undefined ? {} : { hostResults: options.hostResults }),
    ...(options.resultIndex === undefined ? {} : { resultIndex: options.resultIndex }),
    ...(options.hostMcp === undefined ? {} : { hostMcp: options.hostMcp }),
  }
}
