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
import { seal } from './manifest.mjs'
import products from './products.json' with { type: 'json' }

const source = identity('0123456789abcdef'.repeat(2) + '12345678', 1793202123)
const run = { run: '155', attempt: '2' }

function packageManifest(id, target) {
  return {
    name: target.name,
    version: source.version,
    gitHead: source.commit,
    repository: {
      type: 'git',
      url: `git+https://github.com/${source.repository}.git`,
      directory: `packages/${id}`,
    },
    publishConfig: { registry: target.registry, tag: 'nightly' },
  }
}

function packPlugin(dir, id, registry, mutate = (pkg) => pkg) {
  const root = join(dir, '..')
  const target = pluginTarget(id, registry)
  const pkg = mutate(packageManifest(id, target), target)
  writeFileSync(join(root, 'package/package.json'), JSON.stringify(pkg))
  execFileSync('tar', ['-czf', join(dir, target.file), 'package'], { cwd: root })
}

function fixture(t, corruption) {
  const root = mkdtempSync(join(tmpdir(), 'grimoire-verify-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'artifacts')
  mkdirSync(dir)
  const tool = (program, ...args) => execFileSync(program, args, { cwd: root })
  writeJson(join(root, 'build.json'), source)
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
    for (const registry of ['github', 'npmjs']) packPlugin(dir, id, registry)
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
  for (const pkg of [...result.packages, ...result.npmjs]) {
    assert.deepEqual(Object.keys(pkg).toSorted(), [
      'bytes',
      'file',
      'integrity',
      'name',
      'sha256',
      'version',
    ])
    const bytes = readFileSync(join(dir, pkg.file))
    const integrity = createHash('sha512').update(bytes).digest('base64')
    assert.equal(pkg.integrity, `sha512-${integrity}`)
    assert.equal(pkg.sha256, createHash('sha256').update(bytes).digest('hex'))
    assert.equal(pkg.bytes, bytes.length)
    assert.equal(pkg.version, '0.0.0-nightly.1793202123.g0123456789ab')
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
