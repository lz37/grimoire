import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'

import { MODIFY_MEMORY_DIR, launchSdk } from '../compact/dsh.ts'
import { REPO_ROOT } from '../harness/context.ts'
import { runSync, start } from '../harness/process.ts'
import { PLUGIN_DIR, configOf, stateOf, writeProfile } from '../harness/profile.ts'
import { waitLog } from '../harness/wait.ts'

import { BANK } from './memory-peer.ts'

import type { Node } from '../harness/profile.ts'

export const MODEL = 'fixture-joint'
export const PROVIDER = 'joint-script'
export const NODE = 'node:fixture'
export const WORKSPACE = 'ws:quartz'
export const RULE = 'J1_PROJECT_RULE'
const window = 131_072
const headroom = 2048
const trigger = 0.84
export const COLD_USAGE = Math.floor((window - headroom) * trigger) + 64
export const COLD_IDLE_MS = 100
const profile = 'joint-memory'
const weaved = process.env.WEAVED_BIN ?? path.join(REPO_ROOT, 'target', 'debug', 'weaved')
const dsh = process.env.DSH_BIN ?? 'dsh'

type Mode = 'strict' | 'auto'
type Client = 'a' | 'b' | 'c'

export interface Layout {
  readonly name: Client
  readonly dshHome: string
  readonly cwd: string
  readonly ws: string
  readonly wrong: string
  readonly node: Node
  readonly env: NodeJS.ProcessEnv
  readonly logDir: string
}

export function client(root: string, logDir: string, name: Client): Layout {
  const home = path.join(root, name)
  const dshHome = path.join(home, 'dsh')
  const cwd = path.join(home, 'cwd')
  const tmp = path.join(home, 'tmp')
  const ws = path.join(home, 'project')
  const wrong = path.join(home, 'unshared')
  const node = { alias: 'fixture', dir: path.join(home, 'node') }
  for (const dir of [cwd, ws, wrong, tmp, stateOf(node), logDir])
    fs.mkdirSync(dir, { recursive: true })
  const origin =
    name === 'b'
      ? 'git@repo.invalid:Fixtures/Quartz.git'
      : 'https://repo.invalid/Fixtures/Quartz.git'
  for (const [checkout, url] of [
    [ws, origin],
    [wrong, 'https://repo.invalid/Forks/Quartz.git'],
  ]) {
    const git = path.join(checkout, '.git')
    fs.mkdirSync(git)
    fs.writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/main\n')
    fs.writeFileSync(path.join(git, 'config'), `[remote "origin"]\n\turl = ${url}\n`)
  }
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), `${RULE}: keep fixture outputs local.\n`)
  fs.writeFileSync(
    path.join(ws, 'sample.txt'),
    Array.from(
      { length: 40 },
      (_, i) => `line ${i + 1} quartz evidence ${'az/by cx dw ev '.repeat(8)}\n`,
    ).join(''),
  )
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    DSH_HOME: dshHome,
    TMPDIR: tmp,
    DSH_TELEMETRY_DISABLED: '1',
    DSH_LOCAL_API_KEY: 'fixture-model-key',
  }
  return { name, dshHome, cwd, ws, wrong, node, env, logDir }
}

// Publish the Sigil port and observe actual closers even after SDK delivery stops.
const observer = `import { appendFileSync, writeFileSync } from 'node:fs';
export const inject = ['webServer', 'grimoireHost'];
export function apply(ctx, { file, events }) {
  ctx.on('agent/created', ({ agent }) => {
    agent.ctx.on('session/event', (session, event) => {
      if (event.type === 'compaction/end') {
        const { seq, data: { compactionId, error } } = event;
        appendFileSync(events, JSON.stringify({ sessionId: session.id, seq, compactionId, error }) + '\\n');
      }
    });
  });
  writeFileSync(file, ctx.webServer.getOrigin(), { flag: 'wx' });
}`

function executable(name: string): string {
  assert(process.env.PATH, 'PATH is required')
  for (const dir of process.env.PATH.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue
    const file = path.join(dir, name)
    try {
      fs.accessSync(file, fs.constants.X_OK)
      return file
    } catch {
      // Try the next PATH entry.
    }
  }
  throw new Error(`Missing ${name} on PATH`)
}

export async function boot(
  layout: Layout,
  count: number,
  mode: Mode,
  llm: string,
  memory: string,
  sourceKey: string,
) {
  const { name, dshHome, cwd, ws, node, env, logDir } = layout
  const identity = path.join(stateOf(node), 'identity.toml')
  if (!fs.existsSync(identity)) {
    const init = await runSync(
      weaved,
      [
        'init',
        '--sigil',
        'ws://127.0.0.1:1/sigil',
        '--name',
        node.alias,
        '--state-dir',
        stateOf(node),
      ],
      { env, cwd, timeout: 10_000 },
    )
    assert.equal(init.code, 0, init.stderr)
  }
  const key = /public_key\s*=\s*"([^"]+)"/u.exec(fs.readFileSync(identity, 'utf8'))?.[1]
  assert(key, 'weaved did not issue a public key')
  writeProfile({
    dshHome,
    name: profile,
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app', 'dsh-grimoire'],
    generator: 'e2e/src/joint/host.ts',
    patchBody: '[]\n',
    linkPlugin: true,
  })
  const modules = path.join(dshHome, 'profiles', profile, 'node_modules')
  const modify = path.join(modules, 'dsh-modify-memory')
  if (!fs.existsSync(modify)) fs.symlinkSync(MODIFY_MEMORY_DIR, modify, 'dir')
  const fixture = path.join(modules, 'joint-sigil-port')
  fs.mkdirSync(fixture, { recursive: true })
  fs.writeFileSync(
    path.join(fixture, 'package.json'),
    JSON.stringify({ name: 'joint-sigil-port', type: 'module', main: 'index.js' }),
  )
  fs.writeFileSync(path.join(fixture, 'index.js'), observer)
  const portFile = path.join(cwd, `origin-${count}`)
  const events = path.join(logDir, `compaction-boot-${count}.ndjson`)
  const patch = path.join(cwd, 'joint.patch.yml')
  fs.writeFileSync(
    patch,
    JSON.stringify([
      { id: 'agent-preset-registry', disabled: false, config: { default: 'grimoire' } },
      // Match dsh's preset-enabled composition: these services belong to the selected preset.
      { id: 'compaction-basic', disabled: true },
      { id: 'command-compact', disabled: true },
      { id: 'tool-result-pruner', disabled: true },
      { id: 'workspace-dependencies', disabled: true },
      { id: 'agent-default-model', config: { provider: PROVIDER, model: MODEL } },
      {
        id: 'llm-pi-ai',
        config: {
          providers: {
            [PROVIDER]: {
              displayName: 'Joint loopback',
              api: 'openai-responses',
              baseURL: llm,
              apiKeyEnv: 'DSH_LOCAL_API_KEY',
              models: [
                { id: MODEL, name: MODEL, contextWindow: window, maxTokens: 1024, input: ['text'] },
              ],
            },
          },
        },
      },
      {
        id: 'dsh-grimoire',
        config: {
          trusted: [{ name: node.alias, key }],
          lsp: { configHints: false },
          codeMode: { enabled: true, isolation: 'stdio' },
          preset: {
            modifyMemory: {
              mode,
              allowSummary: true,
              retainTokens: 128,
              summaryTokens: 256,
              // Keep the initial stored-result preview; only the pressure pass excerpts it.
              maxResultTokens: 16_000,
              headroomTokens: headroom,
              trigger,
              coldTarget: 0.839,
              coldAfterMs: COLD_IDLE_MS,
            },
          },
          memory: {
            provider: 'hindsight',
            delivery: 'durable',
            options: {
              url: memory,
              bank: BANK,
              namespace: 'joint-test',
              writer: name,
              sourceKey,
              apiKey: name,
              timeoutMs: 3000,
            },
          },
        },
      },
      {
        insert: [
          {
            id: 'host-webserver',
            name: '@deepseek-ai/dsh-host-webserver',
            config: { host: '127.0.0.1', port: 0 },
          },
          { id: 'joint-sigil-port', name: 'joint-sigil-port', config: { file: portFile, events } },
        ],
      },
    ]),
  )
  const sdk = launchSdk({ dsh, profile, patchPath: patch, cwd, env, logDir, boot: count })
  try {
    await sdk.initialize({ cwd, provider: PROVIDER, model: MODEL })
    await waitLog(portFile, 'http://127.0.0.1:', `${name} Sigil listener`, 10_000)
    const origin = new URL(fs.readFileSync(portFile, 'utf8'))
    assert.equal(origin.hostname, '127.0.0.1')
    origin.protocol = 'ws:'
    origin.pathname = '/sigil'
    fs.writeFileSync(
      configOf(node),
      [
        `name = ${JSON.stringify(node.alias)}`,
        `sigil = ${JSON.stringify(origin.href)}`,
        `machine = ${JSON.stringify('joint-' + name)}`,
        'global_shell = true',
        '[environment]',
        'direnv = false',
        '[shells]',
        `bash = ${JSON.stringify(executable('bash'))}`,
        `sh = ${JSON.stringify(executable('sh'))}`,
      ].join('\n'),
    )
    const log = path.join(logDir, `weaved-${count}.log`)
    const fd = fs.openSync(log, 'w')
    const child = start(weaved, ['--config', configOf(node), '--state-dir', stateOf(node)], {
      cwd: ws,
      env,
      stdio: ['ignore', fd, fd],
    })
    fs.closeSync(fd)
    const closed = once(child, 'close')
    const stopNode = async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      await closed
    }
    try {
      await waitLog(log, 'authenticated', `${name} weaved`, 10_000)
    } catch (error) {
      await stopNode()
      throw error
    }
    return {
      sdk,
      events,
      async close() {
        await sdk.kill()
        await stopNode()
      },
    }
  } catch (error) {
    await sdk.kill()
    throw error
  }
}

export function requireBuilds() {
  for (const entry of [
    path.join(PLUGIN_DIR, 'lib', 'index.js'),
    path.join(MODIFY_MEMORY_DIR, 'lib', 'index.js'),
    weaved,
  ]) {
    assert(fs.existsSync(entry), `Missing built E2E prerequisite: ${entry}`)
  }
}
