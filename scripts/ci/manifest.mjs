import { deepStrictEqual } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { pluginTarget, publishedPackages } from '../portable/plugin-package.mjs'

import { checkout, writeJson } from './candidate.mjs'
import products from './products.json' with { type: 'json' }

const owner = products.repository.split('/')[0]
const platforms = Object.keys(products.platforms)
const assets = platforms.flatMap((platform) =>
  products.archives.map((product) => ({
    file: `${product}-${platform}.${products.platforms[platform]}`,
    product,
    platform,
  })),
)
const catalogs = [
  { field: 'packages', entries: publishedPackages.map((id) => pluginTarget(id, 'github')) },
  { field: 'npmjs', entries: publishedPackages.map((id) => pluginTarget(id, 'npmjs')) },
]
const imageProducts = Object.keys(products.images).map((product) => ({
  product,
  file: `${product}.oci.tar`,
  name: `ghcr.io/${owner}/${product}`,
  platform: 'linux/amd64',
}))
const metadata = ['manifest.json', 'SHA256SUMS']
const capabilities = {
  platforms,
  codeMode: {
    'windows-x64': 'Requires an operational, zero-capability AppContainer.',
    'linux-x64': 'Local execution requires bubblewrap, user namespaces and seccomp.',
    unavailable: 'auto hides the tool; true fails startup; false skips the probe.',
  },
  scribe: 'Requires PostgreSQL. Redis-compatible caching is optional.',
}

const commitPattern = /^[a-f0-9]{40}$/u
const versionPattern = /^0\.0\.0-nightly\.([1-9][0-9]*)\.g([a-f0-9]{12})$/u
const sha256Pattern = /^[a-f0-9]{64}$/u
const integrityPattern = /^sha512-[A-Za-z0-9+/]{86}==$/u
const digestPattern = /^sha256:[a-f0-9]{64}$/u

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

function fail(message) {
  throw new Error(message)
}

function assertVersionForCommit(version, commit, label) {
  if (typeof commit !== 'string' || !commitPattern.test(commit)) fail(`${label} has invalid commit`)
  const match = typeof version === 'string' ? versionPattern.exec(version) : null
  if (!match || match[2] !== commit.slice(0, 12)) fail(`${label} has invalid version`)
}

function assertArtifactDigests(entry, label) {
  if (!Number.isSafeInteger(entry.bytes) || entry.bytes <= 0) fail(`${label} has invalid bytes`)
  if (typeof entry.sha256 !== 'string' || !sha256Pattern.test(entry.sha256)) {
    fail(`${label} has invalid sha256`)
  }
}

function assertManifestIdentity(manifest) {
  if (!isObject(manifest)) fail('Manifest must be an object')
  if (manifest.repository !== products.repository) {
    fail('Manifest repository does not match the product catalog')
  }
  if (typeof manifest.commit !== 'string' || !commitPattern.test(manifest.commit)) {
    fail('Manifest has invalid commit')
  }
  if (typeof manifest.version !== 'string') fail('Manifest has invalid version')
  const match = versionPattern.exec(manifest.version)
  if (!match || match[2] !== manifest.commit.slice(0, 12)) {
    fail('Manifest has invalid version')
  }
  for (const field of ['archives', 'packages', 'npmjs', 'images']) {
    if (!Array.isArray(manifest[field])) fail(`Manifest ${field} must be an array`)
  }
}

function productIdentity(entry, manifest, label, version = entry.version) {
  const commit = entry.commit ?? manifest.commit
  if (entry.commit === undefined && version !== manifest.version) {
    fail(`${label} has wrong version`)
  }
  assertVersionForCommit(version, commit, label)
  return { commit, version }
}

function assertCatalog(entries, catalog, field, validate) {
  const byFile = new Map(catalog.map((entry) => [entry.file, entry]))
  const result = new Map()
  for (const entry of entries) {
    if (!isObject(entry) || typeof entry.file !== 'string') {
      fail(`Manifest ${field} entry is missing a file name`)
    }
    const expected = byFile.get(entry.file)
    if (!expected) fail(`Unknown manifest ${field} entry: ${entry.file}`)
    if (result.has(entry.file)) fail(`Duplicate manifest ${field} entry: ${entry.file}`)
    result.set(entry.file, validate(entry, expected))
  }
  for (const { file } of catalog) {
    if (!result.has(file)) fail(`Missing manifest ${field} entry: ${file}`)
  }
  return result
}

function assertArchives(manifest) {
  return assertCatalog(manifest.archives, assets, 'archives', (entry, expected) => {
    const label = `Manifest archive ${entry.file}`
    if (entry.product !== expected.product) fail(`${label} has wrong product`)
    if (entry.platform !== expected.platform) fail(`${label} has wrong platform`)
    assertArtifactDigests(entry, label)
    const { commit, version } = productIdentity(
      entry,
      manifest,
      label,
      entry.version ?? manifest.version,
    )
    return makeArchive(entry, commit, version, entry)
  })
}

function assertPackages(manifest) {
  return assertCatalog(manifest.packages, catalogs[0].entries, 'packages', (entry, expected) => {
    const label = `Manifest package ${entry.file}`
    if (entry.name !== expected.name) fail(`${label} has wrong name`)
    assertArtifactDigests(entry, label)
    if (typeof entry.integrity !== 'string' || !integrityPattern.test(entry.integrity)) {
      fail(`${label} has invalid integrity`)
    }
    const { commit, version } = productIdentity(entry, manifest, label)
    return makePackage(entry, commit, version, entry)
  })
}

function assertNpmjs(manifest) {
  return assertCatalog(manifest.npmjs, catalogs[1].entries, 'npmjs', (entry, expected) => {
    const label = `Manifest npmjs ${entry.file}`
    if (entry.name !== expected.name) fail(`${label} has wrong name`)
    assertArtifactDigests(entry, label)
    if (typeof entry.integrity !== 'string' || !integrityPattern.test(entry.integrity)) {
      fail(`${label} has invalid integrity`)
    }
    if (entry.published !== undefined && typeof entry.published !== 'boolean') {
      fail(`${label} has invalid published flag`)
    }
    const { commit, version } = productIdentity(entry, manifest, label)
    return makeNpmjs(entry, commit, version, entry, entry.published === true)
  })
}

function assertImages(manifest) {
  return assertCatalog(manifest.images, imageProducts, 'images', (entry, expected) => {
    const label = `Manifest image ${entry.file}`
    if (entry.name !== expected.name) fail(`${label} has wrong name`)
    if (entry.platform !== expected.platform) fail(`${label} has wrong platform`)
    if (typeof entry.digest !== 'string' || !digestPattern.test(entry.digest)) {
      fail(`${label} has invalid digest`)
    }
    assertArtifactDigests(entry, label)
    const { commit, version } = productIdentity(
      entry,
      manifest,
      label,
      entry.version ?? manifest.version,
    )
    return makeImage(entry, commit, version, entry)
  })
}

function makeArchive(entry, commit, version, digest) {
  return {
    file: entry.file,
    product: entry.product,
    platform: entry.platform,
    commit,
    version,
    bytes: digest.bytes,
    sha256: digest.sha256,
  }
}

function makePackage(entry, commit, version, digest) {
  return {
    file: entry.file,
    name: entry.name,
    version,
    commit,
    bytes: digest.bytes,
    sha256: digest.sha256,
    integrity: digest.integrity,
  }
}

function makeNpmjs(entry, commit, version, digest, published) {
  return {
    ...makePackage(entry, commit, version, digest),
    published,
  }
}

function makeImage(entry, commit, version, digest) {
  return {
    file: entry.file,
    name: entry.name,
    platform: entry.platform,
    commit,
    version,
    digest: digest.digest,
    bytes: digest.bytes,
    sha256: digest.sha256,
  }
}

function readBaseline(manifest) {
  assertManifestIdentity(manifest)
  if (manifest.archives.length !== assets.length) fail('Incomplete manifest archives entries')
  if (manifest.packages.length !== catalogs[0].entries.length) {
    fail('Incomplete manifest packages entries')
  }
  if (manifest.npmjs.length !== catalogs[1].entries.length) {
    fail('Incomplete manifest npmjs entries')
  }
  if (manifest.images.length !== imageProducts.length) fail('Incomplete manifest images entries')
  // Only a complete pre-incremental catalog used one top-level source for all
  // products. Never reconstruct a missing identity in a mixed snapshot.
  const binaries = [...manifest.archives, ...manifest.images]
  const entries = [...binaries, ...manifest.packages, ...manifest.npmjs]
  const legacy =
    entries.every((entry) => entry?.commit === undefined) &&
    binaries.every((entry) => entry?.version === undefined) &&
    manifest.npmjs.every((entry) => entry?.published === undefined)
  if (
    !legacy &&
    (entries.some((entry) => !entry?.commit || !entry?.version) ||
      manifest.npmjs.some((entry) => entry?.published === undefined))
  ) {
    fail('Incomplete product provenance in incremental manifest')
  }
  return {
    archives: assertArchives(manifest),
    packages: assertPackages(manifest),
    npmjs: assertNpmjs(manifest),
    images: assertImages(manifest),
  }
}

export function validateBaseline(manifest) {
  readBaseline(manifest)
}

function readSelection(selection, source) {
  if (!isObject(selection)) fail('Selection must be an object')
  if (selection.commit !== source.commit) {
    fail(`Selection commit ${String(selection.commit)} does not match checkout ${source.commit}`)
  }
  if (typeof selection.publishNpmjs !== 'boolean') {
    fail('Selection publishNpmjs must be a boolean')
  }
  if (!Object.hasOwn(selection, 'previous')) fail('Selection is missing previous')
  const baseline = selection.previous === null ? null : readBaseline(selection.previous)
  const select = (field, valid, fileOf) => {
    const value = selection[field]
    if (!Array.isArray(value)) fail(`Selection ${field} must be an array`)
    const seen = new Set()
    const files = new Set()
    for (const item of value) {
      if (typeof item !== 'string' || !valid(item)) {
        fail(`Unknown selection entry in ${field}: ${String(item)}`)
      }
      if (seen.has(item)) fail(`Duplicate selection entry in ${field}: ${item}`)
      seen.add(item)
      files.add(fileOf(item))
    }
    return files
  }
  const archiveFiles = new Set(assets.map(({ file }) => file))
  const imageNames = new Set(imageProducts.map(({ product }) => product))
  return {
    baseline,
    publishNpmjs: selection.publishNpmjs,
    selected: {
      archives: select(
        'archives',
        (file) => archiveFiles.has(file),
        (file) => file,
      ),
      packages: select(
        'packages',
        (id) => publishedPackages.includes(id),
        (id) => pluginTarget(id, 'github').file,
      ),
      npmjs: select(
        'npmjs',
        (id) => publishedPackages.includes(id),
        (id) => pluginTarget(id, 'npmjs').file,
      ),
      images: select(
        'images',
        (name) => imageNames.has(name),
        (name) => `${name}.oci.tar`,
      ),
    },
  }
}

function assertInheritanceAvailable(baseline, selected) {
  if (baseline !== null) return
  const missing = []
  const check = (field, catalog, chosen) => {
    for (const { file } of catalog) {
      if (!chosen.has(file)) missing.push(`${field}/${file}`)
    }
  }
  check('archives', assets, selected.archives)
  check('packages', catalogs[0].entries, selected.packages)
  check('npmjs', catalogs[1].entries, selected.npmjs)
  check('images', imageProducts, selected.images)
  if (missing.length > 0) {
    fail(`Unselected entries require a previous manifest: ${missing.join(', ')}`)
  }
}

function inheritEntry(baseline, field, file, target) {
  const entry = baseline?.[field]?.get(file)
  if (!entry) fail(`Cannot inherit unselected ${field} entry ${file} without a previous manifest`)
  target.push(entry)
}

// Hash the actual artifacts once, without loading the controller or OCI archive into memory.
async function fingerprint(path, npm = false) {
  const sha256 = createHash('sha256')
  const integrity = npm ? createHash('sha512') : undefined
  const stream = createReadStream(path)
  for await (const chunk of stream) {
    sha256.update(chunk)
    integrity?.update(chunk)
  }
  const digest = { bytes: stream.bytesRead, sha256: sha256.digest('hex') }
  return integrity ? { ...digest, integrity: `sha512-${integrity.digest('base64')}` } : digest
}

function readMember(path, member) {
  if (path.endsWith('.zip')) return execFileSync('unzip', ['-p', path, member])
  return execFileSync('tar', ['-xOf', path, '--occurrence=1', member])
}

function imageDigest(path, file) {
  const product = file.slice(0, -'.oci.tar'.length)
  const check = join(import.meta.dirname, 'check-artifacts.sh')
  return execFileSync('bash', [check, '--oci', `${product}=${path}`], { encoding: 'utf8' }).trim()
}

function verifyPackage(path, entry, source) {
  const pkg = JSON.parse(readMember(path, 'package/package.json'))
  const actual = {
    name: pkg.name,
    version: pkg.version,
    gitHead: pkg.gitHead,
    'publishConfig.registry': pkg.publishConfig?.registry,
    'publishConfig.tag': pkg.publishConfig?.tag,
    'repository.url': pkg.repository?.url,
  }
  const expected = {
    name: entry.name,
    version: source.version,
    gitHead: source.commit,
    'publishConfig.registry': entry.registry,
    'publishConfig.tag': 'nightly',
    'repository.url': `git+https://github.com/${source.repository}.git`,
  }
  for (const [field, value] of Object.entries(expected)) {
    if (actual[field] !== value) {
      throw new Error(
        `Wrong package identity (${field}) in ${entry.file}: ${actual[field]} !== ${value}`,
      )
    }
  }
}

function verifyArchive(path, entry, source) {
  const windows = entry.platform === 'windows-x64'
  const member = windows ? 'build.json' : './build.json'
  deepStrictEqual(JSON.parse(readMember(path, member)), source, `Wrong source: ${entry.file}`)
  const controller = entry.product === 'grimoire'
  const program = controller ? 'grimoire-controller' : 'weaved'
  if (windows) {
    execFileSync('unzip', ['-Z1', path, `${program}.${controller ? 'cmd' : 'exe'}`])
  } else {
    execFileSync('tar', ['-tf', path, '--occurrence=1', `./${program}`])
  }
}

export async function collect(directory, source, workflow, verify, selection) {
  const plan =
    selection === undefined
      ? {
          baseline: null,
          publishNpmjs: false,
          selected: {
            archives: new Set(assets.map(({ file }) => file)),
            packages: new Set(catalogs[0].entries.map(({ file }) => file)),
            npmjs: new Set(catalogs[1].entries.map(({ file }) => file)),
            images: new Set(imageProducts.map(({ file }) => file)),
          },
        }
      : readSelection(selection, source)
  assertInheritanceAvailable(plan.baseline, plan.selected)
  const selectedFiles = [
    ...plan.selected.archives,
    ...plan.selected.packages,
    ...plan.selected.npmjs,
    ...plan.selected.images,
  ]
  const expected = verify ? selectedFiles.concat(metadata) : [...selectedFiles]
  const present = readdirSync(directory, { withFileTypes: true }).map((entry) => {
    if (!entry.isFile()) throw new Error(`Unexpected non-file: ${entry.name}`)
    return entry.name
  })
  present.sort((a, b) => a.localeCompare(b))
  expected.sort((a, b) => a.localeCompare(b))
  deepStrictEqual(present, expected, 'Incomplete or unexpected candidate files')
  const result = {
    ...source,
    workflow,
    archives: [],
    packages: [],
    npmjs: [],
    images: [],
    capabilities,
  }
  for (const entry of assets) {
    if (!plan.selected.archives.has(entry.file)) {
      inheritEntry(plan.baseline, 'archives', entry.file, result.archives)
      continue
    }
    const path = join(directory, entry.file)
    verifyArchive(path, entry, source)
    // oxlint-disable-next-line no-await-in-loop -- stream one release asset at a time
    result.archives.push(makeArchive(entry, source.commit, source.version, await fingerprint(path)))
  }
  for (const { field, entries } of catalogs) {
    const selected = plan.selected[field]
    for (const entry of entries) {
      if (!selected.has(entry.file)) {
        inheritEntry(plan.baseline, field, entry.file, result[field])
        continue
      }
      const path = join(directory, entry.file)
      verifyPackage(path, entry, source)
      // oxlint-disable-next-line no-await-in-loop -- keep package streaming in catalog order
      const digest = await fingerprint(path, true)
      result[field].push(
        field === 'npmjs'
          ? makeNpmjs(entry, source.commit, source.version, digest, plan.publishNpmjs)
          : makePackage(entry, source.commit, source.version, digest),
      )
    }
  }
  for (const entry of imageProducts) {
    if (!plan.selected.images.has(entry.file)) {
      inheritEntry(plan.baseline, 'images', entry.file, result.images)
      continue
    }
    const path = join(directory, entry.file)
    const digest = imageDigest(path, entry.file)
    if (
      selection &&
      (selection.imageReceipt?.commit !== source.commit ||
        selection.imageReceipt.digests?.[entry.file] !== digest)
    ) {
      fail(`Wrong OCI producer or digest: ${entry.file}`)
    }
    result.images.push(
      makeImage(entry, source.commit, source.version, {
        digest,
        // oxlint-disable-next-line no-await-in-loop -- finish each OCI archive before opening the next
        ...(await fingerprint(path)),
      }),
    )
  }
  return result
}

export async function seal(directory, source, workflow, verify, selection) {
  const result = await collect(directory, source, workflow, verify, selection)
  const manifest = join(directory, metadata[0])
  if (verify) deepStrictEqual(JSON.parse(readFileSync(manifest, 'utf8')), result)
  else writeJson(manifest, result)
  const lines = [
    ...result.archives,
    ...result.packages,
    { file: metadata[0], ...(await fingerprint(manifest)) },
  ]
    .map(({ sha256, file }) => `${sha256}  ${file}\n`)
    .join('')
  const sums = join(directory, metadata[1])
  if (verify) deepStrictEqual(readFileSync(sums, 'utf8'), lines)
  else writeFileSync(sums, lines, { flag: 'wx' })
  return result
}

if (import.meta.main) {
  const [
    command,
    directory,
    run = process.env.GITHUB_RUN_ID,
    attempt = process.env.GITHUB_RUN_ATTEMPT,
  ] = process.argv.slice(2)
  if (
    !['create', 'verify'].includes(command) ||
    !directory ||
    ![run, attempt].every((n) => /^[1-9][0-9]*$/u.test(n))
  ) {
    throw new Error('Usage: manifest.mjs create|verify <directory> [run-id attempt]')
  }
  const { readSelection: readNightlySelection } = await import('./selection.mjs')
  const selection = readNightlySelection()
  const result = await seal(
    resolve(directory),
    checkout(),
    { run, attempt },
    command === 'verify',
    selection,
  )
  console.log(`${command}: ${result.version} ${result.commit} run ${run}/${attempt}`)
}
