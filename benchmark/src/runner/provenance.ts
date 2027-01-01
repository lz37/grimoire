import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { object } from 'e2e/harness/arguments'
import { REPO_ROOT } from 'e2e/harness/context'

export interface BuildFacts {
  readonly weavedSha256: string
  readonly pluginMainSha256: string
  readonly runtimeSha256: string
  readonly kernelPath: string | null
  readonly kernelSha256: string | null
  readonly kernelLibsSha256: string | null
}

export interface ArmSnapshot {
  readonly start: BuildFacts
  readonly end: BuildFacts
}

export interface Provenance {
  readonly baseline: BuildFacts & { readonly revision: string | null }
  readonly candidate: BuildFacts & { readonly revision: string | null; readonly dirty: string[] }
  readonly identicalBuild: boolean
  readonly arms?: Readonly<Record<string, ArmSnapshot>>
}

function sha256(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex')
}

export function buildFacts(base: string): BuildFacts {
  const weaved = path.join(base, 'target/debug/weaved')
  const plugin = path.join(base, 'packages/dsh-grimoire/lib/index.js')
  if (!fs.existsSync(weaved) || !fs.existsSync(plugin))
    throw new Error(`Build plugin and weaved in ${base} first`)
  // Fingerprint the local runtime, not just the re-exporting JS entry points.
  const runtimeHash = createHash('sha256')
  const include = (relative: string) => {
    const bytes = fs.readFileSync(path.join(base, 'packages', relative))
    runtimeHash.update(relative + '\0').update(sha256(bytes))
    return bytes
  }
  include('dsh-grimoire/cordis.patch.yml')
  // Follow each build's own runtime graph. A frozen baseline may ship a binding
  // in a standalone dependency that a newer package builds into its own lib/.
  const packages = new Set(['dsh-grimoire'])
  for (const name of packages) {
    const manifest: unknown = JSON.parse(include(`${name}/package.json`).toString('utf8'))
    if (!object(manifest) || !Array.isArray(manifest.files))
      throw new Error(`Missing file list in ${name}/package.json`)
    const dependencies = manifest.dependencies ?? {}
    if (!object(dependencies)) throw new Error(`Invalid dependencies in ${name}/package.json`)
    for (const [dependency, version] of Object.entries(dependencies)) {
      if (typeof version !== 'string')
        throw new Error(`Invalid version of ${dependency} in ${name}/package.json`)
      if (version.startsWith('workspace:')) packages.add(dependency)
    }
    for (const root of manifest.files) {
      if (root !== 'lib' && root !== 'dist') continue
      const lib = path.join(base, 'packages', name, root)
      for (const file of fs.readdirSync(lib, { recursive: true, encoding: 'utf8' }).toSorted()) {
        if (/\.(?:[cm]?js|wasm|json)$/u.test(file)) include(`${name}/${root}/${file}`)
      }
    }
  }
  const kernelPath =
    ['packages/dsh-grimoire/lib/kernel/familiar-kernel', 'target/debug/familiar-kernel'].find(
      (relative) => {
        const file = path.join(base, relative)
        return fs.existsSync(file) && fs.statSync(file).isFile()
      },
    ) ?? null
  let kernelSha256: string | null = null
  let kernelLibsSha256: string | null = null
  if (kernelPath !== null) {
    kernelSha256 = sha256(fs.readFileSync(path.join(base, kernelPath)))
    runtimeHash.update('kernel\0').update(kernelSha256)
    const sidecar = path.join(base, `${kernelPath}.libs`)
    if (fs.existsSync(sidecar) && fs.statSync(sidecar).isFile()) {
      kernelLibsSha256 = sha256(fs.readFileSync(sidecar))
      runtimeHash.update('kernel-libs\0').update(kernelLibsSha256)
    }
  }
  return {
    weavedSha256: sha256(fs.readFileSync(weaved)),
    pluginMainSha256: sha256(fs.readFileSync(plugin)),
    runtimeSha256: runtimeHash.digest('hex'),
    kernelPath,
    kernelSha256,
    kernelLibsSha256,
  }
}

export function gitFacts(base: string) {
  try {
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: base,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: base,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => line.slice(3))
    return { revision, dirty: status }
  } catch {
    return { revision: null, dirty: [] }
  }
}

export function baselineRevision(base: string) {
  try {
    const value = fs.readFileSync(path.join(base, '.benchmark-revision'), 'utf8').trim()
    if (value) return value
  } catch {
    // Without provenance the baseline revision is unknown; never borrow the
    // candidate or compare.sh's default.
  }
  return null
}

function sameBuildFacts(left: BuildFacts, right: BuildFacts): boolean {
  return (
    left.weavedSha256 === right.weavedSha256 &&
    left.pluginMainSha256 === right.pluginMainSha256 &&
    left.runtimeSha256 === right.runtimeSha256 &&
    left.kernelPath === right.kernelPath &&
    left.kernelSha256 === right.kernelSha256 &&
    left.kernelLibsSha256 === right.kernelLibsSha256
  )
}

export function sameBuildProvenance(
  base: string = REPO_ROOT,
  arms: Readonly<Record<string, ArmSnapshot>> = {},
): Provenance {
  const facts = buildFacts(base)
  const git = gitFacts(base)
  const snapshots = Object.values(arms).flatMap((arm) => [arm.start, arm.end])
  const identicalBuild =
    facts.kernelSha256 !== null && snapshots.every((snapshot) => sameBuildFacts(facts, snapshot))
  return {
    baseline: {
      revision: git.revision ?? null,
      ...facts,
    },
    candidate: {
      revision: git.revision ?? null,
      dirty: git.dirty,
      ...facts,
    },
    identicalBuild,
    ...(Object.keys(arms).length === 0 ? {} : { arms }),
  }
}

export function buildProvenance(before: string): Provenance {
  const beforeFacts = buildFacts(before)
  const afterFacts = buildFacts(REPO_ROOT)
  const candidateGit = gitFacts(REPO_ROOT)
  return {
    baseline: {
      revision: baselineRevision(before),
      ...beforeFacts,
    },
    candidate: {
      revision: candidateGit.revision ?? null,
      dirty: candidateGit.dirty,
      ...afterFacts,
    },
    identicalBuild: sameBuildFacts(beforeFacts, afterFacts),
  }
}
