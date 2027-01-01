import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { pluginTarget, publishedPackages, readJson } from '../portable/plugin-package.mjs'

// npm uses these ambient values for trusted publishing and automatic provenance.
const actionsEnvironment = [
  'ACTIONS_ID_TOKEN_REQUEST_URL',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'GITHUB_ACTIONS',
  'RUNNER_ENVIRONMENT',
  'GITHUB_WORKFLOW_REF',
  'GITHUB_REPOSITORY',
  'GITHUB_SERVER_URL',
  'GITHUB_EVENT_NAME',
  'GITHUB_REPOSITORY_ID',
  'GITHUB_REPOSITORY_OWNER_ID',
  'GITHUB_REF',
  'GITHUB_SHA',
  'GITHUB_RUN_ID',
  'GITHUB_RUN_ATTEMPT',
]

function alreadyPublished(npm, { name, version, integrity }) {
  const spec = `${name}@${version}`
  const result = npm(
    ['view', spec, 'name', 'version', 'dist.integrity', 'dist-tags.nightly', '--json'],
    ['ignore', 'pipe', 'pipe'],
  )
  let data
  try {
    data = JSON.parse(result.stdout)
  } catch {
    // Keep npm's original errors when it cannot return JSON.
  }
  if (result.status !== 0) {
    if (data?.error?.code === 'E404') return false
    process.stderr.write(result.stderr)
    process.stderr.write(result.stdout)
    throw new Error(`Cannot check existing publication of ${spec}`)
  }
  const exact = Array.isArray(data) && data.length === 1 ? data[0] : data
  if (exact?.name !== name || exact.version !== version) {
    throw new Error(`Registry did not return an exact match for ${spec}`)
  }
  if (exact['dist.integrity'] !== integrity) {
    throw new Error(`Registry integrity for ${spec} is missing or does not match the manifest`)
  }
  if (exact['dist-tags.nightly'] !== version) {
    throw new Error(`Registry nightly tag does not point to ${spec}`)
  }
  console.log(`Already published ${spec} with tag nightly`)
  return true
}

const [directory, target] = process.argv.slice(2)
if (process.argv.length !== 4 || !directory || !['github', 'npmjs'].includes(target)) {
  throw new Error('Usage: publish-plugins.mjs <artifact-directory> <github|npmjs>')
}
const github = target === 'github'
const field = github ? 'packages' : 'npmjs'
const manifest = readJson(join(directory, 'manifest.json'))
const entries = manifest?.[field]
if (!Array.isArray(entries) || entries.length !== publishedPackages.length) {
  throw new Error(`Incomplete manifest.json ${field} entries`)
}
const packages = publishedPackages.map((id) => {
  const plugin = pluginTarget(id, target)
  const entry = entries.find((item) => item?.file === plugin.file)
  if (
    entry?.name !== plugin.name ||
    typeof entry.version !== 'string' ||
    entry.version !== manifest.version ||
    typeof entry.integrity !== 'string' ||
    !entry.integrity.startsWith('sha512-')
  ) {
    throw new Error(`Invalid manifest.json ${field} entry for ${plugin.file}`)
  }
  return {
    name: plugin.name,
    registry: plugin.registry,
    path: resolve(directory, plugin.file),
    version: entry.version,
    integrity: entry.integrity,
    // The first stable source version ends this plugin's nightly-only period.
    mirrorLatest:
      !github &&
      readJson(new URL(`../../packages/${id}/package.json`, import.meta.url)).version === '0.0.0',
  }
})

const token = github ? process.env.NODE_AUTH_TOKEN : undefined
if (github && !token) throw new Error('GitHub Packages requires NODE_AUTH_TOKEN')

const cwd = mkdtempSync(join(tmpdir(), 'nightly-npm-'))
try {
  const config = join(cwd, '.npmrc')
  const { name: firstPackage, registry } = packages[0]
  const env = {
    PATH: process.env.PATH,
    HOME: cwd,
    npm_config_userconfig: config,
    npm_config_globalconfig: '/dev/null',
  }
  if (github) {
    const scope = firstPackage.split('/')[0]
    writeFileSync(
      config,
      `${scope}:registry=${registry}/\n//${new URL(registry).host}/:_authToken=\${NODE_AUTH_TOKEN}\n`,
      {
        mode: 0o600,
      },
    )
    env.NODE_AUTH_TOKEN = token
  } else {
    for (const key of actionsEnvironment) env[key] = process.env[key]
  }
  const options = [`--registry=${registry}/`, `--prefix=${cwd}`, '--fetch-retries=0']
  const npm = (args, stdio = 'inherit') => {
    const result = spawnSync('npm', [...args, ...options], { cwd, env, encoding: 'utf8', stdio })
    if (result.error) throw result.error
    return result
  }
  const pending =
    Number(process.env.GITHUB_RUN_ATTEMPT) > 1
      ? packages.filter((entry) => !alreadyPublished(npm, entry))
      : packages
  for (const { name, version, path } of pending) {
    const result = npm([
      'publish',
      path,
      '--tag',
      'nightly',
      '--ignore-scripts',
      '--access',
      'public',
    ])
    if (result.status !== 0) throw new Error(`npm publish failed for ${name}@${version}`)
  }
  // A rerun may need to finish tagging an already published tarball.
  for (const { name, version, mirrorLatest } of packages) {
    if (!mirrorLatest) continue
    const spec = `${name}@${version}`
    if (npm(['dist-tag', 'add', spec, 'latest']).status !== 0) {
      throw new Error(`Failed to tag ${spec} as latest`)
    }
  }
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
