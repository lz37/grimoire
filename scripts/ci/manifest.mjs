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
const pluginFiles = catalogs.flatMap(({ entries }) => entries)
const images = Object.keys(products.images).map((name) => ({
  file: `${name}.oci.tar`,
  name: `ghcr.io/${owner}/${name}`,
  platform: 'linux/amd64',
}))
const metadata = ['manifest.json', 'SHA256SUMS']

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

export async function collect(directory, source, workflow, verify) {
  const inputs = [...assets, ...pluginFiles, ...images].map(({ file }) => file)
  const expected = verify ? inputs.concat(metadata) : inputs
  const present = readdirSync(directory, { withFileTypes: true }).map((entry) => {
    if (!entry.isFile()) throw new Error(`Unexpected non-file: ${entry.name}`)
    return entry.name
  })
  present.sort()
  expected.sort()
  deepStrictEqual(present, expected, 'Incomplete or unexpected candidate files')
  const result = { ...source, workflow, archives: [], packages: [], npmjs: [], images: [] }
  for (const entry of assets) {
    const path = join(directory, entry.file)
    verifyArchive(path, entry, source)
    // oxlint-disable-next-line no-await-in-loop -- stream one release asset at a time
    result.archives.push({ ...entry, ...(await fingerprint(path)) })
  }
  for (const { field, entries } of catalogs) {
    for (const entry of entries) {
      const path = join(directory, entry.file)
      verifyPackage(path, entry, source)
      const { file, name } = entry
      result[field].push({
        file,
        name,
        version: source.version,
        // oxlint-disable-next-line no-await-in-loop -- keep package streaming in catalog order
        ...(await fingerprint(path, true)),
      })
    }
  }
  for (const entry of images) {
    const path = join(directory, entry.file)
    result.images.push({
      ...entry,
      digest: imageDigest(path, entry.file),
      // oxlint-disable-next-line no-await-in-loop -- finish each OCI archive before opening the next
      ...(await fingerprint(path)),
    })
  }
  result.capabilities = {
    platforms,
    codeMode: {
      'windows-x64': 'Requires an operational, zero-capability AppContainer.',
      'linux-x64': 'Local execution requires bubblewrap, user namespaces and seccomp.',
      unavailable: 'auto hides the tool; true fails startup; false skips the probe.',
    },
    scribe: 'Requires PostgreSQL. Redis-compatible caching is optional.',
  }
  return result
}

export async function seal(directory, source, workflow, verify) {
  const result = await collect(directory, source, workflow, verify)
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
  const result = await seal(resolve(directory), checkout(), { run, attempt }, command === 'verify')
  console.log(`${command}: ${result.version} ${result.commit} run ${run}/${attempt}`)
}
