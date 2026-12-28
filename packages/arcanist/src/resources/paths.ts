import { CoreError } from '#arcanist/domain/errors'
import {
  globalCommandPath,
  globalDirectoryPath,
  globalFilePath,
  globalSkillManifestPath,
} from '#arcanist/domain/global'
import { isAbsolutePath } from '#arcanist/domain/path'
import { parseTarget } from '#arcanist/domain/target'

import type {
  ResourceAddress,
  ResourceKind,
  ResourceProvenance,
  ResourceReference,
  ResourceSelector,
  ResourceSource,
} from '#arcanist/resources/types'
import type { Origin } from '#arcanist/runtime/result-index'

const WINDOWS_ROOT = /^(?:[a-zA-Z]:[\\/]|\\\\)/u
const SPECIAL_WINDOWS_ROOT = /^(?:\\\\|\/\/)[?.][\\/]/u

export function assertResourceSelector(selector: ResourceSelector): void {
  const target = selector.target === undefined ? undefined : parseTarget(selector.target)
  if (selector.from === undefined) return
  if (target?.kind !== 'node') {
    throw new CoreError('target_invalid', '--from requires an explicit node target', {
      reason: 'resource_from_target',
    })
  }
  const path = selector.from
  if (
    !isAbsolutePath(path) ||
    path.includes('\0') ||
    SPECIAL_WINDOWS_ROOT.test(path) ||
    path.split(WINDOWS_ROOT.test(path) ? /[\\/]/u : '/').includes('..')
  ) {
    throw new CoreError('path_invalid', '--from must be an absolute project directory', {
      reason: 'resource_from_path',
      path,
    })
  }
}

export function definitionPath(kind: ResourceKind, name: string): string {
  const path = kind === 'skill' ? globalSkillManifestPath(name) : globalCommandPath(name)
  if (path !== undefined) return path
  throw new CoreError('path_invalid', `invalid ${kind} resource name`, {
    reason: 'resource_name_invalid',
    name,
  })
}

/** Normalize separators only when the path is known to come from a Windows node. */
export function resourcePathSpelling(root: string, path: string): string {
  return WINDOWS_ROOT.test(root) ? path.replaceAll('\\', '/') : path
}

function joinRoot(root: string, path: string): string {
  if (WINDOWS_ROOT.test(root)) {
    return `${root.replace(/[\\/]+$/u, '')}\\${path.replaceAll('/', '\\')}`
  }
  return `${root.replace(/\/+$/u, '')}/${path}`
}

export function agentResourcePath(source: ResourceSource, relativePath: string): string {
  switch (source.kind) {
    case 'global':
      return relativePath
    case 'workspace':
      return `.agents/${relativePath}`
    case 'node':
      return joinRoot(source.root, relativePath)
    case 'directory':
      return joinRoot(source.root, `.agents/${relativePath}`)
  }
}

export function resourceAddress(
  source: ResourceSource,
  kind: ResourceKind,
  name: string,
): ResourceAddress {
  const relativePath = definitionPath(kind, name)
  return {
    source,
    target: source.target,
    kind,
    name,
    path: agentResourcePath(source, relativePath),
    relativePath,
    ...(source.kind === 'global' ? {} : { root: source.root }),
  }
}

/** Resolve a path within the agents directory or relative to one exact definition. */
export function resolveResourceReference(
  base: ResourceSource | ResourceAddress,
  relativePath: string,
): ResourceReference {
  const source = 'source' in base ? base.source : base
  const relative = relativePath.startsWith('./') ? relativePath.slice(2) : relativePath
  const path =
    'source' in base
      ? `${base.relativePath.slice(0, base.relativePath.lastIndexOf('/') + 1)}${relative}`
      : relative
  if (
    relative.length > 0 &&
    relative !== '.' &&
    (globalFilePath(path) !== undefined || globalDirectoryPath(path) === path)
  ) {
    return { target: source.target, path: agentResourcePath(source, path) }
  }
  throw new CoreError('path_invalid', 'resource reference must stay under its source directory', {
    reason: 'resource_reference_invalid',
    path: relativePath,
  })
}

export function resourceProvenance(address: ResourceAddress): ResourceProvenance {
  const { source, kind, name, target, relativePath, path } = address
  return {
    kind,
    name,
    target,
    path: source.kind === 'directory' ? `.agents/${relativePath}` : path,
    relativePath,
    ...(source.kind === 'global' ? {} : { node: source.node }),
    ...(source.kind === 'workspace' || source.kind === 'directory' ? { root: source.root } : {}),
  }
}

/** Dispatch pin for normal filesystem operations after deriving a write address. */
export function resourceTargetOrigin(source: ResourceSource): Origin {
  if (source.kind === 'global') return { target: source.target }
  return {
    target: source.target,
    nodeId: source.nodeId,
    storeId: source.storeId,
    ...(source.kind === 'workspace'
      ? { root: source.root, registration: source.registration }
      : {}),
  }
}
