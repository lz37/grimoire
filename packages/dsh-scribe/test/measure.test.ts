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
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, test } from 'vitest'

import { cacheControl, name as probeName } from './measure.ts'
import {
  TestDeployment,
  admin,
  dsh,
  localUrl,
  postgresUrl,
  redisUrl,
  until,
  writerPid,
} from './support.ts'

import type { Redis } from 'ioredis'

const packageRoot = fileURLToPath(new URL('../', import.meta.url))
const profileName = 'scribe-measure'
const backends = ['jsonl', 'pg', 'pg-valkey'] as const

type Backend = (typeof backends)[number]

function makeProbe(root: string): string {
  const dir = join(root, probeName)
  mkdirSync(join(dir, 'node_modules', '@deepseek-ai'), { recursive: true })
  for (const dep of ['@deepseek-ai/dsh-session', 'ioredis']) {
    symlinkSync(join(packageRoot, 'node_modules', dep), join(dir, 'node_modules', dep), 'dir')
  }
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: probeName, type: 'module', exports: './measure.mjs' }),
  )
  const source = readFileSync(new URL('./measure.ts', import.meta.url), 'utf8')
  writeFileSync(join(dir, 'measure.mjs'), stripTypeScriptTypes(source))
  return dir
}

function profile(home: string, probe: string, backend: Backend, deployment?: string): void {
  // Use the stock native test's linked profile recipe, with no model runner.
  const dir = join(home, 'profiles', profileName)
  const links =
    backend === 'jsonl' ? { [probeName]: probe } : { [probeName]: probe, 'dsh-scribe': packageRoot }
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  for (const [name, path] of Object.entries(links)) {
    symlinkSync(path, join(dir, 'node_modules', name), 'dir')
  }
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-scribe-measure',
      private: true,
      dependencies: Object.fromEntries(
        Object.entries(links).map(([name, path]) => [name, `link:${path}`]),
      ),
      dsh: {
        profile: {
          bundles: [
            '@deepseek-ai/dsh-base',
            '@deepseek-ai/dsh-headless',
            ...(backend === 'jsonl' ? [] : ['dsh-scribe']),
          ],
        },
      },
    }),
  )
  writeFileSync(
    join(dir, 'pnpm-workspace.yaml'),
    'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n',
  )
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const scribe =
    backend === 'jsonl'
      ? ''
      : `
- id: agent-loop
  inject: [scribeReady]
- id: session-data-persisted
  inject: [scribeReady]
- id: session-persistence-jsonl
  disabled: true
- id: dsh-scribe
  config:
    deployment: ${deployment}
    sessions: true
${backend === 'pg-valkey' ? '    redisUrlEnv: SCRIBE_REDIS_URL\n' : ''}`
  writeFileSync(
    join(dir, 'cordis.patch.yml'),
    `
- id: headless-runner
  disabled: true
${scribe}
- insert:
    - id: ${probeName}
      name: ${probeName}
`,
  )
}

interface SampleRun {
  readonly binary: string
  readonly home: string
  readonly backend: Backend
  readonly trial: number
  readonly postgres: URL
  readonly redis: URL
  readonly deployment: string | undefined
}

async function runProbe(run: SampleRun, mode: 'write' | 'read') {
  const { backend, trial, deployment, home } = run
  const output = join(home, `${mode}.jsonl`)
  const started = performance.now()
  const child = spawn(run.binary, ['--profile', profileName, 'scribe-no-model'], {
    cwd: home,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      DSH_HOME: home,
      DSH_TELEMETRY_DISABLED: '1',
      SCRIBE_MEASURE_BACKEND: backend,
      SCRIBE_MEASURE_MODE: mode,
      SCRIBE_MEASURE_OUTPUT: output,
      SCRIBE_MEASURE_DEPLOYMENT: deployment,
      ...(backend === 'jsonl' ? {} : { SCRIBE_POSTGRES_URL: run.postgres.href }),
      ...(backend === 'pg-valkey' ? { SCRIBE_REDIS_URL: run.redis.href } : {}),
    },
    // Service and CLI diagnostics can contain credentials. Only the synthetic
    // probe's own receipt is evidence; do not capture or forward host logs.
    stdio: 'ignore',
    timeout: 20_000,
    killSignal: 'SIGKILL',
  })
  const { promise, resolve } = Promise.withResolvers<number | null>()
  child.once('close', resolve)
  child.once('error', () => {}) // 'close' also follows a spawn failure.
  const exitCode = await promise
  const elapsedMs = performance.now() - started
  const receipt = existsSync(output) ? readFileSync(output, 'utf8').trim() : ''
  const samples: unknown[] =
    receipt === '' ? [] : receipt.split('\n').map((line) => JSON.parse(line))
  for (const sample of samples) {
    console.info(`SCRIBE_MEASURE ${JSON.stringify({ trial, backend, mode, sample })}`)
  }
  console.info(`SCRIBE_MEASURE ${JSON.stringify({ trial, backend, mode, elapsedMs, exitCode })}`)
  if (exitCode !== 0) throw new Error(`Scribe measurement ${backend}/${mode} exited unsuccessfully`)
  expect(samples.at(-1)).toEqual({ phase: 'complete' })
}

async function clearCache(redis: Redis, deployment: string): Promise<void> {
  try {
    let cursor = '0'
    do {
      // Only disposable history, and only a deployment generated by this test.
      // oxlint-disable-next-line no-await-in-loop -- Redis SCAN pages must advance serially through the cursor.
      const [next, keys] = await redis.scan(
        cursor,
        'MATCH',
        `dsh-scribe:history:*:\\["*","${deployment}",*`,
      )
      cursor = next
      const owned = keys.filter((key) => {
        const address: unknown = JSON.parse(key.slice(key.indexOf('[')))
        return Array.isArray(address) && address[1] === deployment
      })
      // oxlint-disable-next-line no-await-in-loop -- Each scanned batch is deleted before continuing the cursor scan.
      if (owned.length > 0) await redis.del(...owned)
    } while (cursor !== '0')
  } catch {
    throw new Error('Could not clean up Redis history for the measurement deployment')
  }
}

test.runIf(process.env.SCRIBE_MEASURE === '1')(
  'measure stock dsh JSONL, PostgreSQL and PostgreSQL with Valkey over identical sessions',
  async () => {
    if (dsh === undefined) throw new Error('SCRIBE_TEST_DSH must identify stock dsh')
    if (!existsSync(join(packageRoot, 'lib', 'index.js')))
      throw new Error('Build dsh-scribe before running Scribe measurements')
    const postgres = localUrl(postgresUrl)
    const redis = localUrl(redisUrl)
    if (!['postgres:', 'postgresql:'].includes(postgres.protocol) || postgres.pathname.length <= 1)
      throw new Error('SCRIBE_TEST_POSTGRES_URL must name an isolated PostgreSQL database')
    if (!['redis:', 'rediss:'].includes(redis.protocol))
      throw new Error('SCRIBE_TEST_REDIS_URL must identify isolated Valkey or Redis')
    await using control = await admin(postgres).catch(() => {
      throw new Error('Could not connect to the isolated measurement PostgreSQL')
    })
    const cache = cacheControl(redis.href)
    // oxlint-disable-next-line no-underscore-dangle -- A using binding is consumed only at scope disposal, so no-unused-vars requires the underscore.
    using _cacheConnection = { [Symbol.dispose]: () => cache.disconnect() }
    await cache.connect().catch(() => {
      throw new Error('Could not connect to the isolated measurement Valkey')
    })
    const root = mkdtempSync(join(tmpdir(), 'scribe-measure-'))
    try {
      const probe = makeProbe(root)
      for (let index = 0; index < backends.length; index++) {
        const trial = index + 1
        // Rotate arm order between the three serial trials.
        for (const backend of [...backends.slice(index), ...backends.slice(0, index)]) {
          // oxlint-disable-next-line no-await-in-loop -- Each rotated trial owns one deployment and disposes it before the next.
          await using deployment = backend === 'jsonl' ? undefined : new TestDeployment(control)
          const home = join(root, `${trial}-${backend}`)
          const run = {
            binary: dsh,
            home,
            backend,
            trial,
            postgres,
            redis,
            deployment: deployment?.name,
          }
          profile(home, probe, backend, deployment?.name)
          try {
            // oxlint-disable-next-line no-await-in-loop -- The write probe completes before the writer-exit wait and read probe.
            await runProbe(run, 'write')
            if (deployment !== undefined) {
              // oxlint-disable-next-line no-await-in-loop -- The measurement writer must exit before the read probe opens the same session.
              await until(
                async () =>
                  (await writerPid(control, deployment.name)) === undefined ? true : undefined,
                'measurement PostgreSQL writer to exit',
              )
            }
            // oxlint-disable-next-line no-await-in-loop -- The read probe observes the completed write and writer exit for this trial.
            await runProbe(run, 'read')
            expect(existsSync(join(home, 'sessions'))).toBe(backend === 'jsonl')
          } finally {
            if (backend === 'pg-valkey' && deployment !== undefined) {
              // oxlint-disable-next-line no-await-in-loop -- Cache cleanup finishes before the trial deployment is disposed.
              await clearCache(cache, deployment.name)
            }
          }
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  120_000,
)
