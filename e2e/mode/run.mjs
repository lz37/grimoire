#!/usr/bin/env node
// Field-tool E2E: real dsh + real weaved, one scripted model turn per scenario.
//
// Every scenario runs the whole stack: a loopback OpenAI-completions stub plays
// the model (tool calls are literal, so the turn is deterministic), a real
// headless dsh profile serves the plugin, and one or two real `weaved` processes
// connect over the sigil link. Nothing is faked below the model: the frames, the
// file bytes, the MCP and LSP child processes, the jobs, and the storage domain
// are the product's.
//
// Prints one `PASS`/`FAIL` line per scenario and exits non-zero if any failed.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '../..')
const RUN_ID = process.env.GRIMOIRE_E2E_RUN_ID ?? new Date().toISOString().replace(/[:.]/gu, '-')
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'grimoire-mode-e2e-'))
const DSH_HOME = path.join(RUN_ROOT, 'dsh-home')
const LOG_ROOT = path.join(REPO, 'e2e/mode/artifacts', RUN_ID)
const DSH = process.env.DSH_BIN ?? 'dsh'
const WEAVED = process.env.WEAVED_BIN ?? path.join(REPO, 'target/debug/weaved')
const SIGIL_PORT = 43827
const PROVIDER_PORT = 43120
const NODE_BIN = process.execPath
const PATCH = path.join(RUN_ROOT, 'patch.yml')
const STANDARD_PATCH = path.join(RUN_ROOT, 'standard-patch.yml')
const STANDARD_ROOT = path.join(RUN_ROOT, 'standard')
const BASH = process.env.E2E_BASH ?? '/bin/bash'
const SH = process.env.E2E_SH ?? '/bin/sh'

/** A real 2x2 PNG: the image scenario's subject, so the branch decides on bytes. */
const PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP4z8DwHwyBNBAw/AcAR8oI+FuapL4AAAAASUVORK5CYII=',
  'base64',
)

/** The two nodes every scenario can use. Both roots are directories named `root`. */
const NODES = {
  a: { alias: 'e2e-node', dir: path.join(RUN_ROOT, 'node', 'a') },
  b: { alias: 'e2e-node-b', dir: path.join(RUN_ROOT, 'node', 'b') },
}

const rootOf = (node) => path.join(node.dir, 'root')
const stateOf = (node) => path.join(node.dir, 'state')
const homeOf = (node) => path.join(node.dir, 'home')
const configOf = (node) => path.join(node.dir, 'weaved.toml')

const children = new Set()

/** Spawn one child and remember it for the exit hook. */
function start(command, args, options) {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options })
  children.add(child)
  child.on('exit', () => children.delete(child))
  return child
}

/** Kill every child this run started. Called on exit and on a thrown scenario. */
function killAll() {
  for (const child of children) {
    try {
      child.kill('SIGKILL')
    } catch {
      // already gone
    }
  }
  children.clear()
}

process.on('exit', killAll)
process.on('SIGINT', () => {
  killAll()
  process.exit(130)
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Whether anything already listens on `port`. */
function isListening(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    socket.setTimeout(300)
    socket.on('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.on('timeout', () => {
      socket.destroy()
      resolve(false)
    })
    socket.on('error', () => resolve(false))
  })
}

/** Wait until `port` accepts a connection. */
async function waitPort(port, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isListening(port)) return
    await sleep(100)
  }
  throw new Error(`${label} never listened on ${port}`)
}

/** Wait until a log file contains `needle`. */
async function waitLog(file, needle, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(needle)) return
    await sleep(100)
  }
  throw new Error(`${label} never logged ${JSON.stringify(needle)}`)
}

/** Run one command to completion and return its result. */
function runSync(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = start(command, args, options)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => (stdout += chunk))
    child.stderr?.on('data', (chunk) => (stderr += chunk))
    child.on('error', reject)
    child.on('exit', (code) => resolve({ code, stdout, stderr }))
  })
}

/** Create a node identity on first use and return its public key. */
async function ensureIdentity(node) {
  const state = stateOf(node)
  fs.mkdirSync(state, { recursive: true })
  fs.mkdirSync(homeOf(node), { recursive: true })
  const identity = path.join(state, 'identity.toml')
  if (!fs.existsSync(identity)) {
    const result = await runSync(WEAVED, [
      'init',
      '--sigil',
      `ws://127.0.0.1:${SIGIL_PORT}/sigil`,
      '--name',
      node.alias,
      '--state-dir',
      state,
    ])
    if (result.code !== 0) throw new Error(`weaved init failed: ${result.stderr}`)
  }
  const text = fs.readFileSync(identity, 'utf8')
  const match = /public_key\s*=\s*"([^"]+)"/u.exec(text)
  if (match === null) throw new Error(`${identity} carries no public_key`)
  return match[1]
}

/** Write this node's config: no sandbox, no deny roots, one machine. */
function writeNodeConfig(node) {
  const toml = [
    `name = "${node.alias}"`,
    `sigil = "ws://127.0.0.1:${SIGIL_PORT}/sigil"`,
    `description = "field e2e node ${node.alias}"`,
    'machine = "e2e-lab"',
    'global_shell = true',
    '',
    '[environment]',
    'direnv = false',
    '',
    '[shells]',
    `bash = "${BASH}"`,
    `sh = "${SH}"`,
    '',
  ].join('\n')
  fs.writeFileSync(configOf(node), toml)
}

/** Write the overlay patch: both trusted keys, the stub provider, no hints. */
function writePatch(keys) {
  const trusted = Object.values(NODES)
    .map((node) => `      - name: ${node.alias}\n        key: "${keys[node.alias]}"`)
    .join('\n')
  const text = `# Generated by e2e/mode/run.mjs; do not edit.
- id: dsh-grimoire
  config:
    trusted:
${trusted}
    lsp:
      configHints: false

- id: llm-pi-ai
  config:
    providers:
      local:
        displayName: Loopback stub
        api: openai-completions
        baseURL: http://127.0.0.1:${PROVIDER_PORT}/v1
        apiKeyEnv: DSH_LOCAL_API_KEY
        compat:
          supportsUsageInStreaming: false
          maxTokensField: max_tokens
        models:
          - id: grimoire-smoke
            name: Grimoire smoke
            contextWindow: 32768
            maxTokens: 2048
            input: [text]

- id: agent-default-model
  config:
    provider: local
    model: grimoire-smoke
`
  fs.writeFileSync(PATCH, text)
}

/** Create the one profile this harness boots, with a link to this checkout. */
function setupDshHome() {
  const profile = path.join(DSH_HOME, 'profiles', 'headless')
  const modules = path.join(profile, 'node_modules')
  fs.mkdirSync(modules, { recursive: true })
  fs.writeFileSync(
    path.join(profile, 'package.json'),
    `${JSON.stringify(
      {
        name: 'dsh-profile-headless',
        private: true,
        dependencies: {
          'dsh-grimoire': `link:${path.join(REPO, 'packages', 'dsh-grimoire')}`,
        },
        dsh: {
          profile: {
            bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'dsh-grimoire'],
          },
        },
      },
      null,
      2,
    )}\n`,
  )
  fs.writeFileSync(path.join(profile, 'cordis.yml'), '# Generated by e2e/mode/run.mjs.\n[]\n')
  const preset = fs.readFileSync(path.join(HERE, 'presets.yml'), 'utf8')
  fs.writeFileSync(
    path.join(profile, 'cordis.patch.yml'),
    `# Generated by e2e/mode/run.mjs.
- insert:
    - id: host-webserver
      name: "@deepseek-ai/dsh-host-webserver"
      config:
        host: 127.0.0.1
        port: ${SIGIL_PORT}

${preset}`,
  )
  fs.writeFileSync(path.join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
  const link = path.join(modules, 'dsh-grimoire')
  fs.rmSync(link, { recursive: true, force: true })
  fs.symlinkSync(path.join(REPO, 'packages', 'dsh-grimoire'), link, 'dir')

  const standard = path.join(DSH_HOME, 'profiles', 'standard')
  fs.mkdirSync(standard, { recursive: true })
  fs.writeFileSync(
    path.join(standard, 'package.json'),
    `${JSON.stringify(
      {
        name: 'dsh-profile-standard',
        private: true,
        dsh: {
          profile: {
            bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'],
          },
        },
      },
      null,
      2,
    )}\n`,
  )
  fs.writeFileSync(path.join(standard, 'cordis.yml'), '# Generated by e2e/mode/run.mjs.\n[]\n')
  fs.writeFileSync(
    path.join(standard, 'cordis.patch.yml'),
    '# Generated by e2e/mode/run.mjs.\n[]\n',
  )
}

/** Write the no-plugin provider patch used by the standard baseline. */
function writeStandardPatch() {
  fs.writeFileSync(
    STANDARD_PATCH,
    `# Generated by e2e/mode/run.mjs; no dsh-grimoire row.
- id: llm-pi-ai
  config:
    providers:
      local:
        displayName: Loopback stub
        api: openai-completions
        baseURL: http://127.0.0.1:${PROVIDER_PORT}/v1
        apiKeyEnv: DSH_LOCAL_API_KEY
        compat:
          supportsUsageInStreaming: false
          maxTokensField: max_tokens
        models:
          - id: grimoire-smoke
            name: Grimoire smoke
            contextWindow: 32768
            maxTokens: 2048
            input: [text]

- id: agent-default-model
  config:
    provider: local
    model: grimoire-smoke
`,
  )
}

/** Write one file, creating its directory. */
function put(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
}

/** Seed the host-local file the standard baseline reads. */
function seedStandard() {
  fs.rmSync(STANDARD_ROOT, { recursive: true, force: true })
  put(path.join(STANDARD_ROOT, 'hello.txt'), 'standard baseline\n')
}

/**
 * The fixture tree both open workspaces share.
 *
 * `src/sample.rs` is the document the LSP scenario asks about: its first line
 * holds an emoji, so a character column and a UTF-16 column disagree. `src/lib.rs`
 * is where the server answers, with the same trick on the other side.
 */
function seedRoots(traceDir) {
  const a = rootOf(NODES.a)
  const b = rootOf(NODES.b)
  fs.rmSync(a, { recursive: true, force: true })
  fs.rmSync(b, { recursive: true, force: true })

  put(path.join(a, 'hello.txt'), 'hello from node a\n')
  put(path.join(a, 'lines.txt'), 'line-1\nline-2\nline-3\nline-4\nline-5\n')
  put(path.join(a, 'pixel.png'), PIXEL_PNG)
  put(path.join(a, 'sub', 'nested.txt'), 'nested\n')
  put(path.join(a, 'src', 'sample.rs'), '// 😀漢 target\nfn main() {}\n')
  put(path.join(a, 'src', 'lib.rs'), '// 😀x\n')
  put(
    path.join(a, '.mcp.json'),
    `${JSON.stringify(
      {
        mcpServers: {
          e2e: {
            command: NODE_BIN,
            args: [path.join(HERE, 'mcp-server.mjs'), path.join(traceDir, 'mcp-trace.ndjson')],
          },
        },
      },
      null,
      2,
    )}\n`,
  )
  put(
    path.join(a, '.lsp.json'),
    `${JSON.stringify(
      {
        servers: {
          e2e: {
            command: NODE_BIN,
            args: [path.join(HERE, 'lsp-server.mjs'), path.join(traceDir, 'lsp-trace.ndjson')],
            fileTypes: ['.rs'],
            rootMarkers: [],
          },
        },
      },
      null,
      2,
    )}\n`,
  )
  put(path.join(b, 'hello.txt'), 'hello from node b\n')
}

/** Read an ndjson event log, ignoring a partially written last line. */
function readEvents(file) {
  if (!fs.existsSync(file)) return []
  const events = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (line.trim().length === 0) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      // a truncated tail is not an event
    }
  }
  return events
}

/** One tool call with the result it settled on, in call order. */
function toolOutcomes(events) {
  const calls = new Map()
  const order = []
  for (const event of events) {
    if (event.type === 'tool_call') {
      const row = { tool: event.tool, input: event.input, status: 'pending', result: '' }
      calls.set(event.callId, row)
      order.push(row)
    }
    if (event.type === 'tool_result') {
      const row = calls.get(event.callId)
      if (row === undefined) continue
      row.status = event.status
      row.result = typeof event.result === 'string' ? event.result : JSON.stringify(event.result)
    }
  }
  return order
}

/** The turn's last `text` event; `final` repeats it, `text` is the stream. */
function finalText(events) {
  const texts = events.filter((event) => event.type === 'text' && typeof event.text === 'string')
  return texts.length === 0 ? '' : texts[texts.length - 1].text
}

/** Parse a tool result that carries the structured value dsh validated. */
function valueOf(row) {
  try {
    return JSON.parse(row.result)
  } catch {
    return undefined
  }
}

/* ------------------------------------------------------------------ scenarios */

const ROOT_A = rootOf(NODES.a)
const ROOT_B = rootOf(NODES.b)

const SCENARIOS = [
  {
    id: 's0-standard',
    task: 'standard baseline',
    nodes: [],
    standard: true,
    steps: [
      { tool: 'read', args: { file_path: path.join(STANDARD_ROOT, 'hello.txt') } },
      { text: 'standard baseline complete' },
    ],
    check({ rows, logDir }) {
      const [read] = rows
      const checks = []
      checks.push([
        read?.tool === 'read' &&
          read.status === 'completed' &&
          read.result.includes('standard baseline'),
        `local read returns the host file: ${read?.status} ${read?.result?.slice(0, 200)}`,
      ])
      checks.push([
        typeof read?.input?.file_path === 'string' && read.input.path === undefined,
        `local read uses file_path, not the remote path field: ${JSON.stringify(read?.input)}`,
      ])

      const providerLog = path.join(logDir, 's0-standard-requests.ndjson')
      const requests = readEvents(providerLog)
      const first = requests.find((entry) => entry.kind === 'tool')
      let names = []
      let messages = ''
      if (first !== undefined) {
        const bodyPath = path.join(logDir, `s0-standard-request-${first.index}.json`)
        if (fs.existsSync(bodyPath)) {
          const body = JSON.parse(fs.readFileSync(bodyPath, 'utf8'))
          names = (body.tools ?? []).map((tool) => tool.function?.name ?? tool.name)
          messages = JSON.stringify(body.messages ?? [])
        }
      }
      checks.push([names.includes('read'), `the standard prompt exposes read: ${names.join(', ')}`])
      checks.push([
        !names.includes('node') && !names.includes('workspace') && !names.includes('anchor'),
        `the standard prompt has no remote addressing tools: ${names.join(', ')}`,
      ])
      checks.push([
        !messages.includes('grimoire-workflow'),
        'the standard system prompt has no grimoire-workflow section',
      ])
      return checks
    },
  },
  {
    id: 's1-fs-cycle',
    task: 'file cycle',
    nodes: ['a'],
    steps: [
      { tool: 'node', args: {} },
      { tool: 'workspace', args: { action: 'open', node: NODES.a.alias, path: ROOT_A } },
      { tool: 'anchor', args: { node: NODES.a.alias, workspace: 'root' } },
      { tool: 'read', args: { path: 'hello.txt' } },
      { tool: 'write', args: { path: 'cycle.txt', content: 'alpha\n' } },
      { tool: 'edit', args: { path: 'cycle.txt', old_string: 'alpha', new_string: 'beta' } },
      { tool: 'read', args: { path: 'cycle.txt' } },
      { tool: 'delete', args: { path: 'cycle.txt' } },
      { tool: 'read', args: { path: 'cycle.txt' } },
      { text: 'fs cycle complete' },
    ],
    check({ rows }) {
      const [list, open, anchor, read1, write, edit, read2, del, read3] = rows
      const checks = []
      checks.push([
        list.tool === 'node' && list.result.includes(`${NODES.a.alias} (online)`),
        `node list sees ${NODES.a.alias} online: ${list.result.slice(0, 200)}`,
      ])
      checks.push([
        open.result.includes(`node=${NODES.a.alias} workspace=root`) &&
          open.result.includes(ROOT_A),
        `workspace open returns the alias and its real path: ${open.result.slice(0, 200)}`,
      ])
      const pinned = valueOf(anchor)
      checks.push([
        pinned?.node === NODES.a.alias && pinned?.workspace === 'root',
        `anchor pinned node/workspace: ${anchor.result}`,
      ])
      checks.push([read1.result.includes('hello from node a'), `read hello.txt: ${read1.result}`])
      checks.push([
        write.result.startsWith('wrote ') && write.result.endsWith('/cycle.txt'),
        `write text: ${write.result}`,
      ])
      checks.push([edit.result.includes('(1 replacements)'), `edit text: ${edit.result}`])
      checks.push([read2.result.includes('1:beta'), `read after edit: ${read2.result}`])
      checks.push([del.result.startsWith('deleted 1 entries'), `delete text: ${del.result}`])
      checks.push([
        read3.status !== 'completed' && read3.result.includes('not_found'),
        `read after delete fails: ${read3.status} ${read3.result.slice(0, 200)}`,
      ])
      checks.push([
        !fs.existsSync(path.join(ROOT_A, 'cycle.txt')),
        'node-side: cycle.txt is gone from disk',
      ])
      return checks
    },
  },
  {
    id: 's2-anchor-replace',
    task: 'anchor semantics',
    nodes: ['a'],
    steps: [
      { tool: 'workspace', args: { action: 'open', node: NODES.a.alias, path: ROOT_A } },
      { tool: 'anchor', args: { node: NODES.a.alias, workspace: 'root' } },
      { tool: 'read', args: { path: 'hello.txt' } },
      { tool: 'anchor', args: { node: NODES.a.alias } },
      { tool: 'read', args: { path: 'hello.txt' } },
      { tool: 'read', args: { node: NODES.a.alias, path: path.join(ROOT_A, 'hello.txt') } },
      { tool: 'anchor', args: {} },
      { tool: 'read', args: { node: NODES.a.alias, path: path.join(ROOT_A, 'hello.txt') } },
      { tool: 'read', args: { workspace: 'root', path: 'hello.txt' } },
      { text: 'anchor semantics complete' },
    ],
    check({ rows }) {
      const [, set, rel, setNodeOnly, relAfterClear, absolute, clear, absoluteOnly, wsOnly] = rows
      const checks = []
      const pinned = valueOf(set)
      checks.push([
        pinned?.node === NODES.a.alias && pinned?.workspace === 'root',
        `anchor set both: ${set.result}`,
      ])
      checks.push([rel.result.includes('hello from node a'), `relative read under anchor`])
      const cleared = valueOf(setNodeOnly) ?? {}
      checks.push([
        cleared.node === NODES.a.alias &&
          cleared.workspace === undefined &&
          !setNodeOnly.result.includes('"workspace"'),
        `anchor {node} drops the workspace (whole replace, not merge): ${setNodeOnly.result}`,
      ])
      checks.push([
        relAfterClear.status !== 'completed' &&
          /not_absolute|path_invalid/u.test(relAfterClear.result),
        `relative read without workspace is refused: ${relAfterClear.result.slice(0, 200)}`,
      ])
      checks.push([
        absolute.result.includes('hello from node a'),
        `explicit absolute read works: ${absolute.result}`,
      ])
      const empty = valueOf(clear) ?? {}
      checks.push([
        empty.node === undefined && empty.workspace === undefined,
        `anchor {} clears both: ${clear.result}`,
      ])
      checks.push([
        absoluteOnly.result.includes('hello from node a'),
        `explicit node still works with an empty anchor: ${absoluteOnly.result}`,
      ])
      checks.push([
        wsOnly.result.includes('hello from node a'),
        `workspace-only call resolves the node: ${wsOnly.result}`,
      ])
      return checks
    },
  },
  {
    id: 's3-read-shapes',
    task: 'read shapes',
    nodes: ['a'],
    steps: [
      { tool: 'workspace', args: { action: 'open', node: NODES.a.alias, path: ROOT_A } },
      { tool: 'anchor', args: { node: NODES.a.alias, workspace: 'root' } },
      { tool: 'read', args: { path: '.' } },
      { tool: 'read', args: { path: 'lines.txt' } },
      { tool: 'read', args: { path: 'lines.txt', selector: ['2-3'] } },
      { tool: 'read', args: { path: 'lines.txt', selector: ['5', '1-2'] } },
      { tool: 'read', args: { path: 'lines.txt', selector: ['2-3', 'raw'] } },
      { tool: 'read', args: { path: 'src' } },
      { text: 'read shapes complete' },
    ],
    check({ rows }) {
      const [, , dirRead, full, window, disjoint, raw, srcDir] = rows
      const checks = []
      checks.push([
        /^hello\.txt \(file, \d+ B\)$/mu.test(dirRead.result) &&
          /^src \(dir\)$/mu.test(dirRead.result),
        `read on a directory lists entries via fs.list: ${dirRead.result.slice(0, 300)}`,
      ])
      checks.push([
        full.result === '1:line-1\n2:line-2\n3:line-3\n4:line-4\n5:line-5',
        `full read renders every numbered line: ${JSON.stringify(full.result)}`,
      ])
      checks.push([
        window.result === '2:line-2\n3:line-3',
        `selector window is exactly lines 2-3: ${JSON.stringify(window.result)}`,
      ])
      checks.push([
        disjoint.result === '1:line-1\n2:line-2\n5:line-5',
        `two disjoint ranges are one ascending page: ${JSON.stringify(disjoint.result)}`,
      ])
      // The harness records the rendered result, not the structured value, so the
      // field shape is asserted in the arcanist tests; here the proof is that the
      // page is complete and carries no truncation note.
      checks.push([
        !disjoint.result.includes('stopped at its byte budget') &&
          !disjoint.result.includes('next: read'),
        `a complete page carries no continuation note: ${JSON.stringify(disjoint.result.slice(-120))}`,
      ])
      checks.push([
        raw.result === 'line-2\nline-3',
        `raw suppresses the numbers: ${JSON.stringify(raw.result)}`,
      ])
      checks.push([
        srcDir.result.includes('sample.rs') && srcDir.result.includes('lib.rs'),
        `read on src lists both files: ${srcDir.result.slice(0, 300)}`,
      ])
      return checks
    },
  },
  {
    id: 's4-global',
    task: 'global layer',
    nodes: ['a'],
    steps: [
      { tool: 'global', args: { action: 'list' } },
      {
        tool: 'global',
        args: {
          action: 'write',
          file: 'skills/e2e-field/SKILL.md',
          content: '# e2e skill\n\nbody-one\n',
        },
      },
      { tool: 'global', args: { action: 'read', file: 'skills/e2e-field/SKILL.md' } },
      {
        tool: 'global',
        args: {
          action: 'edit',
          file: 'skills/e2e-field/SKILL.md',
          old_string: 'body-one',
          new_string: 'body-two',
        },
      },
      { tool: 'global', args: { action: 'read', file: 'skills/e2e-field/SKILL.md' } },
      { tool: 'global', args: { action: 'list' } },
      { tool: 'global', args: { action: 'delete', file: 'skills/e2e-field' } },
      { tool: 'global', args: { action: 'read', file: 'skills/e2e-field/SKILL.md' } },
      { tool: 'global', args: { action: 'list' } },
      { text: 'global complete' },
    ],
    check({ rows }) {
      const [list1, write, read1, edit, read2, list2, del, read3, list3] = rows
      const checks = []
      checks.push([
        list1.tool === 'global' && list1.status === 'completed',
        `global list: ${list1.result.slice(0, 200)}`,
      ])
      checks.push([write.status === 'completed', `global write: ${write.result.slice(0, 200)}`])
      checks.push([
        read1.result.includes('body-one'),
        `global read after write: ${read1.result.slice(0, 300)}`,
      ])
      checks.push([edit.status === 'completed', `global edit: ${edit.result.slice(0, 200)}`])
      checks.push([
        read2.result.includes('body-two'),
        `global read after edit: ${read2.result.slice(0, 300)}`,
      ])
      checks.push([
        list2.result.includes('skills/e2e-field/SKILL.md'),
        `global list names the skill: ${list2.result.slice(0, 400)}`,
      ])
      checks.push([
        del.status === 'completed',
        `global delete whole skill: ${del.result.slice(0, 200)}`,
      ])
      checks.push([
        read3.status !== 'completed',
        `read after delete fails: ${read3.status} ${read3.result.slice(0, 200)}`,
      ])
      checks.push([
        !list3.result.includes('skills/e2e-field/SKILL.md'),
        `global list no longer names it: ${list3.result.slice(0, 400)}`,
      ])
      const all = rows.map((row) => row.result).join('\n')
      checks.push([!all.includes('res://'), 'no res:// address appears in any result'])
      return checks
    },
  },
  {
    id: 's5-mcp',
    task: 'mcp server',
    nodes: ['a'],
    steps: [
      { tool: 'workspace', args: { action: 'open', node: NODES.a.alias, path: ROOT_A } },
      { tool: 'anchor', args: { node: NODES.a.alias, workspace: 'root' } },
      { tool: 'mcp', args: { action: 'start' } },
      { tool: 'mcp', args: { action: 'list' } },
      { tool: 'mcp', args: { action: 'list', server: 'e2e' } },
      {
        tool: 'mcp',
        args: { action: 'call', server: 'e2e', tool: 'echo', arguments: { text: 'hi' } },
      },
      {
        tool: 'mcp',
        args: { action: 'call', server: 'e2e', tool: 'bulk', max_bytes: 4096 },
      },
      { tool: 'result', args: { node: NODES.a.alias, id: '$JOB_ID', selector: ['-50'] } },
      { tool: 'mcp', args: { action: 'resource', server: 'e2e', uri: 'memo://text' } },
      { tool: 'mcp', args: { action: 'resource', server: 'e2e', uri: 'memo://blob' } },
      { tool: 'mcp', args: { action: 'stop' } },
      { text: 'mcp complete' },
    ],
    check({ rows, traceDir }) {
      const [open, , start, list, expand, call, bulk, page, text, blob, stop] = rows
      const checks = []
      checks.push([
        open.result.includes('mcp [e2e]'),
        `workspace open reports the configured MCP server: ${open.result.slice(0, 300)}`,
      ])
      checks.push([start.status === 'completed', `mcp start: ${start.result.slice(0, 300)}`])
      checks.push([
        list.result.includes('e2e: tools [echo, bulk]'),
        `mcp list names the tools: ${list.result.slice(0, 300)}`,
      ])
      checks.push([
        expand.result.includes('memo://text') && expand.result.includes('memo://blob'),
        `mcp list with a server adds resources: ${expand.result.slice(0, 300)}`,
      ])
      checks.push([
        call.result.includes('echo: hi'),
        `mcp call returns the text content: ${call.result}`,
      ])
      // The harness log truncates a long tool result, so the answer itself only
      // proves the call completed; the read below proves the id and the hint.
      checks.push([
        bulk.status === 'completed',
        `mcp call over the budget completed: ${bulk.result.slice(0, 200)}`,
      ])
      checks.push([
        !bulk.result.includes('bulk line 0000'),
        `the stored call inlines the tail, not the head: ${bulk.result.slice(0, 400)}`,
      ])
      checks.push([
        page.status === 'completed' &&
          page.result.includes('bulk line 1999') &&
          page.result.includes('bulk line 1950'),
        `result reads the stored MCP answer by the id it returned: ${page.result.slice(0, 400)}`,
      ])
      checks.push([
        !page.result.includes('bulk line 0000'),
        `a -50 page of the stored answer is its last lines: ${page.result.slice(0, 400)}`,
      ])
      checks.push([text.result.includes('memo 内容 ok'), `mcp text resource: ${text.result}`])
      checks.push([
        /\[Binary content: image\/png, \d+ base64 chars\]/u.test(blob.result),
        `mcp blob resource is summarised, not inlined: ${blob.result.slice(0, 300)}`,
      ])
      checks.push([stop.status === 'completed', `mcp stop: ${stop.result.slice(0, 200)}`])
      const trace = fs.existsSync(path.join(traceDir, 'mcp-trace.ndjson'))
        ? fs.readFileSync(path.join(traceDir, 'mcp-trace.ndjson'), 'utf8')
        : ''
      checks.push([
        trace.includes('"method":"initialize"') && trace.includes('"method":"tools/call"'),
        'node-side: the MCP child received initialize and tools/call',
      ])
      return checks
    },
  },
  {
    id: 's6-lsp',
    task: 'lsp navigation',
    nodes: ['a'],
    steps: [
      { tool: 'workspace', args: { action: 'open', node: NODES.a.alias, path: ROOT_A } },
      { tool: 'anchor', args: { node: NODES.a.alias, workspace: 'root' } },
      { tool: 'lsp', args: { action: 'list' } },
      { tool: 'lsp', args: { action: 'diagnostics', path: 'src/sample.rs' } },
      { tool: 'lsp', args: { action: 'definition', path: 'src/sample.rs', line: 1, column: 5 } },
      { tool: 'lsp', args: { action: 'references', path: 'src/sample.rs', line: 1, column: 5 } },
      { tool: 'lsp', args: { action: 'hover', path: 'src/sample.rs', line: 1, column: 5 } },
      { text: 'lsp complete' },
    ],
    check({ rows, traceDir }) {
      const [open, , list, diagnostics, definition, references, hover] = rows
      const checks = []
      checks.push([
        open.result.includes('lsp [e2e]'),
        `workspace open reports the configured language server: ${open.result.slice(0, 300)}`,
      ])
      checks.push([list.result.includes('e2e'), `lsp list names the server: ${list.result}`])
      checks.push([
        diagnostics.result.includes('2: 未知标识符 café'),
        `diagnostics carry UTF-8 text and a 1-based line: ${diagnostics.result}`,
      ])
      checks.push([
        definition.result.includes('src/lib.rs:1:5'),
        `definition converts the answer back to character columns: ${definition.result}`,
      ])
      checks.push([
        references.result.includes('src/lib.rs:1:5'),
        `references answers the same location: ${references.result}`,
      ])
      checks.push([
        hover.result.includes('hover 你好 😀'),
        `hover carries the server's payload: ${hover.result.slice(0, 300)}`,
      ])

      const traceFile = path.join(traceDir, 'lsp-trace.ndjson')
      const trace = fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf8') : ''
      const requests = trace
        .split('\n')
        .filter((line) => line.includes('textDocument/definition'))
        .map((line) => JSON.parse(line))
      const position = requests.at(0)?.message?.params?.position
      checks.push([
        position?.line === 0 && position?.character === 5,
        `wire position is UTF-16 (model asked line 1 column 5 → LSP line 0 character 5): ${JSON.stringify(position)}`,
      ])
      const open1 = trace.split('\n').find((line) => line.includes('textDocument/didOpen'))
      checks.push([
        open1 !== undefined && open1.includes('😀漢'),
        'node-side: the server received the document text',
      ])
      return checks
    },
  },
  {
    id: 's7-shell-job',
    task: 'shell and jobs',
    nodes: ['a'],
    steps: [
      { tool: 'anchor', args: { node: NODES.a.alias } },
      { tool: 'shell', args: { workdir: ROOT_A, command: "printf 'fg-ok\\n'", shell: 'bash' } },
      {
        tool: 'shell',
        args: {
          workdir: ROOT_A,
          command: 'for i in 1 2 3; do echo bg-$i; sleep 0.2; done; sleep 30',
          run_in_background: true,
        },
      },
      { delay_ms: 1200, tool: 'result', args: { id: '$JOB_ID', selector: ['-200'] } },
      { tool: 'job', args: { action: 'list' } },
      { tool: 'job', args: { action: 'kill', id: '$JOB_ID' } },
      { delay_ms: 300, tool: 'job', args: { action: 'list' } },
      { text: 'shell complete' },
    ],
    check({ rows }) {
      const [, foreground, background, output, list, kill, listAfter] = rows
      const checks = []
      checks.push([
        foreground.result.includes('[exit 0]') && foreground.result.includes('fg-ok'),
        `foreground shell: ${foreground.result}`,
      ])
      const jobId = /started (\S+)/u.exec(background.result)?.[1]
      checks.push([
        jobId !== undefined && !jobId.includes(':') && background.result.includes('result { node:'),
        `background start returns a bare result id plus how to read it: ${background.result}`,
      ])
      checks.push([
        output.result.includes('bg-1') && output.result.includes('bg-2'),
        `a job's output is a stored result: ${output.result.slice(0, 300)}`,
      ])
      checks.push([
        jobId !== undefined && list.result.includes(`${jobId} (running)`),
        `job list names the job by the same handle: ${list.result.slice(0, 400)}`,
      ])
      checks.push([
        jobId !== undefined && kill.result.startsWith(`killed ${jobId}`),
        `job kill accepts the handle: ${kill.result}`,
      ])
      const after = listAfter.result
      checks.push([
        !after.includes('(running)'),
        `job no longer running after kill: ${after.slice(0, 400)}`,
      ])
      return checks
    },
  },
  {
    id: 's11-stream',
    task: 'stored stream result',
    nodes: ['a'],
    steps: [
      { tool: 'anchor', args: { node: NODES.a.alias } },
      {
        tool: 'shell',
        args: {
          workdir: ROOT_A,
          command: "seq 1 20000; head -c 600 /dev/zero | tr '\\0' x; printf '\\n'",
          shell: 'bash',
        },
      },
      { tool: 'result', args: { id: '$JOB_ID', selector: ['-4'] } },
      { tool: 'result', args: { id: '$JOB_ID', selector: ['1-3'] } },
      { text: 'stream complete' },
    ],
    check({ rows }) {
      const [, shell, tailPage, headPage] = rows
      const checks = []
      // The harness log truncates a long tool result, so the assertions read the
      // stored page: the shell answer itself only proves the run completed.
      checks.push([
        shell.status === 'completed' && shell.result.startsWith('[exit 0]'),
        `the foreground run completed: ${shell.result.slice(0, 120)}`,
      ])
      checks.push([
        tailPage.status === 'completed' && tailPage.result.includes('20000:'),
        `the last lines are readable from the stored result: ${tailPage.result.slice(0, 200)}`,
      ])
      checks.push([
        tailPage.result.includes('↳'),
        `the folded long line reads back with a continuation marker: ${tailPage.result.slice(-400)}`,
      ])
      checks.push([
        headPage.result.includes('1:') && headPage.result.includes('2:'),
        `a head page is numbered independently of the tail: ${headPage.result.slice(0, 200)}`,
      ])
      return checks
    },
  },
  {
    id: 's8-errors',
    task: 'error paths',
    nodes: ['a', 'b'],
    steps: [
      { tool: 'read', args: { path: 'hello.txt' } },
      { tool: 'workspace', args: { action: 'open', node: NODES.a.alias, path: ROOT_A } },
      { tool: 'workspace', args: { action: 'open', node: NODES.b.alias, path: ROOT_B } },
      { tool: 'anchor', args: { workspace: 'root' } },
      { tool: 'read', args: { path: 'hello.txt' } },
      { tool: 'anchor', args: { workspace: 'nope-field' } },
      { tool: 'read', args: { path: 'hello.txt' } },
      { tool: 'anchor', args: { node: NODES.a.alias } },
      { tool: 'mcp', args: { action: 'call', server: 'e2e', tool: 'echo', arguments: {} } },
      { text: 'errors complete' },
    ],
    check({ rows }) {
      const [noNode, openA, openB, , ambiguous, , unknown, , noWorkspace] = rows
      const checks = []
      checks.push([
        noNode.status !== 'completed' && noNode.result.includes('node_required'),
        `read without node or anchor → node_required: ${noNode.result.slice(0, 200)}`,
      ])
      checks.push([
        openA.result.includes(`node=${NODES.a.alias} workspace=root`) &&
          openB.result.includes(`node=${NODES.b.alias} workspace=root`),
        `the same alias is open on two nodes: ${openA.result.slice(0, 120)} | ${openB.result.slice(0, 120)}`,
      ])
      checks.push([
        ambiguous.status !== 'completed' &&
          ambiguous.result.includes('ws_ambiguous') &&
          ambiguous.result.includes(NODES.a.alias) &&
          ambiguous.result.includes(NODES.b.alias),
        `workspace-only call on a shared alias → ws_ambiguous naming both nodes: ${ambiguous.result.slice(0, 300)}`,
      ])
      checks.push([
        unknown.status !== 'completed' && unknown.result.includes('ws_unknown'),
        `unknown workspace → ws_unknown: ${unknown.result.slice(0, 200)}`,
      ])
      checks.push([
        noWorkspace.status !== 'completed' && noWorkspace.result.includes('target_required'),
        `mcp without a workspace → target_required: ${noWorkspace.result.slice(0, 200)}`,
      ])
      return checks
    },
  },
  {
    id: 's9-protocol-version',
    task: 'protocol version probe',
    nodes: ['a'],
    // The provider holds this turn open long enough for the direct link probes.
    steps: [{ delay_ms: 8000, text: 'probe window' }],
    async during({ logDir }) {
      const url = `ws://127.0.0.1:${SIGIL_PORT}/sigil`
      const identity = fs.readFileSync(path.join(stateOf(NODES.a), 'identity.toml'), 'utf8')
      const key = /public_key\s*=\s*"([^"]+)"/u.exec(identity)?.[1]
      const probe = async (version) => {
        const result = await runSync(NODE_BIN, [
          path.join(HERE, 'probe-version.mjs'),
          url,
          version,
          key,
        ])
        fs.writeFileSync(
          path.join(logDir, `probe-${version}.json`),
          `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
        )
        const line = result.stdout.trim().split('\n').at(-1) ?? '{}'
        try {
          return JSON.parse(line)
        } catch {
          return { outcome: 'unparsed', raw: line, stderr: result.stderr }
        }
      }
      return { accepted: await probe('2'), rejected: await probe('1') }
    },
    async check({ during, logDir }) {
      const accepted = during?.accepted ?? { outcome: 'missing' }
      const rejected = during?.rejected ?? { outcome: 'missing' }
      const weavedLog = path.join(logDir, 'weaved-a.log')
      const sent = fs.existsSync(weavedLog) ? fs.readFileSync(weavedLog, 'utf8') : ''
      return [
        [
          accepted.outcome === 'accepted' && accepted.frame === 'challenge',
          `protocol "2" is admitted (plugin answers ${accepted.frame ?? accepted.outcome})`,
        ],
        [
          rejected.outcome === 'closed' && rejected.code === 4002,
          `protocol "1" is closed 4002: ${JSON.stringify(rejected)}`,
        ],
        [
          sent.includes('hello sent (protocol 2)') && sent.includes('authenticated'),
          'weaved itself speaks protocol 2 and completes the handshake',
        ],
      ]
    },
  },
  {
    id: 's10-image',
    task: 'image read',
    nodes: ['a'],
    steps: [
      { tool: 'workspace', args: { action: 'open', node: NODES.a.alias, path: ROOT_A } },
      { tool: 'anchor', args: { node: NODES.a.alias, workspace: 'root' } },
      { tool: 'read', args: { path: 'pixel.png', mode: 'img' } },
      { text: 'image read complete' },
    ],
    check({ rows, logDir }) {
      const [, , image] = rows
      const checks = []
      checks.push([
        image.status === 'completed' &&
          image.result.includes('<type>image</type>') &&
          /image\/png image, 2x2 px, \d+ bytes/u.test(image.result),
        `read mode img returns the image envelope: ${image.status} ${image.result.slice(0, 200)}`,
      ])
      // Three independent facts, in the order the bytes travel: the store kept
      // exactly what the node streamed, and the model received an image block
      // whose reference names that stored attachment (dsh projects a block for a
      // text-only route as a handle carrying the attachment digest).
      const digest = createHash('sha256').update(PIXEL_PNG).digest('hex')
      const object = path.join(DSH_HOME, 'attachments', 'v1', 'objects', digest.slice(0, 2), digest)
      checks.push([
        fs.existsSync(object) && fs.readFileSync(object).equals(PIXEL_PNG),
        `the attachment store holds the exact node bytes at ${object}`,
      ])
      const bodies = fs
        .readdirSync(logDir)
        .filter((name) => /-request-\d+\.json$/u.test(name))
        .map((name) => fs.readFileSync(path.join(logDir, name), 'utf8'))
      checks.push([
        bodies.some((body) => body.includes(`attachment sha256:${digest.slice(0, 8)}`)),
        'the model received an image block naming the stored attachment',
      ])
      return checks
    },
  },
]

/* --------------------------------------------------------------------- runner */

/** Start one weaved node and wait until the plugin authenticated it. */
async function startNode(node, logFile, started) {
  const stream = fs.createWriteStream(logFile, { flags: 'a' })
  const child = start(WEAVED, ['--config', configOf(node), '--state-dir', stateOf(node)], {
    env: { ...process.env, HOME: homeOf(node) },
  })
  // Register before waiting: a node that stays alive but never authenticates
  // must still be killed by this scenario's finally block.
  started.push(child)
  child.stdout?.pipe(stream)
  child.stderr?.pipe(stream)
  await waitLog(logFile, 'authenticated', node.alias)
  return child
}

/** Run one scenario end to end; returns what its check needs. */
async function runScenario(scenario) {
  const logDir = path.join(LOG_ROOT, scenario.id)
  fs.rmSync(logDir, { recursive: true, force: true })
  fs.mkdirSync(logDir, { recursive: true })
  seedRoots(logDir)
  if (scenario.standard === true) seedStandard()

  const scenarioFile = path.join(logDir, 'scenario.json')
  fs.writeFileSync(scenarioFile, JSON.stringify({ steps: scenario.steps }, null, 2))
  const gate = path.join(logDir, 'gate')
  const ndjson = path.join(logDir, 'dsh.stdout.log')
  const dshErr = path.join(logDir, 'dsh.stderr.log')
  const profile = scenario.standard === true ? 'standard' : 'headless'
  const patch = scenario.standard === true ? STANDARD_PATCH : PATCH

  if (await isListening(PROVIDER_PORT)) throw new Error(`port ${PROVIDER_PORT} is already in use`)
  if (scenario.standard !== true && (await isListening(SIGIL_PORT)))
    throw new Error(`port ${SIGIL_PORT} is already in use`)

  const provider = start(
    NODE_BIN,
    [path.join(HERE, 'provider.mjs'), scenarioFile, logDir, scenario.id, String(PROVIDER_PORT)],
    {
      env: { ...process.env, E2E_GATE: gate },
    },
  )
  provider.stderr?.on('data', () => {})
  await waitPort(PROVIDER_PORT, 'provider')

  const out = fs.createWriteStream(ndjson)
  const err = fs.createWriteStream(dshErr)
  const dsh = start(DSH, ['--profile', profile, '--patch', patch, '--json', scenario.task], {
    env: {
      ...process.env,
      DSH_HOME,
      DSH_LOCAL_API_KEY: 'stub-token',
    },
  })
  dsh.stdout?.pipe(out)
  dsh.stderr?.pipe(err)
  const exited = new Promise((resolve) => dsh.on('exit', (code) => resolve(code ?? -1)))

  const startedNodes = []
  let during
  try {
    if (scenario.standard === true) {
      fs.writeFileSync(gate, 'go\n')
    } else {
      await waitPort(SIGIL_PORT, 'dsh webserver')
      for (const key of scenario.nodes) {
        const node = NODES[key]
        await startNode(node, path.join(logDir, `weaved-${key}.log`), startedNodes)
      }
      fs.writeFileSync(gate, 'go\n')
    }
    // A scenario that has to touch the live link itself (a raw WebSocket probe,
    // say) does it here: the server is up, every node is authenticated, and the
    // model's turn has not finished yet.
    during = scenario.during === undefined ? undefined : await scenario.during({ logDir })
    const code = await exited
    if (code !== 0) {
      throw new Error(`dsh exited ${code}; see ${dshErr}`)
    }
  } finally {
    // Every exit path frees the two fixed ports, or the next scenario refuses to
    // start: the nodes and the provider are killed, and a dsh that failed mid-turn
    // is killed and reaped rather than left holding the listener.
    for (const child of startedNodes) child.kill('SIGKILL')
    provider.kill('SIGKILL')
    dsh.kill('SIGKILL')
    await Promise.race([exited, sleep(5000)])
    await sleep(150)
  }

  const events = readEvents(ndjson)
  const rows = toolOutcomes(events)
  fs.writeFileSync(
    path.join(logDir, 'tool-calls.jsonl'),
    rows.length === 0 ? '' : `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
  )
  return {
    events,
    rows,
    during,
    traceDir: logDir,
    logDir,
    scenarioFile,
    text: finalText(events),
  }
}

async function main() {
  const only = process.argv.slice(2).filter((arg) => !arg.startsWith('-'))
  const known = new Set(SCENARIOS.map((scenario) => scenario.id))
  const unknown = only.filter((id) => !known.has(id))
  if (unknown.length > 0) {
    throw new Error(`unknown scenario(s): ${unknown.join(', ')}; known: ${[...known].join(', ')}`)
  }
  fs.mkdirSync(LOG_ROOT, { recursive: true })
  setupDshHome()

  const startedAt = new Date().toISOString()
  const commit = await runSync('git', ['rev-parse', 'HEAD'], { cwd: REPO })
    .then((result) => result.stdout.trim())
    .catch(() => 'unknown')
  const versionOf = async (command) => {
    try {
      const result = await runSync(command, ['--version'])
      return (result.stdout.trim() || result.stderr.trim() || 'unknown').split('\n').at(-1)
    } catch {
      return 'unknown'
    }
  }
  const dshVersion = await versionOf(DSH)
  const weavedVersion = await versionOf(WEAVED)

  const keys = {}
  for (const node of Object.values(NODES)) {
    keys[node.alias] = await ensureIdentity(node)
    writeNodeConfig(node)
  }
  writePatch(keys)
  writeStandardPatch()

  let failures = 0
  const records = []
  for (const scenario of SCENARIOS) {
    if (only.length > 0 && !only.includes(scenario.id)) continue
    const started = Date.now()
    try {
      const ctx = await runScenario(scenario)
      const checks = await scenario.check(ctx)
      // The scripted turn must have consumed exactly its steps and ended on the
      // text it was given: an exhausted script means a tool call produced an
      // extra model turn nobody planned for.
      const expected = [...scenario.steps].reverse().find((step) => step.text)?.text
      if (expected !== undefined) {
        checks.unshift([
          ctx.text === expected,
          `turn ended with ${JSON.stringify(expected)} (got ${JSON.stringify(ctx.text)})`,
        ])
      }
      const failed = checks.filter(([ok]) => !ok)
      records.push({
        id: scenario.id,
        pass: failed.length === 0,
        assertions: checks.length,
        failed: failed.map(([, detail]) => detail),
        durationMs: Date.now() - started,
        logDir: ctx.logDir,
      })
      if (failed.length === 0) {
        process.stdout.write(`PASS ${scenario.id} (${checks.length} checks)\n`)
      } else {
        failures += 1
        process.stdout.write(`FAIL ${scenario.id} (${failed.length}/${checks.length} failed)\n`)
        for (const [, detail] of failed) process.stdout.write(`     - ${detail}\n`)
        process.stdout.write(`     logs: ${path.join(LOG_ROOT, scenario.id)}\n`)
      }
    } catch (error) {
      failures += 1
      records.push({
        id: scenario.id,
        pass: false,
        assertions: 0,
        error: String(error?.stack ?? error),
        durationMs: Date.now() - started,
        logDir: path.join(LOG_ROOT, scenario.id),
      })
      process.stdout.write(`FAIL ${scenario.id} (harness error)\n`)
      process.stdout.write(`     - ${String(error?.stack ?? error)}\n`)
    }
  }

  const summary = {
    runId: RUN_ID,
    commit,
    dsh: dshVersion,
    weaved: weavedVersion,
    startedAt,
    finishedAt: new Date().toISOString(),
    root: RUN_ROOT,
    scenarios: records,
  }
  fs.writeFileSync(path.join(LOG_ROOT, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
  process.stdout.write(`\nartifacts: ${LOG_ROOT}\n`)

  process.stdout.write(
    failures === 0 ? 'all scenarios passed\n' : `${failures} scenario(s) failed\n`,
  )
  return failures === 0 ? 0 : 1
}

main().then(
  (code) => {
    killAll()
    process.exit(code)
  },
  (error) => {
    killAll()
    process.stderr.write(`${String(error?.stack ?? error)}\n`)
    process.exit(1)
  },
)
