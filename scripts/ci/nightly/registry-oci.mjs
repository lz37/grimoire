import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { hash, owner } from './registry-common.mjs'

const exec = promisify(execFile)

export async function withSkopeo({ token, execute = exec }, work) {
  const home = mkdtempSync(join(tmpdir(), 'nightly-skopeo-'))
  try {
    const auth = Buffer.from(`${process.env.GITHUB_ACTOR || owner}:${token}`).toString('base64')
    const file = join(home, 'auth.json')
    writeFileSync(file, JSON.stringify({ auths: { 'ghcr.io': { auth } } }), { mode: 0o600 })
    const env = {
      HOME: home,
      PATH: process.env.PATH,
      REGISTRY_AUTH_FILE: file,
      XDG_RUNTIME_DIR: home,
    }
    return await work(async (args) => {
      const { stdout } = await execute('skopeo', args, { env, encoding: 'buffer' })
      return stdout
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

export function imagePackage(entry, { directory, previous }, exactTag, skopeo) {
  const { name, digest } = entry
  const remote = `docker://${name}`
  const archive = `oci-archive:${join(directory, entry.file)}:${name.split('/').at(-1)}`
  const copy = (source, tag) =>
    skopeo(['--insecure-policy', 'copy', '--preserve-digests', source, `${remote}:${tag}`])
  async function readDigest(tag) {
    const raw = await skopeo(['inspect', '--raw', `${remote}:${tag}`])
    return `sha256:${hash(raw)}`
  }

  async function inspect() {
    let tags
    try {
      tags = JSON.parse(await skopeo(['list-tags', remote])).Tags
    } catch (error) {
      if (/name unknown|NAME_UNKNOWN|status code: 404|404 Not Found/iu.test(String(error.stderr)))
        return null
      throw error
    }
    const pointers = {}
    // Read only the current and retained targets, not every historical image.
    for (const tag of tags) {
      pointers[tag] =
        tag === exactTag ||
        tag === 'nightly' ||
        !previous ||
        tag === `sha-${previous.commit.slice(0, 12)}`
          ? await readDigest(tag)
          : null
    }
    return { tags: pointers }
  }
  return {
    inspect,
    verify: async () =>
      assert.equal(await readDigest(exactTag), digest, `GHCR digest changed: ${name}`),
    stage: () => copy(archive, exactTag),
    tag: (label) => copy(`${remote}@${digest}`, label),
  }
}
