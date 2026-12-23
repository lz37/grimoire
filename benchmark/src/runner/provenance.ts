import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { REPO_ROOT } from 'e2e/harness/context'

export interface BuildFacts {
  readonly weavedSha256: string
  readonly pluginMainSha256: string
  readonly runtimeSha256: string
}

export interface Provenance {
  readonly baseline: BuildFacts & { readonly revision: string | null }
  readonly candidate: BuildFacts & { readonly revision: string | null; readonly dirty: string[] }
  readonly identicalBuild: boolean
}

function sha256(file: string) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

export function buildFacts(base: string): BuildFacts {
  const weaved = path.join(base, 'target/debug/weaved')
  const plugin = path.join(base, 'packages/dsh-grimoire/lib/index.js')
  if (!fs.existsSync(weaved) || !fs.existsSync(plugin))
    throw new Error(`Build plugin and weaved in ${base} first`)
  // Fingerprint the local runtime, not just the re-exporting JS entry points.
  const runtimeHash = createHash('sha256')
  const include = (relative: string) => {
    runtimeHash.update(relative + '\0').update(sha256(path.join(base, 'packages', relative)))
  }
  include('dsh-grimoire/cordis.patch.yml')
  for (const name of [
    'dsh-grimoire',
    'arcanist',
    'sigil',
    'vfs-core-wasm',
    'result-core-wasm',
    'schema-ts',
  ]) {
    include(`${name}/package.json`)
    const roots = name === 'result-core-wasm' || name === 'schema-ts' ? ['dist', 'lib'] : ['lib']
    for (const root of roots) {
      const lib = path.join(base, 'packages', name, root)
      for (const file of fs.readdirSync(lib, { recursive: true, encoding: 'utf8' }).toSorted()) {
        if (/\.(?:[cm]?js|wasm|json)$/u.test(file)) include(`${name}/${root}/${file}`)
      }
    }
  }
  return {
    weavedSha256: sha256(weaved),
    pluginMainSha256: sha256(plugin),
    runtimeSha256: runtimeHash.digest('hex'),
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
    identicalBuild:
      beforeFacts.weavedSha256 === afterFacts.weavedSha256 &&
      beforeFacts.runtimeSha256 === afterFacts.runtimeSha256,
  }
}
