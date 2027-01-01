import { randomUUID } from 'node:crypto'

import {
  CAPABILITY_TRANSFER,
  METHOD_FS_STAT,
  abortTransfer,
  createUlid,
  transferChunkLength,
  transferSource,
} from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { isRecord } from '#arcanist/domain/json'
import { assertPathShape } from '#arcanist/domain/path'
import { formatTarget } from '#arcanist/domain/target'
import { Dispatch } from '#arcanist/runtime/dispatch'

import type { FsStatResult, LinkRequestOptions, RequestBinding, TransferLink } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { ResolvedTarget } from '#arcanist/domain/target'
import type { WorkspaceCatalog } from '#arcanist/runtime/bindings'
import type { RuntimePorts } from '#arcanist/runtime/types'
import type { Produced } from '#arcanist/tools/produced'
import type { CallContext } from '#arcanist/tools/spec'

export type PresentedFile = {
  readonly binding: string
  readonly target: string
  readonly path: string
  readonly description?: string
  readonly bytes: number
}

type Remote = Exclude<ResolvedTarget, { kind: 'global' }>
type Address = {
  target: Remote
  binding: RequestBinding
  generation: number
  path: string
  version: string
  root?: string
  file: PresentedFile
}
type Download = {
  id: string
  offset: number
  busy: boolean
  deadline: number
  peer: AbortSignal
  close: () => void
}
const DELIVERY_MS = 600_000

function stale(): CoreError {
  return new CoreError(
    'precondition_failed',
    'Presented file or target changed; present the current file again',
  )
}

function invalid(): never {
  throw new CoreError(
    'bad_frame',
    'present requires one to four regular files on the same target',
    { reason: 'invalid_arguments', field: 'files' },
  )
}

/** References live only for the presenting Agent incarnation. Nothing is read into host storage. */
export class Presentations {
  readonly #files = new WeakMap<object, Address[]>()
  readonly #downloads = new WeakMap<object, Map<string, Download>>()
  readonly #ports: RuntimePorts
  readonly #catalog: WorkspaceCatalog

  constructor(ports: RuntimePorts, catalog: WorkspaceCatalog) {
    this.#ports = ports
    this.#catalog = catalog
  }

  #resolve(dispatch: Dispatch, target: Remote) {
    const binding = dispatch.binding(target.node)
    if (!binding || (target.kind === 'workspace' && !binding.registration)) throw stale()
    if (target.kind === 'workspace') {
      const location = this.#catalog.locate(target.workspace, binding.node_id)
      if (location.kind !== 'unique' || location.node !== target.node) throw stale()
    }
    const link = this.#ports.transferLink?.(binding.node_id)
    if (!link || link.generation === undefined || link.lifetime.aborted)
      throw new CoreError('node_offline', 'Delivery node is offline')
    if (!link.supports(CAPABILITY_TRANSFER))
      throw new CoreError('target_denied', 'This node cannot deliver remote files')
    return { binding, link, generation: link.generation }
  }

  async #open(link: TransferLink, id: string, path: string, options: () => LinkRequestOptions) {
    const opened = await transferSource(
      link,
      id,
      { op: 'open', path, timeout_ms: DELIVERY_MS, include: [], exclude: [], gitignore: false },
      options(),
    )
    if (opened.root_kind !== 'file') throw stale()
    const item = await transferSource(link, id, { op: 'next' }, options())
    if (item.kind !== 'entry' || item.entry.kind !== 'file') throw stale()
    return item.entry
  }

  async declare(
    call: CallContext,
    dispatch: Dispatch,
    target: ResolvedTarget | undefined,
    files: Json | undefined,
  ): Promise<Produced> {
    const owner = call.agentInstance
    if (!owner || !this.#ports.canPresent?.(call) || call.bridge || call.program)
      throw new CoreError('target_denied', 'No file presentation channel for this Agent')
    if (
      !target ||
      target.kind === 'global' ||
      !Array.isArray(files) ||
      files.length < 1 ||
      files.length > 4
    )
      return invalid()
    const { binding, link, generation } = this.#resolve(dispatch, target)
    const addresses: Address[] = []
    const names: string[] = []
    for (const item of files) {
      if (!isRecord(item) || typeof item.path !== 'string') return invalid()
      const { path, description } = item
      assertPathShape(target, path)
      const current = () => {
        if (this.#resolve(dispatch, target).link !== link || !this.#ports.canPresent?.(call))
          throw stale()
        return { binding, agent: call.agentId, signal: call.signal, deadlineMs: 10_000 }
      }
      // Reject directories before opening a recursive source manifest.
      // oxlint-disable-next-line no-await-in-loop -- Verify and close one source lane before visiting the next path.
      const stat = await link.request<FsStatResult>(
        METHOD_FS_STAT,
        { path, workspace: binding.workspace },
        current(),
      )
      if (stat.kind !== 'file') throw new CoreError('path_invalid', `Not a regular file: ${path}`)
      const id = createUlid()
      // oxlint-disable-next-line no-await-in-loop -- Close this source lane before opening the next one.
      const entry = await this.#open(link, id, path, current).finally(() =>
        this.#abort(link, binding, call.agentId, id),
      )
      current()
      const file = {
        binding: randomUUID(),
        target: formatTarget(target),
        path,
        bytes: entry.bytes,
        ...(typeof description === 'string' ? { description } : {}),
      }
      addresses.push({
        root: dispatch.origin?.root,
        binding,
        target,
        path,
        version: entry.version,
        generation,
        file,
      })
      names.push(path)
    }
    this.release(owner)
    this.#files.set(owner, addresses)
    return {
      value: { target: formatTarget(target), files: names },
      text: `Presented in Grimoire resources on ${formatTarget(target)}: ${JSON.stringify(names)}`,
    }
  }

  list(owner: object): PresentedFile[] {
    return this.#files.get(owner)?.map(({ file }) => file) ?? []
  }

  release(owner: object) {
    this.#files.delete(owner)
    const downloads = this.#downloads.get(owner)
    this.#downloads.delete(owner)
    for (const download of downloads?.values() ?? []) download.close()
  }

  async #abort(link: TransferLink, binding: RequestBinding, agent: string, id: string) {
    if (link.lifetime.aborted) return
    try {
      await abortTransfer(
        link,
        { transfer_id: id, side: 'source' },
        { deadlineMs: 1000, binding, agent },
      )
    } catch {
      // A lost link disposes its lanes; a lost acknowledgement never merits a retry.
    }
  }

  async fetch(call: CallContext, bindingId: string, offset: number, peer: AbortSignal) {
    const owner = call.agentInstance
    const address = owner && this.#files.get(owner)?.find(({ file }) => file.binding === bindingId)
    if (!owner || !address) throw stale()
    const { target, binding, path, version, file } = address
    const downloads = this.#downloads.get(owner) ?? new Map<string, Download>()
    let download = downloads.get(bindingId)
    if (download && (download.peer !== peer || download.busy))
      throw new CoreError('overloaded', 'A download is in progress')
    const dispatch = new Dispatch(this.#ports, this.#catalog, call)
    const resolve = () => {
      const current = this.#resolve(dispatch, target)
      if (
        current.generation !== address.generation ||
        current.binding.node_id !== binding.node_id ||
        current.binding.registration !== binding.registration ||
        dispatch.origin?.root !== address.root ||
        !this.#ports.canPresent?.(call) ||
        !this.#files.get(owner)?.includes(address)
      )
        throw stale()
      return current.link
    }
    let link: TransferLink
    try {
      dispatch.pin(target)
      link = resolve()
    } catch (error) {
      download?.close()
      throw error
    }
    if (offset === 0) {
      download?.close()
      const id = createUlid()
      const lifetime = AbortSignal.any([peer, link.lifetime, AbortSignal.timeout(DELIVERY_MS)])
      const close = () => {
        if (downloads.get(bindingId)?.id !== id) return
        lifetime.removeEventListener('abort', close)
        downloads.delete(bindingId)
        void this.#abort(link, binding, call.agentId, id)
      }
      download = { id, offset, peer, busy: false, deadline: performance.now() + DELIVERY_MS, close }
      downloads.set(bindingId, download)
      this.#downloads.set(owner, downloads)
      lifetime.addEventListener('abort', close, { once: true })
    }
    if (!download || download.offset !== offset) throw stale()
    download.busy = true
    const { id, deadline } = download
    const check = () => {
      if (resolve() !== link || downloads.get(bindingId) !== download) throw stale()
    }
    const options = () => {
      check()
      const remaining = Math.ceil(deadline - performance.now())
      if (remaining < 1) throw new CoreError('timeout', 'Download expired')
      return {
        deadlineMs: Math.min(remaining, 30_000),
        signal: call.signal,
        agent: call.agentId,
        binding,
      }
    }
    let done = false
    try {
      if (offset === 0) {
        const item = await this.#open(link, id, path, options)
        if (item.version !== version || item.bytes !== file.bytes) throw stale()
      }
      let data = ''
      if (offset < file.bytes) {
        const { chunk } = await transferSource(link, id, { op: 'chunk', offset }, options())
        const size = transferChunkLength(chunk.base64)
        if (chunk.offset !== offset || size <= 0 || offset + size > file.bytes) throw stale()
        data = chunk.base64
        download.offset += size
      }
      if (download.offset === file.bytes) {
        await transferSource(link, id, { op: 'seal' }, options())
        done = true
      }
      check()
      return { data, offset: download.offset, done }
    } catch (error) {
      done = true
      throw error
    } finally {
      download.busy = false
      if (done) download.close()
    }
  }
}
