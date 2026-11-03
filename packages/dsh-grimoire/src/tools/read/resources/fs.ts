/**
 * The remote-filesystem resource: `res://fs/<node>/abs/<path>` and
 * `res://fs/<node>/ws/<workspace>/<relative-path>`.
 *
 * This is the only readable resource that reaches a node's own filesystem, so it
 * is also the only one with an observation. Filesystem paths must name a
 * registered, online node, and the answer arrives as one `fs.read`
 * request/response. The workspace form travels as the request's `workspace`, so
 * the node resolves the relative path inside the root it holds instead of this
 * side guessing one.
 *
 * A trailing `:selector` is never a window: it travels as the request's
 * `selectorFallback` alongside the full literal path, and the node opens the
 * literal path first, applying the selector only when that path does not exist.
 * The request's `offset`/`limit` are always the window the model asked for — a
 * selector never rewrites them, because the literal candidate is a real file
 * that must be read with the window its caller chose.
 *
 * A read is the host's authoritative observation of the file. On success it
 * emits `fs/observed` with the version the node reported, and a node that looked
 * and found nothing emits `absent` — the only two outcomes that say anything
 * about presence. A denied root, a timeout, or a dead socket emits nothing:
 * recording those as absence would let a later write create a file the model
 * merely failed to reach, and recording them as presence would let it overwrite
 * one it never saw.
 *
 * Nothing here can reach this machine. An address outside `res://fs` fails
 * `path_invalid` before any I/O, and an unknown, offline, or silent node fails as
 * unknown, offline, or timed out — never with a local answer, because a quiet
 * fallback to this machine is exactly the bug that would make a remote tool
 * dangerous.
 */
import { FsVersion } from '@deepseek-ai/dsh-fs'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { fail } from '#src/errors'
import { grantRootsFor } from '#src/grant'
import { isAbsentPath } from '#src/tools/fs/errors'
import { parseFsReadPath, RES_FS_ROOT } from '#src/tools/fs/path'
import { remoteTarget, resolveRemoteNode } from '#src/tools/remote'
import {
  isSigilError,
  METHOD_FS_READ,
  type FsReadParams,
  formatWorkspacePath,
  isWorkspaceName,
} from 'sigil'
import {
  imagePresentationMeta,
  narrowImage,
  readFsImage,
  renderImage,
} from '#src/tools/read/resources/image'
import type {
  FsReadPlan,
  FsReadValue,
  FsResourcePlan,
  ImageReadValue,
  ReadContext,
  ReadLine,
  ReadResource,
  ReadResultValue,
  ReadTarget,
} from '#src/tools/read/types'
import { capWindow, narrowWindow } from '#src/tools/read/window'

/** Relative deadline for one `fs.read`, matching the documented read budget. */
export const READ_DEADLINE_MS = 30_000

/**
 * Resolve one `res://fs` address into its plan.
 *
 * The dispatcher splits the selector off before routing, so `target.base` is the
 * plain resource and `target.selector` is the recognized suffix. `:img` is the
 * only selector that changes the result kind; every other selector stays the
 * node's literal-first fallback.
 *
 * @param target - the address after the shared selector split and window validation.
 * @returns the filesystem plan.
 * @throws HarnessError `path_invalid` when the address is not a `res://fs` path.
 */
function parse(target: ReadTarget): FsResourcePlan {
  const parsed = parseFsReadPath(target.base)
  if (!parsed.ok) fail('path_invalid', `read ${parsed.detail}`)
  const base = {
    uri: target.base,
    node: parsed.target.node,
    workspace: parsed.target.workspace,
    path: parsed.target.path,
    ...(target.selector === undefined ? {} : { selector: target.selector }),
    offset: target.offset,
    limit: target.limit,
  }
  if (target.selector === ':img') return { kind: 'fs-image', ...base }
  return { kind: 'fs', ...base, uri: target.uri }
}

/**
 * Validate one opaque node answer as the frozen `fs.read` result.
 *
 * The node owns the window it actually produced — a selector or the byte cap can
 * shrink it — so its `offset`, `totalLines`, and line numbers are read straight
 * through. Only shape is checked: a malformed answer is an upstream fault, not
 * something to render as a half-valid window.
 *
 * @param raw - the node's `fs.read` result.
 * @param node - node name, for the failure message.
 * @returns the validated value.
 * @throws HarnessError `upstream_error` when the answer is not a read result.
 */
function readResult(raw: unknown, node: string): FsReadValue {
  function malformed(detail: string): never {
    fail('upstream_error', `node ${node} answered fs.read with ${detail}`)
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    malformed('a non-object result')
  }
  const {
    path,
    offset,
    lines,
    totalLines,
    version,
    resolved_as: resolvedAs,
    workspace,
  } = raw as Record<string, unknown>
  if (typeof path !== 'string' || path.length === 0) malformed('no path')
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 1) {
    malformed('an invalid offset')
  }
  if (typeof totalLines !== 'number' || !Number.isSafeInteger(totalLines) || totalLines < 0) {
    malformed('an invalid totalLines')
  }
  if (typeof version !== 'string' || version.length === 0) malformed('no version')
  if (resolvedAs !== 'literal' && resolvedAs !== 'lines') malformed('an invalid resolved_as')
  if (workspace !== undefined && (typeof workspace !== 'string' || workspace.length === 0)) {
    malformed('an invalid workspace')
  }
  if (!Array.isArray(lines)) malformed('no lines array')
  const entries: unknown[] = lines
  const validated: ReadLine[] = []
  for (const line of entries) {
    if (typeof line !== 'object' || line === null || Array.isArray(line)) {
      malformed('a malformed line')
    }
    const { number, text } = line as Record<string, unknown>
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) {
      malformed('a line without a 1-based number')
    }
    if (typeof text !== 'string') malformed('a line without text')
    validated.push({ number, text })
  }
  return {
    path,
    offset,
    lines: validated,
    totalLines,
    version,
    resolved_as: resolvedAs,
    ...(workspace === undefined ? {} : { workspace }),
  }
}

/**
 * Read one file through its node.
 *
 * @param plan - the resolved node, path, selector, workspace, and window.
 * @param context - the registry/link owner and the running call.
 * @returns the node's window after this side's caps.
 * @throws HarnessError for an unknown node, a wire failure, or a malformed answer.
 */
async function readText(plan: FsReadPlan, { deps, exec }: ReadContext): Promise<FsReadValue> {
  const node = resolveRemoteNode(deps, plan.node)
  // Local authorization comes before the request, so an Agent that was never
  // granted this node learns that without a frame reaching it. The roots travel
  // with the call because only the node can canonicalize a path.
  const grantRoots = grantRootsFor(exec.agent, deps.grants, node.name)
  // Identity is the form plus the literal path, never the selector: a selector
  // is a second candidate for the node, not a second file, and a
  // workspace-relative path is not the absolute path it may resolve to.
  const target = remoteTarget(node, plan)
  const params: FsReadParams = {
    path: plan.path,
    ...(plan.selector === undefined ? {} : { selectorFallback: plan.selector }),
    offset: plan.offset,
    limit: plan.limit,
    ...(plan.workspace === undefined ? {} : { workspace: plan.workspace }),
  }
  let answer: unknown
  try {
    answer = await node.link.request(METHOD_FS_READ, params, {
      deadlineMs: READ_DEADLINE_MS,
      signal: exec.signal,
      grantRoots,
      ...(exec.agent === undefined ? {} : { agent: String(exec.agent.id) }),
    })
  } catch (error) {
    if (isSigilError(error)) {
      // The one negative observation worth recording: the node looked and said the
      // path is not there, which is what authorizes a guarded create. A denial, a
      // timeout, or a dead socket says nothing about presence and is not recorded.
      if (isAbsentPath(error)) deps.ctx.emit('fs/observed', target, { kind: 'absent' }, exec)
      // The node's own code, structured body, and cause survive untouched: `data`
      // is what tells the model which repair applies — a `grant_denied` names the
      // node and reason — and collapsing it into a bare message would lose it.
      throw error
    }
    throw error
  }
  const value = capWindow(readResult(answer, plan.node), plan.limit)
  // A read is the authoritative positive observation: the version it returned is
  // the one a later guarded write or edit compares against.
  deps.ctx.emit('fs/observed', target, { kind: 'present', version: FsVersion(value.version) }, exec)
  return value
}

/**
 * Narrow a replayed value back to the frozen `fs.read` result.
 *
 * Replayed logs carry values this process did not write, so every part is
 * checked rather than assumed; a value that is not a complete filesystem result
 * declines to raw data instead of inventing a window.
 *
 * @param raw - the value handed to render.
 * @returns the validated value, or undefined when it is not one this adapter produced.
 */
function narrow(raw: JsonValue): FsReadValue | undefined {
  const window = narrowWindow(raw)
  if (window === undefined) return undefined
  // The wire field is a workspace name; metadata carries an address, so a
  // replayed value whose workspace is not a name is not a read result.
  if (window.workspace !== undefined && !isWorkspaceName(window.workspace)) return undefined
  const {
    version,
    resolved_as: resolvedAs,
    content_type: contentType,
  } = raw as Record<string, unknown>
  if (contentType !== undefined) return undefined
  if (typeof version !== 'string' || version.length === 0) return undefined
  if (resolvedAs !== 'literal' && resolvedAs !== 'lines') return undefined
  return { ...window, version, resolved_as: resolvedAs }
}

/**
 * The association note a filesystem read appends when the node named a workspace.
 *
 * The envelope above it is the native read format, so the association cannot live
 * inside it without pretending to be file content; it follows as a note that
 * names the copyable `res://ws` address. The second line states what the read did
 * NOT do, because "read a file" and "start a language server" are different
 * events and this resource only ever does the first.
 *
 * @param plan - the filesystem plan the note is about.
 * @param value - the window whose workspace the node reported.
 * @returns the note, or an empty string.
 */
function note(plan: FsReadPlan, value: FsReadValue): string {
  if (value.workspace === undefined) return ''
  const address = formatWorkspacePath({ node: plan.node, name: value.workspace })
  return `\n\nworkspace: ${address}\n(reading a file starts no LSP server; the workspace reports its own service state)`
}

/**
 * The copyable workspace address for the presentation's association field.
 * @param plan - the filesystem plan the address belongs to.
 * @param workspace - the workspace name the node reported.
 * @returns the `res://ws` address.
 */
function workspaceAddress(plan: FsReadPlan, workspace: string): string {
  return formatWorkspacePath({ node: plan.node, name: workspace })
}

/** The reader for each filesystem plan kind. */
const READERS: {
  readonly [Kind in FsResourcePlan['kind']]: (
    plan: Extract<FsResourcePlan, { readonly kind: Kind }>,
    context: ReadContext,
  ) => ReadResultValue | Promise<ReadResultValue>
} = {
  fs: readText,
  'fs-image': readFsImage,
}

/** The replay validator for each filesystem plan kind. */
const NARROWERS: {
  readonly [Kind in FsResourcePlan['kind']]: (
    raw: JsonValue,
    plan: Extract<FsResourcePlan, { readonly kind: Kind }>,
  ) => FsReadValue | ImageReadValue | undefined
} = {
  fs: (raw) => narrow(raw),
  'fs-image': (raw) => narrowImage(raw),
}

/**
 * Read one filesystem resource through the handler its explicit mode selected.
 * @param plan - text or image plan.
 * @param context - registry/link owner and running call.
 * @returns the text or image value.
 */
function readResource(
  plan: FsResourcePlan,
  context: ReadContext,
): ReadResultValue | Promise<ReadResultValue> {
  const reader = READERS[plan.kind] as (
    plan: FsResourcePlan,
    context: ReadContext,
  ) => ReadResultValue | Promise<ReadResultValue>
  return reader(plan, context)
}

/** Validate one replayed filesystem value without inventing a result kind. */
function narrowResource(raw: JsonValue, plan: FsResourcePlan): ReadResultValue | undefined {
  const narrowValue = NARROWERS[plan.kind] as (
    raw: JsonValue,
    plan: FsResourcePlan,
  ) => ReadResultValue | undefined
  return narrowValue(raw, plan)
}

/** The filesystem adapter: text and explicit `:img` images under one root. */
export const fsReadResource: ReadResource<FsResourcePlan> = {
  root: RES_FS_ROOT,
  parse,
  read: readResource,
  narrow: narrowResource,
  note: (plan, value) => (plan.kind === 'fs' && 'version' in value ? note(plan, value) : ''),
  workspaceAddress: (plan, workspace) =>
    plan.kind === 'fs' ? workspaceAddress(plan, workspace) : undefined,
  render: (plan, value) =>
    plan.kind === 'fs-image' && 'image' in value ? renderImage(value) : undefined,
  presentationMeta: (plan, value) =>
    plan.kind === 'fs-image' && 'image' in value ? imagePresentationMeta(value) : undefined,
}
