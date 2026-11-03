/**
 * The remote side of dsh's filesystem service: which node one call reaches, and
 * the opaque identity the local policy layer keys observations by.
 *
 * dsh's `read`/`write`/`edit` tools are written against a filesystem provider
 * and a policy plane, not against a filesystem. This module supplies the two
 * pieces a remote backend owes that plane — a resolved node with its live link,
 * and an {@link FsTarget} — without installing a second `ctx.fs` service: the
 * host's provider keeps serving the local world, and every remote call is one
 * request on one node's socket.
 *
 * The target key is the boring v0 identity the contract asks for: the stable
 * `node_id` plus the requested target-native path, as one JSON tuple. It is
 * deliberately NOT canonical: this side never stats or realpaths a remote path
 * to learn whether two spellings are the same file, so two spellings of one file
 * are two independent observations. That is the conservative direction — an
 * unseen alias reaches the policy as unseen, which yields `createIfAbsent` for a
 * write (and the node then refuses an existing target) or `FS_NOT_OBSERVED` for
 * an edit, never an unguarded overwrite.
 *
 * `node_id` rather than the registry name is what makes the key stable: a
 * rename produces a new name for the same identity, and a reinstall produces a
 * new identity, so a stale observation can never authorize a write to a
 * different node's file. The display path is the `res://fs` address the model
 * itself writes, so policy diagnostics name something the model can re-read.
 */
import type { Context } from '@deepseek-ai/cordis'
import { FsTargetKey, type FsTarget } from '@deepseek-ai/dsh-fs'
import { fail } from '#src/errors'
import type { GrantTable } from '#src/grant'
import { formatFsPath } from '#src/tools/fs/path'
import type { LinkRequestOptions, NodeRegistry } from 'sigil'

/**
 * The link face one filesystem call needs: exactly one request/response.
 *
 * A real `SigilLink` satisfies this structurally, and naming the narrow face
 * keeps the tools independent of the socket's lifecycle.
 */
export interface RemoteLink {
  /**
   * Send one request and wait for its single terminal answer.
   * @param method - wire method name, e.g. `fs.write`.
   * @param params - the method's parameters, serialised as JSON.
   * @param options - deadline, cancellation, and audit labels.
   * @returns the node's result.
   * @throws SigilError with the code the node reported, or the local failure.
   */
  request<Result = unknown>(
    method: string,
    params: unknown,
    options: LinkRequestOptions,
  ): Promise<Result>
}

/**
 * What resolving one node needs: the registry and the live links.
 *
 * A tool that only routes a request — `lsp`, say — reads nothing else, so it
 * declares this narrower face instead of a whole filesystem context.
 */
export interface RemoteNodeDeps {
  /** Registry of admitted nodes, by name. */
  readonly registry: NodeRegistry
  /** Live link for a node id, when one is attached. */
  readonly linkFor: (nodeId: string) => RemoteLink | undefined
  /**
   * Deployment grants, by Agent preset or id, plus the `default` entry.
   *
   * A tool that addresses a node reads the calling Agent's grant from here and
   * refuses locally when the node is not granted. A filesystem tool treats an
   * absent table as "no Agent has a grant"; node-addressed tools call
   * `assertNodeGrant` before resolving a link.
   */
  readonly grants?: GrantTable
}

/** Everything a remote filesystem tool reads from its owner. */
export interface RemoteFsDeps extends RemoteNodeDeps {
  /**
   * Event owner for the `fs/observed` plane. Emitting here reaches the host's
   * `fs-observation-policy` listener, because a cordis emit is dispatched to the
   * emitting context and its ancestors.
   */
  readonly ctx: Context
}

/** One node a call resolved to, ready for a request. */
export interface RemoteNode {
  /** Registry name, used only in messages. */
  readonly name: string
  /** Stable identity, the first half of every target key. */
  readonly nodeId: string
  /** The live link carrying the request. */
  readonly link: RemoteLink
}

/**
 * Resolve a `res://fs` node name to its live link.
 *
 * The order is the one the model can act on: unknown name, then offline, then a
 * registry entry that outlived its socket. None of the three falls back to this
 * machine — a quiet local answer is the bug a remote tool must not have.
 *
 * @param deps - registry and live links.
 * @param name - the node name taken from the path.
 * @returns the resolved node.
 * @throws HarnessError `node_unknown` or `node_offline`.
 */
export function resolveRemoteNode(deps: RemoteNodeDeps, name: string): RemoteNode {
  const meta = deps.registry.findByName(name)
  if (meta === undefined) fail('node_unknown', `no node is registered as ${name}`)
  if (meta.status !== 'online') fail('node_offline', `node ${name} is offline`)
  const link = deps.linkFor(meta.node_id)
  if (link === undefined) fail('node_offline', `node ${name} has no live link`)
  return { name, nodeId: meta.node_id, link }
}

/**
 * Build the target identity the policy plane exchanges for one file.
 *
 * Same node, same requested path ⇒ same key, which is what makes a read satisfy
 * a later write. Nothing here inspects the filesystem: the key names the request,
 * and the node remains the only authority on what the path means.
 *
 * A workspace-relative call keys on the form as well: `["ws", workspace, path]`
 * rather than a bare path. Two different workspaces can each hold `doc.md`, and
 * a workspace's `doc.md` is not the same file as `/home/me/doc.md`, so sharing
 * one key across forms would let a read of one authorize a write to another.
 * The relative path is used exactly as requested — `doc.md` and `./doc.md` stay
 * two observations, because this side never canonicalizes a path it has not
 * resolved. That is the conservative direction: an unseen alias reaches the
 * policy as unseen.
 *
 * @param node - the resolved node.
 * @param target - the parsed path, in the form the model wrote it.
 * @returns the opaque target plus the model-facing `res://fs` address.
 */
export function remoteTarget(
  node: RemoteNode,
  target: { readonly path: string; readonly workspace?: string },
): FsTarget {
  return {
    targetKey: FsTargetKey(
      target.workspace === undefined
        ? JSON.stringify([node.nodeId, target.path])
        : JSON.stringify([node.nodeId, 'ws', target.workspace, target.path]),
    ),
    displayPath: formatFsPath({ node: node.name, ...target }),
  }
}
