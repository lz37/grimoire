import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { owner } from './registry-common.mjs'

const origin = 'https://npm.pkg.github.com'

export function npmPackage(
  entry,
  { directory, token, request = fetch, execute = promisify(execFile) },
  exactTag,
) {
  const { name, version } = entry
  const escaped = name.replace('/', '%2f')

  async function inspect() {
    const response = await request(`${origin}/${escaped}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      redirect: 'error',
    })
    if (response.status === 404) return null
    if (!response.ok) throw new Error(`${name}: GitHub npm read HTTP ${response.status}`)
    const pack = await response.json()
    assert.equal(pack.name, name)
    const tags = pack['dist-tags']
    const versions = pack.versions
    for (const [tag, value] of Object.entries(tags)) {
      assert.ok(Object.hasOwn(versions, value), `Dangling ${name} ${tag}`)
    }
    const published = versions[version]
    if (published) {
      if (published.dist.integrity)
        assert.equal(published.dist.integrity, entry.integrity, `Conflicting ${name}@${version}`)
      if (published.gitHead) assert.equal(published.gitHead, entry.gitHead)
    }
    return { tags, versions: Object.keys(versions), tarball: published?.dist.tarball }
  }

  async function verify({ tarball }) {
    const url = new URL(tarball)
    assert.equal(url.origin, origin, 'Unexpected npm tarball host')
    let response = await request(url, {
      headers: { authorization: `Bearer ${token}` },
      redirect: 'manual',
    })
    if (response.status >= 300 && response.status < 400) {
      const location = new URL(response.headers.get('location'), url)
      assert.equal(location.protocol, 'https:')
      response = await request(location, { redirect: 'error' })
    }
    assert.ok(response.ok, `${name}: tarball HTTP ${response.status}`)
    const sha = createHash('sha256')
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.length
      assert.ok(size <= entry.bytes, `Oversized tarball for ${name}`)
      sha.update(chunk)
    }
    assert.equal(sha.digest('hex'), entry.sha256, `Registry bytes differ for ${name}`)
  }

  // Use the registry client shipped with the pinned Node runtime. The input is
  // the exact verified file; neither the checkout nor a package directory is used.
  async function publish(args) {
    const home = mkdtempSync(join(tmpdir(), 'nightly-npm-'))
    try {
      const config = join(home, '.npmrc')
      writeFileSync(
        config,
        `@${owner}:registry=${origin}/\n//npm.pkg.github.com/:_authToken=\${NODE_AUTH_TOKEN}\n`,
        { mode: 0o600 },
      )
      await execute(
        'npm',
        [
          ...args,
          `--registry=${origin}/`,
          '--ignore-scripts',
          '--fetch-retries=0',
          '--no-update-notifier',
          '--loglevel=error',
        ],
        {
          cwd: home,
          env: {
            PATH: process.env.PATH,
            HOME: home,
            NODE_AUTH_TOKEN: token,
            npm_config_userconfig: config,
          },
        },
      )
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }

  const stage = () =>
    publish([
      'publish',
      join(directory, entry.file),
      '--tag',
      exactTag,
      '--access=public',
      '--no-provenance',
    ])
  const tag = (label) => publish(['dist-tag', 'add', `${name}@${version}`, label])
  return { inspect, verify, stage, tag }
}
