import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, expect, it } from 'vitest'

import { readMigrationConfig } from '#legendlore/migration/config'
import { MigrationError } from '#legendlore/migration/files'

const roots: string[] = []
const ENV = { MIGRATION_SOURCE_KEY: 'synthetic-migration-source-domain-key' }

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function writeConfig(target: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'legend-migration-config-'))
  roots.push(root)
  const path = join(root, 'config.json')
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      defaultOrigin: 'old-origin',
      stateDirectory: 'state',
      target: {
        url: 'http://127.0.0.1:58888',
        bank: 'new-bank',
        namespace: 'migration-fixture',
        writer: 'migration-operator',
        sourceKeyEnv: 'MIGRATION_SOURCE_KEY',
        ...target,
      },
      inputs: [
        {
          kind: 'grimoire',
          bank: 'legacy-bank',
          ledger: 'ledger.sqlite',
          rules: [{ from: 'ws:old', to: 'project:atlas' }],
        },
      ],
    }),
  )
  return path
}

it('defaults target bankMode to shared and forwards no guard options', () => {
  const config = readMigrationConfig(writeConfig({}), ENV)
  expect(config.target).toEqual({ bank: 'new-bank', bankMode: 'shared' })
  expect(config.providerOptions).toMatchObject({ bankMode: 'shared' })
  expect(config.providerOptions).not.toHaveProperty('singleTagGuard')
  expect(config.providerOptions).not.toHaveProperty('rawlessBankGuard')

  const perSpace = readMigrationConfig(writeConfig({ bankMode: 'per-space' }), ENV)
  expect(perSpace.target).toEqual({ bank: 'new-bank', bankMode: 'per-space' })
  expect(perSpace.providerOptions).toMatchObject({ bankMode: 'per-space' })
})

it('rejects null bankMode and retired guard fields with removal instructions', () => {
  expect(() => readMigrationConfig(writeConfig({ bankMode: null }), ENV)).toThrow(MigrationError)
  for (const key of ['singleTagGuard', 'rawlessBankGuard'] as const) {
    expect(() => readMigrationConfig(writeConfig({ [key]: true }), ENV)).toThrow(
      new RegExp(`Remove target\\.${key}`, 'u'),
    )
  }
})
