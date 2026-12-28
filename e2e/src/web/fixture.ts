import fs from 'node:fs'
import path from 'node:path'

import { PACKAGE_ROOT, REPO_ROOT } from '../harness/context.ts'
import { runSync } from '../harness/process.ts'
import { configOf, homeOf, sigilUrl, stateOf, writeProfile } from '../harness/profile.ts'
import { sandboxClosure } from '../net/egress-isolated.ts'

import { MCP_SERVER, webTurns } from './scenarios.ts'

import type { Node } from '../harness/profile.ts'
import type { Endpoint } from '../net/endpoint.ts'

export const WEB_PORT = 23781
export const PROVIDER_PORT = 23782
export const DSH_VERSION = '0.4.0-rc.1'
const model = 'grimoire-smoke'

function review(directory: string, source: string) {
  const skill = path.join(directory, '.agents', 'skills', 'review')
  const commands = path.join(directory, '.agents', 'commands')
  const frontMatter = `---\nname: review\ndescription: Review from ${source}\n---\n`
  fs.mkdirSync(skill, { recursive: true })
  fs.mkdirSync(commands, { recursive: true })
  fs.writeFileSync(path.join(skill, 'SKILL.md'), `${frontMatter}${source}_SKILL\n`)
  fs.writeFileSync(
    path.join(commands, 'review.md'),
    `${frontMatter}${source}_COMMAND\n$ARGUMENTS\n`,
  )
}

export function fixture(scratch: string) {
  const directory = fs.lstatSync(scratch)
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || directory.mode & 0o077) {
    throw new Error('Use an empty scratch directory owned by this user with mode 0700')
  }
  if (fs.readdirSync(scratch).length > 0) throw new Error('The scratch directory must be empty')
  scratch = fs.realpathSync(scratch)
  const runtime = path.join(scratch, 'runtime')
  const evidence = path.join(scratch, 'evidence')
  const control = path.join(scratch, 'control')
  const hostHome = path.join(runtime, 'host')
  const dshHome = path.join(runtime, 'dsh-home')
  const a = { alias: 'web-a', dir: path.join(runtime, 'web-a') }
  const b = { alias: 'web-b', dir: path.join(runtime, 'web-b') }
  const projects = {
    alpha: { node: a.alias, path: path.join(homeOf(a), 'projects', 'alpha') },
    beta: { node: b.alias, path: path.join(homeOf(b), 'projects', 'beta') },
    gamma: { node: a.alias, path: path.join(homeOf(a), 'projects', 'gamma') },
  }
  fs.mkdirSync(hostHome, { recursive: true })
  fs.mkdirSync(evidence)
  fs.mkdirSync(control)
  review(homeOf(a), 'WEB_A_NODE')
  review(homeOf(b), 'WEB_B_NODE')
  for (const [name, project] of Object.entries(projects)) {
    const mark = name.toUpperCase()
    review(project.path, `${mark}_WS`)
    const notes = path.join(project.path, 'notes')
    fs.mkdirSync(notes)
    fs.writeFileSync(path.join(notes, 'reference.txt'), `${mark}_REFERENCE_BODY_NOT_UPLOADED\n`)
  }
  fs.writeFileSync(path.join(projects.alpha.path, 'answer.txt'), 'BROKEN\n')
  fs.writeFileSync(
    path.join(control, 'turns.json'),
    JSON.stringify(webTurns(projects.alpha.path, projects.gamma.path), null, 2) + '\n',
  )
  return { scratch, runtime, evidence, control, hostHome, dshHome, a, b, projects }
}

export function installMcp(alpha: string, peer: Endpoint) {
  const mcpServers = { [MCP_SERVER]: peer.config }
  fs.writeFileSync(path.join(alpha, '.mcp.json'), JSON.stringify({ mcpServers }, null, 2) + '\n')
}

export async function seedNode(node: Node, weaved: string, env: NodeJS.ProcessEnv) {
  const url = sigilUrl(WEB_PORT)
  fs.mkdirSync(stateOf(node))
  fs.writeFileSync(
    configOf(node),
    `name = ${JSON.stringify(node.alias)}
sigil = ${JSON.stringify(url)}
description = "Synthetic ${node.alias} node"
machine = ${JSON.stringify(node.alias)}
global_shell = true

[environment]
direnv = false

[shells]
bash = "/bin/bash"
sh = "/bin/sh"
default_workdir = ${JSON.stringify(homeOf(node))}
`,
  )
  const initialized = await runSync(
    weaved,
    [
      'init',
      '--sigil',
      url,
      '--name',
      node.alias,
      '--config',
      configOf(node),
      '--state-dir',
      stateOf(node),
    ],
    { cwd: homeOf(node), env, timeout: 10_000, killSignal: 'SIGKILL' },
  )
  const nodeId = /^node id ([\da-f-]+)$/mu.exec(initialized.stderr)?.[1]
  const publicKey = /^(ed25519:[\da-f]{64})$/mu.exec(initialized.stderr)?.[1]
  if (initialized.code !== 0 || !nodeId || !publicKey) {
    throw new Error(`Could not create the isolated identity for ${node.alias}`)
  }
  return {
    name: node.alias,
    key: publicKey,
    nodeId,
    target: `node:${node.alias}`,
    home: homeOf(node),
  }
}

export function compose(dshHome: string, trusted: readonly { name: string; key: string }[]) {
  const preset = fs.readFileSync(path.join(PACKAGE_ROOT, 'fixtures', 'preset-grimoire.yml'), 'utf8')
  const config = {
    trusted: trusted.map(({ name, key }) => ({ name, key })),
    lsp: { configHints: false },
  }
  writeProfile({
    dshHome,
    name: 'web',
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
    generator: 'e2e/src/web/fixture.ts',
    linkPlugin: true,
    patchBody: `${preset}
- id: dsh-grimoire
  config: ${JSON.stringify(config)}
- id: desktop-product-telemetry
  disabled: true
- id: product-analytics
  disabled: true
- id: session-telemetry-otel
  disabled: true
- id: llm-pi-ai
  config:
    providers:
      local:
        displayName: Web fixture (loopback)
        api: openai-completions
        baseURL: http://127.0.0.1:${PROVIDER_PORT}/v1
        apiKeyEnv: DSH_LOCAL_API_KEY
        compat: { supportsUsageInStreaming: false, maxTokensField: max_tokens }
        models:
          - id: ${model}
            name: Grimoire smoke
            contextWindow: 32768
            maxTokens: 2048
            input: [text]
- id: agent-default-model
  config: { provider: local, model: ${model} }
- id: auxiliary-model-session-title
  config: { model: primary }
`,
  })
}

function executable(name: string) {
  if (path.isAbsolute(name)) return fs.realpathSync(name)
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue
    const candidate = path.join(dir, name)
    const entry = fs.statSync(candidate, { throwIfNoEntry: false })
    if (entry?.isFile() && entry.mode & 0o111) return fs.realpathSync(candidate)
  }
  throw new Error(`Cannot locate ${name} in PATH`)
}

/** Node filesystem and PID isolation; retain loopback for real Sigil and MCP traffic. */
export function nodeSandbox() {
  const weaved = fs.realpathSync(
    process.env.WEAVED_BIN ?? path.join(REPO_ROOT, 'target', 'debug', 'weaved'),
  )
  const bash = executable(process.env.E2E_BASH ?? 'bash')
  const sh = executable(process.env.E2E_SH ?? 'sh')
  const store = sandboxClosure(
    { bash, sh, node: process.execPath, curl: executable('curl') },
    weaved,
  )
  const base = [
    '--unshare-user',
    '--unshare-pid',
    '--unshare-ipc',
    '--cap-drop',
    'ALL',
    '--die-with-parent',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    ...store.flatMap((item) => ['--ro-bind', item, item]),
    '--ro-bind',
    weaved,
    '/weaved',
    '--symlink',
    bash,
    '/bin/bash',
    '--symlink',
    sh,
    '/bin/sh',
  ]
  return {
    weaved,
    argv(node: Node) {
      const home = homeOf(node)
      return [
        ...base,
        '--bind',
        home,
        home,
        '--bind',
        stateOf(node),
        '/state',
        '--ro-bind',
        configOf(node),
        '/fixture/weaved.toml',
        '--chdir',
        home,
        '--',
        '/weaved',
        '--config',
        '/fixture/weaved.toml',
        '--state-dir',
        '/state',
      ]
    },
  }
}
