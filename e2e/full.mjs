#!/usr/bin/env node
// Full E2E: real dsh, real weaved, and the real model behind LiteLLM.
//
// The static suite (e2e/mode/run.mjs) scripts the model so a turn is exact. This
// run does the opposite on purpose: the model is `deepseek-v4.1-flash` through the
// LiteLLM gateway, the prompt is a checklist, and the assertions are about which
// tools the model actually reached and what came back. Nothing here reads a
// secret: the gateway URL and key come from the environment, exactly as the
// deployment profile declares them.
//
// Required environment:
//   LITELLM_BASE_URL   gateway base URL (no /v1 suffix)
//   LITELLM_API_KEY    gateway key
// Optional:
//   GRIMOIRE_E2E_MODEL default deepseek-v4.1-flash
//   GRIMOIRE_E2E_PORT  dsh webserver port, default 43841
//   WEAVED_BIN         default <repo>/target/debug/weaved
//   DSH_BIN            default `dsh` on PATH
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const RUN_ID = process.env.GRIMOIRE_E2E_RUN_ID ?? new Date().toISOString().replace(/[:.]/gu, '-')
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'grimoire-full-e2e-'))
const DSH_HOME = path.join(RUN_ROOT, 'dsh-home')
const LOG_ROOT = path.join(REPO, 'e2e/artifacts', RUN_ID)
const DSH = process.env.DSH_BIN ?? 'dsh'
const WEAVED = process.env.WEAVED_BIN ?? path.join(REPO, 'target/debug/weaved')
const PORT = Number(process.env.GRIMOIRE_E2E_PORT ?? 43841)
const MODEL = process.env.GRIMOIRE_E2E_MODEL ?? 'deepseek-v4.1-flash'
// The pi-ai provider appends `/v1/messages`, so the profile's base URL must not
// already end in `/v1` (a `/v1/v1/messages` request 404s).
const BASE_URL = (() => {
  const raw = process.env.LITELLM_BASE_URL
  if (raw === undefined) return undefined
  return raw.replace(/\/+$/u, '').replace(/\/v1$/u, '')
})()
const API_KEY = process.env.LITELLM_API_KEY

if (BASE_URL === undefined || API_KEY === undefined) {
  console.error('LITELLM_BASE_URL and LITELLM_API_KEY are required')
  process.exit(2)
}

const NODE = { alias: 'full-node', dir: path.join(RUN_ROOT, 'node') }
const ROOT = path.join(NODE.dir, 'root')
const STATE = path.join(NODE.dir, 'state')
const HOME = path.join(NODE.dir, 'home')
const CONFIG = path.join(NODE.dir, 'weaved.toml')
const WORKSPACE = 'proj'
const children = new Set()

function start(command, args, options) {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options })
  children.add(child)
  child.on('exit', () => children.delete(child))
  return child
}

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

function isListening(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

async function waitPort(port, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isListening(port)) return
    await sleep(100)
  }
  throw new Error(`${label} never listened on ${port}`)
}

async function waitLog(file, needle, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(needle)) return
    await sleep(100)
  }
  throw new Error(`${label} never logged ${needle}`)
}

function runSync(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => (stdout += chunk))
    child.stderr?.on('data', (chunk) => (stderr += chunk))
    child.on('exit', (code) => resolve({ code, stdout, stderr }))
  })
}

/** Create the node identity once and return its public key. */
async function ensureIdentity() {
  fs.mkdirSync(STATE, { recursive: true })
  fs.mkdirSync(HOME, { recursive: true })
  const identity = path.join(STATE, 'identity.toml')
  if (!fs.existsSync(identity)) {
    const result = await runSync(WEAVED, [
      'init',
      '--sigil',
      `ws://127.0.0.1:${PORT}/sigil`,
      '--name',
      NODE.alias,
      '--state-dir',
      STATE,
    ])
    if (result.code !== 0) throw new Error(`weaved init failed: ${result.stderr}`)
  }
  const match = /public_key\s*=\s*"([^"]+)"/u.exec(fs.readFileSync(identity, 'utf8'))
  if (match === null) throw new Error(`${identity} carries no public_key`)
  return match[1]
}

function writeNodeConfig() {
  fs.writeFileSync(
    CONFIG,
    [
      `name = "${NODE.alias}"`,
      `sigil = "ws://127.0.0.1:${PORT}/sigil"`,
      `description = "full e2e node ${NODE.alias}"`,
      'machine = "e2e-lab"',
      'global_shell = true',
      '',
      '[environment]',
      'direnv = false',
      '',
      '[shells]',
      'bash = "/bin/bash"',
      'sh = "/bin/sh"',
      '',
    ].join('\n'),
  )
}

/** The profile: one bundle with the plugin, and the gateway as the model. */
function setupDshHome() {
  const profile = path.join(DSH_HOME, 'profiles', 'full')
  const modules = path.join(profile, 'node_modules')
  fs.mkdirSync(modules, { recursive: true })
  fs.writeFileSync(
    path.join(profile, 'package.json'),
    `${JSON.stringify(
      {
        name: 'dsh-profile-full',
        private: true,
        dependencies: { 'dsh-grimoire': `link:${path.join(REPO, 'packages', 'dsh-grimoire')}` },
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
  fs.writeFileSync(path.join(profile, 'cordis.yml'), '# Generated by e2e/full.mjs.\n[]\n')
  fs.writeFileSync(
    path.join(profile, 'cordis.patch.yml'),
    `# Generated by e2e/full.mjs.
- insert:
    - id: host-webserver
      name: "@deepseek-ai/dsh-host-webserver"
      config:
        host: 127.0.0.1
        port: ${PORT}
`,
  )
  fs.writeFileSync(path.join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
  const link = path.join(modules, 'dsh-grimoire').replace(`${DSH_HOME}/profiles/full/`, '')
  fs.rmSync(path.join(modules, 'dsh-grimoire'), { recursive: true, force: true })
  fs.symlinkSync(
    path.join(REPO, 'packages', 'dsh-grimoire'),
    path.join(modules, 'dsh-grimoire'),
    'dir',
  )
  void link
  fs.writeFileSync(path.join(RUN_ROOT, 'patch.yml'), patch(process.env.GRIMOIRE_E2E_KEY ?? ''))
}

/** The overlay: the trusted key, no config hints, and the gateway provider. */
function patch(key) {
  return `# Generated by e2e/full.mjs.
- id: dsh-grimoire
  config:
    trusted:
      - name: ${NODE.alias}
        key: "${key}"
    lsp:
      configHints: false

- insert:
    - id: grimoire-mode
      name: 'dsh-grimoire/mode'
      config:
        preset: '*'

- id: llm-pi-ai
  config:
    providers:
      litellm:
        displayName: LiteLLM
        apiKeyEnv: LITELLM_API_KEY
        api: anthropic-messages
        baseURL: ${BASE_URL}
        models:
          - id: ${MODEL}
            contextWindow: 1000000
            maxTokens: 384000
            input: [text, image]
            reasoningEfforts:
              low: low
              high: high
              max: max

- id: agent-default-model
  config:
    provider: litellm
    model: ${MODEL}
    reasoningEffort: max
`
}

/** What the model is asked to do; every line maps to a check below. */
const TASK = (root) =>
  [
    'Work on the node called ' +
      NODE.alias +
      '. Do these steps in order and use the tools, not your imagination:',
    `1. List the nodes, then open the workspace at ${root} named ${WORKSPACE}, then anchor to that node and workspace.`,
    `2. read ${root}/notes.txt, then write a new file ${root}/cycle.txt with "alpha\\n", then edit it to "beta", then read it back.`,
    '3. Use glob for "*.txt" and grep for "beta" under the workspace.',
    '4. Run `printf "fg-ok\\n"` in the workspace with shell, then start `sleep 5` in the background.',
    '5. Read the background job with result using selector ["-20"], then list the jobs and kill it.',
    '6. Write a global file named AGENTS.md with the text "# full e2e", then read it back.',
    'When every step succeeded, reply with the single line ALL-COMPLETE.',
  ].join('\n')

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

/** Every tool name the turn called, in order. */
function toolNames(events) {
  return events.filter((event) => event.type === 'tool_call').map((event) => event.tool)
}

async function main() {
  fs.mkdirSync(LOG_ROOT, { recursive: true })
  fs.mkdirSync(ROOT, { recursive: true })
  fs.writeFileSync(path.join(ROOT, 'notes.txt'), 'hello from the full e2e node\n')
  fs.writeFileSync(path.join(ROOT, 'alpha.txt'), 'alpha line\n')
  fs.writeFileSync(path.join(ROOT, 'beta.txt'), 'beta line\n')

  if (await isListening(PORT)) throw new Error(`port ${PORT} is already in use`)
  const key = await ensureIdentity()
  writeNodeConfig()
  process.env.GRIMOIRE_E2E_KEY = key
  setupDshHome()

  const logDir = LOG_ROOT
  const nodeLog = path.join(logDir, 'weaved.log')
  const stream = fs.createWriteStream(nodeLog, { flags: 'a' })
  const node = start(WEAVED, ['--config', CONFIG, '--state-dir', STATE], {
    env: { ...process.env, HOME },
  })
  node.stdout?.pipe(stream)
  node.stderr?.pipe(stream)

  const ndjson = path.join(logDir, 'dsh.stdout.log')
  const dshErr = path.join(logDir, 'dsh.stderr.log')
  const out = fs.createWriteStream(ndjson)
  const err = fs.createWriteStream(dshErr)
  const dsh = start(
    DSH,
    ['--profile', 'full', '--patch', path.join(RUN_ROOT, 'patch.yml'), '--json', TASK(ROOT)],
    {
      env: { ...process.env, DSH_HOME, LITELLM_API_KEY: API_KEY, LITELLM_BASE_URL: BASE_URL },
    },
  )
  dsh.stdout?.pipe(out)
  dsh.stderr?.pipe(err)

  let code = null
  try {
    await waitPort(PORT, 'dsh webserver')
    await waitLog(nodeLog, 'authenticated', NODE.alias)
    code = await new Promise((resolve) => dsh.on('exit', (status) => resolve(status ?? -1)))
  } finally {
    node.kill('SIGKILL')
    dsh.kill('SIGKILL')
    await sleep(200)
  }

  const events = readEvents(ndjson)
  const names = toolNames(events)
  const called = new Set(names)
  const required = ['node', 'workspace', 'anchor', 'read', 'write', 'edit', 'glob', 'grep', 'shell']
  const checks = [
    [code === 0, `dsh exited ${code}`],
    [called.has('node'), `node was called: ${names.join(', ')}`],
    [called.has('workspace'), 'workspace was called'],
    [called.has('anchor'), 'anchor was called'],
    [called.has('read'), 'read was called'],
    [called.has('write'), 'write was called'],
    [called.has('edit'), 'edit was called'],
    [called.has('glob'), 'glob was called'],
    [called.has('grep'), 'grep was called'],
    [called.has('shell'), 'shell was called'],
    [called.has('result'), 'result was called (job output)'],
    [called.has('job'), 'job was called (list or kill)'],
    [called.has('global'), 'global was called'],
    [required.every((name) => called.has(name)), 'every required tool was reached'],
  ]

  const summary = checks.map(([ok, label]) => `${ok ? 'PASS' : 'FAIL'} ${label}`).join('\n')
  fs.writeFileSync(path.join(LOG_ROOT, 'summary.txt'), `${summary}\n\ntools: ${names.join(', ')}\n`)
  console.log(summary)
  console.log(`artifact: ${LOG_ROOT}`)
  process.exit(checks.every(([ok]) => ok) ? 0 : 1)
}

await main()
