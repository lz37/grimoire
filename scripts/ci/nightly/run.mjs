import assert from 'node:assert/strict'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { checkout } from '../candidate.mjs'

import { github } from './github.mjs'
import { inspectRegistries, promoteRegistries, verifyRegistries } from './registries.mjs'
import { inspectRelease, promoteRelease, restoreDownloads } from './release.mjs'
import { resolveSource } from './source.mjs'

const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
const { GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_REF, GITHUB_REPOSITORY } = process.env
const [command, directory] = process.argv.slice(2)
const api = github(process.env.GH_TOKEN)
const { commit: sha } = checkout()

const source = {
  event: GITHUB_EVENT_NAME,
  repository: GITHUB_REPOSITORY,
  ref: GITHUB_REF,
  sha,
  payload: read(GITHUB_EVENT_PATH),
}

if (command === 'select') {
  const selection = await resolveSource(api, source)
  console.log('Verified main push', sha, selection)
  for (const [name, value] of Object.entries(selection)) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`)
  }
} else {
  // The preceding step verifies every file, with no token in its environment.
  const manifest = read(join(directory, 'manifest.json'))
  // A failed-job retry can reuse an old selection even after CI has been rerun.
  const guard = async () => {
    const selected = await resolveSource(api, source)
    assert.equal(selected.artifact, process.env.CI_ARTIFACT, 'Selected artifact changed')
    assert.equal(selected.digest, process.env.CI_DIGEST, 'Selected digest changed')
    if (command !== 'audit') assert.ok(selected.publish, 'This run is read-only')
  }
  await guard()
  if (command === 'preflight') {
    console.log('Fixed URL recovery', await restoreDownloads({ api, guard }))
  }
  const { previous, ...release } = await inspectRelease({ manifest, api })
  console.log('Release before', JSON.stringify({ ...release, previous: previous?.commit ?? null }))
  const context = { manifest, directory, api, guard, previous }
  const npmjs = process.env.NPMJS_NIGHTLY === 'true' ? { ...context, registry: 'npmjs' } : null
  if (command === 'audit') {
    await inspectRegistries(context)
    if (npmjs) await inspectRegistries(npmjs)
  } else if (command === 'registries') {
    await promoteRegistries(context)
  } else if (command === 'npmjs') {
    assert.ok(npmjs, 'npmjs publication is disabled')
    await promoteRegistries(npmjs)
  } else if (command === 'release') {
    const verifyPointers = async () => {
      await verifyRegistries(context)
      if (npmjs) await verifyRegistries(npmjs)
    }
    await verifyPointers()
    await promoteRelease({ ...context, id: release.id, verifyPointers })
  } else if (command !== 'preflight') {
    throw new Error(`Unexpected nightly operation: ${command}`)
  }
}
