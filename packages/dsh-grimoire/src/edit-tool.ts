/**
 * The model-facing `edit`, redirected to a node.
 *
 * The tool keeps dsh's native `edit` arguments (`file_path`, `old_string`,
 * `new_string`, `replace_all`) and native result (`path`, `before`, `after`):
 * one literal, unique-match replacement by default, every match when
 * `replace_all` is true. The path must be `res://fs/<node>/abs/...` or
 * `res://fs/<node>/ws/<workspace>/<relative-path>` — the same two forms `read`
 * takes, with the same target identity, which is what lets a read of a
 * workspace file satisfy a later edit of it — and the replacement happens on
 * that node as one `fs.edit` request — version check,
 * literal match, and rewrite inside the node's own critical section, so nothing
 * between this side's decision and the write can interleave.
 *
 * Matching is literal and byte-exact. `old_string` is sent unchanged — no
 * newline normalization, no fuzzy or line-oriented matching — because the node
 * owns the text's meaning and this side has never seen the file. A pair of equal
 * strings is refused here (`bad_frame`), since it is a guaranteed no-op; an empty
 * `old_string` is refused for the same reason.
 *
 * The guard comes from the host's policy plane: this tool resolves an
 * {@link FsTarget} and asks the `fs/edit-intent` waterfall for a version to
 * compare. The default observation policy answers with the version the model
 * last read and fails an unread file with `FS_NOT_OBSERVED`, which is why the
 * node — not this tool — performs the comparison that makes a stale edit fail
 * instead of clobbering a change the model never saw.
 */
import { FsVersion } from '@deepseek-ai/dsh-fs'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { fail, isSigilError } from './errors.js'
import { editFailure } from './fs-errors.js'
import { parseFsPath } from './fs-path.js'
import { computeHunkDiffs, diffsFromMeta, formatEditOutput } from './fs-present.js'
import { remoteTarget, resolveRemoteNode, type RemoteFsDeps } from './fs-remote.js'
import { METHOD_FS_EDIT, type FsEditParams } from './protocol.gen.js'

/** Model-visible tool name; it replaces the native `edit` in every agent scope. */
export const EDIT_TOOL_NAME = 'edit'

/** Relative deadline for one `fs.edit`, matching the read and write budget. */
export const EDIT_DEADLINE_MS = 30_000

/** One `edit` call, already validated by the parameter schema. */
interface EditArguments {
  readonly file_path: string
  readonly old_string: string
  readonly new_string: string
  readonly replace_all?: boolean
}

/** The outcome one call reports in the wire's own spelling, before narrowing. */
interface WireEditOutcome {
  readonly path: string
  readonly version: string
  readonly replacements: number
  readonly before: string
  readonly after: string
}

/**
 * The result value this tool declares: the native three fields only.
 *
 * The wire also answers with the produced version and the replacement count.
 * The version is an observation for the policy plane, and the count is already
 * visible in `replace_all`; neither belongs in the model's value.
 */
interface EditValue {
  readonly path: string
  readonly before: string
  readonly after: string
}

/**
 * Narrow an opaque node result to the outcome this tool declares.
 *
 * @param raw - the node's `fs.edit` result.
 * @param node - node name, for the failure message.
 * @returns the validated outcome.
 * @throws HarnessError `upstream_error` when the answer is not an edit result.
 */
function editResult(raw: unknown, node: string): WireEditOutcome {
  function malformed(detail: string): never {
    fail('upstream_error', `node ${node} answered fs.edit with ${detail}`)
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    malformed('a non-object result')
  }
  const { path, version, replacements, before, after } = raw as Record<string, unknown>
  if (typeof path !== 'string' || path.length === 0) malformed('no path')
  if (typeof version !== 'string' || version.length === 0) malformed('no version')
  if (typeof replacements !== 'number' || !Number.isSafeInteger(replacements) || replacements < 1) {
    malformed('an invalid replacements count')
  }
  if (typeof before !== 'string') malformed('no before')
  if (typeof after !== 'string') malformed('no after')
  return { path, version, replacements, before, after }
}

/**
 * Build the `edit` tool definition.
 * @param deps - registry, live links, and the event owner for `fs/observed`.
 */
export function createEditTool(deps: RemoteFsDeps): ToolDefinition {
  return defineTool({
    name: EDIT_TOOL_NAME,
    description:
      'Edit an existing UTF-8 text file on a remote node by replacing literal text. file_path must be res://fs/<node>/abs/<absolute-path> or res://fs/<node>/ws/<workspace>/<relative-path>, where <node> is a registered grimoire node and <workspace> is one reported by res://ws/<node>. old_string must appear exactly once unless replace_all is true, and matching is byte-exact with no line-ending conversion. Reading the file first is required when a policy is active. Nothing is edited on the local machine.',
    parameters: {
      file_path: {
        type: 'string',
        required: true,
        description:
          'res://fs/<node>/abs/<absolute-path> for an absolute path, or res://fs/<node>/ws/<workspace>/<relative-path> inside a workspace. Provide file_path before old_string and new_string.',
      },
      old_string: {
        type: 'string',
        required: true,
        description: 'Literal text to replace.',
      },
      new_string: {
        type: 'string',
        required: true,
        description: 'Literal replacement text. Use an empty string to delete the match.',
      },
      replace_all: {
        type: 'boolean',
        description:
          'Replace all matches. Defaults to false; when false, old_string must appear exactly once.',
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
            description: 'Canonical absolute path on the node that edited the file.',
          },
          before: {
            type: 'string',
            required: true,
            description: 'Whole file content before the edit.',
          },
          after: {
            type: 'string',
            required: true,
            description: 'Whole file content after the edit.',
          },
        },
      },
      render: (args, value) => [
        { type: 'text', text: formatEditOutput(value.path, args.replace_all ?? false) },
      ],
      presentationMeta: (_args, value): JsonValue => ({
        path: value.path,
        diffs: computeHunkDiffs(value.path, value.before, value.after).map(
          ({ path, oldText, newText }) => ({ path, oldText, newText }),
        ),
      }),
    },
    async execute(args: EditArguments, exec): Promise<EditValue> {
      if (args.file_path.trim().length === 0) {
        fail('path_invalid', 'file_path must be a non-empty string')
      }
      if (args.old_string.length === 0) {
        fail('bad_frame', 'old_string must be a non-empty string')
      }
      if (args.old_string === args.new_string) {
        fail('bad_frame', 'old_string and new_string must differ')
      }
      const replaceAll = args.replace_all ?? false
      const parsed = parseFsPath(args.file_path)
      if (!parsed.ok) fail('path_invalid', `edit ${parsed.detail}`)
      const node = resolveRemoteNode(deps, parsed.target.node)
      const target = remoteTarget(node, parsed.target)
      const guard = await deps.ctx.waterfall('fs/edit-intent', target, exec, () => undefined)
      const params: FsEditParams = {
        path: parsed.target.path,
        old_string: args.old_string,
        new_string: args.new_string,
        replace_all: replaceAll,
        ...(guard === undefined
          ? {}
          : { precondition: { kind: 'version', version: String(guard.version) } }),
        ...(parsed.target.workspace === undefined ? {} : { workspace: parsed.target.workspace }),
      }
      let answer: unknown
      try {
        answer = await node.link.request(METHOD_FS_EDIT, params, {
          deadlineMs: EDIT_DEADLINE_MS,
          signal: exec.signal,
          ...(exec.agent === undefined ? {} : { agent: String(exec.agent.id) }),
        })
      } catch (error) {
        if (isSigilError(error)) throw editFailure(error, guard !== undefined)
        throw error
      }
      const outcome = editResult(answer, node.name)
      // The edit changed the file, so its new version is the authoritative
      // observation a following guarded write or edit compares against.
      deps.ctx.emit(
        'fs/observed',
        target,
        { kind: 'present', version: FsVersion(outcome.version) },
        exec,
      )
      return { path: outcome.path, before: outcome.before, after: outcome.after }
    },
    presentCall(args) {
      return {
        card: 'diff',
        title: `Edit ${args.file_path}`,
        diffs: [
          { path: args.file_path, oldText: args.old_string || null, newText: args.new_string },
        ],
        locations: [{ path: args.file_path }],
      }
    },
    presentResult(args, result) {
      if (result.isError) return undefined
      const diffs = diffsFromMeta(result.meta)
      if (diffs === undefined) return undefined
      return { card: 'diff', title: `Edit ${args.file_path}`, diffs }
    },
  })
}
