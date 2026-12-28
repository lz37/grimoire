import { METHOD_FS_WRITE } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { GLOBAL_BODY_MAX_BYTES } from '#arcanist/domain/global'
import { resourceAddress } from '#arcanist/resources/paths'

import type { FsWriteParams, FsWriteResult } from 'sigil'

import type {
  ResourceAddress,
  ResourceSelection,
  ScopedResourceOperations,
} from '#arcanist/resources/types'
import type { RuntimePorts } from '#arcanist/runtime/types'

interface Writer {
  readonly ports: Pick<RuntimePorts, 'rpc' | 'global'>
  readonly operations: ScopedResourceOperations
  readonly agentId: string
}

/** A user edit presents its own version; it never consumes or grants Agent read evidence. */
export async function writeResourceDefinition(
  { ports, operations, agentId }: Writer,
  resource: ResourceAddress,
  text: string,
  expected: string | null,
  signal: AbortSignal,
): Promise<{ selection: ResourceSelection; text: string }> {
  if (Buffer.byteLength(text) > GLOBAL_BODY_MAX_BYTES) {
    throw new CoreError('result_too_large', 'Definition exceeds the 64 KiB editor limit')
  }
  const { source, kind, name } = resource
  const address = resourceAddress(source, kind, name)
  const { path } = address
  if (source.kind === 'global') {
    await operations.check(source, signal)
    const { updatedAt } = await ports.global.write(path, text, expected)
    return { selection: { ...address, version: String(updatedAt) }, text }
  }
  if (expected === null) await operations.check(source, signal)
  else await operations.checkResourcePath(source, path, signal)
  const workspace = source.kind === 'workspace' ? { workspace: source.workspace } : {}
  const result = await ports.rpc.request<FsWriteResult>(
    source.node,
    METHOD_FS_WRITE,
    {
      ...workspace,
      path,
      content: text,
      precondition:
        expected === null
          ? {
              kind: 'resource_absent',
              ...(source.kind === 'directory'
                ? { project: { path: source.root, version: source.rootVersion } }
                : {}),
            }
          : { kind: 'explicit_version', version: expected },
    } satisfies FsWriteParams,
    {
      agent: agentId,
      signal,
      beforeSend: () => operations.checkBinding(source, signal),
      binding: {
        node_id: source.nodeId,
        ...(source.kind === 'workspace' ? { ...workspace, registration: source.registration } : {}),
      },
    },
  )
  let selection: ResourceSelection = { ...address, version: result.version }
  if (source.kind === 'directory' && expected === null) {
    if (result.project_version === undefined) {
      throw new CoreError(
        'upstream_error',
        'Definition was created; rediscover the project to edit it',
      )
    }
    selection = { ...selection, source: { ...source, rootVersion: result.project_version } }
  }
  return { selection, text: result.after }
}
