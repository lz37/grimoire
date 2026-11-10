/**
 * The dsh side of every arcanist port.
 *
 * Each function here answers one question the core is not allowed to know:
 * which service holds global files, where result snapshots live, how an image
 * is saved, how a node is projected, and which transport carries a request.
 * Nothing here owns a tool, a prompt, an Agent, or a workspace mirror.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  imagePort,
  type AdviceProvider,
  type GlobalStorePort,
  type NodeInfo,
  type NodeRegistryPort,
  type PushPort,
  type ResultStorePort,
  type RpcPort,
  type RuntimePorts,
} from 'arcanist'
import { METHOD_FS_EDIT, METHOD_FS_WRITE, SigilError, type NodeMeta, type SigilHub } from 'sigil'
import { dshImageStore } from '#dsh-grimoire/host/attachments'
import type { ResultStore } from 'arcanist'
import {
  GLOBAL_REMOVE_MAX_KEYS,
  globalRemovalTarget,
  globalStorageUnavailable,
  storageGlobalStore,
} from '#dsh-grimoire/storage/global'

/** Options a dsh deployment adds to the core ports. */
export interface HostPortOptions {
  /** Ask the node to format `write`/`edit` inside the mutation. */
  readonly formatOnWrite: boolean
  /** Advice for the facts a successful `workspace open`, `write` or `edit` offers. */
  readonly advice?: AdviceProvider
  /** `workspace open` context push. */
  readonly push?: PushPort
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
    nodeId(name) {
      return hub.registry.findByName(name)?.node_id
    },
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
    async write(file, body) {
      const written = await store().write(file, body)
      return { updatedAt: Number(written.version) }
    },
    async delete(file) {
      const global = store()
      const target = globalRemovalTarget(file)
      if (target === undefined) {
        throw new SigilError('path_invalid', `global file ${file} is not a removable path`, {
          data: { reason: 'not_found' },
        })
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

/** Per-Agent snapshots, windowed the same way every other text read is. */
function resultPort(results: ResultStore): ResultStorePort {
  return {
    async list(agentId) {
      return results.list(agentId).map((stored) => ({
        id: stored.id,
        kind: 'text',
        bytes: stored.bytes,
      }))
    },
    async read(agentId, id, offset, limit) {
      const stored = results.read(agentId, id)
      if (stored === undefined) {
        throw new SigilError('path_invalid', `result ${id} is not readable by this agent`, {
          data: { reason: 'not_found' },
        })
      }
      const lines = stored.text.split('\n')
      const start = Math.max(0, offset - 1)
      return {
        id,
        offset: start + 1,
        totalLines: lines.length,
        lines: lines
          .slice(start, start + limit)
          .map((text, index) => ({ number: start + index + 1, text })),
      }
    },
  }
}

/** Build the one runtime-port set the host hands to arcanist. */
export function buildPorts(
  ctx: Context,
  hub: SigilHub,
  results: ResultStore,
  options: HostPortOptions,
): RuntimePorts {
  const rpc: RpcPort = {
    async request(node, method, params, requestOptions) {
      return hub.request(node, method, wireParams(method, params, options.formatOnWrite), {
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
    rpc,
    registry: registryPort(hub),
    global: globalPort(ctx),
    results: resultPort(results),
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
    metrics: {
      observe: (tool, milliseconds, agentId) =>
        ctx.logger('grimoire.metrics').debug(`${tool} ${milliseconds}ms ${agentId}`),
    },
    ...(options.advice === undefined ? {} : { advice: options.advice }),
    ...(options.push === undefined ? {} : { push: options.push }),
  }
}
