// Scripted stand-ins for model computation in same-build paired calibration.
// These bodies execute only through the real Code Mode sandbox and shell
// command bridge; they never read protected grading files or expected answers.

export const driftCodeModeScript = `const lab = target("ws:lab")
const mirror = target("ws:mirror")
const a = await lab.fs.readFile({ path: "inventory.jsonl" })
const b = await mirror.fs.readFile({ path: "inventory.jsonl" })
const parse = (text) => {
  const map = new Map()
  for (const line of text.trimEnd().split("\\n")) {
    const value = JSON.parse(line)
    if (typeof value.name !== "string" || map.has(value.name)) throw new Error("bad inventory")
    map.set(value.name, value)
  }
  if (map.size === 0) throw new Error("empty inventory")
  return map
}
const stable = (value) => {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]"
  const record = value
  return "{" + Object.keys(record).sort().map((key) => JSON.stringify(key) + ":" + stable(record[key])).join(",") + "}"
}
const left = parse(a)
const right = parse(b)
const changed = []
const missing = []
const added = []
for (const [name, value] of left) {
  if (!right.has(name)) missing.push(name)
  else if (stable(value) !== stable(right.get(name))) changed.push(name)
}
for (const name of right.keys()) if (!left.has(name)) added.push(name)
const order = (x, y) => (x < y ? -1 : x > y ? 1 : 0)
changed.sort(order)
missing.sort(order)
added.sort(order)
const answer = { direction: "A->B", changed, missing, added }
await lab.fs.writeFile({ path: "drift.json", content: JSON.stringify(answer, null, 2) + "\\n" })
return { changed: changed.length, missing: missing.length, added: added.length }`

export const impactCodeModeScript = `const ws = target("ws:lab")
const config = JSON.parse(await ws.fs.readFile({ path: ".lsp.json" }))
const servers = Object.keys(config.servers || {})
if (servers.length === 0) throw new Error("missing configured language servers")
await ws.lsp_diagnostics({ path: "src/registry.mjs", timeout_ms: 10000 })
const locations = []
const seen = new Set()
const errors = []
for (const server of servers) {
  try {
    const result = await ws.lsp_references({
      path: "src/registry.mjs",
      line: 1,
      column: 14,
      include_declaration: true,
      server,
      timeout_ms: 10000,
    })
    for (const section of result.servers || []) {
      for (const hit of section.locations || []) {
        const key = hit.path + ":" + hit.line + ":" + hit.column
        if (seen.has(key)) continue
        seen.add(key)
        locations.push({ path: hit.path, line: hit.line, column: hit.column })
      }
    }
  } catch (error) {
    errors.push({ server, message: String(error && error.message ? error.message : error) })
  }
}
locations.sort((a, b) =>
  a.path === b.path ? a.line - b.line || a.column - b.column : a.path < b.path ? -1 : 1,
)
const files = new Map()
const lineAt = async (file, line) => {
  if (!files.has(file)) {
    const text = await ws.fs.readFile({ path: file })
    files.set(file, text.split(/\\r?\\n/))
  }
  return files.get(file)[line - 1]
}
const references = []
for (const hit of locations) {
  const content = await lineAt(hit.path, hit.line)
  if (typeof content !== "string") throw new Error("missing referenced line")
  if (content.slice(hit.column - 1, hit.column - 1 + 9) !== "OWNER_KEY")
    throw new Error("reference does not match the document")
  const reply = await ws.mcp.owner.owner({ text: content })
  const answer =
    reply && typeof reply === "object" && reply.structuredContent
      ? reply.structuredContent
      : JSON.parse(reply.content[0].text)
  if (!answer || typeof answer.owner !== "string") throw new Error("missing owner reply")
  references.push({ path: hit.path, line: hit.line, column: hit.column, content, owner: answer.owner })
}
await ws.fs.writeFile({
  path: "impact.json",
  content: JSON.stringify({ references }, null, 2) + "\\n",
})
return { found: references.length, errors }`

export const cliBridgeCommand = `node --input-type=commonjs - <<'NODE'
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const run = (args) => JSON.parse(execFileSync('targetcall', args, { encoding: 'utf8' }))
const document = { path: 'src/registry.mjs', timeout_ms: 10000 }
run(['lsp', 'diagnostics', '--json', '-j', JSON.stringify(document)])
// One fan-out: a failed server must not cost the healthy server's locations.
const refs = run([
  'lsp', 'references', '--json', '-j',
  JSON.stringify({ ...document, line: 1, column: 14, include_declaration: true }),
])
const seen = new Map()
for (const section of refs.servers) {
  if (section.error) continue
  for (const hit of section.locations) {
    const key = hit.path + ':' + hit.line + ':' + hit.column
    if (!seen.has(key)) seen.set(key, { path: hit.path, line: hit.line, column: hit.column })
  }
}
const locations = [...seen.values()].sort((a, b) =>
  a.path === b.path ? a.line - b.line || a.column - b.column : a.path < b.path ? -1 : 1,
)
const files = new Map()
const lineAt = (file, lineNumber) => {
  if (!files.has(file)) files.set(file, fs.readFileSync(file, 'utf8').split(/\\r?\\n/))
  return files.get(file)[lineNumber - 1]
}
const references = []
for (const hit of locations) {
  const content = lineAt(hit.path, hit.line)
  if (
    typeof content !== 'string' ||
    content.slice(hit.column - 1, hit.column - 1 + 9) !== 'OWNER_KEY'
  )
    throw new Error('reference does not match the document')
  const reply = run(['mcp', 'ws', 'owner', 'owner', '--json', '-j', JSON.stringify({ text: content })])
  const answer =
    reply && reply.structuredContent ? reply.structuredContent : JSON.parse(reply.content[0].text)
  if (!answer || typeof answer.owner !== 'string') throw new Error('missing owner reply')
  references.push({ path: hit.path, line: hit.line, column: hit.column, content, owner: answer.owner })
}
fs.writeFileSync('impact.json', JSON.stringify({ references }, null, 2) + '\\n', { flag: 'wx' })
NODE`
