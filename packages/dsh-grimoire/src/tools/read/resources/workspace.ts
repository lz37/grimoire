/**
 * `res://ws`: one node's live workspace registry, read as JSON.
 *
 * Two addresses exist, and both come from the same `workspace.list` request:
 * `res://ws/<node>` is the collection and `res://ws/<node>/<workspace>/meta` is
 * one descriptor filtered out of it. The node has no per-name list method, and
 * inventing one here would put a second, divergent workspace view in the
 * protocol.
 *
 * Nothing is cached on this side: every read asks the node again, so a node
 * that restarted answers with the workspaces it has now — an empty collection,
 * not a remembered one — and a workspace another session closed is reported
 * gone by the node itself. An empty collection is a successful answer with no
 * rows, because a node with nothing open is a normal node.
 */
import {
  METHOD_WORKSPACE_LIST,
  RES_WS_ROOT,
  SigilError,
  isSigilError,
  parseWorkspaceListPath,
  type WorkspaceInfo,
} from 'sigil'
import { authorizeCall } from '#src/authorize'
import { fail } from '#src/errors'
import { jsonWorkspace, workspaceList } from '#src/resources/workspace-format'
import type { RemoteNode } from '#src/tools/remote'
import { canonicalJsonText, narrowText, windowText } from '#src/tools/read/window'
import type {
  ReadContext,
  ReadResource,
  ReadTarget,
  TextReadValue,
  WorkspaceCollectionReadPlan,
  WorkspaceMetaReadPlan,
  WorkspaceReadPlan,
} from '#src/tools/read/types'

/** Relative deadline for one `workspace.list`; the same budget the `res` tool uses. */
const WORKSPACE_LIST_DEADLINE_MS = 10_000

/** What both shapes' bytes are; the address kind never changes it. */
const CONTENT_TYPE: TextReadValue['content_type'] = 'application/json'

/**
 * Parse one address under `res://ws`.
 *
 * Only the two shapes the protocol names survive: a bare node collection and an
 * exact workspace's descriptor. A workspace address without `/meta` names a
 * lifecycle resource, not a readable one, and is rejected here rather than
 * guessed at.
 *
 * @param target - the call after the shared selector split.
 * @returns the plan, or undefined when the address is not one of the two.
 */
function parseWorkspaceRead(target: ReadTarget): WorkspaceReadPlan | undefined {
  const selection = parseWorkspaceListPath(target.base)
  if (selection === undefined) return undefined
  const base = {
    uri: target.base,
    ...(target.selector === undefined ? {} : { selector: target.selector }),
    offset: target.offset,
    limit: target.limit,
  }
  if (selection.kind === 'collection') {
    return { ...base, kind: 'workspace-collection', node: selection.node }
  }
  return { ...base, kind: 'workspace-meta', node: selection.node, workspace: selection.name }
}

/**
 * Send exactly one `workspace.list` and hand back the unvalidated answer.
 *
 * @param remote - the resolved node and its live link.
 * @param context - the running call: its signal and, when known, its agent label.
 * @returns the node's answer.
 * @throws SigilError the node's own code, prefixed with the node name.
 */
async function requestWorkspaceList(remote: RemoteNode, context: ReadContext): Promise<unknown> {
  try {
    return await remote.link.request(
      METHOD_WORKSPACE_LIST,
      {},
      {
        deadlineMs: WORKSPACE_LIST_DEADLINE_MS,
        signal: context.exec.signal,
        ...(context.exec.agent === undefined ? {} : { agent: String(context.exec.agent.id) }),
      },
    )
  } catch (error) {
    if (isSigilError(error)) {
      throw new SigilError(error.code, `${remote.name}: ${error.message}`, {
        cause: error,
        data: error.data,
      })
    }
    throw error
  }
}

/**
 * Load one node's workspaces, validated.
 * @param node - registry name taken from the address.
 * @param context - the running call.
 * @returns every workspace the node holds at this moment.
 */
async function readWorkspaceList(
  node: string,
  context: ReadContext,
): Promise<readonly WorkspaceInfo[]> {
  // A workspace list names a node and no path, so membership is the whole local
  // decision: nothing travels with the frame except the agent label.
  const remote = authorizeCall(context.deps, context.exec, node, { paths: false }).node
  return workspaceList(await requestWorkspaceList(remote, context), node)
}

/**
 * The one workspace a meta address names.
 * @throws HarnessError `ws_unknown` when the node answered without it.
 */
function workspaceAt(
  plan: WorkspaceMetaReadPlan,
  workspaces: readonly WorkspaceInfo[],
): WorkspaceInfo {
  const info = workspaces.find((workspace) => workspace.name === plan.workspace)
  if (info === undefined) fail('ws_unknown', `node ${plan.node} has no workspace ${plan.workspace}`)
  return info
}

/** Every workspace the node holds, as the collection document. */
async function readCollection(
  plan: WorkspaceCollectionReadPlan,
  context: ReadContext,
): Promise<TextReadValue> {
  const workspaces = await readWorkspaceList(plan.node, context)
  const value = { workspaces: workspaces.map((info) => jsonWorkspace(plan.node, info)) }
  return windowText(plan, canonicalJsonText(value), CONTENT_TYPE)
}

/** One workspace descriptor, filtered out of the same live list. */
async function readMeta(plan: WorkspaceMetaReadPlan, context: ReadContext): Promise<TextReadValue> {
  const workspaces = await readWorkspaceList(plan.node, context)
  return windowText(
    plan,
    canonicalJsonText(jsonWorkspace(plan.node, workspaceAt(plan, workspaces))),
    CONTENT_TYPE,
  )
}

/** The reader for each plan kind, so dispatch is one lookup. */
const WORKSPACE_READERS: {
  readonly [Kind in WorkspaceReadPlan['kind']]: (
    plan: Extract<WorkspaceReadPlan, { readonly kind: Kind }>,
    context: ReadContext,
  ) => Promise<TextReadValue>
} = {
  'workspace-collection': readCollection,
  'workspace-meta': readMeta,
}

/**
 * Read one planned workspace resource.
 *
 * @param plan - the plan whose kind selects the reader.
 * @param context - the resolved call.
 * @returns the window that kind produces.
 */
async function readWorkspace(
  plan: WorkspaceReadPlan,
  context: ReadContext,
): Promise<TextReadValue> {
  // The entry's signature is the plan's own kind; the union of readers is not
  // callable without this narrowing assertion, because TypeScript cannot relate
  // a computed key to its union member.
  const reader = WORKSPACE_READERS[plan.kind] as (
    plan: WorkspaceReadPlan,
    context: ReadContext,
  ) => Promise<TextReadValue>
  return reader(plan, context)
}

export const workspaceReadResource: ReadResource<WorkspaceReadPlan> = {
  root: RES_WS_ROOT,

  parse: parseWorkspaceRead,

  read: readWorkspace,

  narrow(raw) {
    return narrowText(raw, CONTENT_TYPE)
  },

  // A local selector chose the window, so a short range is the selector's
  // bound and not the 256 KiB byte cap.
  selected: (plan) => plan.selector !== undefined,
}
