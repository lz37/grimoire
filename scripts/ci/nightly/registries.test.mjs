import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { identity } from '../candidate.mjs'
import products from '../products.json' with { type: 'json' }

import { inspectRegistries, promoteRegistries, verifyRegistries } from './registries.mjs'
import { hash, owner, shaTag } from './registry-common.mjs'

function candidate(t, char) {
  const directory = mkdtempSync(join(tmpdir(), 'test-nightly-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const manifest = identity(char.repeat(40), 100)
  mkdirSync(join(directory, 'package'))
  manifest.packages = products.plugins.map((id) => {
    const name = `@${owner}/${id}`
    const file = `${id}.tgz`
    const version = manifest.version
    const pkg = { name, version, gitHead: manifest.commit, publishConfig: { tag: 'nightly' } }
    writeFileSync(join(directory, 'package/package.json'), JSON.stringify(pkg))
    execFileSync('tar', ['-czf', file, 'package'], { cwd: directory })
    const bytes = readFileSync(join(directory, file))
    return {
      name,
      file,
      version,
      sha256: hash(bytes),
      bytes: bytes.length,
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    }
  })
  manifest.images = Object.keys(products.images).map((id) => {
    const name = `ghcr.io/${owner}/${id}`
    const file = `${id}.oci.tar`
    const bytes = `${id}-${char}`
    writeFileSync(join(directory, file), bytes)
    return { name, file, digest: `sha256:${hash(bytes)}` }
  })
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest))
  return { manifest, directory }
}

function host(t) {
  const packages = new Map()
  const images = new Map()
  const blobs = new Map()
  const writes = []
  const authFiles = new Set()
  const state = {
    packages,
    images,
    blobs,
    writes,
    visibility: 'public',
    guards: 0,
    fail: 0,
    lose: false,
    repository: products.repository,
  }
  t.after(() => {
    for (const file of authFiles) assert.equal(existsSync(file), false)
  })
  const write = (name, tag, commit) => {
    assert.equal(state.guards, writes.length + 1)
    assert.notEqual(tag, 'latest')
    if (writes.length + 1 === state.fail) {
      state.guards -= 1
      throw new Error('write failed')
    }
    commit()
    writes.push([name, tag])
    if (state.lose) throw new Error('response lost')
  }
  const api = async (path) => {
    if (path.includes('/actions/artifacts?')) {
      if (!state.intent) return { artifacts: [] }
      return {
        artifacts: [
          {
            name: `nightly-intent-${shaTag(state.intent.manifest.commit)}`,
            id: 2,
            workflow_run: { id: 1, head_branch: 'main', head_sha: state.intent.manifest.commit },
            digest: `sha256:${hash(state.zip)}`,
          },
        ],
      }
    }
    if (path.endsWith('/actions/runs/1'))
      return {
        path: '.github/workflows/nightly.yml',
        event: 'workflow_run',
        head_repository: { full_name: products.repository },
        head_sha: state.intent.manifest.commit,
      }
    if (path.includes('/compare/')) return { status: 'ahead' }
    if (path.endsWith('/artifacts/2/zip')) return state.zip
    const [, type, name] = /\/packages\/(npm|container)\/([^/]+)$/u.exec(path)
    if (
      state.hide ||
      (!packages.has(`@${owner}/${name}`) && !images.has(`ghcr.io/${owner}/${name}`))
    )
      return null
    return {
      name,
      package_type: type,
      owner: { login: owner },
      visibility: state.visibility,
      repository: { full_name: state.repository },
    }
  }
  const request = async (input, options) => {
    const url = new URL(input)
    assert.equal(url.origin, 'https://npm.pkg.github.com')
    assert.equal(options.headers.authorization, 'Bearer fixture')
    const path = decodeURIComponent(url.pathname.slice(1))
    if (path.startsWith('download/')) return new Response(blobs.get(path))
    return packages.has(path)
      ? Response.json(packages.get(path))
      : new Response(null, { status: 404 })
  }
  const execute = async (cmd, args, { env }) => {
    assert.equal(env.GH_TOKEN, undefined)
    if (cmd === 'npm') {
      const config = env.npm_config_userconfig
      authFiles.add(config)
      assert.equal(statSync(config).mode & 0o777, 0o600)
      assert.ok(args.includes('--registry=https://npm.pkg.github.com/'))
      assert.ok(args.includes('--ignore-scripts'))
      assert.equal(args.includes(env.NODE_AUTH_TOKEN), false)
      if (args[0] === 'dist-tag') {
        const [, name, version] = /^(.+)@([^@]+)$/u.exec(args[2])
        write(name, args[3], () => {
          packages.get(name)['dist-tags'][args[3]] = version
        })
      } else {
        const metadata = JSON.parse(execFileSync('tar', ['-xOzf', args[1], 'package/package.json']))
        const { name, version } = metadata
        const tag = args[args.indexOf('--tag') + 1]
        const pack = packages.get(name) ?? { name, versions: {}, 'dist-tags': {} }
        const key = `download/${name}/${version}`
        write(name, tag, () => {
          assert.equal(pack.versions[version], undefined)
          blobs.set(key, readFileSync(args[1]))
          metadata.dist = { tarball: `https://npm.pkg.github.com/${key}` }
          pack.versions[version] = metadata
          pack['dist-tags'][tag] = version
          packages.set(name, pack)
        })
      }
      return
    }
    const file = env.REGISTRY_AUTH_FILE
    authFiles.add(file)
    assert.equal(statSync(file).mode & 0o777, 0o600)
    const [name, tag] = args.at(-1).slice('docker://'.length).split(':')
    const tags = images.get(name)
    if (args[0] === 'list-tags') {
      if (!tags) throw Object.assign(new Error('missing'), { stderr: 'NAME_UNKNOWN' })
      return { stdout: JSON.stringify({ Tags: Object.keys(tags) }) }
    }
    if (args[0] === 'inspect') return { stdout: tags[tag] }
    assert.ok(args.includes('--preserve-digests'))
    const source = args.at(-2)
    const bytes = source.startsWith('oci-archive:')
      ? readFileSync(source.split(':')[1])
      : Object.values(tags).find((raw) => source === `docker://${name}@sha256:${hash(raw)}`)
    assert.ok(bytes, 'promotion requires a digest, not a mutable SHA tag')
    write(name, tag, () => images.set(name, { ...tags, [tag]: bytes }))
    return { stdout: '' }
  }
  state.context = ({ manifest, directory }, previous = null) => ({
    manifest,
    directory,
    previous,
    api,
    request,
    execute,
    token: 'fixture',
    guard: async () => {
      state.guards += 1
    },
  })
  return state
}

test('first publish, lost receipts, idempotence and a descendant with identical commit time', async (t) => {
  const remote = host(t)
  const a = candidate(t, 'a')
  const b = candidate(t, 'b')
  const ctx = remote.context(a)
  assert.ok((await inspectRegistries(ctx)).every((entry) => !entry.exists))
  remote.lose = true
  await promoteRegistries(ctx)
  const tag = shaTag(a.manifest.commit)
  assert.deepEqual(
    remote.writes.map(([, label]) => label),
    [...Array(6).fill(tag), ...Array(6).fill('nightly')],
  )
  await promoteRegistries(remote.context(a, a.manifest))
  assert.equal(remote.writes.length, 12)
  const roll = remote.context(b, a.manifest)
  await promoteRegistries(roll)
  await verifyRegistries(roll)
  for (const { name, digest } of a.manifest.images)
    assert.equal(`sha256:${hash(remote.images.get(name)[tag])}`, digest)
  assert.equal(remote.writes.length, 24)
})

for (const step of [2, 5, 8, 11]) {
  test(`resume only missing registry mutations after interruption at ${step}`, async (t) => {
    const remote = host(t)
    const ctx = remote.context(candidate(t, 'a'))
    remote.fail = step
    await assert.rejects(promoteRegistries(ctx), /write failed/u)
    remote.fail = 0
    await promoteRegistries(ctx)
    assert.equal(new Set(remote.writes.map(JSON.stringify.bind(JSON))).size, 12)
    assert.equal(remote.writes.length, 12)
  })
}

for (const hide of [false, true]) {
  test(`private staging blocks every pointer until verified public (metadata hidden: ${hide})`, async (t) => {
    const remote = host(t)
    const ctx = remote.context(candidate(t, 'a'))
    remote.hide = hide
    remote.visibility = 'private'
    await assert.rejects(promoteRegistries(ctx), /Public visibility/u)
    assert.equal(remote.writes.length, 6)
    await assert.rejects(verifyRegistries(ctx), /Public visibility/u)
    remote.hide = false
    remote.visibility = 'public'
    await promoteRegistries(ctx)
    assert.equal(remote.writes.length, 12)
  })
}

test('an interrupted first release can be superseded only with matching archived provenance', async (t) => {
  const remote = host(t)
  const old = candidate(t, 'a')
  remote.visibility = 'private'
  await assert.rejects(promoteRegistries(remote.context(old)), /Public visibility/u)
  remote.visibility = 'public'
  const ctx = remote.context(candidate(t, 'b'))
  await assert.rejects(promoteRegistries(ctx), /No trusted staging receipt/u)
  assert.equal(remote.writes.length, 6)
  remote.intent = old
  remote.zip = execFileSync('zip', ['-q', '-', 'manifest.json'], { cwd: old.directory })
  await promoteRegistries(ctx)
  assert.equal(remote.writes.length, 18)
})

test('permission and stale-main errors, mismatched bytes and foreign ownership fail closed', async (t) => {
  const remote = host(t)
  const a = candidate(t, 'a')
  const ctx = remote.context(a)
  await assert.rejects(
    promoteRegistries({
      ...ctx,
      api: async () => {
        throw new Error('denied')
      },
    }),
    /denied/u,
  )
  await assert.rejects(
    promoteRegistries({
      ...ctx,
      guard: async () => {
        throw new Error('stale')
      },
    }),
    /stale/u,
  )
  assert.equal(remote.writes.length, 0)
  await promoteRegistries(ctx)
  remote.repository = 'other/repo'
  await assert.rejects(promoteRegistries(ctx), /Foreign package/u)
  remote.repository = products.repository
  const [key] = remote.blobs.keys()
  remote.blobs.set(key, Buffer.from('other'))
  await assert.rejects(promoteRegistries(ctx), /Registry bytes differ/u)
  assert.equal(remote.writes.length, 12)
})

test('cannot repair an unlinked npm tag or roll over a missing precise image', async (t) => {
  const remote = host(t)
  const a = candidate(t, 'a')
  const ctx = remote.context(a)
  await promoteRegistries(ctx)
  const tag = shaTag(a.manifest.commit)
  const pack = remote.packages.get(a.manifest.packages[0].name)
  delete pack['dist-tags'][tag]
  remote.hide = true
  await assert.rejects(promoteRegistries(ctx), /Unconfirmed existing/u)
  remote.hide = false
  pack['dist-tags'][tag] = a.manifest.version
  delete remote.images.get(a.manifest.images[0].name)[tag]
  await assert.rejects(
    promoteRegistries(remote.context(candidate(t, 'b'), a.manifest)),
    /previous exact/u,
  )
  assert.equal(remote.writes.length, 12)
})
