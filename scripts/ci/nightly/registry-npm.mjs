import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { hash } from './registry-common.mjs'

const origin = 'https://npm.pkg.github.com'

export function npmPackage(entry, { directory, token, request = fetch }, exactTag) {
  const { name, version } = entry
  const escaped = name.replace('/', '%2f')
  async function registry(path, document) {
    const response = await request(`${origin}/${path}`, {
      method: document ? 'PUT' : 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(document && { 'content-type': 'application/json' }),
      },
      redirect: 'error',
      body: JSON.stringify(document),
    })
    if (!document && response.status === 404) return null
    if (!response.ok)
      throw new Error(`${name}: GitHub npm ${document ? 'write' : 'read'} HTTP ${response.status}`)
    if (document) return response.body?.cancel()
    return response.json()
  }

  async function inspect() {
    const pack = await registry(escaped)
    if (!pack) return null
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

  async function stage() {
    const path = join(directory, entry.file)
    const pkg = JSON.parse(
      execFileSync('tar', ['-xOzf', path, '--occurrence=1', 'package/package.json']),
    )
    const bytes = readFileSync(path)
    assert.equal(hash(bytes), entry.sha256)
    const filename = `${name.slice(name.indexOf('/') + 1)}-${version}.tgz`
    // Publish the already sealed tarball, not a directory. The non-rolling tag
    // must override publishConfig.tag from the consumer-facing package.
    const metadata = {
      ...pkg,
      _id: `${name}@${version}`,
      publishConfig: { ...pkg.publishConfig, tag: exactTag },
      dist: {
        integrity: entry.integrity,
        shasum: createHash('sha1').update(bytes).digest('hex'),
        tarball: `${origin}/${name}/-/${filename}`,
      },
    }
    await registry(escaped, {
      _id: name,
      name,
      description: pkg.description,
      access: 'public',
      'dist-tags': { [exactTag]: version },
      versions: { [version]: metadata },
      _attachments: {
        [filename]: {
          content_type: 'application/octet-stream',
          data: bytes.toString('base64'),
          length: bytes.length,
        },
      },
    })
  }

  const tag = (label) => registry(`-/package/${escaped}/dist-tags/${label}`, version)
  return { inspect, verify, stage, tag }
}
