import { NODE_NAME_REGEX } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'

import type { Json } from '#arcanist/domain/errors'

/**
 * Where one call runs.
 *
 * One target string addresses exactly one of three places: the `global` virtual
 * node, a real node's node-global layer, or one opened workspace. The workspace
 * spelling carries no node; a workspace name is unique in the host catalog, so
 * `ws:<name>` decides the node on its own.
 */
export type Target =
  | { readonly kind: 'global' }
  | { readonly kind: 'node'; readonly node: string }
  | { readonly kind: 'workspace'; readonly workspace: string }

/** The three kinds a `TargetParameter.kinds` declaration can allow. */
export type TargetKind = Target['kind']

/** Every kind, in declaration order. */
export const TARGET_KINDS: readonly TargetKind[] = ['global', 'node', 'workspace']

/** The name the global virtual node owns; a real node may never use it. */
const GLOBAL_NODE = 'global'

/** Node aliases and workspace aliases share the registry name alphabet. */
const NAME = new RegExp(NODE_NAME_REGEX)

/**
 * Where one workspace name lives, as far as the host mirror knows.
 *
 * The mirror covers offline bindings too, so `unknown` means "no node reports
 * this name", not "the node is offline". `unique` is the normal state; several
 * nodes reporting one name is a transient fault the caller must not paper over.
 */
export type WorkspaceLocation =
  | {
      readonly kind: 'unique'
      readonly node: string
      readonly path: string
      readonly nodeId?: string
      readonly registration?: string
    }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'ambiguous'; readonly nodes: readonly string[] }

/** What target authorization needs: a synchronous, global-unique workspace lookup. */
export interface WorkspaceLocator {
  locate(workspace: string): WorkspaceLocation
}

/** One target whose workspace identity has been decided. */
export type ResolvedTarget =
  | { readonly kind: 'global' }
  | { readonly kind: 'node'; readonly node: string }
  | { readonly kind: 'workspace'; readonly node: string; readonly workspace: string }

/** Build one `target_invalid` failure; callers throw it so every path terminates. */
function invalidTarget(
  reason: string,
  message: string,
  extra: Readonly<Record<string, Json>> = {},
): CoreError {
  return new CoreError('target_invalid', message, { reason, ...extra })
}

/** The wire spelling of one target. */
export function formatTarget(target: Target): string {
  if (target.kind === 'global') return GLOBAL_NODE
  if (target.kind === 'node') return `node:${target.node}`
  return `ws:${target.workspace}`
}

/** Apply the registry name rule, plus the dot segments no alias may be. */
function assertName(raw: string, name: string, kind: 'node' | 'workspace'): void {
  if (name.length === 0) {
    throw invalidTarget('malformed_target', `${kind} name is empty`, { target: raw })
  }
  if (name === '.' || name === '..') {
    throw invalidTarget('malformed_target', `${kind} name must not be a dot segment`, {
      target: raw,
    })
  }
  if (!NAME.test(name)) {
    throw invalidTarget('malformed_target', `${kind} name must match ${NODE_NAME_REGEX}`, {
      target: raw,
    })
  }
}

/** Parse one target string without any kind restriction. */
function parseShape(input: unknown): Target {
  if (typeof input !== 'string') {
    throw invalidTarget('malformed_target', 'target must be a string', {
      received: typeof input,
    })
  }
  if (input === GLOBAL_NODE) return { kind: 'global' }
  if (input.startsWith('node:')) {
    const node = input.slice('node:'.length)
    assertName(input, node, 'node')
    if (node === GLOBAL_NODE) {
      // `global` names the virtual node; a real node can never hold that alias.
      throw invalidTarget('malformed_target', 'global is reserved; address it as `global`', {
        target: input,
      })
    }
    return { kind: 'node', node }
  }
  if (input.startsWith('ws:')) {
    const workspace = input.slice('ws:'.length)
    assertName(input, workspace, 'workspace')
    return { kind: 'workspace', workspace }
  }
  throw invalidTarget('malformed_target', 'target must be global, node:<node>, or ws:<workspace>', {
    target: input,
  })
}

/** Refuse a target whose kind this call does not accept. */
export function assertTargetKind(target: Target, allowedKinds: readonly TargetKind[]): Target {
  if (!allowedKinds.includes(target.kind)) {
    throw new CoreError('target_invalid', `${formatTarget(target)} is not a valid target here`, {
      reason: 'kind_not_allowed',
      kind: target.kind,
      allowed: [...allowedKinds],
    })
  }
  return target
}

/**
 * Parse one target string.
 *
 * Only `global`, `node:<name>` and `ws:<name>` exist. An unknown prefix, an
 * empty name, a name outside the registry alphabet, or a kind the caller's
 * declaration does not allow is `target_invalid`. Nothing is trimmed, renamed or
 * defaulted: a malformed target never silently becomes a different target.
 */
export function parseTarget(
  input: unknown,
  allowedKinds: readonly TargetKind[] = TARGET_KINDS,
): Target {
  return assertTargetKind(parseShape(input), allowedKinds)
}

/**
 * Resolve one call's target: an explicit target entirely replaces the default.
 *
 * The two never merge — an explicit `node:` keeps no workspace from the default,
 * and an explicit `ws:` keeps no node — so the address the caller wrote is the
 * address that runs. Missing both is `target_invalid`.
 */
export function selectTarget(
  explicit: string | undefined,
  fallback: Target | undefined,
  allowedKinds: readonly TargetKind[] = TARGET_KINDS,
): Target {
  if (explicit !== undefined) return parseTarget(explicit, allowedKinds)
  if (fallback !== undefined) return assertTargetKind(fallback, allowedKinds)
  throw invalidTarget('target_missing', 'pass target or set a default target')
}
