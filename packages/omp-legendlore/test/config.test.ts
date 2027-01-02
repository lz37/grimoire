import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { memoryTags, projectSpace } from 'legendlore'
import { afterEach, describe, expect, it } from 'vitest'

import {
  ConfigError,
  configFingerprint,
  memoryOptions,
  parseConfig,
  resolveSpace,
} from '#omp-legendlore/config'

import { initProject, SYNTHETIC_PROJECT, SYNTHETIC_REMOTE } from './omp-runtime.js'

const roots: string[] = []

function tempDir(): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'omp-legendlore-config-')))
  roots.push(path)
  return path
}

afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})

function rawConfig() {
  return {
    version: 1,
    clientId: 'omp-client-a',
    nodeId: 'node-a',
    writer: 'writer-a',
    stateDirectory: join(tempDir(), 'state'),
    hindsight: {
      url: 'http://127.0.0.1:18080',
      bank: 'test-bank',
      namespace: 'atlas-team',
      sourceKey: 'synthetic-source-key-0001',
    },
  }
}

describe('trusted OMP space admission', () => {
  it('resolves real repository roots below cwd and shares SSH/HTTPS identities but not forks', () => {
    const root = tempDir()
    const ssh = join(root, 'first', 'atlas')
    const https = join(root, 'second', 'atlas')
    const fork = join(root, 'third', 'atlas')
    initProject(ssh, SYNTHETIC_REMOTE)
    writeFileSync(join(ssh, '.git', 'config'), '\n[remote]\n\tpushDefault = origin\n', {
      flag: 'a',
    })
    initProject(https, 'https://user:placeholder@github.example/fictional-team/atlas')
    initProject(fork, 'ssh://git@github.example:2222/different-team/atlas.git')
    const nested = join(ssh, 'pkg', 'src')
    mkdirSync(nested, { recursive: true })
    const config = parseConfig(rawConfig())
    const checkedOut = resolveSpace(config, ssh)
    expect(resolveSpace(config, nested)).toEqual(checkedOut)
    expect(checkedOut.space).toBe(SYNTHETIC_PROJECT)
    expect(resolveSpace(config, https).space).toBe(SYNTHETIC_PROJECT)
    expect(resolveSpace(config, https).binding).not.toBe(checkedOut.binding)
    expect(resolveSpace(config, fork).space).toBe(
      'project:/github.example:2222/different-team/atlas',
    )
  })

  it('uses Global for a plain cwd and a path identity for an explicitly selected or initialized project', () => {
    const cwd = tempDir()
    const raw = rawConfig()
    const config = parseConfig({ ...raw, nodeId: undefined })
    const before = resolveSpace(config, cwd, ['project'])
    expect(resolveSpace(config, cwd).space).toBe('global')
    expect(before.space).toBe(projectSpace(raw.clientId, cwd))
    expect(resolveSpace(config, cwd, [before.space])).toEqual(before)
    initProject(cwd)
    expect(resolveSpace(config, cwd)).toEqual(before)
    initProject(cwd, SYNTHETIC_REMOTE)
    expect(resolveSpace(config, cwd).space).toBe(SYNTHETIC_PROJECT)
    expect(resolveSpace(config, cwd).binding).not.toBe(before.binding)
  })

  it('does not turn an unreadable or ambiguous repository into Global or a path identity', () => {
    const broken = tempDir()
    writeFileSync(join(broken, '.git'), 'not a Git file\n')
    const ambiguous = tempDir()
    initProject(ambiguous, SYNTHETIC_REMOTE)
    writeFileSync(
      join(ambiguous, '.git', 'config'),
      '\n[remote "fork"]\n\turl = https://github.example/other/atlas\n',
      { flag: 'a' },
    )
    const config = parseConfig(rawConfig())
    for (const cwd of [broken, ambiguous]) {
      expect(() => resolveSpace(config, cwd)).toThrow('spaces.git')
      expect(() => resolveSpace(config, cwd, ['project', 'global'])).toThrow('spaces.git')
      expect(resolveSpace(config, cwd, ['global']).space).toBe('global')
    }
  })

  it('canonicalizes the entire selection without granting a denied member or omitting its physical binding', () => {
    const cwd = tempDir()
    initProject(cwd, SYNTHETIC_REMOTE)
    const raw = rawConfig()
    const other = 'node:other-machine'
    const config = parseConfig({ ...raw, spaces: { node: true, extra: [other] } })
    const base = resolveSpace(config, cwd, ['project', 'node', 'global', other])
    expect(memoryTags(base.space)).toEqual(['global', 'node:node-a', other, SYNTHETIC_PROJECT])
    expect(
      resolveSpace(config, cwd, [other, 'node:node-a', 'global', SYNTHETIC_PROJECT, 'project']),
    ).toEqual(base)
    expect(() => resolveSpace(config, cwd, ['project', 'node:unauthorized'])).toThrow(
      'spaces.authorization',
    )
    const denied = parseConfig({ ...raw, spaces: { project: false } })
    expect(() => resolveSpace(denied, cwd)).toThrow('spaces.authorization')
    expect(() => resolveSpace(denied, cwd, ['project', 'global'])).toThrow('spaces.authorization')
    const noGlobal = parseConfig({ ...raw, spaces: { global: false } })
    expect(() => resolveSpace(noGlobal, tempDir())).toThrow('spaces.authorization')
    expect(() => resolveSpace(noGlobal, cwd, ['project', 'global'])).toThrow('spaces.authorization')

    renameSync(cwd, `${cwd}-old`)
    roots.push(`${cwd}-old`)
    initProject(cwd, SYNTHETIC_REMOTE)
    const replaced = resolveSpace(config, cwd, ['project', 'node', 'global', other])
    expect(replaced.space).toBe(base.space)
    expect(replaced.binding).not.toBe(base.binding)
  })

  it('rejects obsolete configuration and selectors that could produce wildcard grants', () => {
    const raw = rawConfig()
    for (const key of ['bankMode', 'provisionBanks', 'singleTagGuard', 'rawlessBankGuard']) {
      expect(() => parseConfig({ ...raw, hindsight: { ...raw.hindsight, [key]: true } })).toThrow(
        `hindsight.${key}`,
      )
    }
    expect(() => parseConfig({ ...raw, spaces: { projects: [] } })).toThrow('spaces.projects')
    expect(() => parseConfig({ ...raw, spaces: { extra: ['project:*'] } })).toThrow('spaces.extra')
    expect(() => parseConfig({ ...raw, spaces: { extra: ['global'] } })).toThrow('spaces.extra')
    expect(() => parseConfig({ ...raw, nodeId: '*' })).toThrow('nodeId')
    expect(() => parseConfig({ ...raw, stateDirectory: 'relative/state' })).toThrow(
      'stateDirectory',
    )
    expect(() =>
      parseConfig({ ...raw, hindsight: { ...raw.hindsight, apiKey: raw.hindsight.sourceKey } }),
    ).toThrow('sourceKey')
    expect(() => parseConfig({ ...raw, version: 2 })).toThrow(ConfigError)
  })

  it('fingerprints authorization and domain changes but not transport credentials or tuning', () => {
    const raw = rawConfig()
    const baseline = configFingerprint(parseConfig(raw))
    const rotated = parseConfig({
      ...raw,
      hindsight: {
        ...raw.hindsight,
        apiKey: 'synthetic-new-credential',
        timeoutMs: 1000,
        recallCacheMs: 0,
        mentalModelsCacheMs: 600000,
        autoRecall: { budget: 'low', maxTokens: 512, rerank: { prune: true, dedup: false } },
      },
      recall: { timeoutMs: 1500, enhance: 'mental_models' },
    })
    expect(configFingerprint(rotated)).toBe(baseline)
    expect(configFingerprint(parseConfig({ ...raw, spaces: { project: false } }))).not.toBe(
      baseline,
    )
    expect(
      configFingerprint(
        parseConfig({ ...raw, hindsight: { ...raw.hindsight, namespace: 'other' } }),
      ),
    ).not.toBe(baseline)
  })

  it('rejects a timeout that would fire immediately because of timer overflow', () => {
    const raw = rawConfig()
    expect(() => parseConfig({ ...raw, recall: { timeoutMs: 2_147_483_648 } })).toThrow(
      'recall.timeoutMs',
    )
  })

  it('forwards optional Hindsight provider options without requiring them', () => {
    const raw = rawConfig()
    const defaults = memoryOptions(parseConfig(raw))
    expect(defaults).toMatchObject({ provider: 'hindsight' })
    expect(defaults.options).not.toHaveProperty('recallCacheMs')
    expect(defaults.options).not.toHaveProperty('mentalModelsCacheMs')
    expect(defaults.options).not.toHaveProperty('autoRecall')

    const autoRecall = { budget: 'high', maxTokens: 2048, rerank: { prune: true, dedup: true } }
    const configured = parseConfig({
      ...raw,
      hindsight: {
        ...raw.hindsight,
        recallCacheMs: 0,
        mentalModelsCacheMs: 600000,
        autoRecall,
      },
      recall: { enhance: 'reflect' },
    })
    expect(configured.recall.enhance).toBe('reflect')
    expect(memoryOptions(configured).options).toMatchObject({
      recallCacheMs: 0,
      mentalModelsCacheMs: 600000,
      autoRecall,
    })
  })

  it('rejects an invalid automatic enhancement selection', () => {
    const raw = rawConfig()
    expect(() => parseConfig({ ...raw, recall: { enhance: 'both' } })).toThrow('recall.enhance')
  })
})
