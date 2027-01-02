import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { pluginTarget, publishedPackages } from '../portable/plugin-package.mjs'

import { identity, writeJson } from './candidate.mjs'
import { imageReceipt } from './images.mjs'
import { fullManifest, legacyFullManifest } from './manifest-fixture.mjs'
import { seal, validateBaseline } from './manifest.mjs'
import products from './products.json' with { type: 'json' }

const source = identity('0123456789abcdef'.repeat(2) + '12345678', 1793202123)
const nextSource = identity('1'.repeat(40), 1793202124)
const laterSource = identity('2'.repeat(40), 1793202125)
const run = { run: '155', attempt: '2' }

function packageManifest(id, target, sourceIdentity = source) {
  return {
    name: target.name,
    version: sourceIdentity.version,
    gitHead: sourceIdentity.commit,
    repository: {
      type: 'git',
      url: `git+https://github.com/${sourceIdentity.repository}.git`,
      directory: `packages/${id}`,
    },
    publishConfig: { registry: target.registry, tag: 'nightly' },
  }
}

function packPlugin(dir, id, registry, mutate = (pkg) => pkg, sourceIdentity = source) {
  const root = join(dir, '..')
  const target = pluginTarget(id, registry)
  const pkg = mutate(packageManifest(id, target, sourceIdentity), target)
  writeFileSync(join(root, 'package/package.json'), JSON.stringify(pkg))
  execFileSync('tar', ['-czf', join(dir, target.file), 'package'], { cwd: root })
}

function fixture(t, corruption, sourceIdentity = source) {
  const root = mkdtempSync(join(tmpdir(), 'grimoire-verify-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'artifacts')
  mkdirSync(dir)
  const tool = (program, ...args) => execFileSync(program, args, { cwd: root })
  writeJson(join(root, 'build.json'), sourceIdentity)
  for (const part of products.archives) {
    const linux = part === 'weaved' ? 'weaved' : 'grimoire-controller'
    const windows = part === 'weaved' ? 'weaved.exe' : 'grimoire-controller.cmd'
    writeFileSync(join(root, linux), part)
    writeFileSync(join(root, windows), part)
    tool('tar', '-czf', join(dir, `${part}-linux-x64.tar.gz`), './build.json', `./${linux}`)
    tool('zip', '-q', join(dir, `${part}-windows-x64.zip`), 'build.json', windows)
  }
  mkdirSync(join(root, 'package'))
  for (const id of publishedPackages) {
    for (const registry of ['github', 'npmjs']) {
      packPlugin(dir, id, registry, undefined, sourceIdentity)
    }
  }
  mkdirSync(join(root, 'blobs/sha256'), { recursive: true })
  const blob = (type, data) => {
    const body = Buffer.isBuffer(data) ? data : JSON.stringify(data)
    const id = createHash('sha256').update(body).digest('hex')
    writeFileSync(join(root, 'blobs/sha256', id), body)
    return {
      mediaType: `application/vnd.oci.image.${type}.v1+json`,
      digest: `sha256:${id}`,
      size: Buffer.byteLength(body),
    }
  }
  const licenses = 'usr/share/licenses'
  const text = (file) => {
    const path = join(root, licenses, file)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, 'test notice')
  }
  text('grimoire/LICENSE')
  text('grimoire/THIRD_PARTY_NOTICES.md')
  text('grimoire/licenses/rust/COPYRIGHT-library.html')
  text('hindsight-client.txt')
  text('libvips-notices.md')
  if (corruption !== 'unlicensed') text('libvips/SOURCE.md')
  if (corruption === 'speech') text('sherpa-onnx/unused.node')
  const layerBytes = tool('tar', '-czf', '-', '--transform=s,^usr/,/usr/,', 'usr')
  for (const image of Object.keys(products.images)) {
    const config = blob('config', {
      architecture: 'amd64',
      os: 'linux',
      config: {
        User: '10001',
        Entrypoint: [image === 'grimoire-kernel' ? 'familiar-kernel' : 'grimoire-controller'],
        Labels: {
          'org.opencontainers.image.source': `https://github.com/${products.repository}`,
          'org.opencontainers.image.title': image,
          'org.opencontainers.image.revision': sourceIdentity.commit,
        },
      },
    })
    const layer = blob('layer', layerBytes)
    const payload = join(root, 'blobs/sha256', layer.digest.slice(7))
    if (corruption === 'missing') rmSync(payload)
    if (corruption === 'tampered') writeFileSync(payload, Buffer.alloc(layerBytes.length))
    if (corruption === 'truncated') layer.size += 1
    const manifest = blob('manifest', { schemaVersion: 2, config, layers: [layer] })
    writeJson(join(root, 'index.json'), { schemaVersion: 2, manifests: [manifest] })
    tool('tar', '-cf', join(dir, `${image}.oci.tar`), 'index.json', 'blobs')
    rmSync(join(root, 'index.json'))
  }
  return dir
}

function selectedDir(t, from, files) {
  const dir = mkdtempSync(join(tmpdir(), 'grimoire-selected-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const file of files) copyFileSync(join(from, file), join(dir, file))
  return dir
}

function selectionOf(sourceIdentity, previous, overrides = {}, publishNpmjs = true) {
  return {
    commit: sourceIdentity.commit,
    previous,
    archives: [],
    packages: [],
    npmjs: [],
    images: [],
    publishNpmjs,
    cache: [],
    reasons: {},
    retry: false,
    ...overrides,
  }
}

function packageEntry(manifest, id) {
  return manifest.packages.find((entry) => entry.file === `${id}.tgz`)
}

function npmEntry(manifest, id) {
  return manifest.npmjs.find((entry) => entry.file === `${id}.npmjs.tgz`)
}

function checksumLines(dir) {
  return readFileSync(join(dir, 'SHA256SUMS'), 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => ({ sha256: line.slice(0, 64), file: line.slice(66) }))
}

function assertFullChecksumCoverage(dir, manifest) {
  execFileSync('sha256sum', ['--ignore-missing', '--strict', '-c', 'SHA256SUMS'], { cwd: dir })
  assert.deepEqual(
    checksumLines(dir).map(({ file }) => file),
    [...manifest.archives, ...manifest.packages, { file: 'manifest.json' }].map(({ file }) => file),
  )
  for (const entry of [...manifest.archives, ...manifest.packages]) {
    assert.ok(
      checksumLines(dir).some((line) => line.file === entry.file && line.sha256 === entry.sha256),
      `SHA256SUMS lacks ${entry.file}`,
    )
  }
}

for (const [kind, failure] of [
  ['unlicensed', /missing OCI notice/u],
  ['speech', /unexpected speech runtime/u],
]) {
  void test(`refuse a correctly hashed ${kind} image before promotion`, async (t) => {
    await assert.rejects(seal(fixture(t, kind), source, run, false), failure)
  })
}
void test('a workflow retry reuses one npm version, but a different run cannot substitute a receipt', async (t) => {
  const dir = fixture(t)
  const result = await seal(dir, source, run, false)
  assert.deepEqual(
    result.packages.map(({ file, name }) => ({ file, name })),
    [
      { file: 'dsh-grimoire.tgz', name: '@lz37/dsh-grimoire' },
      { file: 'dsh-scribe.tgz', name: '@lz37/dsh-scribe' },
      { file: 'dsh-modify-memory.tgz', name: '@lz37/dsh-modify-memory' },
      { file: 'omp-legendlore.tgz', name: '@lz37/omp-legendlore' },
    ],
  )
  assert.deepEqual(
    result.npmjs.map(({ file, name }) => ({ file, name })),
    [
      { file: 'dsh-grimoire.npmjs.tgz', name: '@grimoire-lab/dsh-grimoire' },
      { file: 'dsh-scribe.npmjs.tgz', name: '@grimoire-lab/dsh-scribe' },
      { file: 'dsh-modify-memory.npmjs.tgz', name: '@grimoire-lab/dsh-modify-memory' },
      { file: 'omp-legendlore.npmjs.tgz', name: '@grimoire-lab/omp-legendlore' },
    ],
  )
  for (const archive of result.archives) {
    assert.equal(archive.commit, source.commit)
    assert.equal(archive.version, source.version)
  }
  for (const image of result.images) {
    assert.equal(image.commit, source.commit)
    assert.equal(image.version, source.version)
  }
  for (const [entries, keys, published] of [
    [
      result.packages,
      ['bytes', 'commit', 'file', 'integrity', 'name', 'sha256', 'version'],
      undefined,
    ],
    [
      result.npmjs,
      ['bytes', 'commit', 'file', 'integrity', 'name', 'published', 'sha256', 'version'],
      false,
    ],
  ]) {
    for (const pkg of entries) {
      assert.deepEqual(Object.keys(pkg).toSorted(), keys)
      const bytes = readFileSync(join(dir, pkg.file))
      const integrity = createHash('sha512').update(bytes).digest('base64')
      assert.equal(pkg.commit, source.commit)
      assert.equal(pkg.integrity, `sha512-${integrity}`)
      assert.equal(pkg.sha256, createHash('sha256').update(bytes).digest('hex'))
      assert.equal(pkg.bytes, bytes.length)
      assert.equal(pkg.version, '0.0.0-nightly.1793202123.g0123456789ab')
      if (published === undefined) assert.equal(pkg.published, undefined)
      else assert.equal(pkg.published, published)
    }
  }
  const sums = readFileSync(join(dir, 'SHA256SUMS'), 'utf8')
  assert.deepEqual(
    sums
      .trimEnd()
      .split('\n')
      .map((line) => line.slice(66)),
    [...result.archives, ...result.packages, { file: 'manifest.json' }].map(({ file }) => file),
  )
  assert.notEqual(result.images[0].digest, `sha256:${result.images[0].sha256}`)
  execFileSync('sha256sum', ['--strict', '-c', 'SHA256SUMS'], { cwd: dir })
  await seal(dir, source, run, true)
  await assert.rejects(seal(dir, source, { ...run, attempt: '3' }, true), /attempt/u)
  appendFileSync(join(dir, result.packages[0].file), Buffer.alloc(512))
  await assert.rejects(seal(dir, source, run, true), /integrity/u)
})

void test('verification rejects tampered npmjs tarball bytes', async (t) => {
  const dir = fixture(t)
  await seal(dir, source, run, false)
  await seal(dir, source, run, true)
  const target = pluginTarget(products.plugins[0], 'npmjs')
  appendFileSync(join(dir, target.file), Buffer.alloc(512))
  await assert.rejects(seal(dir, source, run, true), /integrity/u)
})

for (const [from, to] of [
  ['dsh-grimoire.npmjs.tgz', 'dsh-grimoire.tgz'],
  ['dsh-scribe.tgz', 'dsh-scribe.npmjs.tgz'],
]) {
  void test(`reject cross-scope substitution ${from} for ${to} before sealing`, async (t) => {
    const dir = fixture(t)
    copyFileSync(join(dir, from), join(dir, to))
    await assert.rejects(seal(dir, source, run, false), /Wrong package identity \(name\)/u)
    assert.throws(() => readFileSync(join(dir, 'manifest.json')), { code: 'ENOENT' })
  })
}

for (const { field, mutate, failure } of [
  {
    field: 'version',
    mutate: (pkg) => ({ ...pkg, version: '0.0.0-nightly.1.g000000000000' }),
    failure: /\(version\)/u,
  },
  {
    field: 'gitHead',
    mutate: (pkg) => ({ ...pkg, gitHead: 'f'.repeat(40) }),
    failure: /\(gitHead\)/u,
  },
  {
    field: 'registry',
    mutate: (pkg, target) => ({
      ...pkg,
      publishConfig: {
        ...pkg.publishConfig,
        registry:
          target.registry === 'https://npm.pkg.github.com'
            ? 'https://registry.npmjs.org'
            : 'https://npm.pkg.github.com',
      },
    }),
    failure: /\(publishConfig\.registry\)/u,
  },
  {
    field: 'tag',
    mutate: (pkg) => ({ ...pkg, publishConfig: { ...pkg.publishConfig, tag: 'latest' } }),
    failure: /\(publishConfig\.tag\)/u,
  },
  {
    field: 'repository',
    mutate: (pkg) => ({
      ...pkg,
      repository: { ...pkg.repository, url: 'git+https://github.com/other/repo.git' },
    }),
    failure: /\(repository\.url\)/u,
  },
]) {
  void test(`reject a package with mismatched ${field} before sealing`, async (t) => {
    const dir = fixture(t)
    for (const registry of ['github', 'npmjs']) {
      packPlugin(dir, products.plugins[0], registry, mutate)
      // oxlint-disable-next-line no-await-in-loop -- restore this tarball before corrupting the next
      await assert.rejects(seal(dir, source, run, false), failure)
      packPlugin(dir, products.plugins[0], registry)
    }
    assert.throws(() => readFileSync(join(dir, 'manifest.json')), { code: 'ENOENT' })
  })
}

for (const corruption of ['missing', 'tampered', 'truncated']) {
  void test(`reject an image with a ${corruption} layer despite intact manifest and config`, async (t) => {
    const dir = fixture(t, corruption)
    await assert.rejects(seal(dir, source, run, false), /OCI layer/u)
  })
}

for (const [from, to, failure] of [
  ['grimoire-windows-x64.zip', 'weaved-windows-x64.zip', /weaved\.exe/u],
  ['weaved-linux-x64.tar.gz', 'grimoire-linux-x64.tar.gz', /grimoire-controller/u],
  ['grimoire.oci.tar', 'grimoire-docker.oci.tar', /invalid OCI image config/u],
]) {
  void test(`reject ${from} substituted for ${to} before sealing`, async (t) => {
    const dir = fixture(t)
    copyFileSync(join(dir, from), join(dir, to))
    await assert.rejects(seal(dir, source, run, false), failure)
    assert.throws(() => readFileSync(join(dir, 'manifest.json')), { code: 'ENOENT' })
  })
}
void test('a missing image or mixed commit blocks sealing before any publishable manifest exists', async (t) => {
  const dir = fixture(t)
  const wrong = identity('f'.repeat(40), source.epoch)
  await assert.rejects(seal(dir, wrong, run, false), /Wrong source/u)
  rmSync(join(dir, 'grimoire-kernel.oci.tar'))
  await assert.rejects(seal(dir, source, run, false), /Incomplete/u)
  assert.throws(() => readFileSync(join(dir, 'manifest.json')), { code: 'ENOENT' })
})

void test('validateBaseline accepts complete legacy manifests and rejects corrupt catalogs', async (t) => {
  const dir = fixture(t)
  const manifest = await seal(dir, source, run, false)
  assert.doesNotThrow(() => validateBaseline(manifest))
  assert.equal(validateBaseline(legacyFullManifest(manifest)), undefined)
  assert.doesNotThrow(() => validateBaseline(fullManifest()))
  assert.doesNotThrow(() => validateBaseline(legacyFullManifest()))
  for (const [label, mutate, failure] of [
    ['archives length', (value) => value.archives.pop(), /Incomplete manifest archives entries/u],
    [
      'unknown archive',
      (value) => {
        value.archives[0].file = 'unknown-linux-x64.tar.gz'
      },
      /Unknown manifest archives entry/u,
    ],
    [
      'archive platform',
      (value) => {
        value.archives.find((entry) => entry.platform === 'linux-x64').platform = 'windows-x64'
      },
      /wrong platform/u,
    ],
    [
      'archive identity',
      (value) => {
        value.archives[0].commit = 'f'.repeat(40)
      },
      /invalid version/u,
    ],
    [
      'package name',
      (value) => {
        value.packages[0].name = '@lz37/other'
      },
      /wrong name/u,
    ],
    [
      'package integrity',
      (value) => {
        value.packages[0].integrity = 'sha512-bad'
      },
      /invalid integrity/u,
    ],
    [
      'package sha256',
      (value) => {
        value.packages[0].sha256 = 'bad'
      },
      /invalid sha256/u,
    ],
    [
      'package bytes',
      (value) => {
        value.packages[0].bytes = 0
      },
      /invalid bytes/u,
    ],
    ['missing npmjs', (value) => value.npmjs.pop(), /Incomplete manifest npmjs entries/u],
    [
      'npmjs published type',
      (value) => {
        value.npmjs[0].published = 'yes'
      },
      /invalid published/u,
    ],
    [
      'image digest',
      (value) => {
        value.images[0].digest = 'sha256:bad'
      },
      /invalid digest/u,
    ],
    [
      'image name',
      (value) => {
        value.images[0].name = 'ghcr.io/lz37/other'
      },
      /wrong name/u,
    ],
    [
      'image platform',
      (value) => {
        value.images[0].platform = 'linux/arm64'
      },
      /wrong platform/u,
    ],
    [
      'repository',
      (value) => {
        value.repository = 'other/repo'
      },
      /repository/u,
    ],
    [
      'version',
      (value) => {
        value.version = `0.0.0-nightly.${value.epoch}.g000000000000`
      },
      /invalid version/u,
    ],
    [
      'commit',
      (value) => {
        value.commit = 'notsha'
      },
      /invalid commit/u,
    ],
  ]) {
    const corrupt = structuredClone(manifest)
    mutate(corrupt)
    assert.throws(() => validateBaseline(corrupt), failure, label)
  }
  for (const field of ['archives', 'images', 'packages', 'npmjs']) {
    const partial = structuredClone(manifest)
    delete partial[field][0].commit
    delete partial[field][0].version
    assert.throws(() => validateBaseline(partial), /Incomplete product provenance/u)
  }
  const legacy = legacyFullManifest(manifest)
  legacy.packages[0].version = '0.0.0-nightly.1.g000000000000'
  assert.throws(() => validateBaseline(legacy), /wrong version/u)
  const tolerant = structuredClone(manifest)
  tolerant.archives[0].extra = true
  tolerant.capabilities = { changed: true }
  delete tolerant.workflow
  delete tolerant.epoch
  delete tolerant.node
  delete tolerant.dsh
  assert.doesNotThrow(() => validateBaseline(tolerant))
})

void test('incremental manifests inherit unselected entries and replace only selected products (C-T8)', async (t) => {
  const dirA = fixture(t)
  const manifestA = await seal(dirA, source, run, false)
  const dirB = fixture(t, undefined, nextSource)
  const workB = selectedDir(t, dirB, ['dsh-scribe.tgz', 'dsh-scribe.npmjs.tgz'])
  const selectionB = selectionOf(nextSource, legacyFullManifest(manifestA), {
    packages: ['dsh-scribe'],
    npmjs: ['dsh-scribe'],
  })
  const manifestB = await seal(workB, nextSource, { run: '156', attempt: '1' }, false, selectionB)
  assert.equal(manifestB.commit, nextSource.commit)
  assert.equal(manifestB.version, nextSource.version)
  assert.deepEqual(manifestB.workflow, { run: '156', attempt: '1' })
  assert.deepEqual(manifestB.archives, manifestA.archives)
  assert.deepEqual(manifestB.images, manifestA.images)
  for (const id of publishedPackages) {
    if (id === 'dsh-scribe') {
      const pkg = packageEntry(manifestB, id)
      const npm = npmEntry(manifestB, id)
      const bytes = readFileSync(join(dirB, `${id}.tgz`))
      const npmBytes = readFileSync(join(dirB, `${id}.npmjs.tgz`))
      assert.equal(pkg.commit, nextSource.commit)
      assert.equal(pkg.version, nextSource.version)
      assert.equal(pkg.sha256, createHash('sha256').update(bytes).digest('hex'))
      assert.equal(pkg.bytes, bytes.length)
      assert.equal(npm.commit, nextSource.commit)
      assert.equal(npm.version, nextSource.version)
      assert.equal(npm.published, true)
      assert.equal(npm.sha256, createHash('sha256').update(npmBytes).digest('hex'))
    } else {
      assert.deepEqual(packageEntry(manifestB, id), packageEntry(manifestA, id))
      assert.deepEqual(npmEntry(manifestB, id), npmEntry(manifestA, id))
    }
  }
  assertFullChecksumCoverage(workB, manifestB)
  await seal(workB, nextSource, { run: '156', attempt: '1' }, true, selectionB)

  const dirC = fixture(t, undefined, laterSource)
  const workC = selectedDir(t, dirC, ['dsh-modify-memory.tgz', 'dsh-modify-memory.npmjs.tgz'])
  const selectionC = selectionOf(laterSource, manifestB, {
    packages: ['dsh-modify-memory'],
    npmjs: ['dsh-modify-memory'],
  })
  const manifestC = await seal(workC, laterSource, { run: '157', attempt: '1' }, false, selectionC)
  assert.deepEqual(manifestC.archives, manifestA.archives)
  assert.deepEqual(manifestC.images, manifestA.images)
  assert.deepEqual(packageEntry(manifestC, 'dsh-grimoire'), packageEntry(manifestA, 'dsh-grimoire'))
  assert.deepEqual(npmEntry(manifestC, 'dsh-grimoire'), npmEntry(manifestA, 'dsh-grimoire'))
  assert.deepEqual(packageEntry(manifestC, 'dsh-scribe'), packageEntry(manifestB, 'dsh-scribe'))
  assert.deepEqual(npmEntry(manifestC, 'dsh-scribe'), npmEntry(manifestB, 'dsh-scribe'))
  assert.equal(packageEntry(manifestC, 'dsh-modify-memory').commit, laterSource.commit)
  assert.equal(npmEntry(manifestC, 'dsh-modify-memory').published, true)
  assertFullChecksumCoverage(workC, manifestC)
  await seal(workC, laterSource, { run: '157', attempt: '1' }, true, selectionC)
})

void test('incremental creation rejects substitutions, missing, corrupt, and unplanned files (C-T8)', async (t) => {
  const dirA = fixture(t)
  const manifestA = await seal(dirA, source, run, false)
  const dirB = fixture(t, undefined, nextSource)
  const files = [
    'weaved-linux-x64.tar.gz',
    'dsh-grimoire.tgz',
    'dsh-grimoire.npmjs.tgz',
    'grimoire-kernel.oci.tar',
  ]
  const selection = selectionOf(nextSource, manifestA, {
    archives: ['weaved-linux-x64.tar.gz'],
    packages: ['dsh-grimoire'],
    npmjs: ['dsh-grimoire'],
    images: ['grimoire-kernel'],
    imageReceipt: imageReceipt(dirB, ['grimoire-kernel'], nextSource.commit),
  })
  const verify = { run: '156', attempt: '1' }
  await assert.rejects(
    seal(selectedDir(t, dirB, files), nextSource, verify, false, {
      ...selection,
      imageReceipt: { ...selection.imageReceipt, commit: source.commit },
    }),
    /Wrong OCI producer/u,
  )
  const work = selectedDir(t, dirB, files)
  const manifest = await seal(work, nextSource, verify, false, selection)
  assert.equal(manifest.archives.find(({ file }) => file === files[0]).commit, nextSource.commit)
  assert.equal(manifest.images.find(({ file }) => file === files[3]).commit, nextSource.commit)
  assert.equal(packageEntry(manifest, 'dsh-grimoire').commit, nextSource.commit)
  assert.equal(npmEntry(manifest, 'dsh-grimoire').published, true)
  assert.deepEqual(packageEntry(manifest, 'dsh-scribe'), packageEntry(manifestA, 'dsh-scribe'))
  await seal(work, nextSource, verify, true, selection)

  for (const [label, prepare, failure] of [
    [
      'missing selected file',
      (dir) => rmSync(join(dir, 'grimoire-kernel.oci.tar')),
      /Incomplete or unexpected candidate files/u,
    ],
    [
      'unplanned extra package',
      (dir) => copyFileSync(join(dirB, 'dsh-scribe.tgz'), join(dir, 'dsh-scribe.tgz')),
      /Incomplete or unexpected candidate files/u,
    ],
    [
      'unplanned old archive',
      (dir) =>
        copyFileSync(
          join(dirA, 'grimoire-linux-x64.tar.gz'),
          join(dir, 'grimoire-linux-x64.tar.gz'),
        ),
      /Incomplete or unexpected candidate files/u,
    ],
    [
      'wrong platform archive',
      (dir) =>
        copyFileSync(join(dirB, 'grimoire-windows-x64.zip'), join(dir, 'weaved-linux-x64.tar.gz')),
      /tar|gzip|Child process|Wrong source/u,
    ],
    [
      'old archive substituted for new',
      (dir) =>
        copyFileSync(join(dirA, 'weaved-linux-x64.tar.gz'), join(dir, 'weaved-linux-x64.tar.gz')),
      /Wrong source/u,
    ],
    [
      'old GitHub package substituted for new',
      (dir) => copyFileSync(join(dirA, 'dsh-grimoire.tgz'), join(dir, 'dsh-grimoire.tgz')),
      /Wrong package identity \(version\)/u,
    ],
    [
      'old npmjs package substituted for new',
      (dir) =>
        copyFileSync(join(dirA, 'dsh-grimoire.npmjs.tgz'), join(dir, 'dsh-grimoire.npmjs.tgz')),
      /Wrong package identity/u,
    ],
    [
      'truncated package',
      (dir) => writeFileSync(join(dir, 'dsh-grimoire.npmjs.tgz'), Buffer.alloc(16)),
      /tar|gzip|Child process|Wrong package identity/u,
    ],
    [
      'old image of the same product substituted for new',
      (dir) =>
        copyFileSync(join(dirA, 'grimoire-kernel.oci.tar'), join(dir, 'grimoire-kernel.oci.tar')),
      /Wrong OCI producer or digest/u,
    ],
    [
      'corrupt image archive',
      (dir) => writeFileSync(join(dir, 'grimoire-kernel.oci.tar'), Buffer.from('broken')),
      /OCI|tar|failed/u,
    ],
  ]) {
    const dir = selectedDir(t, dirB, files)
    prepare(dir)
    // oxlint-disable-next-line no-await-in-loop -- each corruption case needs its own fresh candidate directory
    await assert.rejects(seal(dir, nextSource, verify, false, selection), failure, label)
    assert.throws(() => readFileSync(join(dir, 'manifest.json')), { code: 'ENOENT' })
  }

  const tampered = selectedDir(t, dirB, files)
  await seal(tampered, nextSource, verify, false, selection)
  const corrupt = JSON.parse(readFileSync(join(tampered, 'manifest.json'), 'utf8'))
  corrupt.archives.find(({ file }) => file === 'grimoire-linux-x64.tar.gz').sha256 = '0'.repeat(64)
  writeFileSync(join(tampered, 'manifest.json'), JSON.stringify(corrupt, null, 2) + '\n')
  await assert.rejects(seal(tampered, nextSource, verify, true, selection), /sha256/u)

  const tamperedBytes = selectedDir(t, dirB, files)
  await seal(tamperedBytes, nextSource, verify, false, selection)
  appendFileSync(join(tamperedBytes, 'dsh-grimoire.tgz'), Buffer.alloc(512))
  await assert.rejects(seal(tamperedBytes, nextSource, verify, true, selection), /integrity/u)

  const badSums = selectedDir(t, dirB, files)
  await seal(badSums, nextSource, verify, false, selection)
  writeFileSync(join(badSums, 'SHA256SUMS'), 'bad\n')
  await assert.rejects(seal(badSums, nextSource, verify, true, selection))

  const unplannedVerify = selectedDir(t, dirB, files)
  await seal(unplannedVerify, nextSource, verify, false, selection)
  copyFileSync(join(dirB, 'dsh-scribe.tgz'), join(unplannedVerify, 'dsh-scribe.tgz'))
  await assert.rejects(seal(unplannedVerify, nextSource, verify, true, selection), /Incomplete/u)
})

void test('incremental selection rejects stale, corrupt, or incomplete inputs without writing a manifest', async (t) => {
  const manifestA = fullManifest()
  const work = mkdtempSync(join(tmpdir(), 'grimoire-select-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  const base = selectionOf(nextSource, manifestA, { packages: ['dsh-grimoire'] })
  for (const [label, mutation, failure] of [
    ['stale commit', { ...base, commit: source.commit }, /Selection commit/u],
    ['unknown package', { ...base, packages: ['missing-package'] }, /Unknown selection entry/u],
    [
      'duplicate package',
      { ...base, packages: ['dsh-grimoire', 'dsh-grimoire'] },
      /Duplicate selection entry/u,
    ],
    ['unknown archive', { ...base, archives: ['unknown.tar.gz'] }, /Unknown selection entry/u],
    ['unknown image', { ...base, images: ['grimoire-missing'] }, /Unknown selection entry/u],
    [
      'missing previous baseline',
      { ...base, previous: null, packages: [] },
      /require a previous manifest/u,
    ],
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- rejections are independent assertions on the same fixture
    await assert.rejects(seal(work, nextSource, run, false, mutation), failure, label)
    assert.throws(() => readFileSync(join(work, 'manifest.json')), { code: 'ENOENT' })
  }
  const corruptPrevious = structuredClone(manifestA)
  corruptPrevious.images.pop()
  await assert.rejects(
    seal(work, nextSource, run, false, { ...base, previous: corruptPrevious }),
    /Incomplete manifest images/u,
  )
})

void test('incremental npmjs flags follow selection and support npm-only catchup and empty snapshots (C-T6)', async (t) => {
  const manifestA = fullManifest()
  const dirB = fixture(t, undefined, nextSource)
  const verify = { run: '156', attempt: '1' }

  const disabledDir = selectedDir(t, dirB, ['dsh-grimoire.npmjs.tgz'])
  const disabled = await seal(
    disabledDir,
    nextSource,
    verify,
    false,
    selectionOf(nextSource, manifestA, { npmjs: ['dsh-grimoire'] }, false),
  )
  assert.equal(npmEntry(disabled, 'dsh-grimoire').commit, nextSource.commit)
  assert.equal(npmEntry(disabled, 'dsh-grimoire').published, false)
  assert.deepEqual(disabled.packages, manifestA.packages)
  assert.deepEqual(disabled.archives, manifestA.archives)
  assert.deepEqual(disabled.images, manifestA.images)
  assertFullChecksumCoverage(disabledDir, disabled)

  const catchupDir = selectedDir(t, dirB, ['omp-legendlore.npmjs.tgz'])
  const catchup = await seal(
    catchupDir,
    nextSource,
    verify,
    false,
    selectionOf(nextSource, disabled, { npmjs: ['omp-legendlore'] }),
  )
  assert.deepEqual(catchup.packages, manifestA.packages)
  assert.equal(npmEntry(catchup, 'omp-legendlore').commit, nextSource.commit)
  assert.equal(npmEntry(catchup, 'omp-legendlore').published, true)
  assert.deepEqual(npmEntry(catchup, 'dsh-grimoire'), npmEntry(disabled, 'dsh-grimoire'))
  assertFullChecksumCoverage(catchupDir, catchup)

  const inheritedDir = selectedDir(t, dirB, ['dsh-scribe.npmjs.tgz'])
  const inherited = await seal(
    inheritedDir,
    nextSource,
    verify,
    false,
    selectionOf(nextSource, catchup, { npmjs: ['dsh-scribe'] }),
  )
  assert.equal(npmEntry(inherited, 'omp-legendlore').published, true)
  assert.equal(npmEntry(inherited, 'dsh-grimoire').published, false)

  const emptyDir = selectedDir(t, dirB, [])
  const empty = await seal(emptyDir, nextSource, verify, false, selectionOf(nextSource, inherited))
  assert.equal(empty.commit, nextSource.commit)
  assert.equal(empty.version, nextSource.version)
  assert.deepEqual(empty.archives, manifestA.archives)
  assert.deepEqual(empty.packages, manifestA.packages)
  assert.deepEqual(empty.npmjs, inherited.npmjs)
  assert.deepEqual(empty.images, manifestA.images)
  assertFullChecksumCoverage(emptyDir, empty)
  await seal(emptyDir, nextSource, verify, true, selectionOf(nextSource, inherited))
})

void test('incremental creation from a legacy manifest preserves legacy identity and unknown npm delivery', async (t) => {
  const dirA = fixture(t)
  const full = await seal(dirA, source, run, false)
  const legacy = legacyFullManifest(full)
  const dirB = fixture(t, undefined, nextSource)
  const work = selectedDir(t, dirB, ['dsh-grimoire.tgz', 'dsh-grimoire.npmjs.tgz'])
  const selection = selectionOf(nextSource, legacy, {
    packages: ['dsh-grimoire'],
    npmjs: ['dsh-grimoire'],
  })
  const manifest = await seal(work, nextSource, { run: '156', attempt: '1' }, false, selection)
  for (const entry of [...manifest.archives, ...manifest.images]) {
    assert.equal(entry.commit, source.commit)
    assert.equal(entry.version, source.version)
  }
  for (const entry of manifest.packages) {
    if (entry.file === 'dsh-grimoire.tgz') assert.equal(entry.commit, nextSource.commit)
    else assert.equal(entry.commit, source.commit)
  }
  for (const entry of manifest.npmjs) {
    if (entry.file === 'dsh-grimoire.npmjs.tgz') {
      assert.equal(entry.commit, nextSource.commit)
      assert.equal(entry.published, true)
    } else {
      assert.equal(entry.commit, source.commit)
      assert.equal(entry.published, false)
    }
  }
  assert.deepEqual(manifest.archives, full.archives)
  assert.deepEqual(manifest.images, full.images)
  assert.doesNotThrow(() => validateBaseline(manifest))
  assertFullChecksumCoverage(work, manifest)
  await seal(work, nextSource, { run: '156', attempt: '1' }, true, selection)
})
