// One-file rehearsal for a disposable Bank or loopback protocol fixture only.
// node retag.mjs /path/to/fixture.json          (preview)
// node retag.mjs /path/to/fixture.json --apply  (patch document tags)
import { readFile } from 'node:fs/promises'

// Map exact tags. OMP's native project:atlas is a checkout basename, not proof
// of a repository or writer; only map it when you know which data was seeded.
// Do not chain mappings: the destinations must not themselves be old tags.
const replacements = new Map([
  ['project:atlas', 'project:/github.example/fictional-team/atlas'],
  ['legacy:sample-machine', 'node:sample-machine'],
])

const [, , file, action, ...extra] = process.argv
if (file === undefined || (action !== undefined && action !== '--apply') || extra.length > 0) {
  throw new Error('Usage: node retag.mjs <disposable-bank-config.json> [--apply]')
}
const { hindsight: { url, bank, apiKey } } = JSON.parse(await readFile(file, 'utf8'))
const endpoint = typeof url === 'string' ? URL.parse(url) : null
if (
  endpoint === null || !['http:', 'https:'].includes(endpoint.protocol) ||
  endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
  typeof bank !== 'string' || !bank.trim() || bank === '.' || bank === '..' || /[\\/\0]/u.test(bank)
) {
  throw new Error('Specify an HTTP(S) URL and the disposable Bank ID')
}
const base = `${endpoint.href.replace(/\/+$/, '')}/v1/default/banks/${encodeURIComponent(bank)}/documents`
const headers = { 'content-type': 'application/json' }
if (apiKey) headers.authorization = `Bearer ${apiKey}`

async function request(path, options) {
  const response = await fetch(base + path, { headers, redirect: 'error', ...options })
  if (!response.ok) throw new Error(`Hindsight HTTP ${response.status}`)
  return response.json()
}

// PATCH changes updated_at. Walk in creation order by the number actually returned.
let scanned = 0, matched = 0, changed = 0, skippedManaged = 0
let expectedTotal
for (;;) {
  const { items, total } = await request(`?time_field=created_at&limit=500&offset=${scanned}`)
  expectedTotal ??= total
  if (
    !Array.isArray(items) || !Number.isSafeInteger(total) || total !== expectedTotal ||
    scanned + items.length > total || (items.length === 0 && scanned < total)
  ) {
    throw new Error(`Incomplete listing after ${scanned} documents and ${changed} changes`)
  }
  for (const { id, tags, document_metadata: metadata } of items) {
    if (tags == null) continue
    if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === 'string')) {
      throw new Error('Hindsight returned invalid document tags')
    }
    const removed = tags.filter((tag) => replacements.has(tag))
    if (removed.length === 0) continue
    if (
      tags.some((tag) => tag.startsWith('protocol:legendlore:')) ||
      Object.keys(metadata ?? {}).some((key) => key.startsWith('grimoire_legend_'))
    ) {
      skippedManaged++
      continue
    }
    if (typeof id !== 'string' || !id || id === '.' || id === '..') {
      throw new Error('Hindsight returned an invalid document ID')
    }
    const next = [...new Set(tags.map((tag) => replacements.get(tag) ?? tag))]
    matched++
    console.log(JSON.stringify({ id, removed, tags: next }))
    if (action === '--apply') {
      const result = await request(`/${encodeURIComponent(id)}`, {
        method: 'PATCH', body: JSON.stringify({ tags: next }),
      })
      if (result.success !== true || (result.document_id !== undefined && result.document_id !== id)) {
        throw new Error(`Update not confirmed after ${changed} changes`)
      }
      changed++
    }
  }
  scanned += items.length
  if (scanned === total) break
}
console.log(JSON.stringify({ scanned, matched, changed, skippedManaged }))
