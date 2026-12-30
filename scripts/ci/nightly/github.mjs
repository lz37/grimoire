import { ReadStream } from 'node:fs'

import products from '../products.json' with { type: 'json' }

export const repo = `/repos/${products.repository}`
const origin = 'https://api.github.com'

async function readManifest(response) {
  const chunks = []
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.length
    if (bytes > 64 * 1024) throw new Error('Oversized release manifest')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, bytes)
}

// Only the authenticated GitHub endpoint receives credentials. Release asset
// redirects are short-lived signed downloads and must not appear in diagnostics.
export function github(token, request = fetch) {
  if (!token) throw new Error('Missing workflow token')
  return async (path, { method = 'GET', body, headers = {}, missing = false } = {}) => {
    const url = new URL(path, origin)
    const upload =
      url.origin === 'https://uploads.github.com' && url.pathname.startsWith(`${repo}/releases/`)
    if (url.origin !== origin && !upload) throw new Error('Unexpected GitHub API origin')
    const streaming = body instanceof ReadStream
    const asset = headers.accept === 'application/octet-stream'
    const options = {
      method,
      redirect: 'manual',
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2026-03-10',
        ...(body !== undefined && !streaming && { 'content-type': 'application/json' }),
        ...headers,
        authorization: `Bearer ${token}`,
      },
      body: streaming ? body : JSON.stringify(body),
      ...(streaming && { duplex: 'half' }),
    }
    let response = await request(url, options)
    if (asset && method === 'GET' && response.status === 302) {
      const target = new URL(response.headers.get('location'))
      if (target.protocol !== 'https:') throw new Error('Expected HTTPS release asset')
      response = await request(target, { redirect: 'error' })
    }
    if (missing && response.status === 404) return null
    if (!response.ok) {
      const error = new Error(`${method} ${url.pathname}: GitHub HTTP ${response.status}`)
      error.status = response.status
      throw error
    }
    if (response.status === 204) return null
    return asset ? readManifest(response) : response.json()
  }
}
