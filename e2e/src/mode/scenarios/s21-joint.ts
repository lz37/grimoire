import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { object } from '../../harness/arguments.ts'
import { PACKAGE_ROOT } from '../../harness/context.ts'
import { readNdjson, terminalFinal } from '../../harness/events.ts'
import { correlatedResults, messageText, parseJsonObject } from '../../harness/scripted.ts'
import { CONTEXT, NODES, ROOT_A } from '../config.ts'
import { put } from '../fixtures.ts'
import { jointCodeModeConfig, kernelBackendOf } from '../joint.ts'

import type { ProviderEntry } from '../../harness/events.ts'
import type { RawMessage } from '../../harness/scripted.ts'
import type { Check, Scenario, Step } from '../scenario.ts'

const id = 's21-joint'
const nodeA = `node:${NODES.a.alias}`
const wsJoint = 'ws:joint'
const wsOther = 'ws:other'
const OTHER_ROOT = path.join(NODES.a.dir, 'root-other')
const MCP_SERVER = 'joint-svc'
const LSP_SERVER = 'joint-lsp'
const NODE_MCP_SERVER = 'joint-node'
const FIXTURE_DIR = path.join(PACKAGE_ROOT, 'fixtures', 'joint')
const MCP_FIXTURE = path.join(FIXTURE_DIR, 'mcp.mjs')
const LSP_FIXTURE = path.join(FIXTURE_DIR, 'lsp.mjs')
const LOG_DIR = path.join(CONTEXT.logRoot, id)
const BARRIER_DIR = path.join(CONTEXT.runRoot, 'joint-barriers')
const DIRENV_BIN = path.join(CONTEXT.runRoot, 'joint-fixtures', 'fake-direnv')
const DIRENV_LOG = path.join(LOG_DIR, 'joint-direnv.log')
const MCP_JOINT_TRACE = path.join(LOG_DIR, 'mcp-joint.ndjson')
const MCP_OTHER_TRACE = path.join(LOG_DIR, 'mcp-other.ndjson')
const MCP_NODE_TRACE = path.join(LOG_DIR, 'mcp-node.ndjson')
const LSP_JOINT_TRACE = path.join(LOG_DIR, 'lsp-joint.ndjson')
const LSP_OTHER_TRACE = path.join(LOG_DIR, 'lsp-other.ndjson')
const RELEASE_FILE = path.join(ROOT_A, 'joint-bg-release')

const barrier = (name: string): string => path.join(BARRIER_DIR, name)
const B_READY = barrier('b-ready')
const C_READY = barrier('c-ready')
const D_READY = barrier('d-ready')
const P1_RESET_DONE = barrier('p1-reset-done')
const P1_B_CHECKED = barrier('p1-b-checked')
const P2A_DONE = barrier('p2a-done')
const P2B_B_LSP_USED = barrier('p2b-b-lsp-used')
const P2_LSP_PENDING = barrier('p2-lsp-pending')
const P2_LSP_PROBED = barrier('p2-lsp-probed')
const P2_B_APPROVED = barrier('p2-b-approved')
const P2_LSP_COMPLETED = barrier('p2-lsp-completed')
const B_NODE_MCP_USED = barrier('b-node-mcp-used')
const NODE_RELOAD_PENDING = barrier('node-reload-pending')
const NODE_RELOAD_DONE = barrier('node-reload-done')
const B_PHASE3_READY = barrier('b-phase3-ready')
const WS_PENDING = barrier('ws-pending')
const REQUEST_ID_FILE = barrier('request-id')
const C_PROXY_DONE = barrier('c-proxy-done')
const B_DEFERRED = barrier('b-deferred')
const B_REJECTED = barrier('b-rejected')
const WS_PENDING2 = barrier('ws-pending2')
const RELOAD_COMPLETED = barrier('reload-completed')

const childTaskB = 'Joint agent B: hold the shared workspace shell and real services.'
const childTaskC = 'Joint agent C: hold only the shared workspace lease.'
const childTaskD = 'Joint agent D: use same-named services in the other workspace.'
const task = 'Run the joint workflow across a shared workspace, real services and isolated kernels.'

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

const A_INITIAL = [
  'export JOINT_A_MARK=a-old',
  'cd sub',
  `printf 'a-initial pid=%s cwd=%s mark=%s env=%s\\n' "$$" "$PWD" "\${JOINT_A_MARK-unset}" "\${JOINT_ENV-unset}"`,
].join('\n')
const A_CHECK_RESET = `printf 'a-after-reset pid=%s cwd=%s mark=%s env=%s\\n' "$$" "$PWD" "\${JOINT_A_MARK-unset}" "\${JOINT_ENV-unset}"`
const A_SET_STATE = [
  'export JOINT_A_MARK=a-phase3',
  'cd sub',
  `printf 'a-p3 pid=%s cwd=%s mark=%s env=%s\\n' "$$" "$PWD" "\${JOINT_A_MARK-unset}" "\${JOINT_ENV-unset}"`,
].join('\n')
const A_CHECK_FINAL = `printf 'a-final pid=%s cwd=%s mark=%s env=%s\\n' "$$" "$PWD" "\${JOINT_A_MARK-unset}" "\${JOINT_ENV-unset}"`
const B_INITIAL = [
  'export JOINT_B_MARK=b-original',
  'cd sub',
  `printf 'b-initial pid=%s cwd=%s mark=%s env=%s\\n' "$$" "$PWD" "\${JOINT_B_MARK-unset}" "\${JOINT_ENV-unset}"`,
].join('\n')
const B_CHECK_PRIVATE = `printf 'b-after-private-reset pid=%s cwd=%s mark=%s env=%s\\n' "$$" "$PWD" "\${JOINT_B_MARK-unset}" "\${JOINT_ENV-unset}"`
const B_CHECK_NODE = `printf 'b-after-node-reload pid=%s cwd=%s mark=%s env=%s\\n' "$$" "$PWD" "\${JOINT_B_MARK-unset}" "\${JOINT_ENV-unset}"`
const B_CHECK_WS = `printf 'b-after-ws-reload pid=%s cwd=%s mark=%s env=%s\\n' "$$" "$PWD" "\${JOINT_B_MARK-unset}" "\${JOINT_ENV-unset}"`
const B_BG_COMMAND = [
  `printf 'job-start env=%s cwd=%s pid=%s\\n' "\${JOINT_ENV-unset}" "$PWD" "$$"`,
  `for i in $(seq 1 1200); do [ -f ${shellQuote(RELEASE_FILE)} ] && break; sleep 0.05; done`,
  `if [ -f ${shellQuote(RELEASE_FILE)} ]; then printf 'job-done env=%s cwd=%s\\n' "\${JOINT_ENV-unset}" "$PWD"; else printf 'job-timeout\\n'; fi`,
].join('\n')
const B_RELEASE_COMMAND = "printf 'go\\n' > joint-bg-release"
const D_INITIAL = [
  'export JOINT_D_MARK=d-original',
  'cd sub',
  `printf 'd-initial pid=%s cwd=%s mark=%s env=%s\\n' "$$" "$PWD" "\${JOINT_D_MARK-unset}" "\${JOINT_ENV-unset}"`,
].join('\n')
const D_CHECK = `printf 'd-after pid=%s cwd=%s mark=%s env=%s\\n' "$$" "$PWD" "\${JOINT_D_MARK-unset}" "\${JOINT_ENV-unset}"`
const A_NODE_READ = `printf 'direnv-lines=%s scribe-env=%s\\n' "$(wc -l < ${shellQuote(DIRENV_LOG)})" "$(env | grep -c '^SCRIBE_' || true)"`
const A_WRITE_ENVRC = "printf 'export JOINT_ENV=env-v2\\n' > .envrc"

const CODE_DEFINE = [
  "const jointKernelMark = 'kernel-joint-v1'",
  'let jointCounter = 1',
  `const jointTarget = target(${JSON.stringify(wsJoint)})`,
  'return { mark: jointKernelMark, counter: jointCounter, globals: [typeof process, typeof require, typeof fetch] }',
].join('\n')
const CODE_VERIFY = [
  'jointCounter += 1',
  `const kernelReceipt = await jointTarget.shell({ command: "echo kernel-env=$JOINT_ENV", timeout_ms: 10000 })`,
  'return { mark: jointKernelMark, counter: jointCounter, stdout: kernelReceipt.stdout, exit: kernelReceipt.exit_code }',
].join('\n')

const tool = (name: string, args: Record<string, unknown>): Step => ({ tool: name, args })
const transform = (name: string, input: Record<string, unknown>): Step => ({
  transform: name,
  input,
})
const barrierWith = (
  input: Record<string, unknown>,
  call: { readonly tool: string; readonly args?: Record<string, unknown> },
): Step => transform('jointBarrier', { ...input, call })
const mcpEnv = (target: string): Step =>
  tool('mcp_tool_call', {
    target,
    server: target === nodeA ? NODE_MCP_SERVER : MCP_SERVER,
    tool: 'env',
    arguments: {},
    timeout_ms: 10000,
  })
const hover = (target: string): Step =>
  tool('lsp_diagnostics', { target, path: 'src/sample.rs', timeout_ms: 30000 })
const reloadWsAll = (reason?: string): Step =>
  tool('reload', {
    target: wsJoint,
    component: 'all',
    ...(reason === undefined ? {} : { reason }),
    timeout_ms: 20000,
  })

function nodeConfigAppend(): string {
  return `\n[mcp.servers.${NODE_MCP_SERVER}]\ncommand = ${JSON.stringify(CONTEXT.nodeBin)}\nargs = [${JSON.stringify(MCP_FIXTURE)}, ${JSON.stringify(MCP_NODE_TRACE)}, "node"]\n`
}

const parentSteps: readonly Step[] = [
  tool('ws_open', { target: nodeA, path: ROOT_A, name: 'joint' }),
  tool('ws_open', { target: nodeA, path: OTHER_ROOT, name: 'other' }),
  tool('subagent', {
    description: 'Joint B',
    prompt: childTaskB,
    default_target: wsJoint,
    permissions: { allow: [wsJoint, nodeA] },
  }),
  tool('subagent', {
    description: 'Joint C',
    prompt: childTaskC,
    default_target: wsJoint,
    permissions: { allow: [wsJoint, nodeA] },
  }),
  tool('subagent', {
    description: 'Joint D',
    prompt: childTaskD,
    default_target: wsOther,
    permissions: { allow: [wsOther] },
  }),
  barrierWith(
    { wait: [B_READY, C_READY, D_READY] },
    {
      tool: 'shell',
      args: { target: wsJoint, workdir: '.', command: A_INITIAL, timeout_ms: 15000 },
    },
  ),
  tool('reload', { target: wsJoint, component: 'shell', timeout_ms: 20000 }),
  tool('shell', { target: wsJoint, workdir: '.', command: A_CHECK_RESET, timeout_ms: 15000 }),
  barrierWith(
    { signal: [P1_RESET_DONE], wait: [P1_B_CHECKED] },
    {
      tool: 'lsp_diagnostics',
      args: { target: wsJoint, path: 'src/sample.rs', timeout_ms: 30000 },
    },
  ),
  tool('reload', { target: wsJoint, component: 'lsp', server: LSP_SERVER, timeout_ms: 20000 }),
  barrierWith(
    { waitLines: [{ file: LSP_JOINT_TRACE, lines: 2 }], signalAfter: [P2A_DONE] },
    {
      tool: 'get_default_target',
      args: {},
    },
  ),
  barrierWith(
    { wait: [P2B_B_LSP_USED] },
    {
      tool: 'reload',
      args: { target: wsJoint, component: 'lsp', server: LSP_SERVER, timeout_ms: 20000 },
    },
  ),
  tool('reload', {
    target: wsJoint,
    component: 'lsp',
    server: LSP_SERVER,
    reason: 'Update the joint LSP configuration',
    timeout_ms: 20000,
  }),
  barrierWith(
    { signal: [P2_LSP_PENDING] },
    {
      tool: 'lsp_diagnostics',
      args: { target: wsJoint, path: 'src/sample.rs', timeout_ms: 30000 },
    },
  ),
  barrierWith(
    {
      signal: [P2_LSP_PROBED],
      wait: [P2_B_APPROVED],
      waitLines: [{ file: LSP_JOINT_TRACE, lines: 3 }],
    },
    {
      tool: 'lsp_diagnostics',
      args: { target: wsJoint, path: 'src/sample.rs', timeout_ms: 30000 },
    },
  ),
  barrierWith(
    // Both requests update the same document version. B must not supersede
    // A's diagnostics before the first fresh response has been received.
    { signal: [P2_LSP_COMPLETED], wait: [B_NODE_MCP_USED] },
    {
      tool: 'reload',
      args: { target: nodeA, component: 'all', timeout_ms: 20000 },
    },
  ),
  tool('reload', {
    target: nodeA,
    component: 'all',
    reason: 'Restart the shared node MCP server',
    timeout_ms: 20000,
  }),
  barrierWith({ signal: [NODE_RELOAD_PENDING] }, { tool: 'get_default_target', args: {} }),
  barrierWith(
    { wait: [NODE_RELOAD_DONE], waitLines: [{ file: MCP_NODE_TRACE, lines: 2 }] },
    {
      tool: 'mcp_tool_call',
      args: {
        target: nodeA,
        server: NODE_MCP_SERVER,
        tool: 'env',
        arguments: {},
        timeout_ms: 10000,
      },
    },
  ),
  tool('code_mode', { code: CODE_DEFINE }),
  tool('shell', { target: wsJoint, workdir: '.', command: A_SET_STATE, timeout_ms: 15000 }),
  barrierWith(
    { wait: [B_PHASE3_READY] },
    {
      tool: 'shell',
      args: { target: nodeA, workdir: ROOT_A, command: A_WRITE_ENVRC, timeout_ms: 10000 },
    },
  ),
  tool('ws_stat', { target: wsJoint }),
  // B stays behind WS_PENDING. Wait for the coalesced notice before the
  // eventual reload retracts obsolete facts, rather than racing its timer.
  transform('jointWaitSubagent', { index: 0, timeout_ms: 5000 }),
  reloadWsAll(),
  reloadWsAll('   '),
  mcpEnv(wsJoint),
  hover(wsJoint),
  tool('shell', {
    target: nodeA,
    workdir: ROOT_A,
    fresh: true,
    command: A_NODE_READ,
    timeout_ms: 10000,
  }),
  reloadWsAll('Apply the updated JOINT_ENV to the shared workspace'),
  barrierWith(
    { signal: [WS_PENDING], writeRequestId: REQUEST_ID_FILE },
    {
      tool: 'get_default_target',
      args: {},
    },
  ),
  barrierWith(
    { wait: [B_DEFERRED, C_PROXY_DONE] },
    {
      tool: 'mcp_tool_call',
      args: {
        target: wsJoint,
        server: MCP_SERVER,
        tool: 'env',
        arguments: {},
        timeout_ms: 10000,
      },
    },
  ),
  hover(wsJoint),
  tool('shell', {
    target: nodeA,
    workdir: ROOT_A,
    fresh: true,
    command: A_NODE_READ,
    timeout_ms: 10000,
  }),
  barrierWith({ wait: [B_REJECTED] }, { tool: 'get_default_target', args: {} }),
  reloadWsAll('Apply the updated JOINT_ENV after consent'),
  barrierWith({ signal: [WS_PENDING2] }, { tool: 'get_default_target', args: {} }),
  transform('jointWaitSubagent', { index: 0, timeout_ms: 90000 }),
  barrierWith(
    { signal: [RELOAD_COMPLETED] },
    {
      tool: 'shell',
      args: { target: wsJoint, workdir: '.', command: A_CHECK_FINAL, timeout_ms: 15000 },
    },
  ),
  barrierWith(
    {},
    {
      tool: 'mcp_tool_call',
      args: {
        target: wsJoint,
        server: MCP_SERVER,
        tool: 'env',
        arguments: {},
        timeout_ms: 10000,
      },
    },
  ),
  barrierWith(
    {},
    {
      tool: 'lsp_diagnostics',
      args: { target: wsJoint, path: 'src/sample.rs', timeout_ms: 30000 },
    },
  ),
  tool('code_mode', { code: CODE_VERIFY }),
  transform('jointWaitSubagent', { indexes: [0, 1, 2], timeout_ms: 60000 }),
  transform('jointWaitSubagent', { indexes: [0, 1, 2], timeout_ms: 60000 }),
  transform('jointWaitSubagent', { indexes: [0, 1, 2], timeout_ms: 60000 }),
  transform('jointWaitSubagent', { indexes: [0, 1, 2], timeout_ms: 60000 }),
  transform('jointWaitSubagent', { indexes: [0, 1, 2], timeout_ms: 60000 }),
  { text: 'Joint C1 and A3 workflow complete.' },
]

const childB: readonly Step[] = [
  tool('ws_open', { target: nodeA, path: ROOT_A, name: 'joint' }),
  tool('shell', { target: wsJoint, workdir: '.', command: B_INITIAL, timeout_ms: 15000 }),
  barrierWith(
    { signal: [B_READY], wait: [P1_RESET_DONE] },
    {
      tool: 'shell',
      args: { target: wsJoint, command: B_CHECK_PRIVATE, timeout_ms: 15000 },
    },
  ),
  barrierWith(
    { signal: [P1_B_CHECKED], wait: [P2A_DONE] },
    {
      tool: 'lsp_diagnostics',
      args: { target: wsJoint, path: 'src/sample.rs', timeout_ms: 30000 },
    },
  ),
  barrierWith(
    { signal: [P2B_B_LSP_USED], wait: [P2_LSP_PENDING] },
    {
      tool: 'get_default_target',
      args: {},
    },
  ),
  transform('jointReloadReply', {
    decision: 'approve',
    waitBefore: [P2_LSP_PROBED],
    expectTarget: wsJoint,
    expectImpact: [`lsp:${LSP_SERVER}`],
  }),
  barrierWith(
    { signal: [P2_B_APPROVED], wait: [P2_LSP_COMPLETED] },
    {
      tool: 'lsp_diagnostics',
      args: { target: wsJoint, path: 'src/sample.rs', timeout_ms: 30000 },
    },
  ),
  barrierWith(
    {},
    {
      tool: 'mcp_tool_call',
      args: {
        target: wsJoint,
        server: MCP_SERVER,
        tool: 'env',
        arguments: {},
        timeout_ms: 10000,
      },
    },
  ),
  barrierWith(
    {},
    {
      tool: 'mcp_tool_call',
      args: {
        target: nodeA,
        server: NODE_MCP_SERVER,
        tool: 'env',
        arguments: {},
        timeout_ms: 10000,
      },
    },
  ),
  barrierWith(
    { signal: [B_NODE_MCP_USED], wait: [NODE_RELOAD_PENDING] },
    {
      tool: 'get_default_target',
      args: {},
    },
  ),
  transform('jointReloadReply', {
    decision: 'approve',
    expectTarget: nodeA,
    expectImpact: [`mcp:${NODE_MCP_SERVER}`],
  }),
  barrierWith(
    { waitLines: [{ file: MCP_NODE_TRACE, lines: 2 }], signalAfter: [NODE_RELOAD_DONE] },
    {
      tool: 'shell',
      args: { target: wsJoint, command: B_CHECK_NODE, timeout_ms: 15000 },
    },
  ),
  barrierWith(
    {},
    {
      tool: 'shell',
      args: {
        target: wsJoint,
        workdir: '.',
        command: B_BG_COMMAND,
        run_in_background: true,
        timeout_ms: 30000,
      },
    },
  ),
  barrierWith(
    { signal: [B_PHASE3_READY], wait: [WS_PENDING] },
    {
      tool: 'get_default_target',
      args: {},
    },
  ),
  transform('jointReloadReply', {
    decision: 'defer',
    reason: 'finish checking the shared workspace',
    expectTarget: wsJoint,
    expectImpact: [`lsp:${LSP_SERVER}`, `mcp:${MCP_SERVER}`, 'shell'],
  }),
  transform('jointReloadReply', {
    decision: 'defer',
    reason: 'finish checking the shared workspace',
    expectTarget: wsJoint,
    expectImpact: [`lsp:${LSP_SERVER}`, `mcp:${MCP_SERVER}`, 'shell'],
  }),
  transform('jointReloadReply', {
    decision: 'reject',
    reason: 'do not restart the shared workspace yet',
    signal: [B_DEFERRED],
    waitBefore: [C_PROXY_DONE],
    expectTarget: wsJoint,
    expectImpact: [`lsp:${LSP_SERVER}`, `mcp:${MCP_SERVER}`, 'shell'],
  }),
  barrierWith(
    { signal: [B_REJECTED], wait: [WS_PENDING2] },
    {
      tool: 'get_default_target',
      args: {},
    },
  ),
  transform('jointReloadReply', {
    decision: 'approve',
    expectTarget: wsJoint,
    expectImpact: [`lsp:${LSP_SERVER}`, `mcp:${MCP_SERVER}`, 'shell'],
  }),
  barrierWith(
    {
      waitLines: [
        { file: DIRENV_LOG, lines: 3 },
        { file: LSP_JOINT_TRACE, lines: 4 },
        { file: MCP_JOINT_TRACE, lines: 2 },
      ],
    },
    {
      tool: 'shell',
      args: { target: wsJoint, workdir: '.', command: B_CHECK_WS, timeout_ms: 15000 },
    },
  ),
  barrierWith(
    {},
    {
      tool: 'mcp_tool_call',
      args: {
        target: wsJoint,
        server: MCP_SERVER,
        tool: 'env',
        arguments: {},
        timeout_ms: 10000,
      },
    },
  ),
  barrierWith(
    {},
    {
      tool: 'shell',
      args: {
        target: wsJoint,
        workdir: '.',
        fresh: true,
        command: B_RELEASE_COMMAND,
        timeout_ms: 10000,
      },
    },
  ),
  transform('jointWaitJob', { target: nodeA, timeout_ms: 20000 }),
  transform('jointWaitJob', { target: nodeA, timeout_ms: 20000 }),
  transform('jointWaitJob', { target: nodeA, timeout_ms: 20000 }),
  transform('jointReadJob', { selector: ['-200'] }),
  { text: 'Joint agent B complete.' },
]

const childC: readonly Step[] = [
  tool('ws_open', { target: nodeA, path: ROOT_A, name: 'joint' }),
  transform('jointProxyReply', {
    signal: [C_READY],
    idFile: REQUEST_ID_FILE,
    decision: 'approve',
  }),
  barrierWith(
    { signal: [C_PROXY_DONE], wait: [RELOAD_COMPLETED] },
    {
      tool: 'get_default_target',
      args: {},
    },
  ),
  { text: 'Joint agent C complete.' },
]

const childD: readonly Step[] = [
  tool('shell', { target: wsOther, workdir: '.', command: D_INITIAL, timeout_ms: 15000 }),
  mcpEnv(wsOther),
  hover(wsOther),
  barrierWith(
    { signal: [D_READY], wait: [RELOAD_COMPLETED] },
    {
      tool: 'shell',
      args: { target: wsOther, command: D_CHECK, timeout_ms: 15000 },
    },
  ),
  barrierWith(
    {},
    {
      tool: 'mcp_tool_call',
      args: {
        target: wsOther,
        server: MCP_SERVER,
        tool: 'env',
        arguments: {},
        timeout_ms: 10000,
      },
    },
  ),
  barrierWith(
    {},
    {
      tool: 'lsp_diagnostics',
      args: { target: wsOther, path: 'src/sample.rs', timeout_ms: 30000 },
    },
  ),
  { text: 'Joint agent D complete.' },
]

function workspaceFiles(
  root: string,
  envValue: string,
  mcpTrace: string,
  lspTrace: string,
  marker: string,
): void {
  put(path.join(root, '.envrc'), `export JOINT_ENV=${envValue}\n`)
  put(
    path.join(root, '.mcp.json'),
    `${JSON.stringify(
      {
        mcpServers: {
          [MCP_SERVER]: {
            command: CONTEXT.nodeBin,
            args: [MCP_FIXTURE, mcpTrace, marker],
          },
        },
      },
      null,
      2,
    )}\n`,
  )
  put(
    path.join(root, '.lsp.json'),
    `${JSON.stringify(
      {
        servers: {
          [LSP_SERVER]: {
            command: CONTEXT.nodeBin,
            args: [LSP_FIXTURE, lspTrace],
            fileTypes: ['.rs'],
            rootMarkers: [],
          },
        },
      },
      null,
      2,
    )}\n`,
  )
}

function prepare(logDir: string): void {
  fs.rmSync(BARRIER_DIR, { recursive: true, force: true })
  fs.mkdirSync(BARRIER_DIR, { recursive: true })
  fs.mkdirSync(logDir, { recursive: true })
  fs.rmSync(OTHER_ROOT, { recursive: true, force: true })
  fs.mkdirSync(path.join(OTHER_ROOT, 'sub'), { recursive: true })

  workspaceFiles(ROOT_A, 'env-v1', MCP_JOINT_TRACE, LSP_JOINT_TRACE, 'joint')
  put(path.join(OTHER_ROOT, 'src', 'sample.rs'), '// other workspace\nfn main() {}\n')
  workspaceFiles(OTHER_ROOT, 'other-v1', MCP_OTHER_TRACE, LSP_OTHER_TRACE, 'other')
  fs.rmSync(RELEASE_FILE, { force: true })
  fs.rmSync(DIRENV_BIN, { force: true })
  fs.mkdirSync(path.dirname(DIRENV_BIN), { recursive: true })
  fs.copyFileSync(path.join(FIXTURE_DIR, 'fake-direnv.sh'), DIRENV_BIN)
  fs.chmodSync(DIRENV_BIN, 0o755)
}

interface TraceInitialize {
  readonly pid?: unknown
  readonly env?: unknown
  readonly scribe?: unknown
}

function initializes(file: string): TraceInitialize[] {
  assert(fs.existsSync(file), `missing fixture trace ${file}`)
  const entries: TraceInitialize[] = []
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue
    const value: unknown = JSON.parse(line)
    assert(object(value), `invalid trace line in ${file}`)
    if (value.event === 'initialize') {
      entries.push({ pid: value.pid, env: value.env, scribe: value.scribe })
    }
  }
  return entries
}

function branchMessages(logDir: string, branch: 'parent' | number): RawMessage[] {
  const entries = readNdjson<ProviderEntry>(path.join(logDir, `${id}-requests.ndjson`))
  const matches = entries.filter(
    (entry) =>
      entry.kind !== 'title' &&
      entry.kind !== 'compact' &&
      (branch === 'parent'
        ? entry.delegated !== true
        : entry.delegated === true && entry.branch === branch),
  )
  const last = matches.at(-1)
  assert(
    last && typeof last.index === 'number',
    `missing provider request for branch ${String(branch)}`,
  )
  const body: unknown = JSON.parse(
    fs.readFileSync(path.join(logDir, `${id}-request-${String(last.index)}.json`), 'utf8'),
  )
  assert(object(body), `invalid provider request for ${String(branch)}`)
  assert(Array.isArray(body.messages), `provider request has no messages for ${String(branch)}`)
  const messages: RawMessage[] = []
  for (const message of body.messages) {
    assert(object(message), 'provider request message must be an object')
    messages.push({
      role: message.role,
      content: message.content,
      ...(message.tool_call_id === undefined ? {} : { tool_call_id: message.tool_call_id }),
      ...(message.name === undefined ? {} : { name: message.name }),
      ...(message.tool_calls === undefined ? {} : { tool_calls: message.tool_calls }),
    })
  }
  return messages
}

function userTexts(messages: readonly RawMessage[]): string[] {
  return messages.filter((message) => message.role === 'user').map(messageText)
}

function noticeLines(messages: readonly RawMessage[]): string[] {
  return userTexts(messages).flatMap((text) => text.split('\n'))
}

function requestNotices(messages: readonly RawMessage[]): Record<string, unknown>[] {
  const notices: Record<string, unknown>[] = []
  for (const line of noticeLines(messages)) {
    if (!line.startsWith('[reload request] ')) continue
    const value: unknown = JSON.parse(line.slice('[reload request] '.length))
    assert(object(value), 'invalid reload request notice')
    notices.push(value)
  }
  return notices
}

function hasLine(lines: readonly string[], text: string): boolean {
  return lines.includes(text)
}

function lineWith(text: string, prefix: string): string {
  const line = text.split('\n').find((entry) => entry.startsWith(prefix))
  assert(
    line !== undefined,
    `missing line ${JSON.stringify(prefix)} in ${JSON.stringify(text.slice(0, 300))}`,
  )
  return line
}

function kv(line: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const token of line.trim().split(/\s+/u)) {
    const at = token.indexOf('=')
    if (at > 0) result[token.slice(0, at)] = token.slice(at + 1)
  }
  return result
}

function fact(text: string, regex: RegExp, label: string): RegExpExecArray {
  const match = regex.exec(text)
  assert(match !== null, `missing ${label} in ${JSON.stringify(text.slice(0, 300))}`)
  return match
}

function valuesOf(match: RegExpExecArray, label: string): [string, string, string] {
  const [, first, second, third] = match
  assert(
    first !== undefined && second !== undefined && third !== undefined,
    `invalid ${label} facts`,
  )
  return [first, second, third]
}

function mcpFacts(text: string, label: string): { pid: string; env: string; scribe: string } {
  const [pid, env, scribe] = valuesOf(
    fact(text, /mcp pid=(\S+) env=(\S+) scribe=(\d+)/u, label),
    label,
  )
  return { pid, env, scribe }
}

function hoverFacts(text: string, label: string): { pid: string; env: string; scribe: string } {
  const [pid, env, scribe] = valuesOf(
    fact(text, /lsp pid=(\S+) env=(\S+) scribe=(\d+)/u, label),
    label,
  )
  return { pid, env, scribe }
}

function jsonObject(text: string, label: string): Record<string, unknown> {
  try {
    return parseJsonObject(text)
  } catch {
    throw new Error(`missing JSON ${label}: ${text.slice(0, 300)}`)
  }
}

function joinedStrings(value: unknown): string {
  return Array.isArray(value) ? value.map((entry) => String(entry)).join(',') : ''
}

function scanFiles(root: string): string[] {
  if (!fs.existsSync(root)) return []
  const files: string[] = []
  const visit = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else files.push(full)
    }
  }
  visit(root)
  return files
}

export const s21Joint: Scenario = {
  id,
  task,
  nodes: ['a'],
  transforms: path.join(PACKAGE_ROOT, 'src', 'mode', 'joint-transforms.ts'),
  joint: {
    scribe: true,
    direnvBin: DIRENV_BIN,
    nodeEnv: () => ({ JOINT_DIRENV_LOG: DIRENV_LOG }),
    nodeConfigAppend: nodeConfigAppend(),
  },
  prepare,
  steps: parentSteps,
  child: [
    { task: childTaskB, steps: childB },
    { task: childTaskC, steps: childC },
    { task: childTaskD, steps: childD },
  ],
  check({ events, logDir }) {
    assert(terminalFinal(events), 'missing committed terminal turn')
    const parent = branchMessages(logDir, 'parent')
    const messagesB = branchMessages(logDir, 0)
    const messagesC = branchMessages(logDir, 1)
    const messagesD = branchMessages(logDir, 2)
    const parentCalls = correlatedResults(parent)
    const callsB = correlatedResults(messagesB)
    const callsC = correlatedResults(messagesC)
    const callsD = correlatedResults(messagesD)

    const checks: Check[] = []

    const reloadCalls = parentCalls.filter((call) => call.tool === 'reload')
    const shellCalls = parentCalls.filter((call) => call.tool === 'shell')
    const mcpCalls = parentCalls.filter((call) => call.tool === 'mcp_tool_call')
    const hoverCalls = parentCalls.filter((call) => call.tool === 'lsp_diagnostics')
    const codeCalls = parentCalls.filter((call) => call.tool === 'code_mode')

    const aInitial = kv(lineWith(shellCalls[0]?.content ?? '', 'a-initial '))
    const aReset = kv(
      lineWith(
        shellCalls.find(
          (call) =>
            typeof call.args.command === 'string' && call.args.command.includes('a-after-reset'),
        )?.content ?? '',
        'a-after-reset ',
      ),
    )
    const aP3 = kv(
      lineWith(
        shellCalls.find(
          (call) => typeof call.args.command === 'string' && call.args.command.includes('a-p3 '),
        )?.content ?? '',
        'a-p3 ',
      ),
    )
    const aFinal = kv(
      lineWith(
        shellCalls.find(
          (call) => typeof call.args.command === 'string' && call.args.command.includes('a-final '),
        )?.content ?? '',
        'a-final ',
      ),
    )

    const bShellCalls = callsB.filter((call) => call.tool === 'shell')
    const bInitial = kv(
      lineWith(
        bShellCalls.find(
          (call) =>
            typeof call.args.command === 'string' && call.args.command.includes('b-initial '),
        )?.content ?? '',
        'b-initial ',
      ),
    )
    const bPrivate = kv(
      lineWith(
        bShellCalls.find(
          (call) =>
            typeof call.args.command === 'string' &&
            call.args.command.includes('b-after-private-reset'),
        )?.content ?? '',
        'b-after-private-reset ',
      ),
    )
    const bNode = kv(
      lineWith(
        bShellCalls.find(
          (call) =>
            typeof call.args.command === 'string' &&
            call.args.command.includes('b-after-node-reload'),
        )?.content ?? '',
        'b-after-node-reload ',
      ),
    )
    const bWs = kv(
      lineWith(
        bShellCalls.find(
          (call) =>
            typeof call.args.command === 'string' &&
            call.args.command.includes('b-after-ws-reload'),
        )?.content ?? '',
        'b-after-ws-reload ',
      ),
    )

    const bMcpCalls = callsB.filter((call) => call.tool === 'mcp_tool_call')
    const bWsMcpCalls = bMcpCalls.filter((call) => call.args.server === MCP_SERVER)
    const bWsMcpBefore = mcpFacts(
      bWsMcpCalls[0]?.content ?? '',
      'B workspace MCP env before reload',
    )
    const bNodeMcpBefore = mcpFacts(
      bMcpCalls.find((call) => call.args.server === NODE_MCP_SERVER)?.content ?? '',
      'B node MCP env',
    )
    const bWsMcpAfter = mcpFacts(
      bWsMcpCalls.at(-1)?.content ?? '',
      'B workspace MCP env after reload',
    )
    const bLspCalls = callsB.filter((call) => call.tool === 'lsp_diagnostics')
    const bLsp = hoverFacts(bLspCalls[0]?.content ?? '', 'B LSP before approval')
    const bLspAfter = hoverFacts(bLspCalls.at(-1)?.content ?? '', 'B LSP after approval')
    const bHoverCount = bLspCalls.length
    const bJobStart = bShellCalls.find(
      (call) =>
        call.args.run_in_background === true &&
        typeof call.args.command === 'string' &&
        call.args.command.includes('job-start'),
    )
    const bJobRead = callsB.find((call) => call.tool === 'read')
    const bWaitCalls = callsB.filter((call) => call.tool === 'wait')
    const bReplies = callsB.filter((call) => call.tool === 'reload_reply')
    const bReplyStatuses = bReplies.map((call) => jsonObject(call.content, 'reload_reply result'))

    const cCalls = callsC
    const dShellCalls = callsD.filter((call) => call.tool === 'shell')
    const dInitial = kv(
      lineWith(
        dShellCalls.find(
          (call) =>
            typeof call.args.command === 'string' && call.args.command.includes('d-initial '),
        )?.content ?? '',
        'd-initial ',
      ),
    )
    const dAfter = kv(
      lineWith(
        dShellCalls.find(
          (call) => typeof call.args.command === 'string' && call.args.command.includes('d-after '),
        )?.content ?? '',
        'd-after ',
      ),
    )
    const dMcpCalls = callsD.filter((call) => call.tool === 'mcp_tool_call')
    const dMcpBefore = mcpFacts(dMcpCalls[0]?.content ?? '', 'D MCP env before')
    const dMcpAfter = mcpFacts(dMcpCalls.at(-1)?.content ?? '', 'D MCP env after')
    const dHoverCalls = callsD.filter((call) => call.tool === 'lsp_diagnostics')
    const dHoverBefore = hoverFacts(dHoverCalls[0]?.content ?? '', 'D LSP hover before')
    const dHoverAfter = hoverFacts(dHoverCalls.at(-1)?.content ?? '', 'D LSP hover after')

    const pendingRequests = reloadCalls.flatMap((call) => {
      try {
        const value: unknown = JSON.parse(call.content)
        return object(value) && value.status === 'pending' && typeof value.request === 'string'
          ? [value.request]
          : []
      } catch {
        return []
      }
    })
    const [reqLsp, reqNode, reqWs, reqWs2] = pendingRequests
    assert(
      pendingRequests.length === 4,
      `expected four pending reloads, got ${pendingRequests.length}`,
    )

    const bNotices = requestNotices(messagesB)
    const aNoticeLines = noticeLines(parent).filter((line) => line.startsWith('[reload '))
    const cNoticeLines = noticeLines(messagesC)
    const dNoticeLines = noticeLines(messagesD)

    const aMcpCalls = mcpCalls
    const aWsMcpCalls = aMcpCalls.filter((call) => call.args.target === wsJoint)
    const aMcpBefore = mcpFacts(aWsMcpCalls[0]?.content ?? '', 'A workspace MCP env before')
    const aMcpOld = mcpFacts(aWsMcpCalls[1]?.content ?? '', 'A workspace MCP env while pending')
    const aMcpAfter = mcpFacts(aWsMcpCalls.at(-1)?.content ?? '', 'A workspace MCP env after')
    const aNodeMcp = mcpFacts(
      aMcpCalls.find((call) => call.args.target === nodeA)?.content ?? '',
      'A node MCP env',
    )
    const aHovers = hoverCalls.filter((call) => call.args.target === wsJoint)
    assert(aHovers.length === 6, `expected six A workspace hovers, got ${aHovers.length}`)
    const aHoverBefore = hoverFacts(aHovers[0]?.content ?? '', 'A LSP first')
    const aHoverPendingLsp = hoverFacts(aHovers[1]?.content ?? '', 'A LSP pending approval')
    const aHoverApprovedLsp = hoverFacts(aHovers[2]?.content ?? '', 'A LSP after approval')
    const aHoverOld = hoverFacts(aHovers[3]?.content ?? '', 'A LSP while workspace pending')
    const aHoverOld2 = hoverFacts(aHovers[4]?.content ?? '', 'A LSP after workspace reject')
    const aHoverAfter = hoverFacts(aHovers[5]?.content ?? '', 'A LSP after workspace reload')

    const codeDefine = jsonObject(codeCalls[0]?.content ?? '', 'code define result')
    const codeVerify = jsonObject(codeCalls.at(-1)?.content ?? '', 'code verify result')
    const wsStat = parentCalls.find((call) => call.tool === 'ws_stat')

    const direnvRuns = fs.existsSync(DIRENV_LOG)
      ? fs
          .readFileSync(DIRENV_LOG, 'utf8')
          .split('\n')
          .filter((line) => line.trim() !== '')
      : []
    const direnvValues = direnvRuns.map((line) => line.split(' ')[0])
    const mcpJointInits = initializes(MCP_JOINT_TRACE)
    const mcpOtherInits = initializes(MCP_OTHER_TRACE)
    const mcpNodeInits = initializes(MCP_NODE_TRACE)
    const lspJointInits = initializes(LSP_JOINT_TRACE)
    const lspOtherInits = initializes(LSP_OTHER_TRACE)

    const metaValue: unknown = JSON.parse(
      fs.readFileSync(path.join(LOG_DIR, 'joint-meta.json'), 'utf8'),
    )
    assert(object(metaValue), 'invalid joint-meta.json')
    const meta = metaValue
    const profilePatch = fs.readFileSync(
      path.join(CONTEXT.runRoot, id, 'dsh-home', 'profiles', 'headless', 'cordis.patch.yml'),
      'utf8',
    )
    const sessionRoot = path.join(CONTEXT.runRoot, id, 'dsh-home', 'sessions')
    const sessionFiles = scanFiles(sessionRoot).filter((file) => /\.jsonl(?:\.zstd)?$/u.test(file))

    const profileSecretsSafe = ['SCRIBE_POSTGRES_URL', 'SCRIBE_REDIS_URL'].every((name) => {
      const value = process.env[name]?.trim()
      return (
        value === undefined ||
        value === '' ||
        (!profilePatch.includes(value) && !JSON.stringify(meta).includes(value))
      )
    })
    const expectedBackend = kernelBackendOf(jointCodeModeConfig())

    checks.push([
      parentCalls.filter((call) => call.tool === 'ws_open').length === 2 &&
        parentCalls[0]?.content.includes('workspace=joint') &&
        parentCalls[1]?.content.includes('workspace=other') &&
        callsB.filter((call) => call.tool === 'ws_open').length === 1 &&
        callsC.filter((call) => call.tool === 'ws_open').length === 1,
      'A, B and C share ws:joint leases and A also opens ws:other',
    ])

    checks.push([
      wsStat?.content.includes('environment: project configuration changed.') === true &&
        userTexts(parent).some(
          (text) =>
            text.includes('[config changed] target=ws:joint') &&
            text.includes('environment: project configuration changed.'),
        ) &&
        messagesB.some(
          (message) =>
            message.role === 'user' &&
            messageText(message).includes('environment: project configuration changed.'),
        ),
      'A and B receive the pending environment hint after the project file changes, without an automatic reload',
    ])

    checks.push([
      reloadCalls[0]?.args.component === 'shell' &&
        reloadCalls[0]?.content.includes('reload ws:joint: completed') &&
        aInitial.pid !== undefined &&
        aReset.pid !== undefined &&
        aReset.pid !== aInitial.pid &&
        aReset.cwd === ROOT_A &&
        aReset.mark === 'unset' &&
        aReset.env === 'env-v1' &&
        bPrivate.pid === bInitial.pid &&
        bPrivate.cwd === path.join(ROOT_A, 'sub') &&
        bPrivate.mark === 'b-original' &&
        bPrivate.env === 'env-v1',
      'A private shell reset replaces only A; B keeps its pid, directory and variable',
    ])

    checks.push([
      bNotices.length === 4 &&
        cNoticeLines.filter((line) => line.startsWith('[reload request] ')).length === 0 &&
        dNoticeLines.filter(
          (line) =>
            line.startsWith('[reload') ||
            line.startsWith('[config changed]') ||
            line.startsWith('[workspace reloaded]'),
        ).length === 0 &&
        cCalls.filter((call) => call.tool === 'reload_reply').length === 1 &&
        cCalls
          .find((call) => call.tool === 'reload_reply')
          ?.content.includes('reload_reply_invalid') === true,
      'the lease-only C and other-workspace D receive no reload request; C cannot approve as a non-member',
    ])

    checks.push([
      reloadCalls[1]?.args.component === 'lsp' &&
        reloadCalls[1]?.content.includes('reload ws:joint: completed') &&
        reloadCalls[2]?.content.includes('reload_reason_required') &&
        reloadCalls[2]?.content.includes(`Affects 1 other Agent(s): lsp:${LSP_SERVER}`) &&
        bNotices[0]?.target === wsJoint &&
        joinedStrings(bNotices[0]?.impact) === `lsp:${LSP_SERVER}` &&
        bNotices[0]?.request === reqLsp &&
        bLsp.env === 'env-v1' &&
        bLsp.pid === aHoverPendingLsp.pid &&
        aHoverApprovedLsp.pid !== aHoverPendingLsp.pid &&
        aHoverOld.pid === aHoverApprovedLsp.pid &&
        aHoverOld2.pid === aHoverApprovedLsp.pid &&
        lspJointInits.length === 4,
      'a shell-only agent is not asked for an LSP reload; only the actual LSP user B is asked, with old state visible before approval',
    ])

    checks.push([
      bHoverCount === 2 &&
        bLsp.env === 'env-v1' &&
        bLspAfter.env === 'env-v1' &&
        bLspAfter.pid === aHoverApprovedLsp.pid &&
        bLspAfter.pid !== bLsp.pid &&
        lspJointInits[0]?.env === 'env-v1' &&
        lspJointInits[1]?.env === 'env-v1' &&
        lspJointInits[2]?.env === 'env-v1' &&
        lspJointInits[3]?.env === 'env-v2' &&
        new Set(lspJointInits.map((entry) => String(entry.pid))).size === 4 &&
        aHoverBefore.env === 'env-v1' &&
        aHoverBefore.pid === String(lspJointInits[0]?.pid) &&
        aHoverPendingLsp.env === 'env-v1' &&
        aHoverApprovedLsp.env === 'env-v1' &&
        aHoverOld.env === 'env-v1' &&
        aHoverOld2.env === 'env-v1' &&
        aHoverAfter.env === 'env-v2' &&
        aHoverAfter.pid !== aHoverOld2.pid,
      'the LSP restarts once per accepted reload and the successful workspace reload gives it the new environment',
    ])

    checks.push([
      reloadCalls[4]?.args.target === nodeA &&
        reloadCalls[4]?.args.component === 'all' &&
        reloadCalls[4]?.content.includes('reload_reason_required') &&
        reloadCalls[4]?.content.includes(`Affects 1 other Agent(s): mcp:${NODE_MCP_SERVER}`) &&
        bNotices[1]?.target === nodeA &&
        bNotices[1]?.request === reqNode &&
        joinedStrings(bNotices[1]?.impact) === `mcp:${NODE_MCP_SERVER}` &&
        bNode.pid === bInitial.pid &&
        bNode.mark === 'b-original' &&
        mcpNodeInits.length === 2 &&
        mcpNodeInits[0]?.pid !== mcpNodeInits[1]?.pid &&
        aNodeMcp.pid !== bNodeMcpBefore.pid &&
        aNodeMcp.env === 'unset' &&
        aNodeMcp.scribe === '0',
      'node all only asks the shared node-MCP user B; it does not reset B workspace shell',
    ])

    checks.push([
      reloadCalls[6]?.content.includes('reload_reason_required') &&
        reloadCalls[7]?.content.includes('reload_reason_required') &&
        reloadCalls[6]?.content.includes(
          `Affects 1 other Agent(s): lsp:${LSP_SERVER}, mcp:${MCP_SERVER}, shell`,
        ) &&
        reloadCalls[6]?.args.target === wsJoint &&
        reloadCalls[6]?.args.component === 'all' &&
        bNotices[2]?.request === reqWs &&
        joinedStrings(bNotices[2]?.impact) === `lsp:${LSP_SERVER},mcp:${MCP_SERVER},shell` &&
        JSON.stringify(reloadCalls[8]?.args.reason) ===
          '"Apply the updated JOINT_ENV to the shared workspace"',
      "workspace all rejects missing and blank reasons and reports B's three impacts only",
    ])

    checks.push([
      aMcpBefore.pid === bWsMcpBefore.pid &&
        aMcpOld.pid === bWsMcpBefore.pid &&
        aMcpBefore.env === 'env-v1' &&
        aMcpOld.env === 'env-v1' &&
        mcpJointInits.length === 2 &&
        mcpJointInits[0]?.env === 'env-v1' &&
        mcpJointInits[1]?.env === 'env-v2' &&
        mcpJointInits[0]?.pid !== mcpJointInits[1]?.pid &&
        direnvValues.join(',') === 'env-v1,other-v1,env-v2' &&
        direnvRuns.length === 3 &&
        shellCalls
          .filter((call) => call.args.fresh === true && call.args.target === nodeA)
          .every((call) => call.content.includes('direnv-lines=2')),
      'no project environment script or service restarts before approval; one accepted reload runs direnv exactly once',
    ])

    checks.push([
      bReplyStatuses.length === 6 &&
        bReplyStatuses[0]?.status === 'approved' &&
        bReplyStatuses[1]?.status === 'approved' &&
        bReplyStatuses[2]?.status === 'deferred' &&
        bReplyStatuses[3]?.status === 'deferred' &&
        bReplyStatuses[4]?.status === 'rejected' &&
        bReplyStatuses[5]?.status === 'approved' &&
        bReplyStatuses[2]?.request === reqWs &&
        bReplyStatuses[3]?.request === reqWs &&
        bReplyStatuses[4]?.request === reqWs &&
        bReplyStatuses[5]?.request === reqWs2,
      'B defer, duplicate defer, reject and final approve bind to the expected request ids',
    ])

    checks.push([
      hasLine(aNoticeLines, `[reload ${reqLsp}] completed`) &&
        hasLine(aNoticeLines, `[reload ${reqNode}] completed`) &&
        hasLine(
          aNoticeLines,
          `[reload ${reqWs}] deferred: "finish checking the shared workspace"`,
        ) &&
        aNoticeLines.filter((line) => line.includes(`[reload ${reqWs}] deferred:`)).length === 1 &&
        hasLine(
          aNoticeLines,
          `[reload ${reqWs}] rejected: "do not restart the shared workspace yet"`,
        ) &&
        hasLine(aNoticeLines, `[reload ${reqWs2}] completed`) &&
        !aNoticeLines.some((line) => line.startsWith('[reload request]')),
      'A observes one deferred notice for the duplicate defer, then rejection and completion notices',
    ])

    checks.push([
      bNotices.length === 4 &&
        bNotices[2]?.target === wsJoint &&
        bNotices[3]?.request === reqWs2 &&
        bNotices[3]?.reason === 'Apply the updated JOINT_ENV after consent' &&
        cNoticeLines.filter((line) => line.startsWith('[workspace reloaded] ws:joint: completed'))
          .length === 1 &&
        dNoticeLines.filter(
          (line) =>
            line.startsWith('[reload') ||
            line.startsWith('[config changed]') ||
            line.startsWith('[workspace reloaded]'),
        ).length === 0 &&
        messagesB.some(
          (message) =>
            message.role === 'user' &&
            messageText(message).includes(
              '[workspace reloaded] ws:joint: completed; previous state lost:',
            ),
        ),
      'only the holder B gets the lost-state notice; C just gets completion and D sees no notices',
    ])

    checks.push([
      bWs.pid !== bInitial.pid &&
        bWs.cwd === ROOT_A &&
        bWs.mark === 'unset' &&
        bWs.env === 'env-v2' &&
        aFinal.pid !== undefined &&
        aP3.pid !== undefined &&
        aFinal.pid !== aP3.pid &&
        aFinal.cwd === ROOT_A &&
        aFinal.mark === 'unset' &&
        aFinal.env === 'env-v2' &&
        aMcpAfter.env === 'env-v2' &&
        bWsMcpAfter.env === 'env-v2' &&
        aMcpAfter.pid === bWsMcpAfter.pid &&
        aMcpAfter.pid !== aMcpOld.pid,
      'after the accepted workspace reload old shell state is gone and both agents see the new MCP environment',
    ])

    checks.push([
      dInitial.pid === dAfter.pid &&
        dAfter.cwd === dInitial.cwd &&
        dAfter.mark === 'd-original' &&
        dAfter.env === 'other-v1' &&
        dMcpBefore.pid === dMcpAfter.pid &&
        dMcpAfter.env === 'other-v1' &&
        dHoverBefore.pid === dHoverAfter.pid &&
        dHoverAfter.env === 'other-v1' &&
        mcpOtherInits.length === 1 &&
        mcpOtherInits[0]?.env === 'other-v1' &&
        lspOtherInits.length === 1 &&
        lspOtherInits[0]?.env === 'other-v1' &&
        lspJointInits.length === 4,
      "D's same-named services and shell in ws:other keep their pids, state and environment",
    ])

    checks.push([
      bJobStart !== undefined &&
        bJobRead !== undefined &&
        bJobRead.content.includes('job-start env=env-v1') &&
        bJobRead.content.includes('job-done env=env-v1') &&
        bJobRead.content.includes(`cwd=${ROOT_A}`) &&
        bWaitCalls.length === 3,
      "B's independent background job survives the workspace reload with its starting environment and completes once",
    ])

    checks.push([
      codeDefine.mark === 'kernel-joint-v1' &&
        codeDefine.counter === 1 &&
        joinedStrings(codeDefine.globals) === 'undefined,undefined,undefined' &&
        codeVerify.mark === 'kernel-joint-v1' &&
        codeVerify.counter === 2 &&
        codeVerify.exit === 0 &&
        String(codeVerify.stdout).includes('kernel-env=env-v2'),
      'Code Mode keeps its variables across the target reload and its receiver sees the new environment',
    ])

    checks.push([
      bMcpCalls.every((call) => call.content.includes('scribe=0')) &&
        dMcpCalls.every((call) => call.content.includes('scribe=0')) &&
        aMcpCalls.every((call) => call.content.includes('scribe=0')) &&
        aNodeMcp.scribe === '0' &&
        shellCalls
          .filter((call) => call.args.fresh === true && call.args.target === nodeA)
          .every((call) => call.content.includes('scribe-env=0')),
      'SCRIBE credentials are not present in weaved, MCP or kernel children',
    ])

    const storage = meta.storage
    const deploy = meta.deployment
    checks.push([
      (storage === 'local' && deploy === null) ||
        (storage === 'scribe' &&
          typeof deploy === 'string' &&
          /^e2e-joint-[0-9a-f]{16}$/u.test(deploy)),
      `joint storage selected explicitly (${String(storage)})`,
    ])

    checks.push([
      profileSecretsSafe &&
        (storage === 'scribe'
          ? profilePatch.includes('- id: agent-loop\n  inject: [scribeReady]') &&
            profilePatch.includes('- id: session-data-persisted\n  inject: [scribeReady]') &&
            profilePatch.includes('id: session-persistence-jsonl') &&
            profilePatch.includes('disabled: true') &&
            profilePatch.includes(`deployment: "${String(deploy)}"`) &&
            profilePatch.includes('postgresUrlEnv: "SCRIBE_POSTGRES_URL"') &&
            profilePatch.includes('grimoire_agents: scribe') &&
            profilePatch.includes('grimoire_files: scribe') &&
            profilePatch.includes('grimoire_releases: scribe') &&
            profilePatch.includes('kv: true') &&
            profilePatch.includes('sessions: true') &&
            profilePatch.includes('redisUrlEnv: "SCRIBE_REDIS_URL"') === (meta.redis === true) &&
            sessionFiles.length === 0
          : !profilePatch.includes('dsh-scribe') &&
            !profilePatch.includes('session-persistence-jsonl') &&
            sessionFiles.length > 0),
      'profile wiring and session files match the selected local or Scribe storage mode',
    ])

    checks.push([
      meta.kernelBackend === expectedBackend &&
        (expectedBackend === 'local' ||
          expectedBackend === 'docker' ||
          expectedBackend === 'kubernetes'),
      `kernel backend recorded as ${String(meta.kernelBackend)} (operator selected ${expectedBackend})`,
    ])

    return checks
  },
}
