/**
 * `res://fs` paths, reduced to the target-native path one node will open.
 *
 * This milestone resolves exactly one form: `res://fs/<node>/abs/<tail>`. The
 * tail is opaque — no percent decoding, no Unicode normalization, no `..`
 * collapsing — because the target filesystem, not this process, decides what a
 * character sequence means. Only two things are refused here: NUL, which is
 * never a legal path on any target, and the Windows `\\?\` long-path prefix,
 * which the frozen contract does not support.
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
 * path is absent does the selector apply. Only selector suffixes recognized
 * here are split off — anything else stays part of the literal path, because a
 * guess about an unknown suffix would corrupt a real filename.
 */
import { isNodeName } from './res-path.js'

/** Root of the target-filesystem namespace. */
export const RES_FS_ROOT = 'res://fs'

/** The workspace-relative form; resolved in M2, never here. */
export const FS_FORM_WS = 'ws'

/** The only form this milestone resolves. */
export const FS_FORM_ABS = 'abs'

/** Why a `res://fs` path was refused. */
export type FsPathReason =
  | 'not_fs'
  | 'node_missing'
  | 'node_invalid'
  | 'form_missing'
  | 'form_unsupported'
  | 'path_empty'
  | 'path_nul'
  | 'path_long_prefix'

/** One resolved remote file path. */
export interface FsPathTarget {
  /** Registry name of the node that owns the path. */
  readonly node: string
  /** Target-native absolute path, exactly as the node should resolve it. */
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

/** One path with its selector split off. */
export interface PathSelector {
  /** The path without the selector. */
  readonly path: string
  /** The raw suffix, including its leading colon. */
  readonly selector: string
}

/** A trailing colon whose remainder has no slash, so a drive colon never matches. */
const SELECTOR_SUFFIX = /:([^/:]*)$/u
const RAW = /^:raw$/u
const OPEN = /^:$/u
const TAIL = /^:-(\d+)$/u
const ONE_LINE = /^:(\d+)$/u
const RANGE = /^:(\d+)-(\d+)$/u
const FROM = /^:(\d+)-$/u
const COUNT = /^:(\d+)\+(\d+)$/u
/** A bare drive letter starts an absolute Windows path; anything else is POSIX. */
const DRIVE = /^[A-Za-z]:/u
const LONG_PREFIX_UNIX = '//?/'
const LONG_PREFIX_WINDOWS = '\\\\?\\'

/**
 * Whether every decimal group in a recognized selector form is a usable number.
 * @param selector - a suffix already known to match one numeric form.
 * @returns whether each group is a safe integer of at least 1.
 */
function numbers(selector: string): boolean {
  const groups = selector
    .slice(1)
    .split(/[+-]/u)
    .filter((group) => group.length > 0)
  return groups.every((group) => {
    const parsed = Number(group)
    return Number.isSafeInteger(parsed) && parsed >= 1
  })
}

/** {@link numbers} for the single-number forms (`:N`, `:A-`, `:-N`). */
function number(selector: string): boolean {
  return numbers(selector)
}

/**
 * Split a recognized `:selector` suffix off a path.
 *
 * Only the forms the contract documents are split: `:raw`, a bare `:`, a single
 * line, `:A-B`, `:A+count`, `:A-`, and `:-count`. A suffix that does not parse
 * stays in the path, so the node reports it as the literal filename it is.
 *
 * What the selector NAMES is deliberately not computed here: the node applies
 * it only after the literal path is absent, and the literal path must be read
 * with exactly the window the model requested. Turning the suffix into an
 * `offset`/`limit` on this side would let a filename like `notes.txt:2-3` steal
 * its own file's window.
 *
 * @param value - the path as the model wrote it.
 * @returns the split path and selector, or undefined when none was recognized.
 */
export function parsePathSelector(value: string): PathSelector | undefined {
  const match = SELECTOR_SUFFIX.exec(value)
  if (match === null) return undefined
  const path = value.slice(0, match.index)
  if (path.length === 0) return undefined
  const selector = match[0]
  if (RAW.test(selector) || OPEN.test(selector)) return { path, selector }
  // Every remaining form is digits in fixed positions; a zero is not a line or
  // a count, so the suffix falls through to the literal filename it may be.
  if (TAIL.test(selector) || ONE_LINE.test(selector) || FROM.test(selector)) {
    return number(selector) ? { path, selector } : undefined
  }
  if (COUNT.test(selector) || RANGE.test(selector)) {
    return numbers(selector) ? { path, selector } : undefined
  }
  return undefined
}

/** One refusal, with a detail the model can act on. */
function refuse(reason: FsPathReason, detail: string): FsPathResult {
  return { ok: false, reason, detail }
}

/**
 * Parse one `res://fs/<node>/abs/...` path.
 * @param value - the path as the model wrote it, with no selector split off.
 * @returns the node and the target-native path, or the refusal.
 */
export function parseFsPath(value: string): FsPathResult {
  if (value.includes('\0')) return refuse('path_nul', 'a path may not contain a NUL byte')
  if (!value.startsWith(`${RES_FS_ROOT}/`)) {
    return refuse(
      'not_fs',
      value === RES_FS_ROOT
        ? 'res://fs names the filesystem namespace, not a file; address a file as res://fs/<node>/abs/...'
        : `only res://fs/<node>/abs/... addresses a remote file, not ${JSON.stringify(value)}`,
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
    return refuse(
      'form_unsupported',
      'res://fs/<node>/ws/... needs a registered workspace, which this milestone does not resolve; use res://fs/<node>/abs/...',
    )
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

/**
 * Address one resolved target the way the model writes it.
 *
 * This is the inverse of {@link parseFsPath} for display only: the tail is put
 * back after `abs/` exactly as parsed, so a POSIX path loses and regains one
 * slash, a drive path keeps its letter, and a UNC path regains its second
 * slash. Nothing here decides what the path means — the node does — and a
 * caller never uses the result to address a file, only to name one.
 *
 * @param target - a resolved node and target-native path.
 * @returns the `res://fs/<node>/abs/<tail>` spelling of that target.
 */
export function formatFsPath(target: FsPathTarget): string {
  const tail = target.path.startsWith('/') ? target.path.slice(1) : target.path
  return `${RES_FS_ROOT}/${target.node}/${FS_FORM_ABS}/${tail}`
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
