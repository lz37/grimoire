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
const probe = fileURLToPath(new URL('./fixtures/', import.meta.url))

function profile(home: string, deployment: string): void {
  const path = join(home, 'profiles', 'scribe-contract')
  mkdirSync(join(path, 'node_modules'), { recursive: true })
  symlinkSync(packageRoot, join(path, 'node_modules', 'dsh-scribe'), 'dir')
  symlinkSync(probe, join(path, 'node_modules', 'scribe-native-probe'), 'dir')
  writeFileSync(
    join(path, 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-scribe-contract',
      private: true,
      dependencies: { 'dsh-scribe': `link:${packageRoot}`, 'scribe-native-probe': `link:${probe}` },
      dsh: {
        profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'dsh-scribe'] },
      },
    }),
  )
  writeFileSync(
    join(path, 'pnpm-workspace.yaml'),
    'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n',
  )
  writeFileSync(join(path, 'cordis.yml'), '[]\n')
  writeFileSync(
    join(path, 'cordis.patch.yml'),
    `
- id: headless-runner
  disabled: true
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
- insert:
    - id: scribe-native-probe
      name: scribe-native-probe
`,
  )
}

interface Exit {
  readonly code: number | null
  readonly stderr: string
}

function boot(binary: string, home: string, turn: number) {
  const done = Promise.withResolvers<Exit>()
  const child = spawn(binary, ['--profile', 'scribe-contract', 'scribe-no-model'], {
    cwd: home,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      DSH_HOME: home,
      DSH_TELEMETRY_DISABLED: '1',
      SCRIBE_TEST_NATIVE_ROOT: home,
      SCRIBE_TEST_NATIVE_TURN: String(turn),
      SCRIBE_POSTGRES_URL: localUrl(postgresUrl).href,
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
    async checkpoint(stage: 'checkpoint' | 'late') {
      return until(async () => {
        const error = join(home, 'error')
        if (existsSync(error))
          throw new Error(`Native dsh probe failed: ${readFileSync(error, 'utf8')}`)
        const path = join(home, stage)
        if (existsSync(path)) {
          const receipt: unknown = JSON.parse(readFileSync(path, 'utf8'))
          return receipt
        }
        if (child.exitCode !== null || child.signalCode !== null)
          throw new Error(`Native dsh exited early: ${stderr}`)
        return undefined
      }, stage)
    },
    async [Symbol.asyncDispose]() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await done.promise
    },
  }
}

test.runIf(dsh !== undefined && postgresUrl !== undefined && process.platform !== 'win32')(
  'a selected but absent Scribe bundle cannot start a memory-only dsh session',
  async () => {
    if (!dsh) throw new Error('missing dsh')
    const root = mkdtempSync(join(tmpdir(), 'missing-bundle-'))
    try {
      profile(root, 'missing-bundle')
      rmSync(join(root, 'profiles', 'scribe-contract', 'node_modules', 'dsh-scribe'))
      await using app = boot(dsh, root, 1)
      const exit = await until(
        async () => (app.child.exitCode === null ? undefined : app.finished),
        'stock dsh to refuse the missing provider',
      )
      expect(exit.code).not.toBe(0)
      expect(exit.stderr).toMatch(/scribeReady|agent-loop|session-data-persisted/u)
      expect(existsSync(join(root, 'checkpoint'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)
test.runIf(dsh !== undefined && postgresUrl !== undefined && process.platform !== 'win32')(
  'stock dsh refuses the second home and resumes after fencing a paused process and after a crash',
  async () => {
    if (dsh === undefined) throw new Error('SCRIBE_TEST_DSH must identify an installed stock dsh')
    if (!existsSync(join(packageRoot, 'lib', 'index.js')))
      throw new Error('Build dsh-scribe before testing stock dsh')
    await using control = await admin()
    await using deployment = new TestDeployment(control)
    const root = mkdtempSync(join(tmpdir(), 'scribe-contract-'))
    try {
      const originalHome = join(root, 'original')
      const replacementHome = join(root, 'replacement')
      const restartHome = join(root, 'restart')
      for (const home of [originalHome, replacementHome, restartHome])
        profile(home, deployment.name)
      await using original = boot(dsh, originalHome, 1)
      expect(await original.checkpoint('checkpoint')).toMatchObject({ turn: 1 })
      {
        await using second = boot(dsh, replacementHome, 2)
        const exit = await until(
          async () => (second.child.exitCode === null ? undefined : second.finished),
          'stock dsh to refuse startup',
        )
        expect(exit.code).not.toBe(0)
        expect(exit.stderr).toMatch(/already has a writer/)
        expect(exit.stderr).toMatch(/agent-loop/)
        expect(existsSync(join(replacementHome, 'checkpoint'))).toBe(false)
      }
      expect(original.child.kill('SIGSTOP')).toBe(true)
      const pid = await until(
        () => writerPid(control, deployment.name),
        'paused writer to retain its lock',
      )
      expect(
        (
          await control.query<{ exited: boolean }>(
            'SELECT pg_terminate_backend($1, 2000) AS exited',
            [pid],
          )
        ).rows[0]?.exited,
      ).toBe(true)
      {
        await using replacement = boot(dsh, replacementHome, 2)
        expect(await replacement.checkpoint('checkpoint')).toMatchObject({ turn: 2 })
        writeFileSync(join(originalHome, 'late-request'), '')
        expect(original.child.kill('SIGCONT')).toBe(true)
        const late = await original.checkpoint('late')
        expect(late).toMatchObject({ durable: false })
        expect(JSON.stringify(late)).toMatch(/ownership|writer.*lost/i)
        expect(replacement.child.kill('SIGKILL')).toBe(true)
        await replacement.finished
      }
      await until(
        async () => ((await writerPid(control, deployment.name)) === undefined ? true : undefined),
        'killed writer to release its lock',
      )
      await using restarted = boot(dsh, restartHome, 3)
      expect(await restarted.checkpoint('checkpoint')).toMatchObject({ turn: 3 })
      const receipts = await control.query<{ seq: number; type: string; turn: number | null }>(
        `SELECT (event->>'seq')::int AS seq, event->>'type' AS type, (event->'data'->>'turn')::int AS turn
          FROM dsh_scribe.session_chunks, LATERAL json_array_elements(events) AS element(event)
          WHERE deployment = $1 AND session_id = $2 ORDER BY seq`,
        [deployment.name, JSON.stringify('scribe-native-session')],
      )
      expect(receipts.rows.map(({ seq }) => seq)).toEqual(receipts.rows.map((_, seq) => seq))
      expect(
        receipts.rows.filter(({ type }) => type === 'turn/end').map(({ turn }) => turn),
      ).toEqual([1, 2, 3])
      for (const home of [originalHome, replacementHome, restartHome])
        expect(existsSync(join(home, 'sessions'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  25_000,
)
