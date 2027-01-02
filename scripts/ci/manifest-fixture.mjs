import { createHash } from 'node:crypto'

import { pluginTarget, publishedPackages } from '../portable/plugin-package.mjs'

import { identity } from './candidate.mjs'
import products from './products.json' with { type: 'json' }

const defaultCommit = '0123456789abcdef'.repeat(2) + '12345678'
const defaultEpoch = 1793202123
const owner = products.repository.split('/')[0]
const platforms = Object.keys(products.platforms)
const capabilities = {
  platforms,
  codeMode: {
    'windows-x64': 'Requires an operational, zero-capability AppContainer.',
    'linux-x64': 'Local execution requires bubblewrap, user namespaces and seccomp.',
    unavailable: 'auto hides the tool; true fails startup; false skips the probe.',
  },
  scribe: 'Requires PostgreSQL. Redis-compatible caching is optional.',
}

const digest = (value, algorithm = 'sha256', encoding = 'hex') =>
  createHash(algorithm).update(value).digest(encoding)

export function fullManifest(options = {}) {
  const {
    commit = defaultCommit,
    epoch = defaultEpoch,
    npmjsPublished = false,
    ...overrides
  } = options
  const source = identity(commit, epoch)
  const archives = platforms.flatMap((platform) =>
    products.archives.map((product, index) => {
      const file = `${product}-${platform}.${products.platforms[platform]}`
      return {
        file,
        product,
        platform,
        commit: source.commit,
        version: source.version,
        bytes: 100 + index,
        sha256: digest(`archive:${file}`),
      }
    }),
  )
  const packages = publishedPackages.map((id, index) => {
    const target = pluginTarget(id, 'github')
    return {
      file: target.file,
      name: target.name,
      version: source.version,
      commit: source.commit,
      bytes: 200 + index,
      sha256: digest(`github:${id}`),
      integrity: `sha512-${digest(`github:${id}`, 'sha512', 'base64')}`,
    }
  })
  const npmjs = publishedPackages.map((id, index) => {
    const target = pluginTarget(id, 'npmjs')
    return {
      file: target.file,
      name: target.name,
      version: source.version,
      commit: source.commit,
      bytes: 300 + index,
      sha256: digest(`npmjs:${id}`),
      integrity: `sha512-${digest(`npmjs:${id}`, 'sha512', 'base64')}`,
      published: npmjsPublished,
    }
  })
  const images = Object.keys(products.images).map((name, index) => ({
    file: `${name}.oci.tar`,
    name: `ghcr.io/${owner}/${name}`,
    platform: 'linux/amd64',
    commit: source.commit,
    version: source.version,
    digest: `sha256:${digest(`image:${name}`)}`,
    bytes: 400 + index,
    sha256: digest(`image-archive:${name}`),
  }))
  return {
    ...source,
    workflow: { run: '155', attempt: '2' },
    archives,
    packages,
    npmjs,
    images,
    capabilities,
    ...overrides,
  }
}

export function legacyFullManifest(manifest) {
  const legacy = manifest ? structuredClone(manifest) : fullManifest()
  for (const entry of [...legacy.archives, ...legacy.images]) {
    delete entry.commit
    delete entry.version
  }
  for (const entry of [...legacy.packages, ...legacy.npmjs]) delete entry.commit
  for (const entry of legacy.npmjs) delete entry.published
  return legacy
}
