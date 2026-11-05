/**
 * The model-facing `write`, redirected to a node.
 *
 * The tool keeps dsh's native `write` arguments (`file_path`, `content`) and
 * native result (`path`, `operation`, `before`, `after`), so the model needs no
 * new vocabulary: what changes is that the path must be
 * `res://fs/<node>/abs/...` or `res://fs/<node>/ws/<workspace>/<relative-path>`,
 * and the bytes travel as one `fs.write` request to that node. A workspace path
 * sends its `workspace` with the relative path, so the node — not this side —
 * resolves it inside the root it holds. A node that is unknown, offline, or
 * silent fails as unknown, offline, or timed out — never with a local write,
 * because a quiet fallback to this machine is exactly the bug that would make a
 * remote tool dangerous.
 *
 * The write is guarded by the host's own policy plane, not by this tool's
 * opinion. The tool resolves an {@link FsTarget} for the node and path, asks the
 * `fs/write-intent` waterfall what guard to send — `createIfAbsent`,
 * `replaceIfVersion` at the observed version, or nothing for an unconditional
 * write — and turns that answer into the wire precondition. The observation
 * policy therefore decides whether an unread file may be overwritten, and a
 * deployment without it keeps the node's own unconditional behavior.
 *
 * Byte fidelity is the node's contract and this side does not soften it:
 * `content` is sent as the exact UTF-8 string the model produced, with no CRLF
 * conversion, no trailing-newline help, and no BOM. The node canonicalizes the
 * path, follows a symlink, enforces its deny roots, and publishes atomically;
 * this side only reports what it did.
 *
 * There is no retry. A write whose answer was lost may or may not have landed,
 * and replaying it could clobber a change the model never saw, so a lost answer
 * is a failure the model resolves by reading again.
 *
 * A successful answer may also carry the workspace the node associated and an
 * `lsp` receipt — the server and document version it already queued. When both
 * are present, the call asks each of those servers about exactly that version:
 * an answer that arrives inside the short inline budget is appended to this
 * result, and a slower one is delivered to the same agent as a later message.
 * Neither channel delays the file result past the budget, changes it, or fails
 * it.
 */
import { FsVersion, type FsWriteIntent } from '@deepseek-ai/dsh-fs'
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import {
  applyDomainRecord,
  globalWritePreview,
  isProtectedRefusal,
  requestProtectedChange,
  requestProtectedGlobalChange,
  writePreview,
  type ApprovalDeps,
  type DomainApplyOutcome,
} from '#src/approval/request'
import type { DomainApply } from '#src/approval/queue'
import { authorizeCall } from '#src/authorize'
import { fail } from '#src/errors'
import { isSigilError, METHOD_FS_WRITE, type FsWriteParams, type Precondition } from 'sigil'
import { writeFailure } from '#src/tools/fs/errors'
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
  formatWriteOutput,
  pathFromMeta,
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

/** Model-visible tool name; it replaces the native `write` in every agent scope. */
export const WRITE_TOOL_NAME = 'write'

/**
 * Relative deadline for one `fs.write`, matching the read budget.
 *
 * The node owns the atomic publication and this side owns only the wait, so the
 * budget exists to keep a wedged node from holding a tool call open, not to cap
 * how long a legitimate write takes.
 */
export const WRITE_DEADLINE_MS = 30_000

/** One `write` call, already validated by the parameter schema. */
interface WriteArguments {
  readonly file_path: string
  readonly content: string
  /**
   * Why this change is needed.
   *
   * Only read when the node refuses the target as protected configuration, where
   * a human needs the model's justification before deciding. It is never written
   * to the file and never part of the wire request.
   */
  readonly reason?: string
}

/** The outcome one call reports in the wire's own spelling, before renaming. */
interface WireWriteOutcome {
  readonly path: string
  readonly operation: 'created' | 'updated'
  readonly version: string
  readonly before: string | null
  readonly after: string
  /** Workspace the node associated with the path, when any. */
  readonly workspace?: string
  /** One receipt per server the node already queued this write for. */
  readonly lsp?: LspSyncReceipt[]
  /** The formatting pass the node performed on these bytes, when it ran one. */
  readonly format?: LspFormatReport
}

/**
 * The result value this tool declares: the native four fields, plus what the node
 * observed about the bytes it saved.
 *
 * The wire also answers with the version it produced and the exact operation
 * spelling it used. The version is an observation, not a result — it goes to the
 * policy plane as `fs/observed` and never into the model's value — and
 * `created`/`updated` are renamed to the native `create`/`update`.
 */
interface WriteValue {
  readonly path: string
  readonly operation: 'create' | 'update'
  readonly before: string | null
  readonly after: string
  /** The formatting pass, when format-on-write ran one. */
  readonly format?: string
  /** Language-server findings for exactly this version, when they arrived in time. */
  readonly diagnostics?: string
}

/**
 * Turn one policy answer into the wire precondition it names.
 * @param intent - the intent the waterfall decided.
 * @returns the precondition to send.
 */
function preconditionOf(intent: FsWriteIntent): Precondition {
  return intent.kind === 'createIfAbsent'
    ? { kind: 'absent' }
    : { kind: 'version', version: String(intent.version) }
}

/**
 * Narrow an opaque node result to the outcome this tool declares.
 *
 * Only shape is checked: the node is the authority on what it did, and a node
 * that answers a half-formed write result is an upstream fault rather than
 * something to render as a partial success.
 *
 * @param raw - the node's `fs.write` result.
 * @param node - node name, for the failure message.
 * @returns the validated outcome.
 * @throws HarnessError `upstream_error` when the answer is not a write result.
 */
function writeResult(raw: unknown, node: string): WireWriteOutcome {
  function malformed(detail: string): never {
    fail('upstream_error', `node ${node} answered fs.write with ${detail}`)
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    malformed('a non-object result')
  }
  const { path, operation, version, before, after, workspace, lsp, format } = raw as Record<
    string,
    unknown
  >
  if (typeof path !== 'string' || path.length === 0) malformed('no path')
  if (operation !== 'created' && operation !== 'updated') malformed('an invalid operation')
  if (typeof version !== 'string' || version.length === 0) malformed('no version')
  if (before !== null && typeof before !== 'string') malformed('an invalid before')
  if (typeof after !== 'string') malformed('no after')
  const receipts = narrowLspReceipts(lsp)
  const formatting = narrowLspFormat(format)
  return {
    path,
    operation,
    version,
    before,
    after,
    // The node is the authority on the association; a malformed or absent value
    // means "no receipt", and the file result stands either way.
    ...(typeof workspace === 'string' && workspace.length > 0 ? { workspace } : {}),
    ...(receipts.length === 0 ? {} : { lsp: receipts }),
    ...(formatting === undefined ? {} : { format: formatting }),
  }
}

/**
 * Write one file of the dsh-side global layer.
 *
 * The global layer is not a node: there is no path to parse, no intent
 * watermark, no wire call and no LSP receipt. What there is, is a protected
 * record, so the write takes exactly the approval path every other protected
 * change takes — a required reason, a preview of the whole body, one human
 * answer, and then one version-checked domain write.
 *
 * @param deps - approval surface and event owner.
 * @param exec - the running call.
 * @param uri - the address the model wrote.
 * @param path - that address relative to `res://global`.
 * @param args - the validated call.
 * @returns the native write value, with the global address as its path.
 */
async function writeGlobal(
  deps: RemoteMutationDeps & ApprovalDeps,
  exec: ToolRunContext,
  uri: string,
  path: string,
  args: WriteArguments,
): Promise<WriteValue> {
  const key = globalFilePath(path)
  if (key === undefined) {
    fail(
      'path_invalid',
      `write cannot address ${uri}: the global layer holds only ${GLOBAL_ROOT}/${GLOBAL_AGENTS_PATH} and ${GLOBAL_ROOT}/${GLOBAL_SKILLS_PREFIX}<name>/${GLOBAL_SKILL_FILE}`,
    )
  }
  assertGlobalBody(key, args.content)
  const store = storageGlobalStore(deps.ctx)
  if (store === undefined) throw globalStorageUnavailable(uri)
  const current = await store.read(key)
  const ifVersion = current === undefined ? null : current.version
  const apply: DomainApply = {
    kind: 'domain',
    domain: GLOBAL_FILES_DOMAIN,
    op: 'write',
    keys: [key],
    value: args.content,
    ifVersion,
  }
  const outcome = await requestProtectedGlobalChange<DomainApplyOutcome>({
    tool: 'write',
    approval: deps.approval,
    exec,
    displayPath: uri,
    apply,
    preview: globalWritePreview(uri, current?.body ?? null, args.content, ifVersion),
    reason: args.reason,
    retry: (requestId) =>
      applyDomainRecord(deps.ctx, apply, { requestId, tool: 'write', target: uri }),
  })
  return {
    path: uri,
    operation: current === undefined ? 'create' : 'update',
    before: current?.body ?? null,
    after: outcome.file?.body ?? args.content,
  }
}

/**
 * Build the `write` tool definition.
 * @param deps - registry, live links, and the event owner for `fs/observed`.
 */
export function createWriteTool(deps: RemoteMutationDeps & ApprovalDeps): ToolDefinition {
  return defineTool({
    name: WRITE_TOOL_NAME,
    description:
      'Create or fully replace a UTF-8 text file on a remote node, or one file of the dsh-side global layer. file_path is res://fs/<node>/abs/<absolute-path>, res://fs/<node>/ws/<workspace>/<relative-path> for a workspace reported by res://ws/<node>, res://global/AGENTS.md, or res://global/skills/<name>/SKILL.md. content is written byte-for-byte with no line-ending conversion. Provide file_path before content. When a policy is active, reading an existing file first is required before overwriting it. A global file needs a reason and a human approval, and is never written before that answer. Nothing is written to the local machine.',
    parameters: {
      file_path: {
        type: 'string',
        required: true,
        description:
          'res://fs/<node>/abs/<absolute-path> for an absolute path, res://fs/<node>/ws/<workspace>/<relative-path> inside a workspace, res://global/AGENTS.md for the global rules file, or res://global/skills/<name>/SKILL.md for one global skill. On Windows an absolute path keeps its drive letter (abs/C:/work/x); a UNC path starts with abs//server/share.',
      },
      content: {
        type: 'string',
        required: true,
        description: 'Full UTF-8 text content to write. A global file is at most 64 KiB.',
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
            description: 'Canonical absolute path on the node that wrote the file.',
          },
          operation: {
            type: 'string',
            required: true,
            enum: ['create', 'update'],
          },
          before: {
            required: true,
            oneOf: [{ type: 'string' }, { type: 'null' }],
            description: 'Whole file content before the write, or null when it was created.',
          },
          after: {
            type: 'string',
            required: true,
            description:
              "Whole file content after the write. When format-on-write ran, this is the formatter's result.",
          },
          format: {
            type: 'string',
            description:
              'What format-on-write did to the saved bytes, when the workspace configured a formatter for this file. Absent means formatting is off for this deployment or no server advertised one; a failed pass leaves the file exactly as written.',
          },
          diagnostics: {
            type: 'string',
            description:
              'Language-server findings about exactly the version this write produced, when every server that was asked answered within 500 ms. A slower server sends its findings as a separate follow-up message instead; absent means no server answered in time or none tracks the file.',
          },
        },
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: withDiagnostics(
            withFormatting(formatWriteOutput(value.path, value.operation), value.format),
            value.diagnostics,
          ),
        },
      ],
      presentationMeta: (_args, value): JsonValue => ({
        operation: value.operation,
        path: value.path,
        // A create has no before-image, so there is no hunk to derive; the
        // operation field is what tells an empty list from an unchanged
        // overwrite, exactly as the native card does.
        diffs:
          value.before === null
            ? []
            : computeHunkDiffs(value.path, value.before, value.after).map(
                ({ path, oldText, newText }) => ({ path, oldText, newText }),
              ),
      }),
    },
    async execute(args: WriteArguments, exec): Promise<WriteValue> {
      if (args.file_path.trim().length === 0) {
        fail('path_invalid', 'file_path must be a non-empty string')
      }
      // The global layer lives in dsh's storage domain, not on a node, so it never
      // reaches the path parser, the intent waterfall or a link.
      if (isGlobalAddress(args.file_path)) {
        const path = globalAddressPath(args.file_path)
        if (path === undefined) {
          fail(
            'path_invalid',
            `write cannot address ${args.file_path}: name ${GLOBAL_ROOT}/${GLOBAL_AGENTS_PATH} or ${GLOBAL_ROOT}/${GLOBAL_SKILLS_PREFIX}<name>/${GLOBAL_SKILL_FILE}`,
          )
        }
        return writeGlobal(deps, exec, args.file_path, path, args)
      }
      const parsed = parseFsPath(args.file_path)
      if (!parsed.ok) fail('path_invalid', `write ${parsed.detail}`)
      // Authorization precedes the intent waterfall and the frame: an ungranted
      // Agent is refused here, with its structured `data` intact.
      const { node, grantRoots, grantCapabilities } = authorizeCall(deps, exec, parsed.target.node)
      const target = remoteTarget(node, parsed.target)
      const intent = await deps.ctx.waterfall('fs/write-intent', target, exec, () => undefined)
      const params: FsWriteParams = {
        path: parsed.target.path,
        content: args.content,
        ...(intent === undefined ? {} : { precondition: preconditionOf(intent) }),
        ...(parsed.target.workspace === undefined ? {} : { workspace: parsed.target.workspace }),
        // Only asked for when this deployment turned it on; an absent field is the
        // wire's own "never format", which is what an older config keeps.
        ...(deps.formatOnWrite === true ? { format: true } : {}),
      }
      const send = async (approval: string | undefined, wire: unknown): Promise<unknown> => {
        const payload = wire as FsWriteParams
        try {
          return await node.link.request(
            METHOD_FS_WRITE,
            approval === undefined ? payload : { ...payload, approval },
            {
              deadlineMs: WRITE_DEADLINE_MS,
              signal: exec.signal,
              grantRoots,
              grantCapabilities,
              ...(exec.agent === undefined ? {} : { agent: String(exec.agent.id) }),
            },
          )
        } catch (error) {
          if (isSigilError(error)) throw writeFailure(error, target.displayPath)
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
          tool: 'write',
          deps: {
            approval: deps.approval,
            node,
            method: METHOD_FS_WRITE,
            grantRoots,
            grantCapabilities,
          },
          exec,
          params,
          displayPath: target.displayPath,
          preview: writePreview(target.displayPath, args.content),
          refusal: error.data,
          reason: args.reason,
          retry: (approvalId, wire) => send(approvalId, wire),
        })
      }
      const outcome = writeResult(answer, node.name)
      // The version is the authoritative observation a later guarded write
      // compares against; recording it here is what makes write-then-write
      // work without a re-read.
      deps.ctx.emit(
        'fs/observed',
        target,
        { kind: 'present', version: FsVersion(outcome.version) },
        exec,
      )
      // Arcanist may suggest a configuration for a file type nothing serves. It is
      // detached from this result: a hint never changes it, and a slow, absent or
      // failed probe costs nothing.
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
      // A receipt means the node already handed this exact version to a server,
      // so the diagnostics for what was just written can be fetched without
      // racing the server's own read of the file. The wait is bounded by the
      // inline budget: whatever answers in time rides along with this result, and
      // whatever needs longer reaches the same agent as a later message.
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
        operation: outcome.operation === 'created' ? 'create' : 'update',
        before: outcome.before,
        after: outcome.after,
        ...(outcome.format === undefined ? {} : { format: formattingNotice(outcome.format) }),
        ...(diagnostics === undefined ? {} : { diagnostics }),
      }
    },
    presentCall(args) {
      return {
        card: 'diff',
        title: `Write ${args.file_path}`,
        diffs: [{ path: args.file_path, oldText: null, newText: args.content }],
        locations: [{ path: args.file_path }],
      }
    },
    presentResult(args, result) {
      if (result.isError) return undefined
      // An unchanged overwrite records no hunks, so the call's own proposed diff
      // is the only card left; a replayed log without metadata falls back to it too.
      const diffs = diffsFromMeta(result.meta) ?? [
        { path: pathFromMeta(result.meta) ?? args.file_path, oldText: null, newText: args.content },
      ]
      return { card: 'diff', title: `Write ${args.file_path}`, diffs }
    },
  })
}
