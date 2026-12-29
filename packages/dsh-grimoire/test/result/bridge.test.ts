/**
 * The filesystem adapter the result core writes through.
 *
 * The core's own tests prove what a record and a page mean; these prove the half
 * the core cannot check: that the namespace is a dedicated `0700` directory of
 * `0600` files, that an opaque key can never name a path outside it, that the
 * create/replace/append/open contract holds, that a number is a handle into a table
 * this module owns, and that a close releases descriptors without deleting a single
 * result.
 */
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createResultFileBridge } from '#dsh-grimoire/result/bridge'

import type { ResultFileBridge } from '#dsh-grimoire/result/bridge'

/** Every directory a test created, so each one is removed afterwards. */
const temporary: string[] = []
const bridges: ResultFileBridge[] = []

/** A fresh directory for one test. */
function fresh(): string {
  const dir = mkdtempSync(join(tmpdir(), 'grimoire-result-bridge-'))
  temporary.push(dir)
  return dir
}

/** One bridge over a fresh root, with a fixed clock and a collected warning log. */
function bridgeAt(root: string, nowMs = 1_000): { bridge: ResultFileBridge; warnings: string[] } {
  const warnings: string[] = []
  const bridge = createResultFileBridge({ root, nowMs: () => nowMs, warn: (m) => warnings.push(m) })
  bridges.push(bridge)
  return { bridge, warnings }
}

/** Whether one thrown value is a refusal carrying a wire code. */
function refused(error: unknown): error is Error & { readonly code: string } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
}

/** The code one refused call raised, or `undefined` when it did not refuse. */
function codeOf(run: () => unknown): string | undefined {
  try {
    run()
  } catch (error) {
    return refused(error) ? error.code : undefined
  }
  return undefined
}

/** The message one refused call raised. */
function messageOf(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('expected the call to fail')
}

/** UTF-8 bytes, the way the core hands a chunk over. */
function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

/** Write one whole file through the bridge and release the handle. */
function seeded(bridge: ResultFileBridge, key: string, body: string): void {
  const file = bridge.storage.create(key)
  bridge.append.write(file, utf8(body))
  bridge.append.sync(file)
  bridge.append.close(file)
}

afterEach(() => {
  for (const bridge of bridges.splice(0)) bridge.close()
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('the result namespace', () => {
  it('creates a private namespace and stores a record', () => {
    const root = join(fresh(), 'results')
    const { bridge } = bridgeAt(root)
    const file = join(root, '1-1.jsonl')

    seeded(bridge, '1-1.jsonl', 'body')
    expect(readFileSync(file, 'utf8')).toBe('body')
    if (process.platform !== 'win32') {
      expect(statSync(root).mode & 0o777).toBe(0o700)
      expect(statSync(file).mode & 0o777).toBe(0o600)
    }
  })

  it.skipIf(process.platform === 'win32')('tightens a root somebody else created wider', () => {
    const root = join(fresh(), 'results')
    mkdirSync(root, { mode: 0o755 })
    bridgeAt(root)
    expect(statSync(root).mode & 0o777).toBe(0o700)
  })

  it('offers a fresh 62-bit initial epoch as an exact decimal string', () => {
    const root = join(fresh(), 'results')
    const { bridge } = bridgeAt(root)
    const first = bridge.host.initialEpoch?.()
    expect(first).toMatch(/^\d+$/u)
    const value = BigInt(first ?? '0')
    expect(value >= 1n << 63n).toBe(true)
    expect(value < 1n << 64n).toBe(true)
    expect(value).not.toBe((1n << 64n) - 1n)
    expect(bridge.host.initialEpoch?.()).not.toBe(first)
  })

  it('refuses keys that do not safely name a flat result file', () => {
    const root = join(fresh(), 'results')
    const { bridge } = bridgeAt(root)

    for (const key of [
      '',
      '.',
      '..',
      '../escape.jsonl',
      'nested/file.jsonl',
      'windows\\file',
      '/etc/passwd',
      'nul\0byte',
      ...(process.platform === 'win32' ? ['epoch:stream', 'epoch.', 'epoch ', 'NUL.jsonl'] : []),
    ]) {
      expect(codeOf(() => bridge.storage.create(key))).toBe('invalid_input')
      expect(codeOf(() => bridge.storage.replace(key))).toBe('invalid_input')
      expect(codeOf(() => bridge.storage.append(key))).toBe('invalid_input')
      expect(codeOf(() => bridge.storage.open(key))).toBe('invalid_input')
      expect(codeOf(() => bridge.storage.len(key))).toBe('invalid_input')
      expect(codeOf(() => bridge.storage.remove(key))).toBe('invalid_input')
      expect(codeOf(() => bridge.storage.touch(key))).toBe('invalid_input')
      // A refused destination is refused before the platform is asked to rename.
      expect(codeOf(() => bridge.storage.rename('epoch', key))).toBe('invalid_input')
    }

    expect(existsSync(join(root, '..', 'escape.jsonl'))).toBe(false)
    expect(readdirSync(root)).toEqual([])
  })

  it('refuses a linked result root after startup and on reopen', () => {
    const base = fresh()
    const root = join(base, 'results')
    const { bridge } = bridgeAt(root)
    seeded(bridge, 'epoch', 'original')
    const parked = join(base, 'parked')
    renameSync(root, parked)
    symlinkSync(parked, root, 'junction')

    expect(codeOf(() => bridgeAt(root))).toBe('invalid_input')
    expect(codeOf(() => bridge.storage.open('epoch'))).toBe('invalid_input')
    expect(codeOf(() => bridge.storage.replace('epoch'))).toBe('invalid_input')
    expect(codeOf(() => bridge.storage.create('new'))).toBe('invalid_input')
    expect(codeOf(() => bridge.storage.scan())).toBe('invalid_input')
    expect(readFileSync(join(parked, 'epoch'), 'utf8')).toBe('original')
    expect(readdirSync(parked)).toEqual(['epoch'])
  })

  it('keeps the host path out of a refusal', () => {
    const root = join(fresh(), 'results')
    const { bridge } = bridgeAt(root)
    const message = messageOf(() => bridge.storage.open('1-1.jsonl'))
    expect(message).toContain('1-1.jsonl')
    expect(message).not.toContain(root)
  })
})

describe('the storage contract', () => {
  const fileLinks = [
    { kind: 'hard link', link: linkSync },
    ...(process.platform === 'win32' ? [] : [{ kind: 'symbolic link', link: symlinkSync }]),
  ]
  it.each(fileLinks)('refuses a $kind instead of reading or changing the target', ({ link }) => {
    const base = fresh()
    const root = join(base, 'results')
    const { bridge } = bridgeAt(root)
    const external = join(base, 'external.jsonl')
    writeFileSync(external, 'outside')
    const key = '1-1.jsonl'
    link(external, join(root, key))
    seeded(bridge, 'epoch.tmp', 'staged')

    expect(codeOf(() => bridge.storage.open(key))).toBe('invalid_input')
    expect(codeOf(() => bridge.storage.append(key))).toBe('invalid_input')
    expect(codeOf(() => bridge.storage.replace(key))).toBe('invalid_input')
    expect(codeOf(() => bridge.storage.touch(key))).toBe('invalid_input')
    expect(codeOf(() => bridge.storage.rename('epoch.tmp', key))).toBe('invalid_input')
    expect(bridge.storage.scan().map((entry) => entry.key)).toEqual(['epoch.tmp'])
    expect(readFileSync(external, 'utf8')).toBe('outside')
  })

  it('keeps create-new, replace, append and open apart', () => {
    const root = join(fresh(), 'results')
    const { bridge } = bridgeAt(root)

    seeded(bridge, 'epoch', 'first')
    expect(codeOf(() => bridge.storage.create('epoch'))).toBe('already_exists')
    expect(codeOf(() => bridge.storage.append('missing'))).toBe('not_found')
    expect(codeOf(() => bridge.storage.open('missing'))).toBe('not_found')
    expect(codeOf(() => bridge.storage.remove('missing'))).toBe('not_found')

    // `replace` truncates what is there; `append` continues from the end.
    const replaced = bridge.storage.replace('epoch')
    bridge.append.write(replaced, utf8('second'))
    bridge.append.close(replaced)
    const appended = bridge.storage.append('epoch')
    bridge.append.write(appended, utf8(' third'))
    bridge.append.close(appended)
    expect(readFileSync(join(root, 'epoch'), 'utf8')).toBe('second third')
    expect(bridge.storage.len('epoch')).toBe(12)
  })

  it('reads and seeks through a reused buffer', () => {
    const root = join(fresh(), 'results')
    const { bridge } = bridgeAt(root)
    seeded(bridge, '1-1.jsonl', 'hello world')

    const source = bridge.storage.open('1-1.jsonl')
    expect(new TextDecoder().decode(bridge.source.read(source, 5))).toBe('hello')
    expect(bridge.source.seek(source, 0, 0)).toBe(0)
    expect(new TextDecoder().decode(bridge.source.read(source, 5))).toBe('hello')
    expect(bridge.source.seek(source, -5, 2)).toBe(6)
    expect(new TextDecoder().decode(bridge.source.read(source, 100))).toBe('world')
    // Past the end a read is empty, never a failure.
    expect(bridge.source.read(source, 10)).toHaveLength(0)
    expect(bridge.source.seek(source, 1, 1)).toBe(12)
    bridge.source.close(source)
  })

  it('renames atomically, removes, touches and scans', () => {
    const root = join(fresh(), 'results')
    const { bridge } = bridgeAt(root)
    seeded(bridge, 'epoch.tmp', 'body')

    bridge.storage.rename('epoch.tmp', 'epoch')
    expect(existsSync(join(root, 'epoch.tmp'))).toBe(false)
    expect(readFileSync(join(root, 'epoch'), 'utf8')).toBe('body')

    bridge.storage.touch('epoch')
    const [entry] = bridge.storage.scan()
    expect(entry?.key).toBe('epoch')
    expect(entry?.bytes).toBe(4)
    // The idle clock is the injected one, not the wall clock.
    expect(Math.abs((entry?.modifiedMs ?? 0) - 1_000)).toBeLessThanOrEqual(1)

    bridge.storage.remove('epoch')
    expect(bridge.storage.scan()).toEqual([])
  })

  it('reports every file in the namespace and skips a directory', () => {
    const root = join(fresh(), 'results')
    const { bridge } = bridgeAt(root)
    seeded(bridge, 'a.jsonl', 'a')
    seeded(bridge, 'b.jsonl', 'bb')
    mkdirSync(join(root, 'ignored'), { recursive: true })

    expect(
      bridge.storage
        .scan()
        .map((entry) => entry.key)
        .toSorted(),
    ).toEqual(['a.jsonl', 'b.jsonl'])
  })

  it('writes the bytes it was handed, unchanged', () => {
    const root = join(fresh(), 'results')
    const { bridge } = bridgeAt(root)
    const bytes = new Uint8Array([0x00, 0xff, 0x80, 0x0a])

    const file = bridge.storage.create('raw.bin')
    expect(bridge.append.write(file, bytes)).toBe(4)
    bridge.append.close(file)
    expect(Array.from(readFileSync(join(root, 'raw.bin')))).toEqual([0x00, 0xff, 0x80, 0x0a])
  })
})

describe('handles', () => {
  it('numbers handles into its own table and releases them', () => {
    const root = join(fresh(), 'results')
    const { bridge } = bridgeAt(root)

    const first = bridge.storage.create('1-1.jsonl')
    const second = bridge.storage.open('1-1.jsonl')
    expect(first).toBeGreaterThan(0)
    expect(second).toBeGreaterThan(0)
    expect(first).not.toBe(second)
    expect(bridge.handles()).toBe(2)

    bridge.append.close(first)
    bridge.source.close(second)
    expect(bridge.handles()).toBe(0)
    // A released number is not a handle any more.
    expect(codeOf(() => bridge.append.write(first, utf8('x')))).toBe('invalid_input')
    expect(codeOf(() => bridge.source.read(second, 1))).toBe('invalid_input')
  })

  it('refuses a handle of the wrong kind, and a number that is not a handle', () => {
    const root = join(fresh(), 'results')
    const { bridge } = bridgeAt(root)
    seeded(bridge, '1-1.jsonl', 'x')

    const source = bridge.storage.open('1-1.jsonl')
    expect(codeOf(() => bridge.append.write(source, utf8('x')))).toBe('invalid_input')
    const append = bridge.storage.append('1-1.jsonl')
    expect(codeOf(() => bridge.source.read(append, 1))).toBe('invalid_input')
    // A handle number is not a descriptor: 1_000 is not an open file either.
    expect(codeOf(() => bridge.append.write(1_000, utf8('x')))).toBe('invalid_input')
  })

  it('closes every handle without deleting a file', () => {
    const root = join(fresh(), 'results')
    const { bridge } = bridgeAt(root)

    const append = bridge.storage.create('1-1.jsonl')
    bridge.append.write(append, utf8('kept'))
    const source = bridge.storage.open('1-1.jsonl')
    expect(bridge.handles()).toBe(2)

    bridge.close()
    expect(bridge.handles()).toBe(0)
    // The descriptor is gone, the result is not.
    expect(readFileSync(join(root, '1-1.jsonl'), 'utf8')).toBe('kept')
    expect(codeOf(() => bridge.append.write(append, utf8('x')))).toBe('invalid_input')
    expect(codeOf(() => bridge.source.read(source, 1))).toBe('invalid_input')
    // Closing twice is the shutdown path a plugin runs twice.
    expect(() => bridge.close()).not.toThrow()
  })
})
