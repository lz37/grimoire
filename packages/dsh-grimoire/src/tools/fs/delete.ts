/**
 * The model-facing `delete`, redirected to a node.
 *
 * Grimoire's `delete` is its own tool, not a redirected dsh built-in: dsh has no
 * removal tool, so there is no inherited name to mask and no local provider whose
 * taxonomy a failure would have to be retagged into. What it does share with
 * `write` and `edit` is the way a remote mutation is addressed and authorized —
 * one `res://fs` path, that Agent's grant roots, one request on one node's
 * socket, and a bounded deadline — so this module mirrors `write.ts` rather than
 * inventing a second shape.
 *
 * Nothing here decides what a removal means. The node enumerates the target
 * before touching it, refuses a protected entry, a missing one, a non-empty
 * directory that was not asked for recursively, and a tree over its own bound,
 * and reports per-entry failures next to the entries it did remove. This side
 * only validates that the answer is a delete result and passes the facts on.
 *
 * There is no `version` and no precondition here: a removal is not guarded by an
 * observation, because a deleted path has nothing left to compare against.
 */
import { FsError } from '@deepseek-ai/dsh-fs'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  deletePreview,
  isProtectedRefusal,
  requestProtectedChange,
  type ApprovalDeps,
} from '#src/approval/request'
import { fail } from '#src/errors'
import { processCapabilitiesFor, grantRootsFor } from '#src/grant'
import { isSigilError, METHOD_FS_DELETE, type FsDeleteParams } from 'sigil'
import { wireReason } from '#src/tools/fs/errors'
import { parseFsPath } from '#src/tools/fs/path'
import { remoteTarget, resolveRemoteNode } from '#src/tools/remote'
import type { RemoteMutationDeps } from '#src/tools/lsp/scheduler'

/** Model-visible tool name; this surface's own removal tool. */
export const DELETE_TOOL_NAME = 'delete'

/**
 * Relative deadline for one `fs.delete`, matching the mutation budget.
 *
 * It is a deadline for the answer, not a cancellation of the work: a tree that
 * is already being unlinked keeps its node-side order, and the caller may simply
 * observe the result afterwards.
 */
export const DELETE_DEADLINE_MS = 30_000

/** `data.reason` of a `path_invalid` failure that means "no entry at that path". */
const REASON_NOT_FOUND = 'not_found'

/** One `delete` call, already validated by the parameter schema. */
interface DeleteArguments {
  readonly file_path: string
  readonly recursive?: boolean
  /**
   * Why this removal is needed.
   *
   * Only read when the node refuses the target as protected configuration, where
   * a human needs the model's justification before deciding. It is never part of
   * the wire request.
   */
  readonly reason?: string
}

/** One entry the node removed. */
interface DeletedEntry {
  readonly path: string
  readonly kind: 'file' | 'dir' | 'link'
  readonly bytes?: number
}

/** One entry the node did not remove, and why. */
interface DeleteFailure {
  readonly path: string
  readonly reason: string
}

/** The outcome one call reports, after narrowing the wire's answer. */
interface WireDeleteOutcome {
  /** Canonical path of the requested entry. */
  path: string
  deleted: DeletedEntry[]
  count: number
  failed: DeleteFailure[]
  /** Workspace the node associated with the path, when any. */
  workspace?: string
}

/**
 * The result value this tool declares.
 *
 * `deleted` carries the node's canonical paths, never the `res://fs` address the
 * call was made with: the entry that is gone is a fact about the target, and the
 * address the model wrote is what the card names.
 */
interface DeleteValue {
  readonly path: string
  readonly count: number
  readonly deleted: DeletedEntry[]
  readonly failed: DeleteFailure[]
}

/**
 * Narrow an opaque node result to the outcome this tool declares.
 *
 * Only shape is checked: the node is the authority on what it removed, and an
 * answer that is not a delete result is an upstream fault rather than something
 * to render as a partial success. `count` must agree with `deleted`, because a
 * caller that trusts the count would otherwise never see the discrepancy.
 *
 * @param raw - the node's `fs.delete` result.
 * @param node - node name, for the failure message.
 * @returns the validated outcome.
 * @throws HarnessError `upstream_error` when the answer is not a delete result.
 */
function deleteResult(raw: unknown, node: string): WireDeleteOutcome {
  function malformed(detail: string): never {
    fail('upstream_error', `node ${node} answered fs.delete with ${detail}`)
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    malformed('a non-object result')
  }
  const { path, deleted, count, failed, workspace } = raw as Record<string, unknown>
  if (typeof path !== 'string' || path.length === 0) malformed('no path')
  if (!Array.isArray(deleted)) malformed('no deleted list')
  const entries: DeletedEntry[] = deleted.map((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      malformed('an invalid deleted entry')
    }
    const { path: entryPath, kind, bytes } = entry as Record<string, unknown>
    if (typeof entryPath !== 'string' || entryPath.length === 0) {
      malformed('a deleted entry with no path')
    }
    if (kind !== 'file' && kind !== 'dir' && kind !== 'link') {
      malformed('a deleted entry with an invalid kind')
    }
    if (bytes !== undefined && typeof bytes !== 'number') {
      malformed('a deleted entry with an invalid size')
    }
    const size = typeof bytes === 'number' ? bytes : undefined
    return { path: entryPath, kind, ...(size === undefined ? {} : { bytes: size }) }
  })
  if (typeof count !== 'number' || !Number.isInteger(count) || count !== entries.length) {
    malformed('a count that does not match its entries')
  }
  if (!Array.isArray(failed)) malformed('no failed list')
  const failures: DeleteFailure[] = failed.map((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      malformed('an invalid failure entry')
    }
    const { path: failurePath, reason } = entry as Record<string, unknown>
    if (typeof failurePath !== 'string' || failurePath.length === 0) {
      malformed('a failure entry with no path')
    }
    if (typeof reason !== 'string') malformed('a failure entry with no reason')
    return { path: failurePath, reason }
  })
  return {
    path,
    deleted: entries,
    count,
    failed: failures,
    // The node is the authority on the association; a malformed or absent value
    // means "no association", and the removal result stands either way.
    ...(typeof workspace === 'string' && workspace.length > 0 ? { workspace } : {}),
  }
}

/**
 * Retag a failed removal as the native error it means.
 *
 * A missing target is the one wire outcome with an unambiguous native
 * counterpart: `path_invalid` with `data.reason: not_found` is a filesystem
 * `FS_NOT_FOUND`, which is what a consumer branching on the native taxonomy
 * already handles. Everything else keeps the node's own code, because none of
 * it has a native equivalent and folding it into one would hide what happened:
 * `path_denied` with `protected_config` is the protected surface,
 * `path_invalid` with `not_empty` or `too_many_entries` is a request the caller
 * can make differently, and `grant_denied` is this Agent's authority.
 *
 * @param error - the failure the link raised.
 * @param displayPath - the `res://fs` address the model wrote.
 * @returns the failure to raise: the native one, or the node's own.
 */
export function deleteFailure(error: unknown, displayPath: string): unknown {
  if (!isSigilError(error)) return error
  if (error.code !== 'path_invalid' || wireReason(error) !== REASON_NOT_FOUND) return error
  return new FsError(`${displayPath} does not exist on this node`, 'FS_NOT_FOUND', {
    cause: error,
  })
}

/**
 * Format one removal as the confirmation the model reads.
 * @param value - the narrowed outcome.
 * @returns the model-facing text, with the entries that stayed when any.
 */
function formatDeleteOutput(value: DeleteValue): string {
  const noun = value.count === 1 ? 'entry' : 'entries'
  const lines = [
    `<path>${value.path}</path>`,
    '<type>entry</type>',
    '<content>',
    `Deleted ${value.count} ${noun}`,
    '</content>',
  ]
  if (value.failed.length > 0) {
    lines.push(
      `${value.failed.length} ${value.failed.length === 1 ? 'entry was' : 'entries were'} not removed:`,
      ...value.failed.map((failure) => `${failure.path}: ${failure.reason}`),
    )
  }
  return lines.join('\n')
}

/**
 * Build the `delete` tool definition.
 * @param deps - registry, live links, and the event owner for `fs/observed`.
 */
export function createDeleteTool(deps: RemoteMutationDeps & ApprovalDeps): ToolDefinition {
  return defineTool({
    name: DELETE_TOOL_NAME,
    description:
      'Remove one entry, or one directory tree, on a remote node. file_path must be res://fs/<node>/abs/<absolute-path> or res://fs/<node>/ws/<workspace>/<relative-path> for a node reported by res://ws/<node>. A directory with entries is refused unless recursive is true, and recursive removes everything below it. A symlink is removed as the link itself, never followed. Configuration that grants or approves execution is protected and refused. A tree larger than the node allows, a protected entry, or a missing path removes nothing at all; a failure part-way through a tree is reported per entry. Nothing is deleted on the local machine.',
    parameters: {
      file_path: {
        type: 'string',
        required: true,
        description:
          'res://fs/<node>/abs/<absolute-path> for an absolute path, or res://fs/<node>/ws/<workspace>/<relative-path> inside a workspace. On Windows an absolute path keeps its drive letter (abs/C:/work/x); a UNC path starts with abs//server/share.',
      },
      recursive: {
        type: 'boolean',
        description:
          'Remove a directory and everything below it. Absent or false means one entry, so a directory must already be empty.',
      },
      reason: {
        type: 'string',
        description:
          'Why this removal is needed. Required when the node refuses the target as protected configuration, where a human decides; ignored otherwise.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: {
            type: 'string',
            required: true,
            description: 'Canonical absolute path on the node of the entry that was asked for.',
          },
          count: {
            type: 'integer',
            required: true,
            description: 'How many entries are gone; always equal to deleted.length.',
          },
          deleted: {
            type: 'array',
            required: true,
            description:
              'Every entry that is gone, deepest first: a directory appears once its contents are.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: {
                  type: 'string',
                  required: true,
                  description: 'Canonical absolute path of the entry.',
                },
                kind: {
                  type: 'string',
                  required: true,
                  enum: ['file', 'dir', 'link'],
                  description: 'What the entry was when the node removed it.',
                },
                bytes: {
                  type: 'integer',
                  description: 'Size of a removed file in bytes; absent for a directory or a link.',
                },
              },
            },
          },
          failed: {
            type: 'array',
            required: true,
            description: 'Entries the node did not remove, with its own reason for each.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: {
                  type: 'string',
                  required: true,
                  description: 'Canonical absolute path that stayed.',
                },
                reason: { type: 'string', required: true, description: 'Why it was not removed.' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatDeleteOutput(value) }],
      presentationMeta: (_args, value): JsonValue => ({
        path: value.path,
        count: value.count,
        // A removal has no diff: the card names what is gone, and the count is
        // what distinguishes a single entry from a whole tree.
        deleted: value.deleted.map((entry) => entry.path),
        failed: value.failed.map((failure) => failure.path),
      }),
    },
    async execute(args: DeleteArguments, exec): Promise<DeleteValue> {
      if (args.file_path.trim().length === 0) {
        fail('path_invalid', 'file_path must be a non-empty string')
      }
      const parsed = parseFsPath(args.file_path)
      if (!parsed.ok) fail('path_invalid', `delete ${parsed.detail}`)
      const node = resolveRemoteNode(deps, parsed.target.node)
      // Authorization precedes the frame: an ungranted Agent is refused here,
      // with its structured `data` intact.
      const grantRoots = grantRootsFor(exec.agent, deps.grants, node.name)
      const grantCapabilities = processCapabilitiesFor(exec.agent, deps.grants, node.name)
      const target = remoteTarget(node, parsed.target)
      const params: FsDeleteParams = {
        path: parsed.target.path,
        ...(args.recursive === true ? { recursive: true } : {}),
        ...(parsed.target.workspace === undefined ? {} : { workspace: parsed.target.workspace }),
      }
      const send = async (approval: string | undefined, wire: unknown): Promise<unknown> => {
        const payload = wire as FsDeleteParams
        try {
          return await node.link.request(
            METHOD_FS_DELETE,
            approval === undefined ? payload : { ...payload, approval },
            {
              deadlineMs: DELETE_DEADLINE_MS,
              signal: exec.signal,
              grantRoots,
              grantCapabilities,
              ...(exec.agent === undefined ? {} : { agent: String(exec.agent.id) }),
            },
          )
        } catch (error) {
          if (isSigilError(error)) throw deleteFailure(error, target.displayPath)
          throw error
        }
      }
      let answer: unknown
      try {
        answer = await send(undefined, params)
      } catch (error) {
        // A protected entry is a change request, not a failure the model can
        // retry: the same call is routed through the approval path, which either
        // re-issues it with an approval id or explains why it cannot.
        if (!isProtectedRefusal(error)) throw error
        answer = await requestProtectedChange({
          tool: 'delete',
          deps: {
            approval: deps.approval,
            node,
            method: METHOD_FS_DELETE,
            grantRoots,
            grantCapabilities,
          },
          exec,
          params,
          displayPath: target.displayPath,
          preview: deletePreview(target.displayPath, args.recursive === true, error.data),
          refusal: error.data,
          reason: args.reason,
          retry: (approvalId, wire) => send(approvalId, wire),
        })
      }
      const outcome = deleteResult(answer, node.name)
      // A path that is gone is an observation: recording it is what lets the next
      // guarded write treat the target as absent instead of comparing against a
      // version that no longer describes anything. A partly removed tree is not
      // observed as absent, because the requested entry may still be there.
      if (outcome.deleted.some((entry) => entry.path === outcome.path)) {
        deps.ctx.emit('fs/observed', target, { kind: 'absent' }, exec)
      }
      return {
        path: outcome.path,
        count: outcome.count,
        deleted: outcome.deleted,
        failed: outcome.failed,
      }
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: `Delete ${args.file_path}`,
        kind: 'delete',
        rawInput: { recursive: args.recursive === true },
        locations: [{ path: args.file_path }],
      }
    },
    presentResult(args, result) {
      if (result.isError) return undefined
      // A removal has no diff card: the completed call keeps the same title and
      // lets the model-facing text stand as its body.
      return { card: 'generic', title: `Delete ${args.file_path}` }
    },
  })
}
