import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import products from '../products.json' with { type: 'json' }

import { repo } from './github.mjs'

export const owner = products.repository.split('/')[0]
export const shaTag = (commit) => `sha-${commit.slice(0, 12)}`
export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')

// Previous is either the last complete public release or (only during bootstrap)
// the sealed intent of an earlier, interrupted run. An intent proves provenance,
// never that its objects exist or are already visible.
export async function bootstrapIntent(api, tag, current) {
  assert.match(tag, /^sha-[0-9a-f]{12}$/u)
  const name = `nightly-intent-${tag}`
  const { artifacts } = await api(`${repo}/actions/artifacts?name=${name}&per_page=100`)
  for (const artifact of artifacts) {
    const source = artifact.workflow_run
    if (
      artifact.expired ||
      artifact.name !== name ||
      source.head_branch !== 'main' ||
      shaTag(source.head_sha) !== tag
    )
      continue
    const run = await api(`${repo}/actions/runs/${source.id}`)
    if (
      run.path !== '.github/workflows/nightly.yml' ||
      run.head_sha !== source.head_sha ||
      run.head_repository.full_name !== products.repository ||
      !['workflow_dispatch', 'workflow_run'].includes(run.event)
    )
      continue
    const comparison = await api(`${repo}/compare/${source.head_sha}...${current}?per_page=1`)
    assert.equal(comparison.status, 'ahead', 'Unrelated bootstrap candidate')
    const bytes = await api(`${repo}/actions/artifacts/${artifact.id}/zip`, {
      headers: { accept: 'application/octet-stream' },
    })
    assert.equal(`sha256:${hash(bytes)}`, artifact.digest, 'Wrong staging receipt')
    const scratch = mkdtempSync(join(tmpdir(), 'nightly-receipt-'))
    try {
      const zip = join(scratch, 'receipt.zip')
      writeFileSync(zip, bytes)
      const manifest = JSON.parse(
        execFileSync('unzip', ['-p', zip, 'manifest.json'], { maxBuffer: 65536 }),
      )
      assert.equal(manifest.repository, products.repository)
      assert.equal(manifest.commit, source.head_sha)
      return manifest
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }
  throw new Error(`No trusted staging receipt for ${tag}; reconcile before resuming`)
}
