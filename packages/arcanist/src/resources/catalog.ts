import { CoreError } from '#arcanist/domain/errors'
import { GLOBAL_BODY_MAX_BYTES, globalDefinitionPath } from '#arcanist/domain/global'
import { isRecord } from '#arcanist/domain/json'
import {
  PUSH_BUDGET_MS,
  RULE_MAX_BYTES,
  SKILLS_PER_ROOT,
  SKILL_HEAD_LINES,
  skillDescription,
} from '#arcanist/push/gather'
import {
  checkResourceSignal,
  isMissingResource,
  resourceBatches,
  resourceFailure,
  staleResource,
  unavailableResource,
} from '#arcanist/resources/failures'
import {
  assertResourceSelector,
  definitionPath,
  resourceAddress,
  resourceProvenance,
} from '#arcanist/resources/paths'
import { expandCommandTemplate, parseResourceSlash, skillTask } from '#arcanist/resources/slash'

import type {
  ResourceAddress,
  ResourceCatalog,
  ResourceDefinition,
  ResourceDiscovery,
  ResourceEntry,
  ResourceKind,
  ResourceListing,
  ResourceOperations,
  ResourceSelection,
  ResourceSelector,
  ResourceSource,
  ResourceText,
  ResourceUnavailable,
} from '#arcanist/resources/types'

const KINDS: readonly ResourceKind[] = ['skill', 'command']
const SOURCE_CONCURRENCY = 4
const DESCRIPTION_CONCURRENCY = 8

function resourceSignal(signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(PUSH_BUDGET_MS)
  return signal === undefined ? deadline : AbortSignal.any([signal, deadline])
}

function unproven(unavailable: readonly ResourceUnavailable[]): CoreError {
  return new CoreError(
    'precondition_failed',
    'resource lookup is incomplete; select a source explicitly',
    {
      reason: 'resource_lookup_incomplete',
      unavailable: unavailable.map(({ target, code }) => ({ target, code })),
    },
  )
}

function publicEntry(address: ResourceAddress) {
  const { kind, name, target, path, relativePath, root } = address
  return { kind, name, target, path, relativePath, ...(root === undefined ? {} : { root }) }
}

export function createResourceCatalog(operations: ResourceOperations): ResourceCatalog {
  async function sources(selector: ResourceSelector, signal: AbortSignal) {
    assertResourceSelector(selector)
    checkResourceSignal(signal)
    const results = await operations.sources(selector, signal)
    checkResourceSignal(signal)
    return results
  }

  async function describe(address: ResourceAddress, signal: AbortSignal): Promise<ResourceEntry> {
    checkResourceSignal(signal)
    const read = await operations.read(address.source, address.path, {
      maxBytes: RULE_MAX_BYTES,
      maxLines: SKILL_HEAD_LINES,
      signal,
    })
    checkResourceSignal(signal)
    return {
      ...publicEntry(address),
      description: skillDescription(read.text),
      selection: { ...address, version: read.version },
    }
  }

  async function list(
    source: ResourceSource,
    kind: ResourceKind,
    signal: AbortSignal,
  ): Promise<ResourceDiscovery> {
    let listing: ResourceListing
    try {
      checkResourceSignal(signal)
      listing = await operations.list(source, kind, SKILLS_PER_ROOT + 1, signal)
    } catch (error) {
      checkResourceSignal(signal)
      if (isMissingResource(error)) return { entries: [], unavailable: [], incomplete: false }
      return { entries: [], unavailable: [unavailableResource(source, error)], incomplete: true }
    }
    const names = new Set<string>()
    for (const path of listing.paths) {
      const definition = globalDefinitionPath(path)
      if (definition?.kind === kind) names.add(definition.name)
    }
    const ordered = [...names].sort()
    ordered.length = Math.min(ordered.length, SKILLS_PER_ROOT)
    const entries = await resourceBatches(ordered, DESCRIPTION_CONCURRENCY, async (name) => {
      const address = resourceAddress(source, kind, name)
      try {
        return await describe(address, signal)
      } catch (error) {
        checkResourceSignal(signal)
        return {
          ...publicEntry(address),
          description: '',
          unavailable: unavailableResource(source, error),
        }
      }
    })
    return {
      entries,
      unavailable: [],
      incomplete: listing.truncated || names.size > SKILLS_PER_ROOT,
    }
  }

  async function load(
    selection: ResourceSelection,
    signal: AbortSignal,
  ): Promise<ResourceDefinition> {
    // Only the pinned selection may be used, including when another definition has the same name.
    const address = resourceAddress(selection.source, selection.kind, selection.name)
    if (selection.path !== address.path) throw staleResource('resource path changed')
    let read: ResourceText
    try {
      checkResourceSignal(signal)
      await operations.check(address.source, signal)
      read = await operations.read(address.source, address.path, {
        maxBytes: GLOBAL_BODY_MAX_BYTES,
        expectedVersion: selection.version,
        signal,
      })
      await operations.check(address.source, signal)
      checkResourceSignal(signal)
    } catch (error) {
      checkResourceSignal(signal)
      const failure = resourceFailure(error)
      if (
        failure === undefined ||
        failure.code === 'target_denied' ||
        failure.code === 'cancelled' ||
        failure.code === 'timeout' ||
        failure.code === 'result_too_large' ||
        (isRecord(failure.data) && failure.data.reason === 'resource_selection_stale')
      ) {
        throw error
      }
      throw staleResource(failure.message)
    }
    if (read.version !== selection.version) throw staleResource('file version changed')
    if (!read.complete || Buffer.byteLength(read.text) > GLOBAL_BODY_MAX_BYTES) {
      throw new CoreError('result_too_large', 'resource body is too large to submit in full', {
        reason: 'resource_body_too_large',
        path: address.path,
        maxBytes: GLOBAL_BODY_MAX_BYTES,
      })
    }
    return { body: read.text, provenance: resourceProvenance(address) }
  }

  const catalog: ResourceCatalog = {
    async source(selector) {
      const signal = resourceSignal(selector.signal)
      const [result] = await sources(selector, signal)
      if (result === undefined) {
        throw new CoreError(
          'precondition_failed',
          'target does not advertise a resource directory',
          {
            reason: 'resource_source_missing',
            target: selector.target,
          },
        )
      }
      if (!('kind' in result)) throw new CoreError(result.code, result.detail)
      await operations.check(result, signal)
      checkResourceSignal(signal)
      return result
    },
    async discover(query = {}) {
      const signal = resourceSignal(query.signal)
      const candidates = await sources(query, signal)
      const kinds = query.kind === undefined ? KINDS : [query.kind]
      const answers = await resourceBatches(candidates, SOURCE_CONCURRENCY, async (candidate) => {
        if (!('kind' in candidate))
          return [{ entries: [], unavailable: [candidate], incomplete: true }]
        return Promise.all(kinds.map((kind) => list(candidate, kind, signal)))
      })
      checkResourceSignal(signal)
      const sections = answers.flat()
      const unavailable = sections.flatMap((section) => section.unavailable)
      return {
        entries: sections.flatMap((section) => section.entries),
        unavailable,
        incomplete: sections.some((section) => section.incomplete),
      }
    },
    async resolve(lookup) {
      // Probe this exact name rather than resolving against a truncated completion menu.
      definitionPath(lookup.kind, lookup.name)
      const signal = resourceSignal(lookup.signal)
      const candidates = await sources(lookup, signal)
      const answers = await resourceBatches(candidates, SOURCE_CONCURRENCY, async (candidate) => {
        if (!('kind' in candidate)) return candidate
        try {
          return await describe(resourceAddress(candidate, lookup.kind, lookup.name), signal)
        } catch (error) {
          checkResourceSignal(signal)
          return isMissingResource(error) ? undefined : unavailableResource(candidate, error)
        }
      })
      checkResourceSignal(signal)
      const entries: ResourceEntry[] = []
      const unavailable: ResourceUnavailable[] = []
      for (const entry of answers) {
        if (entry === undefined) continue
        if ('kind' in entry) entries.push(entry)
        else unavailable.push(entry)
      }
      if (entries.length > 1) {
        throw new CoreError(
          'precondition_failed',
          'resource name is ambiguous; select its source',
          {
            reason: 'resource_ambiguous',
            candidates: entries.map(({ target, path, root }) => ({
              target,
              path,
              ...(root === undefined ? {} : { root }),
            })),
          },
        )
      }
      const problem = unavailable[0]
      if (lookup.target !== undefined && problem !== undefined) {
        throw new CoreError(problem.code, problem.detail)
      }
      if (unavailable.length > 0) throw unproven(unavailable)
      const [entry] = entries
      if (entry === undefined) {
        throw new CoreError('path_invalid', `no ${lookup.kind} named ${lookup.name} in scope`, {
          reason: 'resource_not_found',
          name: lookup.name,
        })
      }
      return entry
    },
    load(selection, signal) {
      return load(selection, resourceSignal(signal))
    },
    async invoke(input, options = {}) {
      const parsed = parseResourceSlash(input, options.isBuiltin)
      if (parsed === undefined) return undefined
      const signal = resourceSignal(options.signal)
      const { originalInput, rawArguments, name, kind, target, from } = parsed
      const selection =
        options.selection ?? (await catalog.resolve({ ...parsed, signal })).selection
      if (
        selection === undefined ||
        selection.name !== name ||
        selection.kind !== kind ||
        (target !== undefined &&
          (selection.source.target !== target ||
            (selection.source.kind === 'directory' ? selection.source.from : undefined) !== from))
      ) {
        throw staleResource('completion does not match the slash invocation')
      }
      const definition = await load(selection, signal)
      return {
        ...definition,
        userInvoked: true,
        originalInput,
        rawArguments,
        task:
          kind === 'command'
            ? expandCommandTemplate(definition.body, rawArguments)
            : skillTask(definition.body, rawArguments),
      }
    },
  }
  return catalog
}
