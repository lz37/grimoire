// Adapt these mappings to a shared Hindsight Bank. Stop writers and back up first.
// node retag.mjs /path/to/legendlore.config.json          (preview)
// node retag.mjs /path/to/legendlore.config.json --apply  (replace document tags)
// Changing tags also changes the memory units and may rebuild observations.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

// First matching rule wins. Put specific projects before the broader node rules.
const spaces = [
  ['project:old-app', 'project:app'],
  ['node:old-laptop', 'node:laptop'],
]
const [, , file, action] = process.argv
const { hindsight: { url, bank, namespace, apiKey, bankMode = 'shared' } } = JSON.parse(await readFile(file, 'utf8'))
if (bankMode !== 'shared' || !namespace) throw new Error('Use a shared Bank and the destination namespace')
const base = `${url.replace(/\/+$/, '')}/v1/default/banks/${encodeURIComponent(bank)}/documents`
const headers = { 'content-type': 'application/json' }
if (apiKey) headers.authorization = `Bearer ${apiKey}`

async function request(path, options) {
  const response = await fetch(base + path, { headers, redirect: 'error', ...options })
  if (!response.ok) throw new Error(`Hindsight HTTP ${response.status}`)
  return response.json()
}

// PATCH changes updated_at. Walk by creation time instead, advancing by the actual page size.
let scanned = 0, matched = 0, changed = 0
for (;;) {
  const { items, total } = await request(`?time_field=created_at&limit=500&offset=${scanned}`)
  if (!items.length && scanned < total) throw new Error(`Incomplete listing at ${scanned}/${total}`)
  for (const { id, tags = [] } of items) {
    const rule = spaces.find(([oldTag]) => tags.includes(oldTag))
    if (!rule) continue
    matched++
    if (action !== '--apply') continue
    const tag = 'lore-' + createHash('sha256').update(`grimoire-source-v1\0${namespace}\0${rule[1]}`).digest('hex')
    const result = await request(`/${encodeURIComponent(id)}`, {
      method: 'PATCH', body: JSON.stringify({ tags: [tag] }),
    })
    if (!result.success) throw new Error(`Update not confirmed after ${changed} changes`)
    changed++
  }
  scanned += items.length
  if (scanned >= total) break
}
console.log({ scanned, matched, changed })
