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
 *
 * A successful answer may also carry the associated workspace and an `lsp`
 * receipt. When both are present the call asks each of those servers about
 * exactly the version the node queued: an answer that arrives inside the short
 * inline budget is appended to this result, and a slower one is delivered to the
 * same agent as a later message. Neither channel delays, changes, or fails this
 * result.
 */
import { FsError, FsVersion } from '@deepseek-ai/dsh-fs'
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  applyDomainRecord,
  editPreview,
  globalWritePreview,
  isProtectedRefusal,
  requestProtectedChange,
  requestProtectedGlobalChange,
  type ApprovalDeps,
  type DomainApplyOutcome,
} from '#src/approval/request'
import type { DomainApply } from '#src/approval/queue'
import { authorizeCall } from '#src/authorize'
import { fail } from '#src/errors'
import { isSigilError, METHOD_FS_EDIT, type FsEditParams } from 'sigil'
import { editFailure } from '#src/tools/fs/errors'
import { parseFsPath } from '#src/tools/fs/path'
import {
  GLOBAL_AGENTS_PATH,
  GLOBAL_FILES_DOMAIN,
  GLOBAL_ROOT,
  GLOBAL_SKILLS_PREFIX,
  GLOBAL_SKILL_FILE,
  assertGlobalBody,
  globalAddressPath,
  globalFilePath,
  globalStorageUnavailable,
  isGlobalAddress,
  storageGlobalStore,
} from '#src/storage/global'
import {
  computeHunkDiffs,
  diffsFromMeta,
  formatEditOutput,
  withDiagnostics,
  withFormatting,
} from '#src/tools/fs/present'
import { remoteTarget } from '#src/tools/remote'
import { mutationDiagnostics, type RemoteMutationDeps } from '#src/tools/lsp/scheduler'
import {
  formattingNotice,
  narrowLspFormat,
  narrowLspReceipts,
  type LspFormatReport,
  type LspSyncReceipt,
} from '#src/tools/lsp/tool'
import { reportMutation } from '#src/tools/hooks'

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
  /**
   * Why this change is needed.
   *
   * Only read when the node refuses the target as protected configuration, where
   * a human needs the model's justification before deciding. It is never part of
   * the replacement and never part of the wire request.
   */
  readonly reason?: string
}

/** The outcome one call reports in the wire's own spelling, before narrowing. */
interface WireEditOutcome {
  readonly path: string
  readonly version: string
  readonly replacements: number
  readonly before: string
  readonly after: string
  /** Workspace the node associated with the path, when any. */
  readonly workspace?: string
  /** One receipt per server the node already queued this edit for. */
  readonly lsp?: LspSyncReceipt[]
  /** The formatting pass the node performed on these bytes, when it ran one. */
  readonly format?: LspFormatReport
}

/**
 * The result value this tool declares: the native three fields, plus the
 * diagnostics that arrived in time.
 *
 * The wire also answers with the produced version and the replacement count.
 * The version is an observation for the policy plane, and the count is already
 * visible in `replace_all`; neither belongs in the model's value.
 */
interface EditValue {
  readonly path: string
  readonly before: string
  readonly after: string
  /** The formatting pass, when format-on-write ran one. */
  readonly format?: string
  /** Language-server findings for exactly this version, when they arrived in time. */
  readonly diagnostics?: string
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
  const { path, version, replacements, before, after, workspace, lsp, format } = raw as Record<
    string,
    unknown
  >
  if (typeof path !== 'string' || path.length === 0) malformed('no path')
  if (typeof version !== 'string' || version.length === 0) malformed('no version')
  if (typeof replacements !== 'number' || !Number.isSafeInteger(replacements) || replacements < 1) {
    malformed('an invalid replacements count')
  }
  if (typeof before !== 'string') malformed('no before')
  if (typeof after !== 'string') malformed('no after')
  const receipts = narrowLspReceipts(lsp)
  const formatting = narrowLspFormat(format)
  return {
    path,
    version,
    replacements,
    before,
    after,
    // A malformed or absent association is "no receipt"; the edit itself stands.
    ...(typeof workspace === 'string' && workspace.length > 0 ? { workspace } : {}),
    ...(receipts.length === 0 ? {} : { lsp: receipts }),
    ...(formatting === undefined ? {} : { format: formatting }),
  }
}

/**
 * Replace one literal string in a body, with the rules the remote edit enforces.
 *
 * Matching is literal and byte-exact, like `fs.edit`: the same pair of codes is
 * raised for no match and for an ambiguous one, so a model that learned the
 * remote taxonomy does not need a second one for the global layer.
 *
 * @param uri - the address, for the failure message.
 * @param body - the stored body.
 * @param oldString - the literal text being replaced; never empty.
 * @param newString - the literal replacement.
 * @param replaceAll - whether every match is replaced.
 * @returns the new complete body.
 * @throws FsError `FS_EDIT_NOT_FOUND` or `FS_AMBIGUOUS_EDIT`.
 */
function replaceLiteral(
  uri: string,
  body: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): string {
  let matches = 0
  for (
    let at = body.indexOf(oldString);
    at >= 0;
    at = body.indexOf(oldString, at + oldString.length)
  ) {
    matches += 1
  }
  if (matches === 0) {
    throw new FsError(`${uri} does not contain old_string`, 'FS_EDIT_NOT_FOUND')
  }
  if (matches > 1 && !replaceAll) {
    throw new FsError(
      `${uri} contains ${matches} matches for old_string; pass replace_all or a longer, unique string`,
      'FS_AMBIGUOUS_EDIT',
    )
  }
  if (replaceAll) return body.split(oldString).join(newString)
  const at = body.indexOf(oldString)
  return `${body.slice(0, at)}${newString}${body.slice(at + oldString.length)}`
}

/**
 * Edit one file of the dsh-side global layer.
 *
 * The stored body is read first so the human sees the exact before and after,
 * and the version read is the commitment: the approval covers that state, and a
 * later change makes the apply fail as stale instead of overwriting it.
 *
 * @param deps - approval surface and event owner.
 * @param exec - the running call.
 * @param uri - the address the model wrote.
 * @param path - that address relative to `res://global`.
 * @param args - the validated call.
 * @returns the native edit value, with the global address as its path.
 */
async function editGlobal(
  deps: RemoteMutationDeps & ApprovalDeps,
  exec: ToolRunContext,
  uri: string,
  path: string,
  args: EditArguments,
): Promise<EditValue> {
  const key = globalFilePath(path)
  if (key === undefined) {
    fail(
      'path_invalid',
      `edit cannot address ${uri}: the global layer holds only ${GLOBAL_ROOT}/${GLOBAL_AGENTS_PATH} and ${GLOBAL_ROOT}/${GLOBAL_SKILLS_PREFIX}<name>/${GLOBAL_SKILL_FILE}`,
    )
  }
  const store = storageGlobalStore(deps.ctx)
  if (store === undefined) throw globalStorageUnavailable(uri)
  const current = await store.read(key)
  if (current === undefined) {
    throw new FsError(`${uri} does not exist in the global layer`, 'FS_NOT_FOUND')
  }
  const after = replaceLiteral(
    uri,
    current.body,
    args.old_string,
    args.new_string,
    args.replace_all ?? false,
  )
  assertGlobalBody(key, after)
  const apply: DomainApply = {
    kind: 'domain',
    domain: GLOBAL_FILES_DOMAIN,
    op: 'write',
    keys: [key],
    value: after,
    ifVersion: current.version,
  }
  const outcome = await requestProtectedGlobalChange<DomainApplyOutcome>({
    tool: 'edit',
    approval: deps.approval,
    exec,
    displayPath: uri,
    apply,
    preview: globalWritePreview(uri, current.body, after, current.version),
    reason: args.reason,
    retry: (requestId) =>
      applyDomainRecord(deps.ctx, apply, { requestId, tool: 'edit', target: uri }),
  })
  return { path: uri, before: current.body, after: outcome.file?.body ?? after }
}

/**
 * Build the `edit` tool definition.
 * @param deps - registry, live links, and the event owner for `fs/observed`.
 */
export function createEditTool(deps: RemoteMutationDeps & ApprovalDeps): ToolDefinition {
  return defineTool({
    name: EDIT_TOOL_NAME,
    description:
      'Edit an existing UTF-8 text file on a remote node, or one file of the dsh-side global layer, by replacing literal text. file_path is res://fs/<node>/abs/<absolute-path>, res://fs/<node>/ws/<workspace>/<relative-path> for a workspace reported by res://ws/<node>, res://global/AGENTS.md, or res://global/skills/<name>/SKILL.md. old_string must appear exactly once unless replace_all is true, and matching is byte-exact with no line-ending conversion. Reading the file first is required when a policy is active. A global file needs a reason and a human approval, and is never edited before that answer. Nothing is edited on the local machine.',
    parameters: {
      file_path: {
        type: 'string',
        required: true,
        description:
          'res://fs/<node>/abs/<absolute-path> for an absolute path, res://fs/<node>/ws/<workspace>/<relative-path> inside a workspace, res://global/AGENTS.md for the global rules file, or res://global/skills/<name>/SKILL.md for one global skill. Provide file_path before old_string and new_string.',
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
      reason: {
        type: 'string',
        description:
          'Why this change is needed. Required for a protected node target and for every global-layer target; ignored for an ordinary node path and never written to disk.',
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
            description:
              "Whole file content after the edit. When format-on-write ran, this is the formatter's result.",
          },
          format: {
            type: 'string',
            description:
              'What format-on-write did to the saved bytes, when the workspace configured a formatter for this file. Absent means formatting is off for this deployment or no server advertised one; a failed pass leaves the file exactly as written.',
          },
          diagnostics: {
            type: 'string',
            description:
              'Language-server findings about exactly the version this edit produced, when every server that was asked answered within 500 ms. A slower server sends its findings as a separate follow-up message instead; absent means no server answered in time or none tracks the file.',
          },
        },
      },
      render: (args, value) => [
        {
          type: 'text',
          text: withDiagnostics(
            withFormatting(formatEditOutput(value.path, args.replace_all ?? false), value.format),
            value.diagnostics,
          ),
        },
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
      // The global layer lives in dsh's storage domain, not on a node, so it never
      // reaches the path parser, the guard waterfall or a link.
      if (isGlobalAddress(args.file_path)) {
        const path = globalAddressPath(args.file_path)
        if (path === undefined) {
          fail(
            'path_invalid',
            `edit cannot address ${args.file_path}: name ${GLOBAL_ROOT}/${GLOBAL_AGENTS_PATH} or ${GLOBAL_ROOT}/${GLOBAL_SKILLS_PREFIX}<name>/${GLOBAL_SKILL_FILE}`,
          )
        }
        return editGlobal(deps, exec, args.file_path, path, args)
      }
      const parsed = parseFsPath(args.file_path)
      if (!parsed.ok) fail('path_invalid', `edit ${parsed.detail}`)
      // Authorization precedes the intent waterfall: an ungranted Agent gets no
      // policy answer and no frame, and the denial keeps its structured `data`.
      const { node, grantRoots, grantCapabilities } = authorizeCall(deps, exec, parsed.target.node)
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
        ...(deps.formatOnWrite === true ? { format: true } : {}),
      }
      const send = async (approval: string | undefined, wire: unknown): Promise<unknown> => {
        const payload = wire as FsEditParams
        try {
          return await node.link.request(
            METHOD_FS_EDIT,
            approval === undefined ? payload : { ...payload, approval },
            {
              deadlineMs: EDIT_DEADLINE_MS,
              signal: exec.signal,
              grantRoots,
              grantCapabilities,
              ...(exec.agent === undefined ? {} : { agent: String(exec.agent.id) }),
            },
          )
        } catch (error) {
          if (isSigilError(error)) throw editFailure(error, guard !== undefined)
          throw error
        }
      }
      let answer: unknown
      try {
        answer = await send(undefined, params)
      } catch (error) {
        // A protected target is a change request, not a failure the model can
        // retry: the same call is routed through the approval path, which either
        // re-issues it with an approval id or explains why it cannot.
        if (!isProtectedRefusal(error)) throw error
        answer = await requestProtectedChange({
          tool: 'edit',
          deps: {
            approval: deps.approval,
            node,
            method: METHOD_FS_EDIT,
            grantRoots,
            grantCapabilities,
          },
          exec,
          params,
          displayPath: target.displayPath,
          preview: editPreview(target.displayPath, args.old_string, args.new_string, replaceAll),
          refusal: error.data,
          reason: args.reason,
          retry: (approvalId, wire) => send(approvalId, wire),
        })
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
      // Same detached hint as `write`: write and edit share one mutation category,
      // so this pair never doubles the message for one open generation.
      reportMutation({
        hooks: deps.hooks,
        agentId: exec.agent === undefined ? undefined : String(exec.agent.id),
        node: node.name,
        nodeId: node.nodeId,
        link: node.link,
        workspace: parsed.target.workspace ?? outcome.workspace,
        resultPath: outcome.path,
        // The mutation was authorized against exactly these roots; a hint probe
        // reuses them instead of resolving the agent's grant a second time.
        grantRoots,
      })
      // Same receipt contract as `write`: when the node queued this exact
      // document version for a server and named the workspace, ask that server
      // about it. Answers inside the inline budget ride along with this result;
      // the rest reach the same agent as later messages.
      const diagnostics = await mutationDiagnostics(deps, exec, {
        link: node.link,
        node: node.name,
        filePath: target.displayPath,
        ...(parsed.target.workspace === undefined ? {} : { workspace: parsed.target.workspace }),
        grantRoots,
        grantCapabilities,
        requestPath: parsed.target.path,
        resultPath: outcome.path,
        ...(outcome.workspace === undefined ? {} : { associated: outcome.workspace }),
        ...(outcome.lsp === undefined ? {} : { receipts: outcome.lsp }),
      })
      return {
        path: outcome.path,
        before: outcome.before,
        after: outcome.after,
        ...(outcome.format === undefined ? {} : { format: formattingNotice(outcome.format) }),
        ...(diagnostics === undefined ? {} : { diagnostics }),
      }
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
