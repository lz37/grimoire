import {
  METHOD_FS_APPLY_PATCH,
  METHOD_FS_DELETE,
  METHOD_FS_DELETE_GUARDED,
  METHOD_FS_EDIT,
  METHOD_FS_LIST,
  METHOD_FS_READ,
  METHOD_FS_STAT,
  METHOD_FS_WRITE,
  METHOD_SEARCH_GLOB,
  METHOD_SEARCH_GREP,
} from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { GLOBAL_BODY_MAX_BYTES } from '#arcanist/domain/global'
import { MemoryObservationStore } from '#arcanist/ports/types'
import { programFs } from '#arcanist/program/context'
import { imageProduced } from '#arcanist/render/image'
import { continuation, pageText, textProduced } from '#arcanist/render/text'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { imageTransform } from '#arcanist/selection/core'
import { assertSelector } from '#arcanist/selection/schema'
import { programVersion } from '#arcanist/sources/program-version'
import { fileReadHistory, fileResource, readSelectorKey } from '#arcanist/tools/history'
import { programOf, withProgram } from '#arcanist/tools/produced'

import type {
  FsDeleteResult,
  FsEditResult,
  FsListResult,
  FsReadResult,
  FsStatResult,
  FsWriteParams,
  FsWriteResult,
  PatchReport,
  SearchGlobResult,
  SearchGrepResult,
} from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import type { Window } from '#arcanist/domain/window'
import type { ImagePort, ObservationStore, Precondition, RpcPort } from '#arcanist/ports/types'
import type { Origin } from '#arcanist/runtime/result-index'
import type { EditOp, FsSource } from '#arcanist/sources/types'
import type { Produced } from '#arcanist/tools/produced'
import type { CallContext } from '#arcanist/tools/spec'

/**
 * Record one successful observation under the requested spelling and the
 * node-resolved path it named.
 *
 * The requested spelling's version is the guard for a later mutation through
 * that same spelling: if a symlink or alias points somewhere else by then, the
 * node compares this version against the new target and refuses instead of
 * borrowing another path's observation. The resolved path lets a call that
 * copies the node's answer back keep its chain without a reread. Neither path
 * is resolved here; an empty resolved spelling is ignored rather than invented.
 */
function recordVersion(
  observations: ObservationStore,
  scope: Scope,
  requested: string,
  resolved: string | undefined,
  version: string,
): void {
  observations.record(scope, requested, version)
  if (resolved !== undefined && resolved.length > 0 && resolved !== requested) {
    observations.record(scope, resolved, version)
  }
}

/**
 * Turn a successful delete into absent guards for the entries the node says it
 * removed.
 *
 * Failed entries are still on disk and keep their observations. The requested
 * spelling is cleared only when the node reports that entry itself removed, so
 * a partial recursive delete leaves the requested directory's guard alone and
 * deleting a symlink never clears its target's observation.
 */
function recordDeleted(
  observations: ObservationStore,
  scope: Scope,
  requested: string,
  result: FsDeleteResult,
): void {
  const removed = new Set<string>()
  for (const entry of result.deleted) {
    if (entry.path.length === 0) continue
    removed.add(entry.path)
    observations.record(scope, entry.path, null)
  }
  if (removed.has(result.path)) observations.record(scope, requested, null)
}

function scopeParams(
  scope: Scope,
  path: string | undefined,
): { workspace?: string; path?: string } {
  return {
    ...(scope.workspace === undefined ? {} : { workspace: scope.workspace }),
    ...(path === undefined ? {} : { path }),
  }
}

/** The public `target` spelling for one resolved scope. */
function targetOf(scope: Scope): string {
  return scope.workspace === undefined ? `node:${scope.node}` : `ws:${scope.workspace}`
}

/**
 * The guard one mutation sends: the version this process last read, or `observed`.
 *
 * The plugin never stats a target and never decides whether a read is still
 * valid; the node owns read-before-write, including its own window. So an
 * unknown target is not a refusal here — it is `observed`, which tells the node
 * to apply that rule itself and to answer `precondition_failed` (or its own
 * `fs_*` code) when it does not hold.
 */
function preconditionFor(observations: ObservationStore, scope: Scope, path: string): Precondition {
  const version = observations.get(scope, path)
  if (version === undefined) return { kind: 'observed' }
  return version === null ? { kind: 'absent' } : { kind: 'version', version }
}

function mutationPrecondition(
  observations: ObservationStore,
  scope: Scope,
  path: string,
  call: CallContext | undefined,
): Exclude<NonNullable<FsWriteParams['precondition']>, { kind: 'resource_absent' }> {
  const version = programVersion(observations, scope, path, call)
  if (version === undefined) return preconditionFor(observations, scope, path)
  return version === null ? { kind: 'explicit_absent' } : { kind: 'explicit_version', version }
}

/** Options one fs source needs beyond the transport and call context. */
export interface FsSourceOptions {
  /**
   * The physical target resolved for this call, read before delivery.
   *
   * File-read coverage uses this authenticated identity instead of an alias or
   * the caller's current default target; absent means no coverage metadata.
   */
  readonly origin?: () => Pick<Origin, 'target' | 'nodeId' | 'root' | 'registration'> | undefined
}

/**
 * Files on a node, over the field-based RPC.
 *
 * `mode: "img"` is the one read that is not a text window: it goes to the
 * deployment's image port, which streams the bytes from the node and saves them,
 * and comes back as an attachment the model can look at. A host that composed no
 * image port cannot complete it, and says so instead of printing base64 into a
 * text window.
 *
 * @param rpc - the node request face.
 * @param image - the image port, when this deployment can store images.
 * @param observations - the versions this process has read; a mutation names one,
 *   or sends `observed` when it has none, and the node decides.
 */
export function fsSource(
  rpc: RpcPort,
  image?: ImagePort,
  observations: ObservationStore = new MemoryObservationStore(),
  call?: CallContext,
  sourceOptions: FsSourceOptions = {},
): FsSource {
  const sdk = programFs(call)
  const resourceFiles = call?.bridge?.files
  return {
    async read(scope, path, window: Window): Promise<Produced> {
      const origin = sourceOptions.origin?.()
      if (window.mode === 'img') {
        if (image === undefined) {
          throw new CoreError(
            'upstream_error',
            'this deployment cannot read images: no image port is mounted',
          )
        }
        // An image read carries one image token: `img` streams the file as it
        // is, `img:rect=...`/`img:scale=...` names the one transform the node
        // applies before streaming. A selector that would mix it with a text
        // window is refused here, so nothing on this side decides pixels.
        const transform = imageTransform(window.selector)
        const callOptions = call === undefined ? {} : { signal: call.signal, agent: call.agentId }
        const stored =
          call === undefined && transform === undefined
            ? await image.read(scope, path)
            : await image.read(scope, path, {
                ...callOptions,
                ...(transform === undefined ? {} : { transform }),
              })
        // An image stream carries no program data, so under a program call it
        // cannot establish a complete observation.
        if (stored.version !== undefined && call?.program === undefined) {
          recordVersion(observations, scope, path, stored.path, stored.version)
        }
        return imageProduced(stored)
      }

      const kind =
        sdk?.read ??
        (await rpc.request<FsStatResult>(scope.node, METHOD_FS_STAT, scopeParams(scope, path))).kind
      if (kind === 'directory') {
        if (resourceFiles !== undefined)
          throw new CoreError('path_invalid', `${path} is a directory, not a definition file`)
        assertSelector(READ_CAPABILITIES['read.directory'], window.selector)
        const list = await rpc.request<FsListResult>(scope.node, METHOD_FS_LIST, {
          ...scopeParams(scope, path),
          ...(window.selector === undefined ? {} : { selector: window.selector }),
        })
        return withProgram(list, (display) => {
          const next = continuation(display.page, 'read', {
            target: targetOf(scope),
            path: display.path,
          })
          return textProduced(display, pageText(display.page, next))
        })
      }

      const page = await rpc.request<FsReadResult>(scope.node, METHOD_FS_READ, {
        ...scopeParams(scope, path),
        ...(window.selector === undefined ? {} : { selector: window.selector }),
        ...(resourceFiles === undefined ? {} : { program_bytes: GLOBAL_BODY_MAX_BYTES }),
      })
      return withProgram(page, (display, program) => {
        // A program read establishes the observation only when the node's full
        // program value came back complete. A limited or absent program value
        // leaves any earlier observation untouched, so a paged display version
        // never authorizes a later mutation.
        if (
          (call?.program === undefined && resourceFiles === undefined) ||
          program?.status === 'complete'
        ) {
          recordVersion(observations, scope, path, display.path, display.version)
        }
        const next = continuation(display, 'read', {
          target: targetOf(scope),
          path: display.path,
        })
        const history = fileReadHistory({
          resource:
            origin === undefined
              ? undefined
              : fileResource({
                  kind: origin.target.startsWith('ws:') ? 'workspace' : 'node',
                  nodeId: origin.nodeId,
                  root: origin.root,
                  registration: origin.registration,
                  path: display.path,
                }),
          version: display.version,
          selector: readSelectorKey(window.selector),
          complete: !display.truncated && display.next_selector === undefined,
        })
        const produced = textProduced(display, pageText(display, next))
        return history === undefined ? produced : { ...produced, history }
      })
    },

    async write(scope, path, content) {
      const precondition = mutationPrecondition(observations, scope, path, call)
      const result = await rpc.request<FsWriteResult & Record<string, Json>>(
        scope.node,
        METHOD_FS_WRITE,
        {
          ...scopeParams(scope, undefined),
          path,
          content,
          precondition:
            resourceFiles?.createParents === true && precondition.kind === 'explicit_absent'
              ? { kind: 'resource_absent' }
              : precondition,
        } satisfies FsWriteParams,
      )
      // The answer's version is what the next mutation must name, so the map
      // follows every successful write without a second read.
      recordVersion(observations, scope, path, result.path, result.version)
      const produced = textProduced(result, `wrote ${result.path}`)
      if (sdk === undefined) return produced
      const { before: _before, after: _after, ...receipt } = result
      return {
        ...produced,
        program: programOf(receipt, call?.program?.maxBytes),
      }
    },

    async edit(scope, path, op: EditOp) {
      const result = await rpc.request<FsEditResult & Json>(scope.node, METHOD_FS_EDIT, {
        ...scopeParams(scope, path),
        old_string: op.oldString,
        new_string: op.newString,
        replace_all: op.replaceAll,
        precondition: mutationPrecondition(observations, scope, path, call),
      })
      recordVersion(observations, scope, path, result.path, result.version)
      return textProduced(result, `edited ${result.path} (${result.replacements} replacements)`)
    },

    async delete(scope, path, recursive) {
      const removal = sdk?.removal ?? resourceFiles?.removal
      const expected =
        resourceFiles !== undefined
          ? removal?.versionFor(path)
          : removal === undefined
            ? undefined
            : programVersion(observations, scope, path, call)
      const descendants = recursive ? removal?.descendants() : undefined
      const result = await rpc.request<FsDeleteResult>(
        scope.node,
        removal === undefined ? METHOD_FS_DELETE : METHOD_FS_DELETE_GUARDED,
        {
          ...scopeParams(scope, path),
          recursive,
          ...(removal === undefined
            ? {}
            : {
                guard: {
                  ...(typeof expected === 'string' ? { version: expected } : {}),
                  ...(descendants === undefined ? {} : { descendants }),
                },
              }),
        },
      )
      recordDeleted(observations, scope, path, result)
      const produced = textProduced(result, `deleted ${result.count} entries under ${result.path}`)
      if (resourceFiles !== undefined && result.failed.length > 0) {
        return {
          ...produced,
          isError: true,
          text: `${produced.text}; ${result.failed.length} entries could not be removed`,
        }
      }
      if (sdk === undefined) return produced
      const data = programOf(result, call?.program?.maxBytes)
      const program =
        data?.status === 'complete' && result.failed.length > 0
          ? { ...data, status: 'partial' as const, reason: 'partial_delete' }
          : data
      return { ...produced, program }
    },

    async patch(scope, input) {
      const result = await rpc.request<PatchReport & Json>(scope.node, METHOD_FS_APPLY_PATCH, {
        input,
        ...(scope.workspace === undefined ? {} : { workspace: scope.workspace }),
      })
      for (const entry of result.applied) {
        observations.record(scope, entry.path, entry.version ?? null)
        if (entry.from && result.failed?.path !== entry.from)
          observations.record(scope, entry.from, null)
      }
      return {
        ...textProduced(result, JSON.stringify(result)),
        isError: result.failed !== undefined,
      }
    },

    async glob(scope, path, pattern, selector) {
      const result = await rpc.request<SearchGlobResult>(scope.node, METHOD_SEARCH_GLOB, {
        ...scopeParams(scope, path),
        pattern,
        ...(selector === undefined ? {} : { selector }),
      })
      return withProgram(result, (display) => {
        const next = continuation(display.page, 'glob', {
          target: targetOf(scope),
          path: display.path,
          pattern,
        })
        return textProduced(display, pageText(display.page, next))
      })
    },

    async grep(scope, path, pattern, options) {
      const mode = options.mode ?? 'content'
      const result = await rpc.request<SearchGrepResult>(scope.node, METHOD_SEARCH_GREP, {
        ...scopeParams(scope, path),
        pattern,
        ...(options.include === undefined ? {} : { include: options.include }),
        ...(mode === 'count' ? { mode } : {}),
        ...(options.selector === undefined ? {} : { selector: options.selector }),
      })
      // The node counted the complete match set, so the document is the answer:
      // this side never re-aggregates a returned subset.
      return withProgram(result, (display) => {
        const next = continuation(display.page, 'grep', {
          target: targetOf(scope),
          path: display.path,
          pattern,
          ...(options.include === undefined ? {} : { include: options.include }),
          ...(mode === 'count' ? { mode } : {}),
        })
        return textProduced(display, pageText(display.page, next))
      })
    },
  }
}
