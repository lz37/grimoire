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

import { pluginTarget } from '../../portable/plugin-package.mjs'
import { identity } from '../candidate.mjs'
import products from '../products.json' with { type: 'json' }

import { inspectRegistries, promoteRegistries, verifyRegistries } from './registries.mjs'
import { hash, owner, shaTag } from './registry-common.mjs'

function candidate(t, char, registry = 'github') {
  const directory = mkdtempSync(join(tmpdir(), 'test-nightly-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const manifest = identity(char.repeat(40), 100)
  mkdirSync(join(directory, 'package'))
  manifest[registry === 'npmjs' ? 'npmjs' : 'packages'] = products.plugins.map((id) => {
    const { name, file, registry: origin } = pluginTarget(id, registry)
    const version = manifest.version
    const pkg = {
      name,
      version,
      gitHead: manifest.commit,
      repository: { url: `git+https://github.com/${products.repository}.git` },
      publishConfig: { registry: origin, tag: 'nightly' },
    }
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

function host(t, registry = 'github') {
  const npmjs = registry === 'npmjs'
  const origin = npmjs ? 'https://registry.npmjs.org' : 'https://npm.pkg.github.com'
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
    assert.equal(url.origin, origin)
    assert.equal(options.headers.authorization, npmjs ? undefined : 'Bearer fixture')
    const path = decodeURIComponent(url.pathname.slice(1))
    if (path.startsWith('download/'))
      return blobs.has(path) ? new Response(blobs.get(path)) : new Response(null, { status: 404 })
    return packages.has(path)
      ? Response.json(packages.get(path))
      : new Response(null, { status: 404 })
  }
  function publish(file, tag, manual = false) {
    const metadata = JSON.parse(execFileSync('tar', ['-xOzf', file, 'package/package.json']))
    const { name, version } = metadata
    const pack = packages.get(name) ?? { name, versions: {}, 'dist-tags': {} }
    const key = `download/${name}/${version}`
    const store = () => {
      assert.equal(pack.versions[version], undefined)
      const bytes = readFileSync(file)
      blobs.set(key, bytes)
      metadata.dist = { tarball: `${origin}/${key}` }
      if (npmjs)
        metadata.dist.integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
      pack.versions[version] = metadata
      pack['dist-tags'][tag] = version
      packages.set(name, pack)
    }
    if (manual) store()
    else write(name, tag, store)
  }
  state.seed = ({ directory, manifest }) => {
    for (const entry of manifest.npmjs) publish(join(directory, entry.file), 'nightly', true)
  }
  const execute = async (cmd, args, { env }) => {
    assert.equal(env.GH_TOKEN, undefined)
    if (cmd === 'npm') {
      const config = env.npm_config_userconfig
      if (npmjs) {
        assert.equal(env.NODE_AUTH_TOKEN, undefined)
        assert.equal(env.NPM_TOKEN, undefined)
        assert.equal(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, 'oidc-request')
        assert.equal(args.includes('--no-provenance'), false)
        if (args[0] === 'publish') assert.equal(env.GITHUB_REPOSITORY, products.repository)
      } else {
        authFiles.add(config)
        assert.equal(statSync(config).mode & 0o777, 0o600)
        assert.equal(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, undefined)
      }
      assert.ok(args.includes(`--registry=${origin}/`))
      assert.ok(args.includes('--ignore-scripts'))
      assert.equal(args.includes(env.NODE_AUTH_TOKEN), false)
      if (args[0] === 'dist-tag') {
        const [, name, version] = /^(.+)@([^@]+)$/u.exec(args[2])
        write(name, args[3], () => {
          packages.get(name)['dist-tags'][args[3]] = version
        })
      } else {
        publish(args[1], args[args.indexOf('--tag') + 1])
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
    registry,
    oidc: {
      GITHUB_ACTIONS: 'true',
      RUNNER_ENVIRONMENT: 'github-hosted',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://actions.invalid/token',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-request',
      GITHUB_REPOSITORY: products.repository,
      GITHUB_WORKFLOW_REF: `${products.repository}/.github/workflows/nightly.yml@refs/heads/main`,
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_EVENT_NAME: 'workflow_run',
      GITHUB_REPOSITORY_ID: '1',
      GITHUB_REPOSITORY_OWNER_ID: '2',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_SHA: manifest.commit,
      GITHUB_RUN_ID: '3',
      GITHUB_RUN_ATTEMPT: '1',
      NPM_TOKEN: 'not-for-publishing',
    },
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

test('npmjs resumes after a lost receipt and a partial nightly update without republishing', async (t) => {
  const remote = host(t, 'npmjs')
  const first = candidate(t, 'a', 'npmjs')
  remote.seed(first)
  // The manually published seed has no sha tag or npmjs receipt in the previous Release.
  const previous = identity(first.manifest.commit, first.manifest.epoch)
  const next = candidate(t, 'b', 'npmjs')
  const ctx = {
    ...remote.context(next, previous),
    wait: async () => assert.fail('An unacknowledged write must not trigger visibility polling'),
  }
  for (const pack of remote.packages.values()) {
    pack.versions['0.0.1'] = { version: '0.0.1' }
    pack['dist-tags'].latest = '0.0.1'
  }
  await inspectRegistries({ ...ctx, oidc: undefined })
  assert.equal(remote.writes.length, 0)
  remote.lose = true
  remote.fail = 4
  await assert.rejects(promoteRegistries(ctx), /write failed/u)
  await assert.rejects(verifyRegistries(ctx), /Wrong nightly pointer/u)
  remote.fail = 0
  await promoteRegistries(ctx)
  const repeated = remote.context(next, next.manifest)
  await promoteRegistries(repeated)
  await verifyRegistries(repeated)
  const tag = shaTag(next.manifest.commit)
  const [grimoire, scribe] = next.manifest.npmjs
  assert.deepEqual(remote.writes, [
    [grimoire.name, tag],
    [scribe.name, tag],
    [grimoire.name, 'nightly'],
    [scribe.name, 'nightly'],
  ])
  for (const pack of remote.packages.values()) {
    assert.equal(pack['dist-tags'].latest, '0.0.1')
    assert.equal(pack['dist-tags'].nightly, next.manifest.version)
  }
})

test('npmjs waits for acknowledged writes and new tarball bytes without repeating writes', async (t) => {
  const remote = host(t, 'npmjs')
  const first = candidate(t, 'a', 'npmjs')
  const next = candidate(t, 'b', 'npmjs')
  remote.seed(first)
  const ctx = remote.context(next, first.manifest)
  const [grimoire, { name, version }] = next.manifest.npmjs
  const tag = shaTag(next.manifest.commit)
  const key = `download/${name}/${version}`
  const expectedWrites = [
    [grimoire.name, tag],
    [name, tag],
    [grimoire.name, 'nightly'],
    [name, 'nightly'],
  ]
  let attempts = 0
  let publishLagMs = 7 * 60_000
  let revealMetadata
  let bytes
  const receipt = await promoteRegistries({
    ...ctx,
    execute: async (...args) => {
      attempts += 1
      const index = remote.writes.length
      await ctx.execute(...args)
      const [written, ref] = remote.writes[index]
      if (written !== name) return
      const { versions, 'dist-tags': tags } = remote.packages.get(name)
      if (ref === tag) {
        const published = versions[version]
        delete versions[version]
        delete tags[tag]
        bytes = remote.blobs.get(key)
        remote.blobs.delete(key)
        revealMetadata = () => {
          versions[version] = published
          tags[tag] = version
        }
      } else {
        tags.nightly = first.manifest.version
        revealMetadata = () => {
          tags.nightly = version
        }
      }
    },
    wait: async (ms) => {
      publishLagMs -= ms
      if (publishLagMs > 0) return
      if (revealMetadata) {
        revealMetadata()
        revealMetadata = undefined
      } else if (bytes) {
        assert.deepEqual(remote.writes, expectedWrites.slice(0, 2))
        remote.blobs.set(key, bytes)
        bytes = undefined
      }
    },
  })
  assert.ok(remote.blobs.has(key), 'New tarball became readable before promotion')
  assert.equal(receipt.find((entry) => entry.name === name).tags.nightly, version)
  assert.deepEqual(remote.writes, expectedWrites)
  assert.equal(attempts, expectedWrites.length)
})

for (const changed of [false, true]) {
  test(
    changed
      ? 'npmjs stops immediately when a stale read includes an unrelated tag change'
      : 'npmjs times out when an acknowledged publish never becomes visible',
    async (t) => {
      const remote = host(t, 'npmjs')
      const first = candidate(t, 'a', 'npmjs')
      const next = candidate(t, 'b', 'npmjs')
      remote.seed(first)
      const ctx = remote.context(next, first.manifest)
      const [{ name }] = next.manifest.npmjs
      const tag = shaTag(next.manifest.commit)
      const predecessor = structuredClone(remote.packages.get(name))
      if (changed) predecessor['dist-tags'].latest = first.manifest.version
      let attempts = 0
      let waits = 0
      await assert.rejects(
        promoteRegistries({
          ...ctx,
          execute: async (...args) => {
            attempts += 1
            await ctx.execute(...args)
            remote.packages.set(name, predecessor)
          },
          wait: async () => {
            waits += 1
            assert.ok(waits < 100, 'Visibility polling did not stop')
          },
        }),
        (error) => {
          assert.ok(error.message.includes(name))
          if (!changed) assert.match(error.message, /Timed out/u)
          return true
        },
      )
      if (changed) assert.equal(waits, 0)
      else assert.ok(waits > 0)
      assert.deepEqual(remote.writes, [[name, tag]])
      assert.equal(attempts, 1)
    },
  )
}

test('npmjs does not wait or continue writing after a new tarball returns 503', async (t) => {
  const remote = host(t, 'npmjs')
  const first = candidate(t, 'a', 'npmjs')
  const next = candidate(t, 'b', 'npmjs')
  remote.seed(first)
  const ctx = remote.context(next, first.manifest)
  const [{ name, version }] = next.manifest.npmjs
  let attempts = 0
  let waited = false
  await assert.rejects(
    promoteRegistries({
      ...ctx,
      execute: async (...args) => {
        attempts += 1
        await ctx.execute(...args)
      },
      request: async (input, options) =>
        new URL(input).pathname === `/download/${name}/${version}`
          ? new Response(null, { status: 503 })
          : ctx.request(input, options),
      wait: async () => {
        waited = true
      },
    }),
    /tarball HTTP 503/u,
  )
  assert.equal(waited, false)
  assert.deepEqual(remote.writes, [[name, shaTag(next.manifest.commit)]])
  assert.equal(attempts, 1)
})

test('npmjs refuses a missing, foreign or changed predecessor before writing either plugin', async (t) => {
  const remote = host(t, 'npmjs')
  const first = candidate(t, 'a', 'npmjs')
  const next = candidate(t, 'b', 'npmjs')
  const ctx = remote.context(next, first.manifest)
  await assert.rejects(promoteRegistries(ctx), /Bootstrap/u)
  remote.seed(first)
  const pack = remote.packages.get(first.manifest.npmjs[1].name)
  const previous = pack.versions[first.manifest.version]
  const url = previous.repository.url
  previous.repository.url = 'git+https://github.com/other/repo.git'
  await assert.rejects(promoteRegistries(ctx), /Foreign package/u)
  previous.repository.url = url
  previous.dist.integrity = 'changed'
  await assert.rejects(promoteRegistries(ctx), /Previous package changed/u)
  pack.versions['0.0.1'] = { version: '0.0.1' }
  pack['dist-tags'].nightly = '0.0.1'
  await assert.rejects(promoteRegistries(ctx), /Changed nightly pointer/u)
  assert.equal(remote.writes.length, 0)
})

test('npmjs checks existing bytes and OIDC before adding missing exact tags', async (t) => {
  const remote = host(t, 'npmjs')
  const first = candidate(t, 'a', 'npmjs')
  remote.seed(first)
  const ctx = remote.context(first, first.manifest)
  await assert.rejects(promoteRegistries({ ...ctx, oidc: {} }), /GitHub-hosted/u)
  remote.guards = 0
  const [name, pack] = [...remote.packages.entries()][1]
  const version = pack.versions[first.manifest.version]
  const key = `download/${name}/${first.manifest.version}`
  const contents = remote.blobs.get(key)
  remote.blobs.set(key, Buffer.from('wrong'))
  await assert.rejects(promoteRegistries(ctx), /Registry bytes differ/u)
  remote.blobs.set(key, contents)
  const integrity = version.dist.integrity
  version.dist.integrity = 'changed'
  await assert.rejects(promoteRegistries(ctx), /Conflicting/u)
  version.dist.integrity = integrity
  assert.equal(remote.writes.length, 0)
  await promoteRegistries(ctx)
  assert.deepEqual(
    remote.writes,
    first.manifest.npmjs.map((entry) => [entry.name, shaTag(first.manifest.commit)]),
  )
})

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
