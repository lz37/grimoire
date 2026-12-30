import { createReadStream } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { repo } from './github.mjs'
import {
  assetLabel,
  backupName,
  files,
  isCommit,
  isDigest,
  isId,
  isStarter,
  manifestName,
  matchesAsset,
  notes,
  readJournal,
  readManifest,
  releaseTitle,
  requireRelease,
  specs,
  stagedName,
  tagName,
} from './release-state.mjs'

const releasesPath = `${repo}/releases`
const ref = `refs/tags/${tagName}`
const maxManifestBytes = 64 * 1024
const noLatest = { prerelease: true, make_latest: 'false' }
const assetPath = (id) => `${releasesPath}/assets/${id}`
const actionsOwned = (user) => user?.login === 'github-actions[bot]' && user.id === 41898282
const updateRefs = `mutation AdvanceNightly($input: UpdateRefsInput!) {
  updateRefs(input: $input) { clientMutationId }
}`

async function rollingRelease(api) {
  // The tag endpoint omits drafts. A write job must also look for an interrupted first publish.
  let release = null
  for (let page = 1; ; page += 1) {
    const rows = await api(`${releasesPath}?per_page=100&page=${page}`)
    requireRelease(Array.isArray(rows), 'invalid releases listing')
    for (const row of rows) {
      requireRelease(typeof row?.tag_name === 'string', 'invalid release tag in listing')
      if (row.tag_name !== tagName) continue
      requireRelease(release === null, 'more than one release uses the nightly tag')
      release = row
    }
    if (rows.length < 100) break
  }
  if (!release) return null
  requireRelease(actionsOwned(release.author), 'the nightly release author is not GitHub Actions')
  requireRelease(release.immutable !== true, 'the nightly release is immutable')
  requireRelease(
    isId(release.id) &&
      release.name === releaseTitle &&
      release.prerelease === true &&
      ((release.draft === true && release.published_at === null) ||
        (release.draft === false && typeof release.published_at === 'string')),
    'the nightly tag belongs to a different or incoherent release',
  )
  return {
    id: release.id,
    draft: release.draft,
    target: release.draft ? release.target_commitish : null,
    body: release.body,
  }
}

async function rollingTag(api) {
  const row = await api(`${repo}/git/ref/tags/${tagName}`, { missing: true })
  if (!row) return null
  requireRelease(
    row.ref === ref && row.object?.type === 'commit' && isCommit(row.object.sha),
    'the nightly tag is not a lightweight commit ref',
  )
  return row.object.sha
}

async function observe(api) {
  const [release, tag] = await Promise.all([rollingRelease(api), rollingTag(api)])
  if (!release) return { release, tag, assets: [] }
  const rows = await api(`${releasesPath}/${release.id}/assets?per_page=100`)
  // There can only be one fixed and one staged or backup copy of each file.
  requireRelease(Array.isArray(rows) && rows.length <= files.length * 2, 'unexpected asset set')
  const assets = rows.map((row) => {
    requireRelease(actionsOwned(row?.uploader), 'a nightly asset uploader is not GitHub Actions')
    requireRelease(
      row &&
        isId(row.id) &&
        typeof row.name === 'string' &&
        (typeof row.label === 'string' || row.label === null) &&
        Number.isSafeInteger(row.size) &&
        row.size >= 0 &&
        ((row.state === 'uploaded' && isDigest(row.digest)) ||
          (row.state === 'starter' && row.digest === null)),
      'invalid GitHub asset receipt',
    )
    const { id, name, label, size, state, digest } = row
    return { id, name, label, size, state, digest }
  })
  requireRelease(
    new Set(assets.map(({ id }) => id)).size === assets.length &&
      new Set(assets.map(({ name }) => name)).size === assets.length,
    'duplicate nightly asset names or IDs',
  )
  assets.sort((a, b) => a.id - b.id)
  return { release, tag, assets }
}

async function requireAncestor(api, previous, commit) {
  const comparison = await api(`${repo}/compare/${previous}...${commit}?per_page=1`)
  requireRelease(
    comparison?.status === 'ahead' &&
      comparison.base_commit?.sha === previous &&
      comparison.merge_base_commit?.sha === previous,
    'the candidate is not a descendant of the last published nightly',
  )
}

async function verifyManifest(api, layout, commit, digest, candidate, expected) {
  const asset = layout.get(manifestName)
  requireRelease(asset?.digest === digest, 'the manifest asset does not match the release record')
  requireRelease(
    asset.size > 0 && asset.size <= maxManifestBytes,
    'unexpected released manifest size',
  )
  let previous = candidate
  let evidence = expected
  if (commit !== candidate?.commit) {
    const bytes = await api(assetPath(asset.id), {
      headers: { accept: 'application/octet-stream' },
    })
    previous = readManifest(bytes, asset, commit)
    evidence = specs(previous)
  }
  for (const file of files) {
    requireRelease(
      matchesAsset(layout.get(file), evidence.get(file), commit),
      `published asset ${file} has a missing or conflicting digest, size or ownership`,
    )
  }
  return previous
}

function requireKnownAssets(byName, permitted) {
  for (const name of byName.keys()) {
    requireRelease(permitted.has(name), 'unexpected or foreign nightly asset')
  }
}

function rotationLayout(byName, { commit, prior }) {
  const permitted = new Set(files)
  const previous = new Map()
  const candidate = new Map()
  let gap
  let anyBackup = false
  let allFixed = true
  for (const proof of prior.assets) {
    const file = proof.name
    const staged = stagedName(commit, file)
    const backup = backupName(prior.commit, file)
    permitted.add(staged).add(backup)
    const fixed = byName.get(file)
    const next = byName.get(staged)
    const old = byName.get(backup)
    const moved = Boolean(old && fixed)
    requireRelease(
      matchesAsset(old ?? fixed, proof, prior.commit),
      `previous asset ${file} is not recoverable`,
    )
    requireRelease(!old || allFixed, `asset ${file} was backed up out of order`)
    requireRelease(!moved || !next, `candidate asset ${file} exists in two slots`)
    previous.set(file, old ?? fixed)
    candidate.set(file, moved ? fixed : next)
    if (old) {
      anyBackup = true
      if (!fixed) gap = { file, asset: old }
    }
    if (!moved) allFixed = false
  }
  requireKnownAssets(byName, permitted)
  return { previous, candidate, anyBackup, allFixed, gap }
}

function verifyPredecessor(api, layout, prior) {
  const { digest } = prior.assets.find(({ name }) => name === manifestName)
  return verifyManifest(api, layout, prior.commit, digest)
}

function candidateReady(asset, spec, commit, file) {
  if (!asset) return false
  if (matchesAsset(asset, spec, commit)) return true
  requireRelease(
    isStarter(asset, commit, file),
    `candidate asset ${file} has a conflicting digest or ownership`,
  )
  return false
}

async function assess(api, remote, manifest, expected) {
  const { release, assets, tag } = remote
  if (!release) {
    requireRelease(tag === null, 'orphan nightly tag; no owned release is visible')
    return { state: 'absent', record: null, previous: null }
  }
  const record = readJournal(release.body)
  const { commit, phase, prior } = record
  const byName = new Map(assets.map((asset) => [asset.name, asset]))
  if (phase === 'published') {
    requireRelease(!release.draft && tag === commit, 'the published release and tag disagree')
    const permitted = new Set(files)
    if (prior) {
      for (const proof of prior.assets) {
        const backupFile = backupName(prior.commit, proof.name)
        permitted.add(backupFile)
        const backup = byName.get(backupFile)
        requireRelease(
          byName.get(proof.name)?.id !== proof.id,
          `prior asset ${proof.name} occupies a published slot`,
        )
        requireRelease(
          !backup || matchesAsset(backup, proof, prior.commit),
          `backup asset ${proof.name} has a conflicting receipt`,
        )
      }
    }
    requireKnownAssets(byName, permitted)
    const previous = await verifyManifest(api, byName, commit, record.digest, manifest, expected)
    if (commit !== manifest.commit) await requireAncestor(api, commit, manifest.commit)
    return { state: 'published', record, previous }
  }

  if (!prior) {
    requireRelease(
      release.draft && release.target === commit,
      'the first nightly is not an owned draft',
    )
    requireRelease(
      commit === manifest.commit,
      `unpublished draft ${release.id} targets ${commit}; it was left unchanged for operator review`,
    )
  } else {
    requireRelease(!release.draft, 'a rolling update cannot hide the previous release')
    requireRelease(commit === manifest.commit, `an unfinished promotion belongs to ${commit}`)
  }
  requireRelease(
    record.digest === expected.get(manifestName).digest,
    'the staged manifest differs from the verified candidate',
  )
  if (!prior) {
    requireKnownAssets(byName, new Set(files))
    let ready = true
    for (const file of files) {
      if (!candidateReady(byName.get(file), expected.get(file), commit, file)) ready = false
    }
    requireRelease(
      tag === null || (tag === commit && ready),
      'the first draft has a conflicting tag',
    )
    return { state: 'draft', record, previous: null }
  }

  const layout = rotationLayout(byName, record)
  let allReady = true
  for (const file of files) {
    if (!candidateReady(layout.candidate.get(file), expected.get(file), commit, file))
      allReady = false
  }
  requireRelease(
    !layout.anyBackup || allReady,
    'replacement began before the candidate was fully staged',
  )
  requireRelease(
    tag === prior.commit || (tag === commit && layout.allFixed),
    'the rolling tag has a conflicting pointer',
  )
  const previous = await verifyPredecessor(api, layout.previous, prior)
  await requireAncestor(api, prior.commit, commit)
  return { state: 'rolling', record, previous }
}

function snapshot(remote, { state, record, previous }) {
  return {
    id: remote.release?.id ?? null,
    tag: remote.tag,
    assets: remote.assets.map(({ id, name, size, digest, state }) => ({
      id,
      name,
      size,
      digest,
      state,
    })),
    state,
    pending: record?.phase === 'pending' ? record.commit : null,
    previous,
  }
}

export async function inspectRelease({ manifest, api }) {
  const remote = await observe(api)
  return snapshot(remote, await assess(api, remote, manifest, specs(manifest)))
}

// Release edits have no compare-and-swap API. Recheck the full state immediately before
// editing, then reconcile a lost receipt only when the exact expected effect is visible.
async function mutate({ api, guard, current, operation, send, matches, checkReceipt }) {
  await guard()
  requireRelease(
    isDeepStrictEqual(current, await observe(api)),
    `remote state changed before ${operation}`,
  )
  let receipt
  let failure
  try {
    receipt = await send()
  } catch (error) {
    failure = error
  }
  if (checkReceipt) {
    // A GraphQL rejection is not an ambiguous receipt, even if another writer moved the ref.
    if (failure?.status >= 400 && failure.status < 500) throw failure
    if (!failure) checkReceipt(receipt)
  }
  const after = await observe(api)
  if (!matches(after)) {
    if (failure && isDeepStrictEqual(current, after)) throw failure
    throw new Error(
      `Nightly release: could not reconcile ${operation}; re-inspect before retrying`,
      { cause: failure },
    )
  }
  return after
}

function renameAsset({ api, guard, current, asset, name }) {
  const assets = current.assets.map((row) => (row.id === asset.id ? { ...row, name } : row))
  return mutate({
    api,
    guard,
    current,
    operation: `rename an owned asset to ${name}`,
    send: () => api(assetPath(asset.id), { method: 'PATCH', body: { name, label: asset.label } }),
    matches: (after) => isDeepStrictEqual(after, { ...current, assets }),
  })
}

export async function restoreDownloads({ api, guard }) {
  const current = await observe(api)
  const { release, tag } = current
  const result = { id: release?.id ?? null, tag, restored: [] }
  if (!release || release.draft) return result
  const byName = new Map(current.assets.map((asset) => [asset.name, asset]))
  if (files.every((file) => byName.has(file))) return result

  const record = readJournal(release.body)
  requireRelease(
    record.phase === 'pending' && record.prior,
    'missing fixed assets have no interrupted backup record',
  )
  requireRelease(
    tag === record.prior.commit,
    'cannot restore missing downloads after the nightly tag changed',
  )
  const { previous, gap } = rotationLayout(byName, record)
  requireRelease(gap, 'missing fixed assets have no verified backup slot')
  await verifyPredecessor(api, previous, record.prior)
  await renameAsset({ api, guard, current, asset: gap.asset, name: gap.file })
  return { ...result, restored: [gap.file] }
}

function matchesPrior(previous, prior) {
  if (previous === null || prior === null) return previous === prior
  if (!previous || previous.commit !== prior.commit) return false
  const evidence = specs(previous)
  return prior.assets.every(({ name, size, digest }) => {
    const expected = evidence.get(name)
    return expected?.size === size && expected.digest === digest
  })
}

export async function promoteRelease({
  manifest,
  directory,
  api,
  guard,
  verifyPointers,
  previous,
  id,
}) {
  const { commit } = manifest
  const expected = specs(manifest)
  let current = await observe(api)
  const inspected = await assess(api, current, manifest, expected)
  let { record } = inspected
  const published = inspected.state === 'published' && record.commit === commit
  requireRelease(
    id == null || current.release?.id === id,
    'the inspected rolling release ID changed',
  )
  requireRelease(
    isDeepStrictEqual(previous, inspected.previous) ||
      (published && matchesPrior(previous, record.prior)),
    'the last verified public release changed since inspection',
  )

  async function apply(operation, send, matches, { switchPointers, checkReceipt } = {}) {
    if (switchPointers) await verifyPointers()
    current = await mutate({ api, guard, current, operation, send, matches, checkReceipt })
  }

  const at = (name) => current.assets.find((asset) => asset.name === name)
  const changedAssets = (assets) => (after) => isDeepStrictEqual(after, { ...current, assets })
  const releasePath = () => `${releasesPath}/${current.release.id}`
  const patch = (operation, body, after, switchPointers) =>
    apply(operation, () => api(releasePath(), { method: 'PATCH', body }), after, { switchPointers })

  async function remove(asset) {
    await apply(
      'remove a recorded temporary asset',
      () => api(assetPath(asset.id), { method: 'DELETE' }),
      changedAssets(current.assets.filter(({ id }) => id !== asset.id)),
    )
  }

  async function rename(asset, name) {
    current = await renameAsset({ api, guard, current, asset, name })
  }

  async function upload(file, name) {
    const spec = expected.get(file)
    const query = new URLSearchParams({ name, label: assetLabel(commit, file) })
    await apply(
      `upload ${file}`,
      async () => {
        const body = createReadStream(join(directory, file))
        try {
          await api(`https://uploads.github.com${releasePath()}/assets?${query}`, {
            method: 'POST',
            body,
            headers: {
              'content-type': 'application/octet-stream',
              'content-length': String(spec.size),
            },
          })
        } finally {
          body.destroy()
        }
      },
      (after) => {
        const uploaded = after.assets.find((asset) => asset.name === name)
        return (
          matchesAsset(uploaded, spec, commit) &&
          isDeepStrictEqual(current, {
            ...after,
            assets: after.assets.filter(({ id }) => id !== uploaded.id),
          })
        )
      },
    )
  }

  async function removeBackups(prior) {
    if (!prior) return
    for (const file of files) {
      const asset = at(backupName(prior.commit, file))
      if (asset) await remove(asset)
    }
  }

  if (inspected.state === 'published') {
    await removeBackups(record.prior)
    if (published) return snapshot(current, inspected)
  }
  if (inspected.state === 'absent' || inspected.state === 'published') {
    const prior = current.release
      ? {
          commit: record.commit,
          assets: files.map((name) => {
            const { id, size, digest } = at(name)
            return { name, id, size, digest }
          }),
        }
      : null
    record = { phase: 'pending', commit, digest: expected.get(manifestName).digest, prior }
    const body = notes(record)
    if (!current.release) {
      await apply(
        'create the nightly draft',
        () =>
          api(releasesPath, {
            method: 'POST',
            body: {
              tag_name: tagName,
              name: releaseTitle,
              target_commitish: commit,
              draft: true,
              body,
              ...noLatest,
            },
          }),
        (after) =>
          after.release !== null &&
          isDeepStrictEqual(after, {
            tag: null,
            release: { id: after.release.id, draft: true, target: commit, body },
            assets: [],
          }),
      )
    } else {
      await patch('record the staged candidate', { body, ...noLatest }, (after) =>
        isDeepStrictEqual(after, { ...current, release: { ...current.release, body } }),
      )
    }
  }

  const { prior } = record
  for (const file of files) {
    if (prior && at(backupName(prior.commit, file)) && at(file)) continue
    const name = prior ? stagedName(commit, file) : file
    const asset = at(name)
    if (isStarter(asset, commit, file)) await remove(asset)
    if (!at(name)) await upload(file, name)
  }
  if (prior && files.some((file) => at(stagedName(commit, file)))) {
    // Stage and verify every candidate asset before renaming even one old fixed download.
    await verifyPointers()
    for (const file of files) {
      const staged = at(stagedName(commit, file))
      if (!staged) continue
      const backup = backupName(prior.commit, file)
      if (!at(backup)) await rename(at(file), backup)
      await rename(staged, file)
    }
  }
  requireRelease(
    files.every((file) => matchesAsset(at(file), expected.get(file), commit)),
    'the candidate does not have all verified fixed downloads',
  )
  if (prior && current.tag !== commit) {
    const metadata = await api(repo)
    requireRelease(
      metadata?.full_name === repo.slice('/repos/'.length) &&
        typeof metadata.node_id === 'string' &&
        metadata.node_id.length > 0,
      'GitHub did not return the expected repository node ID',
    )
    const beforeOid = current.tag
    const clientMutationId = `nightly:${beforeOid}:${commit}`
    const input = {
      repositoryId: metadata.node_id,
      refUpdates: [{ name: ref, beforeOid, afterOid: commit, force: false }],
      clientMutationId,
    }
    await apply(
      'fast-forward the nightly tag',
      () => api('/graphql', { method: 'POST', body: { query: updateRefs, variables: { input } } }),
      (after) => isDeepStrictEqual(after, { ...current, tag: commit }),
      {
        switchPointers: true,
        checkReceipt: (response) =>
          requireRelease(
            (response?.errors === undefined ||
              (Array.isArray(response.errors) && response.errors.length === 0)) &&
              response?.data?.updateRefs?.clientMutationId === clientMutationId,
            'GitHub rejected the conditional nightly ref update or returned an invalid receipt',
          ),
      },
    )
  }
  record = { ...record, phase: 'published' }
  const body = notes(record)
  const reveal = current.release.draft
    ? { draft: false, tag_name: tagName, target_commitish: commit }
    : {}
  await patch(
    'publish the complete nightly',
    { body, ...reveal, ...noLatest },
    (after) =>
      isDeepStrictEqual(after, {
        ...current,
        tag: commit,
        release: { ...current.release, draft: false, target: null, body },
      }),
    true,
  )
  await removeBackups(prior)
  return snapshot(current, { state: 'published', record, previous: manifest })
}
