import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { identity } from '../candidate.mjs'

import { inspectRelease, promoteRelease, restoreDownloads } from './release.mjs'

const repository = '/repos/lz37/grimoire'
const releases = `${repository}/releases`
const nightlyRef = 'refs/tags/nightly'
const workflowActor = Object.freeze({ login: 'github-actions[bot]', id: 41898282 })
const files = [
  'grimoire-linux-x64.tar.gz',
  'weaved-linux-x64.tar.gz',
  'grimoire-windows-x64.zip',
  'weaved-windows-x64.zip',
  'dsh-grimoire.tgz',
  'dsh-scribe.tgz',
  'manifest.json',
  'SHA256SUMS',
]
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const stage = (commit, file) => `next-${commit}-${file}`
const backup = (commit, file) => `prior-${commit}-${file}`

function candidate(t, digit, { legacy = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'grimoire-nightly-release-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const source = identity(digit.repeat(40), 1793202770 + Number(digit))
  function artifact(file) {
    const data = `fixture ${source.commit} ${file}\n`
    writeFileSync(join(directory, file), data)
    return { file, bytes: Buffer.byteLength(data), sha256: sha256(data) }
  }
  const manifest = {
    ...source,
    workflow: { run: `100${digit}`, attempt: '1' },
    archives: files.slice(0, 4).map((file, i) => ({
      ...artifact(file),
      product: ['grimoire', 'weaved'][i % 2],
      platform: i < 2 ? 'linux-x64' : 'windows-x64',
    })),
    packages: files.slice(4, 6).map((file) => ({
      ...artifact(file),
      name: `@lz37/${file.slice(0, -4)}`,
      version: source.version,
      integrity: `sha512-${createHash('sha512')
        .update(readFileSync(join(directory, file)))
        .digest('base64')}`,
    })),
    images: ['grimoire', 'grimoire-docker', 'grimoire-kubernetes', 'grimoire-kernel'].map(
      (image) => ({
        ...artifact(`${image}.oci.tar`),
        name: `ghcr.io/lz37/${image}`,
        platform: 'linux/amd64',
        digest: `sha256:${sha256(`${digit} ${image} manifest`)}`,
      }),
    ),
    capabilities: {
      platforms: ['linux-x64', 'windows-x64'],
      codeMode: {
        'linux-x64': 'Requires operational bubblewrap.',
        'windows-x64': 'Requires a zero-capability AppContainer.',
        unavailable: 'Isolated execution is unavailable.',
      },
      scribe: 'Requires PostgreSQL.',
    },
  }
  if (!legacy) {
    manifest.npmjs = manifest.packages.map(({ file, name, version }) => {
      const npmFile = file.replace('.tgz', '.npmjs.tgz')
      return {
        ...artifact(npmFile),
        name: name.replace('@lz37/', '@grimoire-lab/'),
        version,
        integrity: `sha512-${createHash('sha512')
          .update(readFileSync(join(directory, npmFile)))
          .digest('base64')}`,
      }
    })
  }
  const body = `${JSON.stringify(manifest, null, 2)}\n`
  writeFileSync(join(directory, 'manifest.json'), body)
  writeFileSync(
    join(directory, 'SHA256SUMS'),
    [...manifest.archives, ...manifest.packages, { file: 'manifest.json', sha256: sha256(body) }]
      .map(({ file, sha256: digest }) => `${digest}  ${file}\n`)
      .join(''),
  )
  return { directory, manifest }
}

function github() {
  const state = {
    release: null,
    tag: null,
    type: 'commit',
    comparison: 'ahead',
    hideDraft: false,
    assets: new Map(),
    writes: [],
    before: undefined,
    after: undefined,
    main: null,
  }
  const unrelated = { id: 7, tag_name: 'v0.1.0', name: 'Stable' }
  const releasePath = `${releases}/11`
  let nextId = 100
  let permit = false
  function store(name, label, bytes, status = 'uploaded') {
    assert(!state.assets.has(name), `duplicate asset: ${name}`)
    const receipt = {
      id: nextId++,
      name,
      label,
      uploader: workflowActor,
      size: bytes.length,
      digest: status === 'starter' ? null : `sha256:${sha256(bytes)}`,
      state: status,
    }
    state.assets.set(name, { receipt, bytes })
    return receipt
  }
  const assetById = (id) => [...state.assets.values()].find(({ receipt }) => `${receipt.id}` === id)
  async function api(path, { method = 'GET', body, headers, missing } = {}) {
    const { hostname, pathname, searchParams } = new URL(path, 'https://api.github.com')
    const id = pathname.startsWith(`${releases}/assets/`) ? pathname.split('/').at(-1) : null
    if (method === 'GET') {
      if (pathname === repository) return { full_name: 'lz37/grimoire', node_id: 'R_123' }
      if (pathname === releases) {
        assert.equal(searchParams.get('per_page'), '100')
        const visible = state.release && (!state.release.draft || !state.hideDraft)
        return visible ? [{ ...state.release }, unrelated] : [unrelated]
      }
      if (pathname === `${releases}/${state.release?.id}/assets`) {
        return [...state.assets.values()].map(({ receipt }) => ({ ...receipt }))
      }
      if (pathname === `${repository}/git/ref/tags/nightly`) {
        assert.equal(missing, true)
        return state.tag ? { ref: nightlyRef, object: { type: state.type, sha: state.tag } } : null
      }
      if (pathname.startsWith(`${repository}/compare/`)) {
        const [base] = pathname.split('/').at(-1).split('...')
        return {
          status: state.comparison,
          base_commit: { sha: base },
          merge_base_commit: { sha: base },
        }
      }
      if (id) {
        assert.equal(headers.accept, 'application/octet-stream')
        const asset = assetById(id)
        assert(asset.receipt.name.endsWith('manifest.json'))
        return asset.bytes
      }
      throw new Error(`Unexpected GET ${pathname}`)
    }

    assert(permit, `unguarded ${method} ${pathname}`)
    permit = false
    const name = searchParams.get('name')
    const label = searchParams.get('label')
    const event = { method, pathname, name, label, body: name === null ? body : undefined }
    state.writes.push(event)
    state.before?.(event)
    let result
    if (pathname === releases && method === 'POST') {
      assert.equal(state.release, null)
      assert.equal(body.tag_name, 'nightly')
      assert.equal(body.draft, true)
      assert.equal(body.make_latest, 'false')
      const { name: title, tag_name, draft, target_commitish, prerelease } = body
      state.release = {
        id: 11,
        tag_name,
        author: workflowActor,
        name: title,
        draft,
        target_commitish,
        prerelease,
        body: body.body,
        immutable: false,
        published_at: null,
      }
      result = state.release
    } else if (pathname === releasePath && method === 'PATCH') {
      assert.equal(body.make_latest, 'false')
      if (state.release.draft && body.draft === false) {
        assert.equal(body.target_commitish, state.release.target_commitish)
        state.tag ??= body.target_commitish
        state.release.draft = false
        state.release.published_at = '2026-11-01T00:00:00Z'
      }
      state.release.body = body.body
      result = state.release
    } else if (pathname === `${releasePath}/assets` && method === 'POST') {
      assert.equal(hostname, 'uploads.github.com')
      assert.equal(headers['content-type'], 'application/octet-stream')
      const chunks = []
      for await (const chunk of body) chunks.push(chunk)
      const bytes = Buffer.concat(chunks)
      assert.equal(Number(headers['content-length']), bytes.length)
      result = store(name, label, bytes)
    } else if (pathname === '/graphql' && method === 'POST') {
      const { repositoryId, clientMutationId, refUpdates } = body.variables.input
      assert.equal(repositoryId, 'R_123')
      assert.equal(refUpdates.length, 1)
      const [{ name: refName, beforeOid, afterOid, force }] = refUpdates
      assert.equal(refName, nightlyRef)
      assert.equal(force, false)
      if (state.tag !== beforeOid)
        return { errors: [{ message: 'Expected old reference did not match' }] }
      state.tag = afterOid
      result = { data: { updateRefs: { clientMutationId } } }
    } else if (id) {
      const asset = assetById(id)
      assert(asset)
      const oldName = asset.receipt.name
      if (method === 'PATCH') {
        assert(!state.assets.has(body.name))
        asset.receipt.name = body.name
        asset.receipt.label = body.label
        state.assets.delete(oldName)
        state.assets.set(body.name, asset)
        result = asset.receipt
      } else {
        assert.equal(method, 'DELETE')
        state.assets.delete(oldName)
        result = null
      }
    } else throw new Error(`Unexpected ${method} ${pathname}`)
    state.after?.(event)
    return result
  }
  const guard =
    ({ manifest }) =>
    async () => {
      if (state.main && state.main !== manifest.commit) throw new Error('main moved')
      assert(!permit)
      permit = true
    }
  return {
    state,
    store,
    inspect: ({ manifest }) => inspectRelease({ manifest, api }),
    restore: (fixture) => restoreDownloads({ api, guard: guard(fixture) }),
    promote: (fixture, inspection, verifyPointers = async () => {}) =>
      promoteRelease({
        ...fixture,
        api,
        verifyPointers,
        previous: inspection.previous,
        id: inspection.id,
        guard: guard(fixture),
      }),
  }
}

function assertDownloads(state, fixture) {
  assert.deepEqual(new Set(state.assets.keys()), new Set(files))
  for (const file of files) {
    const bytes = readFileSync(join(fixture.directory, file))
    assert.deepEqual(state.assets.get(file).bytes, bytes, file)
  }
}

test('first publish remains a draft until all assets are verified and reconciles lost mutation receipts', async (t) => {
  const fixture = candidate(t, '1')
  const remote = github()
  const { state } = remote
  const initial = await remote.inspect(fixture)
  assert.deepEqual(initial, {
    id: null,
    tag: null,
    state: 'absent',
    assets: [],
    pending: null,
    previous: null,
  })
  let pointerChecks = 0
  state.before = ({ body }) => {
    assert.equal(state.tag, null)
    if (body?.draft === false) {
      assert(state.release.draft)
      assert.equal(pointerChecks, 1)
      assertDownloads(state, fixture)
    }
  }
  state.after = ({ method, body }) => {
    if (method === 'POST' || body?.draft === false) throw new Error('receipt lost after apply')
  }
  const result = await remote.promote(fixture, initial, async () => {
    pointerChecks += 1
    assert(state.release.draft)
    assertDownloads(state, fixture)
  })
  assert.equal(result.id, 11)
  assert.equal(result.tag, fixture.manifest.commit)
  assert.equal(result.state, 'published')
  assert.deepEqual(result.previous, fixture.manifest)
  assert.equal(state.release.draft, false)
  assert.equal(state.release.prerelease, true)
  assert(
    state.release.body.includes(
      `https://github.com/lz37/grimoire/blob/${result.tag}/scripts/portable/licenses/libvips/SOURCE.md`,
    ),
  )
  assert.equal(state.writes.filter(({ name }) => name !== null).length, files.length)
  const writes = state.writes.length
  assert.deepEqual(await remote.promote(fixture, initial), result)
  assert.deepEqual(await remote.inspect(fixture), result)
  assert.equal(state.writes.length, writes)
})

test('rolling promotion fully stages the candidate, resumes a partial swap, and cleans up only recorded backups', async (t) => {
  const first = candidate(t, '1', { legacy: true })
  const second = candidate(t, '2')
  const { commit: old } = first.manifest
  const { commit: next } = second.manifest
  const remote = github()
  const { state } = remote
  await remote.promote(first, await remote.inspect(first))
  const oldAssets = new Map(state.assets)
  const initial = await remote.inspect(second)
  assert.deepEqual(initial.previous, first.manifest)
  state.before = ({ body }) => {
    if (body?.name === backup(old, files[0])) {
      for (const file of files) {
        assert.deepEqual(
          state.assets.get(stage(next, file)).bytes,
          readFileSync(join(second.directory, file)),
        )
        assert.equal(state.assets.get(file), oldAssets.get(file))
      }
    }
    if (body?.name === files[0]) throw new Error('interrupted before promoting the staged asset')
  }
  await assert.rejects(remote.promote(second, initial), /interrupted/u)
  const partial = await remote.inspect(second)
  assert.equal(partial.state, 'rolling')
  assert.equal(partial.pending, next)
  assert.equal(partial.tag, old)
  assert.deepEqual(partial.previous, first.manifest)
  assert(!state.assets.has(files[0]))
  assert.equal(state.assets.get(backup(old, files[0])), oldAssets.get(files[0]))
  await assert.rejects(
    remote.inspect({ manifest: { ...second.manifest, commit: '3'.repeat(40) } }),
    /unfinished promotion/u,
  )

  state.before = undefined
  let pointerChecks = 0
  await assert.rejects(
    remote.promote(second, partial, async () => {
      if (++pointerChecks === 2) throw new Error('registry pointers drifted before tag switch')
    }),
    /registry pointers drifted/u,
  )
  assert.equal(state.tag, old)
  assert.match(state.release.body, /update is in progress/u)
  for (const file of files) assert.equal(state.assets.get(backup(old, file)), oldAssets.get(file))

  state.after = ({ pathname }) => {
    if (pathname === '/graphql') throw new Error('lost ref receipt')
  }
  state.before = ({ method }) => {
    if (method === 'DELETE') throw new Error('cleanup interrupted')
  }
  await assert.rejects(remote.promote(second, partial), /cleanup interrupted/u)
  const committed = await remote.inspect(second)
  assert.equal(committed.id, initial.id)
  assert.equal(committed.tag, next)
  assert.equal(committed.state, 'published')
  assert.deepEqual(committed.previous, second.manifest)
  assert(!state.release.body.includes('update is in progress'))
  state.before = undefined
  await remote.promote(second, initial)
  assertDownloads(state, second)
  assert.equal(state.writes.filter(({ name }) => name !== null).length, 2 * files.length)
  assert.equal(state.writes.filter(({ pathname }) => pathname === '/graphql').length, 1)
})

test('a conditional tag update cannot overwrite an intervening ref change or adopt a known rejection', async (t) => {
  const first = candidate(t, '1')
  const second = candidate(t, '2')
  for (const intervening of ['3'.repeat(40), second.manifest.commit]) {
    const remote = github()
    const { state } = remote
    await remote.promote(first, await remote.inspect(first))
    const inspection = await remote.inspect(second)
    state.before = ({ pathname }) => {
      if (pathname === '/graphql') state.tag = intervening
    }
    await assert.rejects(
      remote.promote(second, inspection),
      /rejected the conditional nightly ref/u,
    )
    assert.equal(state.tag, intervening)
    assert.match(state.release.body, /update is in progress/u)
    assert(!state.writes.some(({ method }) => method === 'DELETE'))
  }
})

test('a new main revision can restore an interrupted fixed URL without publishing the stale build', async (t) => {
  const first = candidate(t, '1')
  const stale = candidate(t, '2')
  const newer = candidate(t, '3')
  const { commit: old } = first.manifest
  const remote = github()
  const { state } = remote
  const missing = 'manifest.json'
  const backupName = backup(old, missing)
  await remote.promote(first, await remote.inspect(first))
  const original = state.assets.get(missing)
  state.main = stale.manifest.commit
  state.after = ({ body }) => {
    if (body?.name === backupName) state.main = newer.manifest.commit
  }
  await assert.rejects(remote.promote(stale, await remote.inspect(stale)), /main moved/u)
  assert(!state.assets.has(missing))
  const writes = state.writes.length
  state.tag = stale.manifest.commit
  await assert.rejects(remote.restore(newer), /nightly tag changed/u)
  state.tag = old
  const digest = original.receipt.digest
  original.receipt.digest = `sha256:${'0'.repeat(64)}`
  await assert.rejects(remote.restore(newer), /previous asset manifest\.json is not recoverable/u)
  original.receipt.digest = digest
  assert.equal(state.writes.length, writes)

  const notes = state.release.body
  const staged = state.assets.get(stage(stale.manifest.commit, missing))
  const occupied = state.assets.get(files[0])
  state.after = ({ body }) => {
    if (body?.name === missing) throw new Error('restore receipt lost')
  }
  assert.deepEqual(await remote.restore(newer), { id: 11, tag: old, restored: [missing] })
  assert.equal(state.assets.get(missing), original)
  assert(!state.assets.has(backupName))
  assert.equal(state.assets.get(stage(stale.manifest.commit, missing)), staged)
  assert.equal(state.assets.get(files[0]), occupied)
  assert.equal(state.release.body, notes)
  assert.equal(state.tag, old)
  assert.deepEqual(await remote.restore(newer), { id: 11, tag: old, restored: [] })
  await assert.rejects(remote.inspect(newer), /unfinished promotion/u)
  assert.equal(state.writes.length, writes + 1)
})

test('pointer drift cannot expose a first draft, and stale drafts are left private and untouched', async (t) => {
  const fixture = candidate(t, '1')
  const newer = candidate(t, '2')
  const remote = github()
  const { state } = remote
  const initial = await remote.inspect(fixture)
  await assert.rejects(
    remote.promote(fixture, initial, async () => {
      assertDownloads(state, fixture)
      throw new Error('registry pointers drifted')
    }),
    /registry pointers drifted/u,
  )
  assert.equal(state.tag, null)
  assert(state.release.draft)
  state.hideDraft = true
  const readOnly = await remote.inspect(fixture)
  assert.deepEqual(readOnly, initial)
  state.hideDraft = false
  assert.equal((await remote.inspect(fixture)).state, 'draft')
  state.main = newer.manifest.commit
  const writes = state.writes.length
  assert.deepEqual(await remote.restore(newer), { id: 11, tag: null, restored: [] })
  await assert.rejects(remote.inspect(newer), /unpublished draft .*left unchanged/u)
  await assert.rejects(remote.promote(fixture, readOnly), /main moved/u)
  assert.equal(state.writes.length, writes)
  assert(state.release.draft)
  assertDownloads(state, fixture)
  state.main = fixture.manifest.commit
  assert.equal((await remote.promote(fixture, readOnly)).state, 'published')
  assertDownloads(state, fixture)
})

test('a failed upload can remove an owned starter, but not a conflicting asset with the same name', async (t) => {
  const fixture = candidate(t, '1')
  const remote = github()
  const { state } = remote
  const initial = await remote.inspect(fixture)
  let starter
  state.before = ({ name, label }) => {
    if (name !== files[0]) return
    starter = remote.store(name, label, Buffer.alloc(0), 'starter')
    throw new Error('failed at the asset service')
  }
  await assert.rejects(remote.promote(fixture, initial), /could not reconcile upload/u)
  state.before = undefined
  const writes = state.writes.length
  starter.uploader = { ...workflowActor, id: 123 }
  await assert.rejects(remote.promote(fixture, initial), /asset uploader is not GitHub Actions/u)
  starter.uploader = workflowActor
  const ownedLabel = starter.label
  starter.label = 'not the recorded upload'
  await assert.rejects(remote.promote(fixture, initial), /conflicting digest or ownership/u)
  assert.equal(state.writes.length, writes)
  starter.label = ownedLabel
  await remote.promote(fixture, await remote.inspect(fixture))
  assertDownloads(state, fixture)
  const deleted = state.writes.filter(({ method }) => method === 'DELETE')
  assert.deepEqual(
    deleted.map(({ pathname }) => pathname),
    [`${releases}/assets/${starter.id}`],
  )
})

test('foreign refs, final and immutable releases, and non-descendant candidates are not migrated', async (t) => {
  const first = candidate(t, '1')
  const second = candidate(t, '2')
  const remote = github()
  const { state } = remote
  state.tag = first.manifest.commit
  await assert.rejects(remote.inspect(first), /orphan nightly tag/u)
  state.tag = null
  await remote.promote(first, await remote.inspect(first))
  const writes = state.writes.length
  const inspection = await remote.inspect(second)
  state.release.author = { login: 'different-writer', id: workflowActor.id }
  await assert.rejects(remote.promote(second, inspection), /release author is not GitHub Actions/u)
  state.release.author = workflowActor
  state.type = 'tag'
  await assert.rejects(remote.promote(second, inspection), /not a lightweight commit ref/u)
  state.type = 'commit'
  state.tag = second.manifest.commit
  await assert.rejects(remote.promote(second, inspection), /published release and tag disagree/u)
  state.tag = first.manifest.commit
  state.release.immutable = true
  await assert.rejects(remote.promote(second, inspection), /immutable/u)
  state.release.immutable = false
  state.release.prerelease = false
  await assert.rejects(remote.promote(second, inspection), /different or incoherent release/u)
  state.release.prerelease = true
  state.comparison = 'diverged'
  await assert.rejects(remote.promote(second, inspection), /not a descendant/u)
  state.comparison = 'ahead'
  state.release.id = 12
  await assert.rejects(remote.promote(second, inspection), /inspected rolling release ID changed/u)
  assert.equal(state.writes.length, writes)
})

test('published incompleteness, digest changes, and a same-version rebuild fail closed', async (t) => {
  const first = candidate(t, '1')
  const second = candidate(t, '2')
  const remote = github()
  const { state } = remote
  await remote.promote(first, await remote.inspect(first))
  const inspection = await remote.inspect(second)
  const writes = state.writes.length
  const released = state.assets.get(files[0])
  state.assets.delete(files[0])
  await assert.rejects(remote.promote(second, inspection), /published asset .*missing/u)
  state.assets.set(files[0], released)
  const asset = state.assets.get('manifest.json')
  const bytes = asset.bytes
  asset.bytes = Buffer.from('same filename, different manifest')
  await assert.rejects(remote.promote(second, inspection), /manifest download digest mismatch/u)
  asset.bytes = bytes
  const digest = released.receipt.digest
  released.receipt.digest = `sha256:${'0'.repeat(64)}`
  await assert.rejects(remote.inspect(second), /conflicting digest/u)
  released.receipt.digest = digest
  const rebuilt = structuredClone(first.manifest)
  rebuilt.archives[0].sha256 = 'a'.repeat(64)
  await assert.rejects(remote.inspect({ manifest: rebuilt }), /conflicting digest/u)
  assert.equal(state.writes.length, writes)
})
