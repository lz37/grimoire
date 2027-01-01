import {
  CoreError,
  resolveResourceReference,
  resourceAddress,
  resourceTargetOrigin,
} from 'arcanist'
import { MAX_PROGRAM_BYTES } from 'sigil'

import type {
  CallContext,
  Produced,
  ResolvedTarget,
  ResourceCatalog,
  ResourceSource,
} from 'arcanist'

export type ResourceFamily = 'skill' | 'command'

export type ResourceCatalogFactory = (input: {
  readonly agentId: string
  readonly targets: () => readonly string[]
  readonly checkOrigin: () => void
  readonly allowTarget?: (target: ResolvedTarget) => boolean
}) => ResourcePort

interface ResourcePort {
  readonly catalog: ResourceCatalog
  checkResourcePath(source: ResourceSource, path: string, signal?: AbortSignal): Promise<void>
}

type Files = NonNullable<NonNullable<CallContext['bridge']>['files']>
type Input = Record<string, unknown>

interface ResourceCall extends ResourcePort {
  readonly signal: AbortSignal
  query<T>(load: () => Promise<T>): Promise<T>
  execute(adapter: string, target: string, args: Input, files: Files): Promise<Produced>
}

interface Proof {
  readonly version: string
  readonly bytes: number
  readonly sequence: number
}

interface LayerProofs {
  readonly entries: Map<string, Proof>
  bytes: number
}

/** Versions are scoped to one live shell call or job, and never shared with the SDK. */
export class CommandResources {
  readonly #layers = new Map<string, LayerProofs>()
  #sequence = 0

  async invoke(
    call: ResourceCall,
    family: ResourceFamily,
    verb: string,
    adapter: string,
    target: string | undefined,
    { name, file, ...args }: Input,
  ): Promise<Produced> {
    if (verb === 'ls') return call.query(() => discover(call, family))
    if (typeof name !== 'string') throw new CoreError('bad_frame', 'A definition name is required')
    if (file !== undefined && typeof file !== 'string') {
      throw new CoreError('bad_frame', 'A skill attachment path must be a string')
    }
    const group = verb === 'delete' && family === 'skill' && file === undefined
    if (verb === 'delete' && file === 'SKILL.md') {
      throw new CoreError('path_invalid', 'Remove the skill by name, not its SKILL.md')
    }
    // A later command's observation cannot authorize this one while it waits for I/O.
    const cutoff = this.#sequence
    const { source, address, path, version, createParents } = await call.query(async () => {
      const selectedSource = await call.catalog.source({ target: target!, signal: call.signal })
      const definition = resourceAddress(selectedSource, family, name)
      const selectedPath = (
        group
          ? resolveResourceReference(selectedSource, `skills/${name}`)
          : file === undefined
            ? definition
            : resolveResourceReference(definition, file)
      ).path
      const observed = this.#layers.get(definition.target)?.entries.get(selectedPath)
      const observedVersion =
        observed !== undefined && observed.sequence <= cutoff ? observed.version : null
      const guardedCreate =
        verb === 'write' &&
        observedVersion === null &&
        (selectedSource.kind === 'node' || selectedSource.kind === 'workspace')
      // The guarded create checks both ancestry and final-name absence at the node.
      if (!guardedCreate) {
        await call.checkResourcePath(
          selectedSource,
          group ? definition.path : selectedPath,
          call.signal,
        )
      }
      return {
        source: selectedSource,
        address: definition,
        path: selectedPath,
        version: observedVersion,
        createParents: guardedCreate,
      }
    })
    const layer = address.target
    const versions = this.#versions(layer)
    const removal =
      verb === 'delete'
        ? removalEvidence(versions.entries, path, group ? address.path : path, group, cutoff)
        : undefined
    const proof: Files = {
      origin: resourceTargetOrigin(source),
      observations: {
        get: (_scope, key) => versions.entries.get(key)?.version,
        record: (_scope, key, observedVersion) => this.#record(versions, key, observedVersion),
        clear: () => {
          this.#layers.delete(layer)
        },
      },
      ...(verb === 'write' || verb === 'edit' ? { version } : {}),
      ...(createParents ? { createParents: true as const } : {}),
      ...(removal === undefined ? {} : { removal }),
    }
    const output = await call.execute(
      adapter,
      layer,
      { ...args, path, ...(group && layer !== 'global' ? { recursive: true } : {}) },
      proof,
    )
    const { value, text } = output
    // The global file's direct value contains coordinates, not a second copy of the text page.
    if (
      verb === 'read' &&
      text !== undefined &&
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      !Object.hasOwn(value, 'text')
    ) {
      return { ...output, value: { ...value, text } }
    }
    return output
  }

  #versions(target: string): LayerProofs {
    let versions = this.#layers.get(target)
    if (versions === undefined) {
      versions = { entries: new Map(), bytes: 0 }
      this.#layers.set(target, versions)
    }
    return versions
  }

  #record(versions: LayerProofs, path: string, version: string | null): void {
    const { entries } = versions
    versions.bytes -= entries.get(path)?.bytes ?? 0
    entries.delete(path)
    if (version === null) return
    const bytes = 128 + 2 * (path.length + version.length)
    if (bytes > MAX_PROGRAM_BYTES) return
    for (const [oldest, proof] of entries) {
      if (versions.bytes + bytes <= MAX_PROGRAM_BYTES) break
      versions.bytes -= proof.bytes
      entries.delete(oldest)
    }
    entries.set(path, { version, bytes, sequence: ++this.#sequence })
    versions.bytes += bytes
  }
}

function removalEvidence(
  versions: ReadonlyMap<string, Proof>,
  path: string,
  observed: string,
  group: boolean,
  cutoff: number,
): NonNullable<Files['removal']> {
  const observedProof = versions.get(observed)
  if (observedProof === undefined || observedProof.sequence > cutoff) {
    throw new CoreError(
      'precondition_failed',
      `Read ${observed} in this shell call before deleting it`,
      {
        reason: 'not_observed',
      },
    )
  }
  if (!group) {
    return {
      versionFor: (key) => (key === path ? observedProof.version : undefined),
      descendants: () => undefined,
    }
  }
  const prefix = `${path}/`
  const snapshot = new Map<string, string>()
  for (const [key, proof] of versions) {
    if (key.startsWith(prefix) && proof.sequence <= cutoff) snapshot.set(key, proof.version)
  }
  const descendants = Object.fromEntries(snapshot)
  return {
    versionFor: (key) => snapshot.get(key),
    descendants: () => descendants,
  }
}

async function discover(call: ResourceCall, kind: ResourceFamily): Promise<Produced> {
  const { entries, unavailable, incomplete } = await call.catalog.discover({
    kind,
    signal: call.signal,
  })
  const visible = []
  for (const { name, target, root, path, description, selection } of entries) {
    visible.push({
      kind,
      name,
      target,
      path,
      description,
      ...(root === undefined ? {} : { root }),
      readable: selection !== undefined,
    })
  }
  const lines = visible.map(
    ({ name, target, path, description, readable }) =>
      `${name}  ${target}  ${path}${readable ? '' : ' (unreadable)'}  ${description}`,
  )
  for (const { target, code, detail } of unavailable)
    lines.push(`${target}: unavailable (${code}: ${detail})`)
  if (incomplete) lines.push('Definition discovery incomplete.')
  return {
    value: {
      entries: visible,
      unavailable: unavailable.map(({ target, code, detail }) => ({ target, code, detail })),
      incomplete,
    },
    text: lines.length === 0 ? `No visible ${kind} definitions.` : lines.join('\n'),
  }
}
