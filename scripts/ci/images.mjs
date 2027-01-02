import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { checkout } from './candidate.mjs'
import { readSelection } from './selection.mjs'

// Record the exporter's content addresses out of band. The publisher verifies
// the actual descriptors, config and layers before comparing these digests.
export function imageReceipt(directory, images, commit) {
  const digests = {}
  for (const id of images) {
    const file = `${id}.oci.tar`
    const index = execFileSync(
      'tar',
      ['-xOf', join(directory, file), '--occurrence=1', 'index.json'],
      { encoding: 'utf8' },
    )
    digests[file] = JSON.parse(index).manifests[0].digest
  }
  return { commit, digests }
}

export function publishImages(plan, manifest, run) {
  for (const id of plan.images) {
    const entry = manifest.images.find((item) => item.file === `${id}.oci.tar`)
    if (entry?.commit !== plan.commit) throw new Error(`Wrong candidate for ${id}`)
    const { name, file, digest } = entry
    const tag = `docker://${name}:sha-${plan.commit.slice(0, 12)}`
    let current
    try {
      current = run(['inspect', '--no-tags', '--format', '{{.Digest}}', tag]).trim()
    } catch (error) {
      if (!/manifest unknown|name unknown/iu.test(error.stderr ?? '')) throw error
    }
    if (current === undefined) {
      run(['copy', '--preserve-digests', `oci-archive:${file}:${id}`, tag])
    } else if (current !== digest) {
      throw new Error(`Conflicting image digest for ${tag}`)
    }
    run(['copy', '--preserve-digests', `docker://${name}@${digest}`, `docker://${name}:nightly`])
  }
}

if (import.meta.main) {
  const plan = readSelection()
  if (process.argv[2] === 'stamp') {
    const receipt = imageReceipt(process.argv[3], plan.images, checkout().commit)
    appendFileSync(process.env.GITHUB_OUTPUT, `receipt=${JSON.stringify(receipt)}\n`)
  } else {
    const manifest = JSON.parse(readFileSync('manifest.json', 'utf8'))
    publishImages(plan, manifest, (args) =>
      execFileSync(process.argv[2], args, { encoding: 'utf8' }),
    )
  }
}
