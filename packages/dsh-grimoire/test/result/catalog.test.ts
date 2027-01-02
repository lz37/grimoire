/**
 * The durable host result index.
 *
 * These tests prove the private storage half of U1: each Agent gets one small
 * snapshot under `catalog/`, named only by a hash, that survives a restart and
 * fails closed on corruption or an unsafe path. A rejected save or a failed
 * replace must leave the previous snapshot readable.
 */
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  linkSync,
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

import { openResultIndex } from '#dsh-grimoire/result/catalog'

import type { ResultEntry } from 'arcanist'

const temporary: string[] = []

function fresh(): string {
  const dir = mkdtempSync(join(tmpdir(), 'grimoire-result-catalog-'))
  temporary.push(dir)
  return dir
}

function entry(overrides: Partial<ResultEntry> = {}): ResultEntry {
  return {
    path: 'a'.repeat(32),
    source: '["global","shell","local-1"]',
    target: 'global',
    nodeId: 'node-1',
    root: '/srv/private-project',
    registration: 'registration-1',
    localId: 'local-1',
    createdMs: 1_000,
    touchedMs: 2_000,
    bytes: 42,
    lines: 3,
    closed: true,
    ...overrides,
  }
}

function agentHash(agentId: string): string {
  return createHash('sha256').update(agentId, 'utf8').digest('hex')
}

function errorOf(run: () => unknown): Error {
  try {
    run()
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
  throw new Error('expected the call to fail')
}

/** Write a hand-built envelope with a valid checksum, for schema tests. */
function writeEnvelope(path: string, agent: string, entries: unknown): void {
  const payload = JSON.stringify(entries)
  const digest = createHash('sha256').update(payload, 'utf8').digest('hex')
  writeFileSync(
    path,
    JSON.stringify({ format: 'dsh-grimoire-result-index', version: 1, agent, digest, payload }),
  )
}

afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('the durable result index', () => {
  it('creates the catalog and keeps Agent and metadata names out of file paths', () => {
    const root = join(fresh(), 'results')
    const index = openResultIndex(root)
    const agentId = 'agent/../with sensitive name'
    const saved = entry()
    index.save(agentId, [saved])

    const catalog = join(root, 'catalog')
    if (process.platform !== 'win32') expect(statSync(catalog).mode & 0o777).toBe(0o700)
    const names = readdirSync(catalog)
    expect(names).toHaveLength(1)
    expect(names[0]).toMatch(/^[0-9a-f]{64}\.json$/u)
    expect(names[0]).toBe(`${agentHash(agentId)}.json`)
    expect(names[0]).not.toContain(agentId)
    expect(names[0]).not.toContain(saved.source)
    expect(names[0]).not.toContain(saved.root ?? '')
    expect(names[0]).not.toContain(saved.localId)
    expect(names[0]).not.toContain(saved.path)
    if (process.platform !== 'win32') {
      expect(statSync(join(catalog, names[0] ?? '')).mode & 0o777).toBe(0o600)
    }
  })

  it('persists an updated snapshot across restart and scopes each Agent separately', () => {
    const root = join(fresh(), 'results')
    const first = entry()
    const second = entry({
      path: 'b'.repeat(32),
      source: '["workspace","fs","ws-1"]',
      target: 'workspace',
      registration: undefined,
      nodeId: undefined,
      root: '/srv/workspace',
      localId: 'local-2',
      closed: false,
      retired: true,
      idleMs: 500,
      lifetimeMs: 5_000,
    })
    const other = entry({ path: 'c'.repeat(32), source: '["node","shell","n-1"]', target: 'node' })

    const index = openResultIndex(root)
    index.save('agent-a', [first])
    index.save('agent-b', [other])
    expect(index.load('agent-a')).toEqual([first])
    index.save('agent-a', [first, second])

    const restarted = openResultIndex(root)
    expect(restarted.load('agent-a')).toEqual([first, second])
    expect(restarted.load('agent-b')).toEqual([other])
    expect(restarted.load('agent-never-saved')).toEqual([])
  })

  it('accepts entries with the optional fields absent', () => {
    const root = join(fresh(), 'results')
    const minimal: ResultEntry = {
      path: 'd'.repeat(32),
      source: '["host","mcp"]',
      target: 'global',
      localId: 'local-min',
      createdMs: 0,
      touchedMs: 0,
      bytes: 0,
      lines: 0,
      closed: true,
    }
    const index = openResultIndex(root)
    index.save('agent-min', [minimal])
    expect(openResultIndex(root).load('agent-min')).toEqual([minimal])
  })

  it('fails closed for corrupt, truncated, tampered, wrong-Agent and oversized files', () => {
    const root = join(fresh(), 'results')
    const index = openResultIndex(root)
    const saved = entry()
    index.save('agent-a', [saved])
    index.save('agent-b', [entry({ path: 'e'.repeat(32), source: '["b"]' })])
    const catalog = join(root, 'catalog')
    const fileA = join(catalog, `${agentHash('agent-a')}.json`)
    const fileB = join(catalog, `${agentHash('agent-b')}.json`)
    const validA = readFileSync(fileA)
    const validB = readFileSync(fileB)

    writeFileSync(fileA, '{not json')
    expect(errorOf(() => index.load('agent-a')).message).toContain('not valid JSON')

    writeFileSync(fileA, validA.subarray(0, Math.floor(validA.length / 2)))
    expect(() => index.load('agent-a')).toThrow()

    const tampered: unknown = JSON.parse(validA.toString('utf8'))
    if (typeof tampered !== 'object' || tampered === null || !('payload' in tampered)) {
      throw new Error('result index envelope lacked a payload')
    }
    const payload = tampered.payload
    if (typeof payload !== 'string') throw new Error('result index payload was not text')
    writeFileSync(
      fileA,
      JSON.stringify({ ...tampered, payload: payload.replace('local-1', 'local-x') }),
    )
    expect(errorOf(() => index.load('agent-a')).message).toContain('checksum')

    writeFileSync(fileA, validB)
    expect(errorOf(() => index.load('agent-a')).message).toContain('another Agent')

    writeFileSync(fileB, JSON.stringify({ format: 'dsh-grimoire-result-index', version: 2 }))
    expect(errorOf(() => index.load('agent-b')).message).toContain('envelope')

    writeFileSync(fileA, Buffer.alloc(9 * 1024 * 1024, 0x20))
    expect(errorOf(() => index.load('agent-a')).message).toContain('size limit')

    // A corrupt file is a failure, never an empty listing.
    expect(() => index.load('agent-a')).toThrow()
  })

  it('rejects a snapshot whose payload has invalid or duplicate entries', () => {
    const root = join(fresh(), 'results')
    const index = openResultIndex(root)
    const catalog = join(root, 'catalog')
    const file = join(catalog, `${agentHash('agent-bad')}.json`)

    writeEnvelope(file, agentHash('agent-bad'), [{ ...entry(), path: 'short' }])
    expect(errorOf(() => index.load('agent-bad')).message).toContain('entry is invalid')

    writeEnvelope(file, agentHash('agent-bad'), [entry(), entry()])
    expect(errorOf(() => index.load('agent-bad')).message).toContain('duplicate')

    writeEnvelope(file, agentHash('agent-bad'), [
      entry(),
      entry({ path: 'f'.repeat(32), source: '["other"]' }),
      entry({ path: 'f'.repeat(32), source: '["third"]' }),
    ])
    expect(errorOf(() => index.load('agent-bad')).message).toContain('duplicate')
  })

  it.each(['root', 'catalog'])('refuses a linked %s on open and during use', (part) => {
    const base = fresh()
    const root = join(base, 'results')
    const index = openResultIndex(root)
    index.save('agent-a', [entry()])
    const name = `${agentHash('agent-a')}.json`
    const original = readFileSync(join(root, 'catalog', name))

    const linked = part === 'root' ? root : join(root, 'catalog')
    const relocated = join(base, 'relocated')
    renameSync(linked, relocated)
    // Junctions do not require the Windows privilege for file symlinks.
    symlinkSync(relocated, linked, 'junction')

    expect(() => openResultIndex(root)).toThrow(/not a real directory/u)
    expect(() => index.load('agent-a')).toThrow(/not a real directory/u)
    expect(() => index.save('agent-a', [entry({ lines: 9 })])).toThrow(/not a real directory/u)
    expect(() => index.sweep?.(100_000_000)).toThrow(/not a real directory/u)
    const realCatalog = part === 'root' ? join(relocated, 'catalog') : relocated
    expect(readdirSync(realCatalog)).toEqual([name])
    expect(readFileSync(join(realCatalog, name))).toEqual(original)
  })

  const fileLinks = [
    { kind: 'hard link', link: linkSync },
    ...(process.platform === 'win32' ? [] : [{ kind: 'symbolic link', link: symlinkSync }]),
  ]
  it.each(fileLinks)('refuses even a valid snapshot behind a $kind', ({ link }) => {
    const base = fresh()
    const root = join(base, 'results')
    const index = openResultIndex(root)
    index.save('agent-a', [entry()])
    const target = join(root, 'catalog', `${agentHash('agent-a')}.json`)
    const original = readFileSync(target)
    const external = join(base, 'external.json')
    renameSync(target, external)
    link(external, target)

    expect(() => index.load('agent-a')).toThrow(/single link/u)
    expect(() => index.save('agent-a', [entry({ lines: 9 })])).toThrow(/single link/u)
    expect(() => index.sweep?.(100_000_000)).toThrow(/single link/u)
    expect(readFileSync(external)).toEqual(original)
  })

  it('preserves the prior snapshot when a save is rejected or cannot publish', () => {
    const root = join(fresh(), 'results')
    const index = openResultIndex(root)
    const saved = entry()
    index.save('agent-a', [saved])

    expect(() => index.save('agent-a', [{ ...entry(), path: 'bogus' }])).toThrow()
    expect(index.load('agent-a')).toEqual([saved])

    expect(() =>
      index.save('agent-a', [saved, entry({ path: 'b'.repeat(32), source: saved.source })]),
    ).toThrow()
    expect(index.load('agent-a')).toEqual([saved])

    // Make the catalog path unusable: publication fails before touching disk.
    const catalog = join(root, 'catalog')
    const parked = join(root, 'catalog-parked')
    renameSync(catalog, parked)
    writeFileSync(catalog, 'not a directory')
    expect(() =>
      index.save('agent-a', [entry({ path: 'c'.repeat(32), source: '["new"]' })]),
    ).toThrow()
    expect(() => index.load('agent-a')).toThrow()
    rmSync(catalog)
    renameSync(parked, catalog)
    expect(index.load('agent-a')).toEqual([saved])
    expect(readdirSync(catalog)).toEqual([`${agentHash('agent-a')}.json`])
  })

  const cannotRestrictDirectory = process.platform === 'win32' || process.getuid?.() === 0
  it.skipIf(cannotRestrictDirectory)(
    'leaves the old snapshot when the catalog became read-only',
    () => {
      const root = join(fresh(), 'results')
      const index = openResultIndex(root)
      const saved = entry()
      index.save('agent-a', [saved])
      const catalog = join(root, 'catalog')
      chmodSync(catalog, 0o500)
      try {
        expect(() =>
          index.save('agent-a', [entry({ path: 'c'.repeat(32), source: '["new"]' })]),
        ).toThrow()
      } finally {
        chmodSync(catalog, 0o700)
      }
      expect(index.load('agent-a')).toEqual([saved])
      expect(readdirSync(catalog)).toEqual([`${agentHash('agent-a')}.json`])
    },
  )

  it('validates every entry field before writing anything', () => {
    const root = join(fresh(), 'results')
    const index = openResultIndex(root)
    const catalog = join(root, 'catalog')

    expect(() => index.save('agent-a', [{ ...entry(), path: 'A'.repeat(32) }])).toThrow()
    expect(() => index.save('agent-a', [{ ...entry(), path: 'A'.repeat(31) }])).toThrow()
    expect(() => index.save('agent-a', [{ ...entry(), bytes: -1 }])).toThrow()
    expect(() => index.save('agent-a', [{ ...entry(), lines: 1.5 }])).toThrow()
    expect(() => index.save('agent-a', [{ ...entry(), idleMs: -1 }])).toThrow()
    expect(() => index.save('agent-a', [{ ...entry(), lifetimeMs: 0.5 }])).toThrow()
    for (const invalid of [
      { ...entry(), closed: 'yes' },
      { ...entry(), extra: 'unknown' },
    ]) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- invalid persisted rows are passed deliberately to exercise catalog validation
      expect(() => index.save('agent-a', [invalid as unknown as ResultEntry])).toThrow()
    }
    expect(existsSync(join(catalog, `${agentHash('agent-a')}.json`))).toBe(false)
    expect(readdirSync(catalog)).toEqual([])
  })

  it('reclaims expired closed entries and removes emptied or empty snapshots on sweep', () => {
    const root = join(fresh(), 'results')
    const index = openResultIndex(root)
    const now = 100_000
    const expiredClosed = entry({
      path: '1'.repeat(32),
      source: '["closed"]',
      closed: true,
      createdMs: 0,
      touchedMs: 0,
      idleMs: 1_000,
      lifetimeMs: 10_000,
    })
    const expiredRetired = entry({
      path: '2'.repeat(32),
      source: '["retired"]',
      closed: true,
      retired: true,
      createdMs: 0,
      touchedMs: 0,
      idleMs: 1_000,
      lifetimeMs: 10_000,
    })
    const liveOpen = entry({
      path: '3'.repeat(32),
      source: '["open"]',
      closed: false,
      createdMs: 95_000,
      touchedMs: 95_000,
      idleMs: 1_000,
      lifetimeMs: 50_000,
    })
    const liveClosed = entry({
      path: '4'.repeat(32),
      source: '["live"]',
      closed: true,
      createdMs: 95_000,
      touchedMs: 95_000,
      idleMs: 10_000,
      lifetimeMs: 50_000,
    })

    index.save('agent-mixed', [expiredClosed, liveOpen, expiredRetired, liveClosed])
    index.save('agent-abandoned', [expiredClosed, expiredRetired])
    index.save('agent-live', [liveOpen, liveClosed])
    index.save('agent-empty', [])
    const catalog = join(root, 'catalog')
    const liveFile = join(catalog, `${agentHash('agent-live')}.json`)
    const liveBefore = readFileSync(liveFile)
    const unrelated = join(catalog, 'unrelated')
    writeFileSync(unrelated, 'keep')

    index.sweep?.(now)

    expect(index.load('agent-mixed')).toEqual([liveOpen, liveClosed])
    expect(index.load('agent-abandoned')).toEqual([])
    expect(existsSync(join(catalog, `${agentHash('agent-abandoned')}.json`))).toBe(false)
    expect(existsSync(join(catalog, `${agentHash('agent-empty')}.json`))).toBe(false)
    expect(readFileSync(liveFile)).toEqual(liveBefore)
    expect(readFileSync(unrelated, 'utf8')).toBe('keep')
  })

  it('round-trips snapshot participant bindings and rejects malformed ones', () => {
    const root = join(fresh(), 'results')
    const index = openResultIndex(root)
    const snapshot: ResultEntry = {
      path: 'f'.repeat(32),
      source: '["memory_snapshot","1-snapshot"]',
      target: 'snapshot',
      localId: '1-snapshot',
      createdMs: 1_000,
      touchedMs: 1_000,
      bytes: 50,
      lines: 2,
      closed: true,
      snapshot: {
        bindings: [
          { target: { kind: 'global' }, identity: '["global","global"]' },
          {
            target: { kind: 'node', node: 'alpha' },
            nodeId: 'alpha-id',
            identity: '["node:machine","alpha-id"]',
          },
          {
            target: { kind: 'workspace', node: 'alpha', workspace: 'repo' },
            nodeId: 'alpha-id',
            root: '/roots/alpha/repo',
            registration: 'reg-alpha-1',
            identity: '["project:/forge.example/team/repo","workspace"]',
          },
        ],
      },
    }
    index.save('agent-snap', [snapshot])
    expect(openResultIndex(root).load('agent-snap')).toEqual([snapshot])

    for (const invalid of [
      { ...snapshot, snapshot: { bindings: [] } },
      { ...snapshot, snapshot: { bindings: [{ target: { kind: 'node', node: '' } }] } },
      { ...snapshot, snapshot: { bindings: [{ target: { kind: 'global' }, extra: true }] } },
      { ...snapshot, snapshot: { bindings: [{ target: { kind: 'global' }, identity: '' }] } },
    ]) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- invalid persisted rows are passed deliberately to exercise catalog validation
      expect(() => index.save('agent-snap', [invalid as unknown as ResultEntry])).toThrow()
    }
  })
})
