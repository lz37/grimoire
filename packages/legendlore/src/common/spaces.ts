import { MemoryError } from '#legendlore/common/errors'

export const protocolTag = 'protocol:legendlore:v1'

/** The physical binding is separate: two checkouts can name the same logical set. */
export function memorySpace(tags: readonly string[]): string {
  if (tags.length === 0)
    throw new MemoryError('scope_invalid', 'At least one memory space is required')
  if (tags.length === 1) return tags[0]
  const unique = [...new Set(tags)].sort()
  return unique.length === 1 ? unique[0] : JSON.stringify(unique)
}

/** Singletons retain their durable key; a JSON tuple avoids delimiter collisions. */
export function memoryTags(space: string): string[] {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Composite keys are serialized by memorySpace, not supplied by callers as JSON.
  return space.startsWith('[') ? (JSON.parse(space) as string[]) : [space]
}

export function semanticTags(tags: readonly string[]): string[] {
  const semantic = tags.filter((tag) => tag === 'global' || /^(?:node|project):.+$/u.test(tag))
  return semantic.length < 2 ? semantic : [...new Set(semantic)].sort()
}

export function matchesSpace(
  space: string,
  tags: readonly string[],
  match: 'any' | 'all' = 'any',
): boolean {
  if (!space.startsWith('[')) return tags.includes(space)
  const selected = memoryTags(space)
  return match === 'all'
    ? selected.every((tag) => tags.includes(tag))
    : selected.some((tag) => tags.includes(tag))
}

function component(name: string): string {
  // Hindsight treats * as a glob. Keep path boundaries distinct from component data.
  return encodeURIComponent(name).replaceAll('*', '%2A')
}

/** Remote is a sanitized authority/path from the workspace identity RPC or normalizeGitRemote. */
export function projectSpace(nodeId: string, root: string, remote?: string): string {
  if (remote !== undefined) {
    const slash = remote.indexOf('/')
    const authority = remote.slice(0, slash)
    const path = remote
      .slice(slash + 1)
      .split('/')
      .map(component)
      .join('/')
    return `project:/${authority}/${path}`
  }
  const windows = /^(?:[a-z]:[\\/]|\\\\)/iu.test(root)
  let path = windows ? root.replaceAll('\\', '/').replace(/^\/\/\?\//u, '') : root
  if (windows) path = path.replace(/^([a-z]):/iu, (drive) => drive.toUpperCase())
  if (path.startsWith('/')) path = path.slice(1)
  return `project:/-/${component(nodeId)}/${path.split('/').map(component).join('/')}`
}

/** Mirror weaved's static Git candidates, without running Git or reading a checkout. */
export function normalizeGitRemote(raw: string): string | undefined {
  if (/[\p{Cc}\s\\?#]/u.test(raw) || raw.includes('::')) return undefined
  let host: string
  let path: string
  let port = ''
  if (raw.includes('://')) {
    const url = URL.parse(raw)
    if (!url || (url.protocol !== 'https:' && url.protocol !== 'ssh:')) return undefined
    const rawPath = raw.slice(raw.indexOf('/', raw.indexOf('://') + 3))
    if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)|%2f/iu.test(rawPath)) return undefined
    host = url.hostname.toLowerCase()
    if (url.port && !(url.protocol === 'ssh:' && url.port === '22')) port = `:${url.port}`
    try {
      path = decodeURIComponent(url.pathname.slice(1))
    } catch {
      return undefined
    }
  } else {
    const scp = /^(?:[^@/:]+@)?([^@/:]+):\/*(.+)$/u.exec(raw)
    if (!scp || raw.indexOf(':') === 1 || scp[2].startsWith('~') || scp[2].includes('@'))
      return undefined
    host = scp[1].toLowerCase()
    if (/^(?:https?|ssh|git|file|ftps?|sftp|rsync|ext)$/u.test(host) && !raw.includes('@'))
      return undefined
    path = scp[2]
  }
  if (host.length > 255 || !/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/u.test(host)) return undefined
  path = path.replace(/\/+$/u, '').replace(/\.git$/u, '')
  if (!path.includes('/') || /[\p{Cc}\s\\?#%]/u.test(path)) return undefined
  if (path.split('/').some((part) => !part || part === '.' || part === '..')) return undefined
  return `${host}${port}/${path}`
}
