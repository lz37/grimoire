/**
 * `res://fs` paths, reduced to the path one node will open.
 *
 * Two forms exist, and the form decides who resolves the path.
 *
 * `res://fs/<node>/abs/<tail>` names a target-native absolute path. The tail is
 * opaque — no percent decoding, no Unicode normalization, no `..` collapsing —
 * because the target filesystem, not this process, decides what a character
 * sequence means. Only two things are refused here: NUL, which is never a legal
 * path on any target, and the Windows `\\?\` long-path prefix, which the frozen
 * contract does not support.
 *
 * `res://fs/<node>/ws/<workspace>/<tail>` names a path relative to one
 * workspace root the node holds. The tail stays opaque for the same reason, but
 * here a wrong guess is not merely wrong — it would escape the workspace the
 * model asked for — so the refusals are the ones a relative path can be checked
 * against without knowing the target: NUL, an absolute head (`/`, `\`, a drive
 * letter), and any `..` segment. `.` is left alone: it is a legal relative path
 * and the node, not this side, decides what it means. The workspace name must be
 * a resource name, because it also has to parse back out of `res://ws`.
 *
 * The three absolute shapes fall out of one rule: the tail already is the path
 * minus the URI's leading `/`, so a POSIX path gains one leading slash
 * (`abs/home/x` → `/home/x`), a drive path keeps its letter (`abs/C:/work` →
 * `C:/work`), and a UNC path gains its second slash back (`abs//nas/share/x` →
 * `//nas/share/x`). `abs` is interpreted by the target node's OS; whether `C:`
 * is a drive there is the node's judgment, not ours.
 *
 * A trailing `:selector` is split off the whole path before the parse and sent
 * as the node's `selectorFallback`. The node opens the literal path first, so a
 * file genuinely named `notes:12` still reads as itself; only when the literal
 * path is absent does the selector apply. The grammar itself lives in sigil, so
 * every readable resource splits the same forms; anything unrecognized stays
 * part of the literal path, because a guess about an unknown suffix would
 * corrupt a real filename.
 */
import { isNodeName, isWorkspaceName, parsePathSelector } from 'sigil'

/** Root of the target-filesystem namespace. */
export const RES_FS_ROOT = 'res://fs'

/** The workspace-relative form: the node resolves the tail inside a workspace. */
export const FS_FORM_WS = 'ws'

/** The absolute form: the tail is the whole path. */
export const FS_FORM_ABS = 'abs'

/** Why a `res://fs` path was refused. */
export type FsPathReason =
  | 'not_fs'
  | 'node_missing'
  | 'node_invalid'
  | 'form_missing'
  | 'workspace_invalid'
  | 'path_empty'
  | 'path_nul'
  | 'path_absolute'
  | 'path_traversal'
  | 'path_long_prefix'

/** One resolved remote file path. */
export interface FsPathTarget {
  /** Registry name of the node that owns the path. */
  readonly node: string
  /**
   * Workspace name the path is relative to, or absent for the absolute form.
   * It travels as the request's `workspace`, which is what makes `path`
   * workspace-relative instead of target-native absolute.
   */
  readonly workspace?: string
  /**
   * Target-native absolute path for the `abs` form, or the workspace-relative
   * path for the `ws` form, exactly as the model wrote it.
   */
  readonly path: string
}

/** One resolved read target: a path plus the selector split off it. */
export interface FsReadTarget extends FsPathTarget {
  /**
   * Raw `:...` suffix, including its colon, when one was recognized. It is a
   * fallback candidate for the node, never a request window: the literal path
   * is read with the window the model asked for.
   */
  readonly selector?: string
}

/** Parse result: a target, or the reason the value is not one. */
export type FsPathResult =
  | { readonly ok: true; readonly target: FsPathTarget }
  | { readonly ok: false; readonly reason: FsPathReason; readonly detail: string }

/** Parse result for a read path, which may carry a selector. */
export type FsReadPathResult =
  | { readonly ok: true; readonly target: FsReadTarget }
  | { readonly ok: false; readonly reason: FsPathReason; readonly detail: string }

/** A bare drive letter starts an absolute Windows path; anything else is POSIX. */
const DRIVE = /^[A-Za-z]:/u
const LONG_PREFIX_UNIX = '//?/'
const LONG_PREFIX_WINDOWS = '\\\\?\\'

/** One refusal, with a detail the model can act on. */
function refuse(reason: FsPathReason, detail: string): FsPathResult {
  return { ok: false, reason, detail }
}

/** A head that makes a Windows or POSIX path absolute, which a relative tail may not be. */
const ABSOLUTE_HEAD = /^(?:[/\\]|[A-Za-z]:)/u

/** Any `..` segment climbs out of the workspace, under either separator. */
const PARENT_SEGMENT = /(?:^|[\\/])\.\.(?:[\\/]|$)/u

/**
 * Parse one `res://fs/<node>/ws/<workspace>/...` path.
 *
 * The workspace name is checked against the same resource alphabet it must
 * parse back out of, and the tail is refused only for what a relative path can
 * be refused for without knowing the target: NUL, an absolute head, and a `..`
 * segment. Everything else — including `.`, doubled separators, spaces, and
 * CJK — is the node's to interpret inside the workspace it already holds, which
 * is the point of addressing the workspace instead of a machine path.
 *
 * @param node - the node whose workspace this is.
 * @param after - everything after `ws/`, still URI-spelled.
 * @returns the node, workspace, and relative path, or the refusal.
 */
function parseWorkspaceForm(
  node: string,
  after: string,
  allowWorkspaceRoot: boolean,
): FsPathResult {
  const nameEnd = after.indexOf('/')
  if (nameEnd < 0) {
    if (allowWorkspaceRoot && isWorkspaceName(after)) {
      return { ok: true, target: { node, workspace: after, path: '.' } }
    }
    return refuse(
      'path_empty',
      'ws/ needs a workspace name and a relative path, as in res://fs/<node>/ws/<workspace>/src/a.ts',
    )
  }
  const workspace = after.slice(0, nameEnd)
  if (!isWorkspaceName(workspace)) {
    return refuse(
      'workspace_invalid',
      `${JSON.stringify(workspace)} is not a workspace name; names are lowercase letters, digits, ".", "_" and "-", with no wildcards or slashes`,
    )
  }
  const tail = after.slice(nameEnd + 1)
  if (tail.length === 0) {
    if (allowWorkspaceRoot) return { ok: true, target: { node, workspace, path: '.' } }
    return refuse(
      'path_empty',
      `ws/${workspace}/ needs a relative path after it; use ws/${workspace}/. for the workspace root`,
    )
  }
  if (tail.includes('\0')) return refuse('path_nul', 'a path may not contain a NUL byte')
  if (ABSOLUTE_HEAD.test(tail)) {
    return refuse(
      'path_absolute',
      `ws/${workspace}/ takes a path relative to the workspace root, not the absolute path ${JSON.stringify(tail)}; use res://fs/<node>/abs/... for an absolute path`,
    )
  }
  if (PARENT_SEGMENT.test(tail)) {
    return refuse(
      'path_traversal',
      `ws/${workspace}/ may not contain a ".." segment: a workspace-relative path stays inside its root, so name the path as the node sees it inside ${workspace}`,
    )
  }
  return { ok: true, target: { node, workspace, path: tail } }
}

/**
 * Parse one `res://fs/<node>/abs/...` or `res://fs/<node>/ws/<workspace>/...` path.
 * @param value - the path as the model wrote it, with no selector split off.
 * @returns the node and the resolved path, or the refusal.
 */
function parseFsPathWithRoot(value: string, allowWorkspaceRoot: boolean): FsPathResult {
  if (value.includes('\0')) return refuse('path_nul', 'a path may not contain a NUL byte')
  if (!value.startsWith(`${RES_FS_ROOT}/`)) {
    return refuse(
      'not_fs',
      value === RES_FS_ROOT
        ? 'res://fs names the filesystem namespace, not a file; address a file as res://fs/<node>/abs/... or res://fs/<node>/ws/<workspace>/...'
        : `only res://fs addresses a remote file, not ${JSON.stringify(value)}`,
    )
  }
  const rest = value.slice(RES_FS_ROOT.length + 1)
  const nodeEnd = rest.indexOf('/')
  if (nodeEnd <= 0) {
    return refuse('node_missing', 'res://fs/<node>/abs/... needs a node name after res://fs/')
  }
  const node = rest.slice(0, nodeEnd)
  if (!isNodeName(node)) {
    return refuse(
      'node_invalid',
      `${JSON.stringify(node)} is not a node name; names are lowercase letters, digits, ".", "_" and "-", with no wildcards`,
    )
  }
  const after = rest.slice(nodeEnd + 1)
  const formEnd = after.indexOf('/')
  const form = formEnd < 0 ? after : after.slice(0, formEnd)
  if (form === FS_FORM_WS) {
    return parseWorkspaceForm(node, formEnd < 0 ? '' : after.slice(formEnd + 1), allowWorkspaceRoot)
  }
  if (form !== FS_FORM_ABS) {
    return refuse(
      'form_missing',
      `res://fs/<node>/ has exactly two forms, ws/ and abs/, so ${JSON.stringify(form)} is neither`,
    )
  }
  const tail = formEnd < 0 ? '' : after.slice(formEnd + 1)
  if (tail.length === 0) {
    return refuse(
      'path_empty',
      'abs/ needs a target path after it, as in res://fs/<node>/abs/home/me/file',
    )
  }
  if (tail.includes('\0')) return refuse('path_nul', 'a path may not contain a NUL byte')
  const path = DRIVE.test(tail) ? tail : `/${tail}`
  // The prefix is refused where a target would see it: at the tail's start (the
  // URI puts the tail after `abs/`, so backslash spellings arrive intact) and in
  // the resolved path's own spelling for the forward-slash form.
  if (
    tail.startsWith(LONG_PREFIX_WINDOWS) ||
    path.startsWith(LONG_PREFIX_WINDOWS) ||
    path.startsWith(LONG_PREFIX_UNIX)
  ) {
    return refuse(
      'path_long_prefix',
      `the ${JSON.stringify(LONG_PREFIX_WINDOWS)} long-path prefix is not supported; drop it and pass the plain absolute path`,
    )
  }
  return { ok: true, target: { node, path } }
}

/** Parse a file target; workspace files require a non-empty relative tail. */
export function parseFsPath(value: string): FsPathResult {
  return parseFsPathWithRoot(value, false)
}

/**
 * Parse a shell working directory. A bare workspace address, with or without a
 * trailing slash, names its root and is sent as the relative path `.`.
 */
export function parseFsWorkdirPath(value: string): FsPathResult {
  return parseFsPathWithRoot(value, true)
}

/**
 * Parse a search root. A search may root at a workspace itself — the node then
 * walks the whole workspace — so a bare or trailing-slash workspace address
 * resolves to the relative path `.`, exactly as a shell working directory does,
 * while an `abs/` root must still name a concrete path.
 *
 * @param value - the `res://fs` root as the model wrote it.
 * @returns the node, workspace, and root path, or the refusal.
 */
export function parseFsSearchPath(value: string): FsPathResult {
  return parseFsWorkdirPath(value)
}

/**
 * Address one resolved target the way the model writes it.
 *
 * This is the inverse of {@link parseFsPath} for display only, and it keeps the
 * form it was given: a workspace-relative target stays `ws/<workspace>/...`,
 * never rewritten into an `abs/` path this side cannot know, and an absolute
 * target is put back after `abs/` exactly as parsed, so a POSIX path loses and
 * regains one slash, a drive path keeps its letter, and a UNC path regains its
 * second slash. Nothing here decides what the path means — the node does — and
 * a caller never uses the result to address a file, only to name one.
 *
 * @param target - a resolved node and its absolute or workspace-relative path.
 * @returns the `res://fs` spelling of that target, in the form it was parsed from.
 */
export function formatFsPath(target: FsPathTarget): string {
  const base = `${RES_FS_ROOT}/${target.node}`
  if (target.workspace !== undefined) {
    return `${base}/${FS_FORM_WS}/${target.workspace}/${target.path}`
  }
  const tail = target.path.startsWith('/') ? target.path.slice(1) : target.path
  return `${base}/${FS_FORM_ABS}/${tail}`
}

/**
 * Parse one `read` path: a `res://fs` absolute path plus an optional selector.
 * @param value - the path as the model wrote it.
 * @returns the node, target-native path, and the raw selector when one was split off.
 */
export function parseFsReadPath(value: string): FsReadPathResult {
  if (value.includes('\0')) {
    return { ok: false, reason: 'path_nul', detail: 'a path may not contain a NUL byte' }
  }
  const split = parsePathSelector(value)
  const parsed = parseFsPath(split?.path ?? value)
  if (!parsed.ok) return parsed
  return {
    ok: true,
    target: {
      ...parsed.target,
      ...(split === undefined ? {} : { selector: split.selector }),
    },
  }
}
