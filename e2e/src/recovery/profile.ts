import fs from 'node:fs'
import path from 'node:path'

import { object } from '../harness/arguments.ts'
import { PACKAGE_ROOT, REPO_ROOT } from '../harness/context.ts'
import { writeProfile } from '../harness/profile.ts'

/** Test-only fixture package linked into each isolated recovery profile. */
export const FIXTURE_DIR = path.join(PACKAGE_ROOT, 'fixtures', 'recovery')
export const FIXTURE_PACKAGE = 'grimoire-recovery-fixture'
export const RECOVERY_PROFILE = 'recovery'
const SCRIBE_PACKAGE = 'dsh-scribe'
const SCRIBE_DIR = path.join(REPO_ROOT, 'packages', SCRIBE_PACKAGE)

export interface ScribeProfile {
  readonly deployment: string
  readonly cache: boolean
}

export interface RecoveryProfileOptions {
  readonly dshHome: string
  readonly hostPort: number
  readonly key: string
  readonly nodeAlias: string
  readonly scribe?: ScribeProfile
}

function scribePatch({ deployment, cache }: ScribeProfile): string {
  return `- id: agent-loop
  inject: [scribeReady]
- id: session-data-persisted
  inject: [scribeReady]
- id: ${SCRIBE_PACKAGE}
  config:
    deployment: "${deployment}"
    postgresUrlEnv: SCRIBE_POSTGRES_URL
    kv: true
    sessions: true
${cache ? '    redisUrlEnv: SCRIBE_REDIS_URL\n' : ''}
- id: session-persistence-jsonl
  disabled: true

- id: storage-domain
  config:
    backend: json
    routes:
      grimoire_agents: scribe
      grimoire_files: scribe
      grimoire_releases: scribe

`
}

function readJsonObject(file: string): Record<string, unknown> {
  const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!object(value)) throw new Error(`expected JSON object: ${file}`)
  return value
}

function requireScribeBundle(): void {
  const manifest = readJsonObject(path.join(SCRIBE_DIR, 'package.json'))
  const dsh = manifest['dsh']
  const bundle = object(dsh) ? dsh['bundle'] : undefined
  const patch = object(bundle) ? bundle['patch'] : undefined
  const name = manifest['name']
  const main = manifest['main']
  if (
    name !== SCRIBE_PACKAGE ||
    typeof patch !== 'string' ||
    patch.length === 0 ||
    typeof main !== 'string' ||
    main.length === 0
  ) {
    throw new Error('packages/dsh-scribe does not declare the expected dsh bundle')
  }
  if (!fs.existsSync(path.join(SCRIBE_DIR, patch)) || !fs.existsSync(path.join(SCRIBE_DIR, main))) {
    throw new Error('Build dsh-scribe before running recovery with --backend=scribe')
  }
}

/**
 * Write the isolated profile: the real headless bundle (runner disabled, no
 * model call), Grimoire in standalone mode as the presets fixture mounts it,
 * the local fixture plugin, and a loopback webserver on the chosen port.
 */
export function writeRecoveryProfile(options: RecoveryProfileOptions): void {
  const { scribe } = options
  if (scribe !== undefined) requireScribeBundle()
  const patchBody = `${scribe === undefined ? '' : scribePatch(scribe)}- id: headless-runner
  disabled: true

- id: agent-default-model
  config:
    provider: recovery-offline
    model: no-provider
- id: llm-deepseek
  disabled: true
- id: llm-deepseek-account
  disabled: true
- id: llm-pi-ai
  disabled: true
- id: session-title-llm
  disabled: true

- id: dsh-grimoire
  config:
    trusted:
      - name: ${options.nodeAlias}
        key: "${options.key}"
    lsp:
      configHints: false

- insert:
    - id: host-webserver
      name: "@deepseek-ai/dsh-host-webserver"
      config:
        host: 127.0.0.1
        port: ${options.hostPort}

    - id: grimoire-mode
      name: "dsh-grimoire/mode"
      config:
        preset: "*"

    - id: grimoire-recovery-fixture
      name: "${FIXTURE_PACKAGE}"
`
  writeProfile({
    dshHome: options.dshHome,
    name: RECOVERY_PROFILE,
    bundles: [
      '@deepseek-ai/dsh-base',
      ...(scribe === undefined ? [] : [SCRIBE_PACKAGE]),
      '@deepseek-ai/dsh-headless',
      'dsh-grimoire',
    ],
    generator: 'e2e/src/recovery/profile.ts',
    patchBody,
    linkPlugin: true,
  })

  const profileDir = path.join(options.dshHome, 'profiles', RECOVERY_PROFILE)
  const manifestPath = path.join(profileDir, 'package.json')
  const manifest = readJsonObject(manifestPath)
  const dependencies = manifest['dependencies']
  if (!object(dependencies))
    throw new Error(`profile manifest has no dependencies: ${manifestPath}`)
  const links: [string, string][] = [[FIXTURE_PACKAGE, FIXTURE_DIR]]
  if (scribe !== undefined) links.push([SCRIBE_PACKAGE, SCRIBE_DIR])
  for (const [name, directory] of links) {
    dependencies[name] = `link:${directory}`
    fs.symlinkSync(directory, path.join(profileDir, 'node_modules', name), 'dir')
  }
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
}
