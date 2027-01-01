import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, test } from 'vitest'

import { TestDeployment, admin, dsh, localUrl, postgresUrl, until, writerPid } from './support.ts'

const packageRoot = fileURLToPath(new URL('../', import.meta.url))
const probe = fileURLToPath(new URL('./fixtures/postgres-probe/', import.meta.url))
const identityPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u

function exposedUrl(marker: string): string {
  const url = localUrl(postgresUrl)
  url.searchParams.set('application_name', 'scribe-exposed-probe')
  url.hash = marker
  return url.href
}

function profile(
  home: string,
  deployment: string,
  options: {
    bundle: 'headless' | 'web'
    exposePostgres?: boolean
    managedCredentials?: boolean
  },
): string {
  const name = options.bundle === 'web' ? 'scribe-postgres-web' : 'scribe-postgres-headless'
  const path = join(home, 'profiles', name)
  mkdirSync(join(path, 'node_modules'), { recursive: true })
  symlinkSync(packageRoot, join(path, 'node_modules', 'dsh-scribe'), 'dir')
  symlinkSync(probe, join(path, 'node_modules', 'scribe-postgres-probe'), 'dir')
  writeFileSync(
    join(path, 'package.json'),
    JSON.stringify({
      name: `dsh-profile-${name}`,
      private: true,
      dependencies: {
        'dsh-scribe': `link:${packageRoot}`,
        'scribe-postgres-probe': `link:${probe}`,
      },
      dsh: {
        profile: {
          bundles: [
            '@deepseek-ai/dsh-base',
            options.bundle === 'web' ? '@deepseek-ai/dsh-web-app' : '@deepseek-ai/dsh-headless',
            'dsh-scribe',
          ],
        },
      },
    }),
  )
  writeFileSync(
    join(path, 'pnpm-workspace.yaml'),
    'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n',
  )
  writeFileSync(join(path, 'cordis.yml'), '[]\n')
  const headless =
    options.bundle === 'headless'
      ? `
- id: headless-runner
  disabled: true`
      : ''
  const managed =
    options.managedCredentials === true
      ? `
- id: credentials
  disabled: false`
      : ''
  writeFileSync(
    join(path, 'cordis.patch.yml'),
    `${headless}${managed}
- id: agent-loop
  inject: [scribeReady]
- id: session-data-persisted
  inject: [scribeReady]
- id: dsh-scribe
  config:
    deployment: ${deployment}
    exposePostgres: ${options.exposePostgres ?? true}
- insert:
    - id: scribe-postgres-probe
      name: scribe-postgres-probe
`,
  )
  return name
}

function writeCredentials(home: string, refs: Record<string, string>): void {
  const entries = Object.entries(refs).map(([ref, value]) => `  ${ref}: ${JSON.stringify(value)}`)
  writeFileSync(join(home, '.credentials.yaml'), `version: 1\nrefs:\n${entries.join('\n')}\n`, {
    mode: 0o600,
  })
}

function writeRequest(home: string, action: string): void {
  writeFileSync(join(home, 'request'), JSON.stringify(action))
}

interface Exit {
  readonly code: number | null
  readonly stderr: string
}

function boot(binary: string, home: string, args: string[], env: Record<string, string> = {}) {
  const done = Promise.withResolvers<Exit>()
  const child = spawn(binary, args, {
    cwd: home,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      DSH_HOME: home,
      DSH_TELEMETRY_DISABLED: '1',
      SCRIBE_TEST_POSTGRES_ROOT: home,
      SCRIBE_TEST_POSTGRES_REF: 'SCRIBE_POSTGRES_URL',
      ...env,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    stderr = (stderr + text).slice(-12000)
  })
  child.once('error', done.reject)
  child.once('close', (code) => {
    done.resolve({ code, stderr })
  })
  return {
    child,
    finished: done.promise,
    async receipt(stage: string): Promise<string> {
      return until(async () => {
        const errorPath = join(home, 'error')
        if (existsSync(errorPath))
          throw new Error(`Postgres probe failed: ${readFileSync(errorPath, 'utf8')}`)
        const path = join(home, stage)
        if (existsSync(path)) return readFileSync(path, 'utf8')
        if (child.exitCode !== null || child.signalCode !== null)
          throw new Error(`dsh exited early: ${stderr}`)
        return undefined
      }, stage)
    },
    async [Symbol.asyncDispose]() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await done.promise
    },
  }
}

function expectExposed(
  raw: string,
  deployment: TestDeployment,
  marker: string,
): { readonly identity: unknown } {
  const receipt: unknown = JSON.parse(raw)
  if (
    typeof receipt !== 'object' ||
    receipt === null ||
    !('exposed' in receipt) ||
    !('deployment' in receipt) ||
    !('identity' in receipt) ||
    !('cacheStats' in receipt) ||
    !('capabilityKeys' in receipt) ||
    !('capabilityJson' in receipt) ||
    !('distinctPools' in receipt) ||
    !('poolOptionKeys' in receipt) ||
    !('poolOptionsJson' in receipt) ||
    !('poolTimeout' in receipt) ||
    !('database' in receipt) ||
    !('storeId' in receipt) ||
    !('firstPid' in receipt) ||
    !('secondPid' in receipt) ||
    !('applicationName' in receipt) ||
    !('advisoryLocks' in receipt)
  )
    throw new Error('Malformed Scribe PostgreSQL probe receipt')
  const capabilityKeys = receipt.capabilityKeys
  if (
    !Array.isArray(capabilityKeys) ||
    !capabilityKeys.every((key: unknown): key is string => typeof key === 'string')
  )
    throw new Error('Exposure receipt has invalid capability keys')
  const poolTimeout = receipt.poolTimeout
  if (
    typeof poolTimeout !== 'object' ||
    poolTimeout === null ||
    !('connect' in poolTimeout) ||
    !('query' in poolTimeout)
  )
    throw new Error('Exposure receipt has no pool timeout')
  expect(receipt.exposed).toBe(true)
  expect(receipt.deployment).toBe(deployment.name)
  expect(receipt.identity).toMatch(identityPattern)
  expect(receipt.storeId).toBe(receipt.identity)
  expect(receipt.cacheStats).toBe('function')
  expect(capabilityKeys.toSorted()).toEqual(['deployment', 'identity', 'openPool', 'signal'])
  expect(receipt.distinctPools).toBe(true)
  expect(receipt.firstPid).not.toBe(receipt.secondPid)
  expect(receipt.applicationName).toBe('scribe-exposed-probe')
  expect(receipt.advisoryLocks).toBe(0)
  expect(receipt.poolOptionKeys).not.toContain('connectionString')
  expect(poolTimeout.connect).toBeGreaterThan(0)
  expect(poolTimeout.query).toBeGreaterThan(0)
  expect(receipt.capabilityJson).not.toContain(marker)
  expect(receipt.poolOptionsJson).not.toContain(marker)
  expect(raw).not.toContain(marker)
  expect(raw).not.toContain('postgresql:')
  expect(receipt.database).toBe(decodeURIComponent(localUrl(postgresUrl).pathname.slice(1)))
  return { identity: receipt.identity }
}

test.runIf(dsh !== undefined && postgresUrl !== undefined && process.platform !== 'win32')(
  'stock dsh Headless with opt-in managed credentials exposes PostgreSQL and revokes on writer loss',
  async () => {
    if (dsh === undefined) throw new Error('SCRIBE_TEST_DSH must identify an installed stock dsh')
    if (!existsSync(join(packageRoot, 'lib', 'index.js')))
      throw new Error('Build dsh-scribe before testing stock dsh')
    await using control = await admin()
    await using deployment = new TestDeployment(control)
    const root = mkdtempSync(join(tmpdir(), 'scribe-postgres-headless-'))
    const marker = `scribe-native-secret-${deployment.name}`
    try {
      const name = profile(root, deployment.name, {
        bundle: 'headless',
        managedCredentials: true,
      })
      writeCredentials(root, { SCRIBE_POSTGRES_URL: exposedUrl(marker) })
      await using app = boot(dsh, root, ['--profile', name, 'scribe-no-model'], {
        SCRIBE_POSTGRES_URL: 'postgresql://127.0.0.1/',
      })
      const receipt = expectExposed(await app.receipt('ready'), deployment, marker)
      const stored = await control.query<{ store_id: string }>(
        'SELECT store_id FROM dsh_scribe.schema_version WHERE singleton',
      )
      expect(receipt.identity).toBe(stored.rows[0]?.store_id)
      const writer = await until(() => writerPid(control, deployment.name), 'native Scribe writer')
      await control.query('SELECT pg_terminate_backend($1, 2000)', [writer])
      writeRequest(root, 'revoked')
      const checked: unknown = JSON.parse(await app.receipt('checked'))
      if (
        typeof checked !== 'object' ||
        checked === null ||
        !('openError' in checked) ||
        !('poolError' in checked)
      )
        throw new Error('Malformed Scribe revocation receipt')
      expect(checked.openError).toMatchObject({ code: 'SCRIBE_WRITER_LOST' })
      expect(checked.poolError).not.toBeNull()
      expect(JSON.stringify(checked)).not.toContain(marker)
      expect(JSON.stringify(checked)).not.toContain('postgresql:')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  20_000,
)

test.runIf(dsh !== undefined && postgresUrl !== undefined && process.platform !== 'win32')(
  'stock dsh Headless ignores a managed PostgreSQL credential file unless credentials are enabled',
  async () => {
    if (dsh === undefined) throw new Error('SCRIBE_TEST_DSH must identify an installed stock dsh')
    if (!existsSync(join(packageRoot, 'lib', 'index.js')))
      throw new Error('Build dsh-scribe before testing stock dsh')
    await using control = await admin()
    await using deployment = new TestDeployment(control)
    const root = mkdtempSync(join(tmpdir(), 'scribe-postgres-headless-default-'))
    const marker = `scribe-native-secret-${deployment.name}`
    try {
      const name = profile(root, deployment.name, { bundle: 'headless' })
      writeCredentials(root, { SCRIBE_POSTGRES_URL: exposedUrl(marker) })
      await using app = boot(dsh, root, ['--profile', name, 'scribe-no-model'], {
        SCRIBE_POSTGRES_URL: 'postgresql://127.0.0.1/',
      })
      const exit = await until(
        async () => (app.child.exitCode === null ? undefined : app.finished),
        'stock dsh to refuse the bad launch credential',
      )
      expect(exit.code).not.toBe(0)
      expect(exit.stderr).toContain('must name a database')
      expect(exit.stderr).not.toContain(marker)
      expect(existsSync(join(root, 'ready'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  10_000,
)

test.runIf(dsh !== undefined && postgresUrl !== undefined && process.platform !== 'win32')(
  'stock dsh Web resolves the managed PostgreSQL credential and exposes the capability',
  async () => {
    if (dsh === undefined) throw new Error('SCRIBE_TEST_DSH must identify an installed stock dsh')
    if (!existsSync(join(packageRoot, 'lib', 'index.js')))
      throw new Error('Build dsh-scribe before testing stock dsh')
    await using control = await admin()
    await using deployment = new TestDeployment(control)
    const root = mkdtempSync(join(tmpdir(), 'scribe-postgres-web-'))
    const marker = `scribe-native-secret-${deployment.name}`
    try {
      const name = profile(root, deployment.name, { bundle: 'web' })
      writeCredentials(root, { SCRIBE_POSTGRES_URL: exposedUrl(marker) })
      await using app = boot(
        dsh,
        root,
        ['--profile', name, '--host', '127.0.0.1', '--port', '0', '--no-open'],
        { SCRIBE_POSTGRES_URL: 'postgresql://127.0.0.1/' },
      )
      const receipt = expectExposed(await app.receipt('ready'), deployment, marker)
      const stored = await control.query<{ store_id: string }>(
        'SELECT store_id FROM dsh_scribe.schema_version WHERE singleton',
      )
      expect(receipt.identity).toBe(stored.rows[0]?.store_id)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  20_000,
)
