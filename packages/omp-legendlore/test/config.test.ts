import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  ConfigError,
  configFingerprint,
  memoryOptions,
  parseConfig,
  resolveSpace,
  spaceAuthorized,
} from '#omp-legendlore/config'

const roots: string[] = []

function tempDir(): string {
  const path = mkdtempSync(join(tmpdir(), 'omp-legendlore-config-'))
  roots.push(path)
  return realpathSync(path)
}

afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})

function rawConfig() {
  const workspace = tempDir()
  const state = join(workspace, 'state')
  return {
    version: 1,
    clientId: 'omp-client-a',
    nodeId: 'node-a',
    writer: 'writer-a',
    stateDirectory: state,
    delivery: 'direct',
    hindsight: {
      url: 'http://127.0.0.1:18080',
      bank: 'test-bank',
      bankMode: 'shared',
      namespace: 'atlas-team',
      sourceKey: 'synthetic-source-key-0001',
      provisionBanks: false,
      timeoutMs: 2500,
    },
    spaces: {
      global: true,
      node: true,
      projects: [{ path: workspace, project: 'atlas' }],
      extra: [],
    },
    recall: { auto: true, limit: 4, timeoutMs: 750 },
  }
}

describe('trusted config', () => {
  it('parses explicit mapping and builds only the public legendlore options', () => {
    const config = parseConfig(rawConfig())
    expect(config.clientId).toBe('omp-client-a')
    expect(config.hindsight).toMatchObject({
      bankMode: 'shared',
      namespace: 'atlas-team',
      provisionBanks: false,
    })
    expect(memoryOptions(config)).toEqual({
      provider: 'hindsight',
      options: {
        url: 'http://127.0.0.1:18080',
        bank: 'test-bank',
        bankMode: 'shared',
        namespace: 'atlas-team',
        writer: 'writer-a',
        sourceKey: 'synthetic-source-key-0001',
        provisionBanks: false,
        timeoutMs: 2500,
      },
    })
  })

  it('defaults bankMode to shared and rejects null or retired guard options with removal guidance', () => {
    const raw = rawConfig()
    const withoutMode: Record<string, unknown> = { ...raw.hindsight }
    delete withoutMode.bankMode
    const defaulted = parseConfig({ ...raw, hindsight: withoutMode })
    expect(defaulted.hindsight.bankMode).toBe('shared')
    expect(memoryOptions(defaulted).options).toMatchObject({ bankMode: 'shared' })

    expect(() => parseConfig({ ...raw, hindsight: { ...raw.hindsight, bankMode: null } })).toThrow(
      ConfigError,
    )
    for (const key of ['singleTagGuard', 'rawlessBankGuard'] as const) {
      let failure: unknown
      try {
        parseConfig({ ...raw, hindsight: { ...raw.hindsight, [key]: true } })
      } catch (error) {
        failure = error
      }
      expect(failure).toBeInstanceOf(ConfigError)
      expect(failure).toHaveProperty('field', `hindsight.${key}`)
      expect(failure).toHaveProperty(
        'message',
        expect.stringMatching(new RegExp(`delete hindsight\\.${key}`, 'iu')),
      )
    }
  })

  it('rejects malformed, unknown, relative or ambiguous configuration', () => {
    const cases: Array<() => unknown> = [
      () => parseConfig({ ...rawConfig(), version: 2 }),
      () => parseConfig({ ...rawConfig(), unexpected: true }),
      () => parseConfig({ ...rawConfig(), stateDirectory: 'relative/state' }),
      () => parseConfig({ ...rawConfig(), delivery: 'publish' }),
      () => {
        const raw = rawConfig()
        return parseConfig({
          ...raw,
          hindsight: { ...raw.hindsight, url: 'file:///tmp/hindsight' },
        })
      },
      () => {
        const raw = rawConfig()
        return parseConfig({ ...raw, hindsight: { ...raw.hindsight, sourceKey: 'short' } })
      },
      () => {
        const raw = rawConfig()
        return parseConfig({
          ...raw,
          hindsight: {
            ...raw.hindsight,
            apiKey: 'same-credential-value-0001',
            sourceKey: 'same-credential-value-0001',
          },
        })
      },
      () =>
        parseConfig({
          ...rawConfig(),
          spaces: {
            global: 'yes',
            node: false,
            projects: [],
            extra: [],
          },
        }),
      () =>
        parseConfig({
          ...rawConfig(),
          spaces: {
            global: false,
            node: false,
            projects: [],
            extra: ['basename-only'],
          },
        }),
      () =>
        parseConfig({
          ...rawConfig(),
          spaces: {
            global: false,
            node: false,
            projects: [],
            extra: ['project:atlas', 'project:atlas'],
          },
        }),
    ]
    for (const build of cases) {
      expect(build).toThrow(ConfigError)
    }
  })

  it('confirms only the exact mapped workspace and never infers from names', () => {
    const workspace = tempDir()
    const sibling = tempDir()
    const nested = join(workspace, 'atlas')
    const config = parseConfig({
      ...rawConfig(),
      spaces: {
        global: false,
        node: true,
        projects: [
          { path: workspace, project: 'atlas' },
          { path: sibling, project: 'atlas' },
        ],
        extra: [],
      },
    })
    expect(resolveSpace(config, workspace, {}).space).toBe('project:atlas')
    expect(resolveSpace(config, sibling, {}).space).toBe('project:atlas')
    expect(resolveSpace(config, workspace, { scope: 'project' }).space).toBe('project:atlas')
    expect(resolveSpace(config, workspace, { space: 'project:atlas' }).space).toBe('project:atlas')
    expect(resolveSpace(config, workspace, { space: 'node:node-a' }).space).toBe('node:node-a')
    expect(resolveSpace(config, workspace, { space: 'node' }).space).toBe('node:node-a')
    expect(() => resolveSpace(config, workspace, { space: 'global' })).toThrow(ConfigError)
    expect(() => resolveSpace(config, nested, {})).toThrow(ConfigError)
    expect(() => resolveSpace(config, nested, { scope: 'project' })).toThrow(ConfigError)
    expect(() => resolveSpace(config, workspace, { space: 'node:node-b' })).toThrow(ConfigError)
    expect(() => resolveSpace(config, workspace, { space: 'project:other' })).toThrow(ConfigError)
    expect(spaceAuthorized(config, workspace, 'project:atlas')).toBe(true)
    expect(spaceAuthorized(config, workspace, 'project:other')).toBe(false)
  })

  it('uses explicit extra grants and keeps nodeId logical', () => {
    const workspace = tempDir()
    const config = parseConfig({
      ...rawConfig(),
      spaces: {
        global: true,
        node: true,
        projects: [{ path: workspace, project: 'atlas' }],
        extra: ['node:node-b', 'project:other'],
      },
    })
    const binding: unknown = expect.any(String)
    expect(resolveSpace(config, workspace, { space: 'global' })).toEqual({
      space: 'global',
      binding,
    })
    expect(resolveSpace(config, workspace, { space: 'project:atlas' })).toMatchObject({
      space: 'project:atlas',
      nodeId: 'node-a',
    })
    expect(resolveSpace(config, workspace, { space: 'project:other' })).toMatchObject({
      space: 'project:other',
      nodeId: 'node-a',
    })
    expect(resolveSpace(config, workspace, { space: 'node:node-b' })).toMatchObject({
      space: 'node:node-b',
      nodeId: 'node-a',
    })
    expect(() => resolveSpace(config, workspace, { space: 'global', scope: 'global' })).toThrow(
      ConfigError,
    )
  })

  it('fingerprints the remote domain and revocations but not credentials or tuning', () => {
    const raw = rawConfig()
    const hindsight = raw.hindsight
    const base = parseConfig(raw)
    const same = parseConfig({
      ...raw,
      hindsight: {
        ...hindsight,
        apiKey: 'rotated-synthetic-credential',
        timeoutMs: 9000,
      },
      recall: { auto: false, limit: 20, timeoutMs: 5000 },
    })
    expect(configFingerprint(same)).toBe(configFingerprint(base))
    const rotatedSource = parseConfig({
      ...raw,
      hindsight: { ...hindsight, sourceKey: 'another-synthetic-source-key-0002' },
    })
    expect(configFingerprint(rotatedSource)).not.toBe(configFingerprint(base))
    const otherTenant = parseConfig({
      ...raw,
      hindsight: { ...hindsight, namespace: 'other-tenant' },
    })
    expect(configFingerprint(otherTenant)).not.toBe(configFingerprint(base))
    const revoked = parseConfig({
      ...raw,
      spaces: { global: false, node: true, projects: [], extra: [] },
    })
    expect(configFingerprint(revoked)).not.toBe(configFingerprint(base))
  })

  it('pins the physical workspace and requires a new confirmation after same-path replacement', () => {
    const workspace = tempDir()
    const state = tempDir()
    const raw = {
      ...rawConfig(),
      stateDirectory: state,
      spaces: {
        global: false,
        node: true,
        projects: [{ path: workspace, project: 'atlas' }],
        extra: [],
      },
    }
    const config = parseConfig(raw)
    const original = resolveSpace(config, workspace, {})
    expect(resolveSpace(config, workspace, {}).binding).toBe(original.binding)
    const moved = `${workspace}-old`
    renameSync(workspace, moved)
    mkdirSync(workspace, { mode: 0o700 })
    let failure: unknown
    try {
      resolveSpace(config, workspace, {})
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(ConfigError)
    expect(failure).toMatchObject({ field: 'spaces.identity', denied: true })
    expect(() => resolveSpace(config, workspace, { space: 'global' })).toThrow(ConfigError)
    const reconfirmed = parseConfig({
      ...raw,
      spaces: {
        global: false,
        node: true,
        projects: [{ path: workspace, project: 'atlas', confirmation: 'replacement-1' }],
        extra: [],
      },
    })
    expect(configFingerprint(reconfirmed)).not.toBe(configFingerprint(config))
    const replacement = resolveSpace(reconfirmed, workspace, {})
    expect(replacement.space).toBe('project:atlas')
    expect(replacement.binding).not.toBe(original.binding)
  })

  it('accepts and forwards an absolute trusted migration catalog path', () => {
    const raw = rawConfig()
    const hindsight = raw.hindsight
    const catalog = join(tempDir(), 'catalog.json')
    const base = parseConfig(raw)
    const withCatalog = parseConfig({
      ...raw,
      hindsight: { ...hindsight, migrationCatalog: catalog },
    })
    expect(memoryOptions(withCatalog).options).toMatchObject({ migrationCatalog: catalog })
    expect(configFingerprint(withCatalog)).not.toBe(configFingerprint(base))
    expect(() =>
      parseConfig({
        ...raw,
        hindsight: { ...hindsight, migrationCatalog: 'relative/catalog.json' },
      }),
    ).toThrow(ConfigError)
    expect(() =>
      parseConfig({
        ...raw,
        spaces: {
          global: false,
          node: false,
          projects: [{ path: tempDir(), project: 'atlas', confirmation: '   ' }],
          extra: [],
        },
      }),
    ).toThrow(ConfigError)
  })

  it('supports per-space provisioning only when the trusted config is the owner', () => {
    const raw = rawConfig()
    const hindsight = raw.hindsight
    const owner = parseConfig({
      ...raw,
      hindsight: { ...hindsight, bankMode: 'per-space', provisionBanks: true },
    })
    const reader = parseConfig({
      ...raw,
      hindsight: { ...hindsight, bankMode: 'per-space', provisionBanks: false },
    })
    expect(memoryOptions(owner).options).toMatchObject({
      bankMode: 'per-space',
      provisionBanks: true,
    })
    expect(memoryOptions(reader).options).toMatchObject({
      bankMode: 'per-space',
      provisionBanks: false,
    })
  })
})
