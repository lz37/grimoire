import { createHash } from 'node:crypto'

import { pluginTarget } from '../../portable/plugin-package.mjs'
import products from '../products.json' with { type: 'json' }

export const tagName = 'nightly'
export const releaseTitle = 'Grimoire Nightly'
export const manifestName = 'manifest.json'
const sumsName = 'SHA256SUMS'
const marker = 'grimoire-nightly:v1'
const owner = products.repository.split('/')[0]
const platforms = Object.keys(products.platforms)
const archives = platforms.flatMap((platform) =>
  products.archives.map((product) => ({
    file: `${product}-${platform}.${products.platforms[platform]}`,
    product,
    platform,
  })),
)
const plugins = (registry) =>
  products.plugins.map((id) => {
    const { file, name } = pluginTarget(id, registry)
    return { file, name }
  })
const packages = plugins('github')
const npmjs = plugins('npmjs')
const images = Object.keys(products.images).map((name) => ({
  file: `${name}.oci.tar`,
  name: `ghcr.io/${owner}/${name}`,
  platform: 'linux/amd64',
}))
export const files = [...archives, ...packages]
  .map(({ file }) => file)
  .concat(manifestName, sumsName)

export function requireRelease(condition, reason) {
  if (!condition) throw new Error(`Nightly release: ${reason}`)
}

export const isCommit = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/u.test(value)
export const isDigest = (value) => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value)
export const isId = (value) => Number.isSafeInteger(value) && value > 0
const isText = (value) => typeof value === 'string' && value.length > 0
const isRun = (value) => typeof value === 'string' && /^[1-9][0-9]*$/u.test(value)
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function json(text, reason) {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`Nightly release: ${reason}`)
  }
}

function fingerprint(body) {
  return {
    size: Buffer.byteLength(body),
    digest: `sha256:${createHash('sha256').update(body).digest('hex')}`,
  }
}

export function specs(manifest) {
  const result = new Map()
  for (const { file, bytes, sha256 } of [...manifest.archives, ...manifest.packages]) {
    result.set(file, { name: file, size: bytes, digest: `sha256:${sha256}` })
  }
  // seal() writes canonical JSON and includes that file (not SHA256SUMS itself) in the sums.
  result.set(manifestName, {
    name: manifestName,
    ...fingerprint(`${JSON.stringify(manifest, null, 2)}\n`),
  })
  const sums = [...result.values()]
    .map(({ name, digest }) => `${digest.slice(7)}  ${name}\n`)
    .join('')
  result.set(sumsName, { name: sumsName, ...fingerprint(sums) })
  return result
}

function catalogMatches(actual, expected, extra) {
  return (
    Array.isArray(actual) &&
    actual.length === expected.length &&
    actual.every(
      (item, index) =>
        isObject(item) &&
        Object.entries(expected[index]).every(([key, value]) => item[key] === value) &&
        isId(item.bytes) &&
        typeof item.sha256 === 'string' &&
        /^[a-f0-9]{64}$/u.test(item.sha256) &&
        extra(item),
    )
  )
}

export function readManifest(bytes, asset, commit) {
  requireRelease(Buffer.isBuffer(bytes), 'manifest download was not binary')
  const { size, digest } = fingerprint(bytes)
  requireRelease(
    size === asset.size && digest === asset.digest,
    'manifest download digest mismatch',
  )
  const manifest = json(bytes.toString('utf8'), 'invalid released manifest JSON')
  const matchesPackage = (item) =>
    item.version === manifest.version &&
    typeof item.integrity === 'string' &&
    /^sha512-[A-Za-z0-9+/]{86}==$/u.test(item.integrity)
  requireRelease(
    isObject(manifest) &&
      manifest.repository === products.repository &&
      manifest.commit === commit &&
      isId(manifest.epoch) &&
      manifest.version === `0.0.0-nightly.${manifest.epoch}.g${commit.slice(0, 12)}` &&
      isText(manifest.node) &&
      isText(manifest.dsh) &&
      isRun(manifest.workflow?.run) &&
      isRun(manifest.workflow?.attempt) &&
      catalogMatches(manifest.archives, archives, () => true) &&
      catalogMatches(manifest.packages, packages, matchesPackage) &&
      // Older published releases have only the GitHub package catalog.
      (manifest.npmjs === undefined || catalogMatches(manifest.npmjs, npmjs, matchesPackage)) &&
      catalogMatches(manifest.images, images, (item) => isDigest(item.digest)) &&
      Array.isArray(manifest.capabilities?.platforms) &&
      manifest.capabilities.platforms.length === platforms.length &&
      platforms.every((platform, index) => manifest.capabilities.platforms[index] === platform) &&
      platforms.every((platform) => isText(manifest.capabilities.codeMode?.[platform])) &&
      isText(manifest.capabilities.codeMode?.unavailable) &&
      isText(manifest.capabilities.scribe),
    'released manifest does not describe the complete Grimoire candidate',
  )
  return manifest
}

// GitHub displays the label instead of the filename wherever a label is set.
export const assetLabel = (commit, file) => `${file} (${commit})`
export const stagedName = (commit, file) => `next-${commit}-${file}`
export const backupName = (commit, file) => `prior-${commit}-${file}`

export function matchesAsset(asset, spec, commit) {
  return (
    asset?.state === 'uploaded' &&
    asset.label === assetLabel(commit, spec.name) &&
    asset.size === spec.size &&
    asset.digest === spec.digest &&
    (spec.id === undefined || asset.id === spec.id)
  )
}

export function isStarter(asset, commit, file) {
  return (
    asset?.state === 'starter' &&
    asset.label === assetLabel(commit, file) &&
    asset.size === 0 &&
    asset.digest === null
  )
}

export function notes(record) {
  const inProgress = record.phase === 'pending' && record.prior !== null
  const commit = inProgress ? record.prior.commit : record.commit
  const warning = inProgress
    ? [
        '> [!WARNING]',
        '> A nightly update is in progress. Wait for it to finish before downloading; fixed',
        '> download links may temporarily be missing or refer to different builds.',
        '',
      ]
    : []
  return [
    ...warning,
    'Rolling prerelease, not a stable release.',
    '',
    `Commit: \`${commit}\`. Verify the archives and packages against \`manifest.json\` and \`SHA256SUMS\`.`,
    '',
    '- Standalone archives target Linux x64 and Windows x64; OCI images target Linux amd64.',
    '- Local Code Mode requires bubblewrap, user namespaces and seccomp on Linux, or a zero-capability AppContainer on Windows.',
    '  If isolation is unavailable, `auto` hides the tool, `true` fails startup, and `false` skips the probe.',
    '- Scribe requires PostgreSQL. Redis-compatible caching is optional.',
    '- GitHub Packages can require authentication. The `.tgz` assets can be downloaded without registry credentials.',
    '',
    `[libvips source and build instructions](https://github.com/${products.repository}/blob/${commit}/scripts/portable/licenses/libvips/SOURCE.md)`,
    '',
    `<!-- ${marker} ${JSON.stringify(record)} -->`,
  ].join('\n')
}

export function readJournal(body) {
  requireRelease(typeof body === 'string', 'the nightly release has no ownership record')
  const suffix = body.slice(body.lastIndexOf('\n') + 1)
  const prefix = `<!-- ${marker} `
  requireRelease(
    suffix.startsWith(prefix) && suffix.endsWith(' -->'),
    'the nightly release has no ownership record',
  )
  const record = json(suffix.slice(prefix.length, -4), 'invalid nightly ownership record')
  requireRelease(
    isObject(record) &&
      Object.keys(record).length === 4 &&
      ['pending', 'published'].includes(record.phase) &&
      isCommit(record.commit) &&
      isDigest(record.digest),
    'invalid nightly ownership record',
  )
  const { prior } = record
  if (prior !== null) {
    requireRelease(
      isObject(prior) &&
        Object.keys(prior).length === 2 &&
        isCommit(prior.commit) &&
        prior.commit !== record.commit &&
        Array.isArray(prior.assets) &&
        prior.assets.length === files.length &&
        prior.assets.every(
          (asset, index) =>
            isObject(asset) &&
            Object.keys(asset).length === 4 &&
            asset.name === files[index] &&
            isId(asset.id) &&
            isId(asset.size) &&
            isDigest(asset.digest),
        ) &&
        new Set(prior.assets.map(({ id }) => id)).size === files.length,
      'invalid nightly backup record',
    )
  }
  requireRelease(body === notes(record), 'the nightly release notes changed outside promotion')
  return record
}
