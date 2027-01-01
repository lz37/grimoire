/**
 * An in-memory host adapter for the bridge's own tests.
 *
 * It is the JS counterpart of the native runner's in-memory namespace: the same
 * keys, the same byte view, and the same rule that every write slides the file's
 * modification time from the injected clock. Nothing here decides what a record is
 * or what a page holds — it is only the storage the core asked for.
 */

import type { ResultHostBridge, ScannedEntry } from '#dsh-grimoire/result/core'

/** One file the fixture holds. */
interface MemoryFile {
  readonly key: string
  bytes: Uint8Array
  modifiedMs: number
}

/** The namespace a test inspects after the core used it. */
export interface MemoryNamespace {
  /** Every file, in the order the adapter created it. */
  files(): readonly MemoryFile[]
  /** One file's bytes, as a copy. */
  bytes(key: string): Uint8Array
  /** One file's bytes as text. */
  text(key: string): string
  /** Every key, in the order the adapter created it. */
  keys(): readonly string[]
  /** The clock the adapter reports. */
  now(): number
  /** Move the clock, the way a janitor's wait would. */
  advance(ms: number): void
  /** How many host file handles are still open. */
  handles(): { readonly appends: number; readonly sources: number }
  /** Refuse every call on one key with a host failure. */
  deny(key: string, code: string, message: string, data?: unknown): void
}

/** One assembled fixture. */
export interface MemoryBridge {
  readonly bridge: ResultHostBridge
  readonly namespace: MemoryNamespace
  /** Every adapter call the core made, in order. */
  readonly calls: string[]
  /** Every warning the core reported. */
  readonly warnings: readonly string[]
}

/** One refusal a test installed. */
interface Refusal {
  readonly code: string
  readonly message: string
  readonly data?: unknown
}

const UTF8 = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true })
const ENCODE = new TextEncoder()

/** A failure shaped the way the bridge reads one. */
function failure(refusal: Refusal): Error {
  const error: Error & { code: string; dataJson?: string } = Object.assign(
    new Error(refusal.message),
    { code: refusal.code },
  )
  if (refusal.data !== undefined) error.dataJson = JSON.stringify(refusal.data)
  return error
}

/** Assemble one in-memory namespace, its adapter and its call log. */
export function createMemoryBridge(options: {
  readonly startMs: number
  readonly initialEpoch?: string
}): MemoryBridge {
  const files = new Map<string, MemoryFile>()
  const appends = new Map<number, string>()
  const sources = new Map<number, { key: string; position: number }>()
  const refusals = new Map<string, Refusal>()
  const calls: string[] = []
  const warnings: string[] = []
  let clock = options.startMs
  let nextHandle = 0

  const handle = () => {
    nextHandle += 1
    return nextHandle
  }

  const check = (key: string): void => {
    const refusal = refusals.get(key)
    if (refusal !== undefined) throw failure(refusal)
  }

  const file = (key: string): MemoryFile => {
    const found = files.get(key)
    if (found === undefined) throw failure({ code: 'not_found', message: `${key} does not exist` })
    return found
  }

  const write = (key: string, bytes: Uint8Array): number => {
    const target = file(key)
    const grown = new Uint8Array(target.bytes.length + bytes.length)
    grown.set(target.bytes, 0)
    grown.set(bytes, target.bytes.length)
    target.bytes = grown
    target.modifiedMs = clock
    return bytes.length
  }

  const bridge: ResultHostBridge = {
    storage: {
      create(key) {
        calls.push('storage.create')
        check(key)
        if (files.has(key)) {
          throw failure({ code: 'already_exists', message: `${key} already exists` })
        }
        files.set(key, { key, bytes: new Uint8Array(0), modifiedMs: clock })
        const append = handle()
        appends.set(append, key)
        return append
      },
      replace(key) {
        calls.push('storage.replace')
        check(key)
        files.set(key, { key, bytes: new Uint8Array(0), modifiedMs: clock })
        const append = handle()
        appends.set(append, key)
        return append
      },
      append(key) {
        calls.push('storage.append')
        check(key)
        file(key)
        const append = handle()
        appends.set(append, key)
        return append
      },
      open(key) {
        calls.push('storage.open')
        check(key)
        file(key)
        const source = handle()
        sources.set(source, { key, position: 0 })
        return source
      },
      len(key) {
        calls.push('storage.len')
        check(key)
        return file(key).bytes.length
      },
      rename(from, to) {
        calls.push('storage.rename')
        check(from)
        const moved = file(from)
        files.delete(from)
        files.set(to, { key: to, bytes: moved.bytes, modifiedMs: moved.modifiedMs })
        for (const [open, key] of appends) {
          if (key === from) appends.set(open, to)
        }
      },
      remove(key) {
        calls.push('storage.remove')
        check(key)
        file(key)
        files.delete(key)
      },
      touch(key) {
        calls.push('storage.touch')
        check(key)
        file(key).modifiedMs = clock
      },
      scan() {
        calls.push('storage.scan')
        const entries: ScannedEntry[] = []
        for (const entry of files.values()) {
          entries.push({ key: entry.key, bytes: entry.bytes.length, modifiedMs: entry.modifiedMs })
        }
        return entries
      },
    },
    append: {
      write(append, bytes) {
        calls.push('append.write')
        const key = appends.get(append)
        if (key === undefined) throw failure({ code: 'invalid_input', message: `no appends` })
        check(key)
        return write(key, bytes)
      },
      sync(append) {
        calls.push('append.sync')
        if (!appends.has(append)) {
          throw failure({ code: 'invalid_input', message: 'no appends' })
        }
      },
      close(append) {
        calls.push('append.close')
        appends.delete(append)
      },
    },
    source: {
      read(source, max) {
        calls.push('source.read')
        const open = sources.get(source)
        if (open === undefined) throw failure({ code: 'invalid_input', message: 'no sources' })
        const bytes = file(open.key).bytes
        const start = Math.min(open.position, bytes.length)
        const end = Math.min(start + max, bytes.length)
        open.position = end
        return bytes.slice(start, end)
      },
      seek(source, offset, whence) {
        calls.push('source.seek')
        const open = sources.get(source)
        if (open === undefined) throw failure({ code: 'invalid_input', message: 'no sources' })
        const base = whence === 0 ? 0 : whence === 1 ? open.position : file(open.key).bytes.length
        const next = base + offset
        if (next < 0) {
          throw failure({ code: 'invalid_input', message: 'seek before the start of the file' })
        }
        open.position = next
        return next
      },
      close(source) {
        calls.push('source.close')
        sources.delete(source)
      },
    },
    host: {
      nowMs() {
        return clock
      },
      ...(options.initialEpoch === undefined
        ? {}
        : { initialEpoch: () => options.initialEpoch ?? '1' }),
      warn(message) {
        warnings.push(message)
      },
    },
  }

  const namespace: MemoryNamespace = {
    files: () => [...files.values()],
    bytes: (key) => file(key).bytes.slice(),
    text: (key) => UTF8.decode(file(key).bytes),
    keys: () => [...files.keys()],
    now: () => clock,
    advance: (ms) => {
      clock += ms
    },
    handles: () => ({ appends: appends.size, sources: sources.size }),
    deny: (key, code, message, data) => {
      refusals.set(key, { code, message, data })
    },
  }

  return { bridge, namespace, calls, warnings }
}

/** Encode one chunk of corpus text. */
export function encodeText(text: string): Uint8Array {
  return ENCODE.encode(text)
}

/** Bytes from a hex string, ignoring whitespace. */
export function decodeHex(hex: string): Uint8Array {
  const digits = hex.replaceAll(/\s/gu, '')
  if (digits.length % 2 !== 0) throw new Error('hex text must have an even number of digits')
  const bytes = new Uint8Array(digits.length / 2)
  for (let index = 0; index < digits.length; index += 2) {
    bytes[index / 2] = Number.parseInt(digits.slice(index, index + 2), 16)
  }
  return bytes
}
