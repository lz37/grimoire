import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

import { object } from '../../harness/arguments.ts'
import { PACKAGE_ROOT } from '../../harness/context.ts'
import {
  isResultPath,
  parseFinishedJobNotice,
  parseResultReadHint,
} from '../../harness/result-hints.ts'
import { messageText } from '../../harness/scripted.ts'
import { lastMessages } from '../../harness/surface.ts'
import { CONTEXT, NODES, ROOT_A, ROOT_B } from '../config.ts'
import { put } from '../fixtures.ts'

import type { ToolRow } from '../../harness/events.ts'
import type { Check, Scenario, Step } from '../scenario.ts'

const id = 's20-cross-node'
const nodeA = `node:${NODES.a.alias}`
const nodeB = `node:${NODES.b.alias}`
const wsA = 'ws:cross-a'
const wsB = 'ws:cross-b'

const transferSrc = path.join(ROOT_A, 'transfer-src')
const transferDst = path.join(ROOT_B, 'transfer-dst')
const repoDir = path.join(ROOT_A, 'repo-src')
const repoDst = path.join(ROOT_B, 'repo-dst')
const searchDir = path.join(ROOT_A, 'search-tree')
const patchDir = path.join(ROOT_A, 'patch-tree')
const permissionSrcDir = path.join(ROOT_A, 'permission-src')
const deniedDir = path.join(ROOT_B, 'denied-dst')
const autoDst = path.join(ROOT_B, 'auto-dst')
const bgDst = path.join(ROOT_B, 'bg-dst')
const cmSelectedDst = path.join(ROOT_B, 'cm-selected-dst')
const shellOnceLog = path.join(ROOT_A, 'shell-once.log')
const cmOnceFile = path.join(ROOT_A, 'cm-once.txt')
const cmLogFile = path.join(ROOT_A, 'cm-log.txt')
const shellKillReady = path.join(ROOT_A, 'shell-kill.ready')
const controllerReady = path.join(ROOT_A, 'controller-ready.txt')

const BINARY_SIZE = 1024 * 1024
function binaryOf(size: number): Buffer {
  const out = Buffer.allocUnsafe(size)
  let state = 0x9e3779b9
  for (let index = 0; index < size; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    out[index] = state >>> 24
  }
  return out
}
const BINARY_BYTES = binaryOf(BINARY_SIZE)
const UTF8_TEXT = 'héllo 世界\r\nline-2\r\n'
const UTF8_BYTES = Buffer.from(UTF8_TEXT, 'utf8')
const DEEP_TEXT = 'deep nested\r\n'
const DEEP_BYTES = Buffer.from(DEEP_TEXT, 'utf8')
const FULL_BYTES = BINARY_BYTES.length + UTF8_BYTES.length + DEEP_BYTES.length

const GITIGNORE_TEXT = 'ignored/\n*.log\n'
const APP_TEXT = 'app\n'
const TRACKED_LOG_TEXT = 'tracked despite ignore\n'
const REPO_BYTES =
  Buffer.byteLength(GITIGNORE_TEXT) +
  Buffer.byteLength(APP_TEXT) +
  Buffer.byteLength(TRACKED_LOG_TEXT)

const PATCH_A = 'one\ntwo\nthree\n'
const PATCH_A_AFTER = 'one\nTWO\nthree\nfour\n'
const PATCH_SECOND = 'alpha\nbeta\n'
const PATCH_UNOBSERVED = 'keep\n'

const directTodos = [
  { content: 'cross direct', status: 'in_progress' },
  { content: 'cross later', status: 'pending' },
]
const codeTodos = [
  { content: 'cross direct', status: 'completed' },
  { content: 'cross code', status: 'in_progress' },
]
const bridgeTodos = [
  { content: 'cross direct', status: 'completed' },
  { content: 'cross code', status: 'completed' },
  { content: 'cross bridge', status: 'pending' },
]

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

const seedShellCommand = [
  'export CROSS_SHELL_MARK=shell-mark',
  "printf 'seed\\n' > shell-seed.txt",
].join('\n')
const inlineCommand = "printf 'inline-once\\n'"
const autoShellCommand = [
  'printf \'shell-start:%s\\n\' "$CROSS_SHELL_MARK" >> shell-once.log',
  'sleep 0.7',
  "printf 'shell-end\\n' >> shell-once.log",
  "printf 'shell-done\\n'",
].join('\n')
const stateShellCommand = ['printf \'state=%s\\n\' "$CROSS_SHELL_MARK"', 'pwd'].join('\n')
const bgShellCommand = [
  'printf \'bg-shell-mark=%s\\n\' "${CROSS_SHELL_MARK-unset}"',
  "printf 'bg-shell-done\\n' > bg-shell.done",
  'sleep 0.1',
].join('\n')
const guardCommand = [
  "printf 'before-kill\\n'",
  'sleep 0.2',
  "printf 'ready\\n' > shell-kill.ready",
  'sleep 30',
].join('\n')
const shortCommand = ['sleep 1.5', "printf 'notice-body\\n'"].join('\n')

const cmLogCommand = `sleep 0.8; printf 'cm-done\\n' >> ${shellQuote(cmLogFile)}`
const cmAutoCode = [
  "let CM_MARK = 'kernel-once'",
  `const node = target(${JSON.stringify(nodeA)})`,
  `await node.fs.writeFile({path: ${JSON.stringify(cmOnceFile)}, content: 'once\\n'})`,
  `await node.shell({command: ${JSON.stringify(cmLogCommand)}, fresh: true})`,
  'const rows = []',
  "for (let index = 0; index < 5000; index += 1) rows.push('row-' + index + '-cross-node-payload')",
  "return 'HEAD-' + CM_MARK + '\\n' + rows.join('\\n') + '\\nTAIL-' + CM_MARK",
].join('\n')
const cmSelectedCode = [
  'const receipt = await transfer({',
  `  from: {target: ${JSON.stringify(wsA)}, path: 'transfer-src'},`,
  `  to: {target: ${JSON.stringify(wsB)}, path: 'cm-selected-dst'},`,
  "  include: ['*.txt'],",
  "  exclude: ['deep/**'],",
  '  wait_ms: 1,',
  '})',
  'return receipt',
].join('\n')
const controllerKillCode = [
  `const node = target(${JSON.stringify(nodeA)})`,
  `await node.fs.writeFile({path: ${JSON.stringify(controllerReady)}, content: 'ready\\n'})`,
  "await node.shell({command: 'sleep 30', fresh: true})",
  "return 'never'",
].join('\n')
const grepCode = [
  `const result = await target(${JSON.stringify(wsA)}).fs.grep({path: 'search-tree', pattern: 'needle', include: 'src/*.ts'})`,
  'return result',
].join('\n')
const hostTodoCode = [
  `await target(${JSON.stringify(wsA)}).fs.readFile({path: 'todo-anchor.txt'})`,
  'const listed = await host.tools()',
  "const help = await host.describe({name: 'todo_write'})",
  `const updated = await host.todo_write(${JSON.stringify({ todos: codeTodos })})`,
  'return {',
  "  listed: Array.isArray(listed.builtin) && listed.builtin.some((tool) => tool.name === 'todo_write'),",
  "  described: help !== null && help.name === 'todo_write' && help.parameters !== null && typeof help.parameters === 'object' && help.parameters.properties !== undefined && help.parameters.properties.todos !== undefined,",
  '  updated,',
  '}',
].join('\n')
const bridgeCommand = [
  'set -eu',
  'targetcall --json host ls > host-ls.json',
  'targetcall --json help host todo_write > host-help.json',
  `targetcall --json host todo_write -j ${shellQuote(JSON.stringify({ todos: bridgeTodos }))} > bridge-todo.json`,
  `if targetcall --json host create_goal -j '{"goal":"forbidden"}' > denied.out 2> denied.err; then exit 9; fi`,
  'cat bridge-todo.json',
  "printf '\\n<bridge-todo\\n'",
].join('\n')

const patchSuccessInput = [
  '*** Begin Patch',
  '*** Add File: patch-tree/new.txt',
  '+hello',
  '+world',
  '*** Update File: patch-tree/a.txt',
  '@@ section',
  ' one',
  '-two',
  '+TWO',
  '@@',
  ' three',
  '+four',
  '*** Update File: patch-tree/old.txt',
  '*** Move to: patch-tree/moved.txt',
  '@@',
  '-before',
  '+after',
  '*** Delete File: patch-tree/gone.txt',
  '*** End Patch',
].join('\n')
const patchBadHunkInput = [
  '*** Begin Patch',
  '*** Update File: patch-tree/a.txt',
  '@@',
  '-one',
  '+ONE',
  '*** Update File: patch-tree/second.txt',
  '@@',
  ' alpha',
  '-gamma',
  '+gamma',
  '*** End Patch',
].join('\n')
const patchUnobservedInput = [
  '*** Begin Patch',
  '*** Update File: patch-tree/unobserved.txt',
  '@@',
  '-keep',
  '+changed',
  '*** End Patch',
].join('\n')

const codeStep = (code: string, extra: Record<string, unknown> = {}): Step => ({
  tool: 'code_mode',
  args: { code, ...extra },
})

function inputOf(row: ToolRow): Record<string, unknown> {
  assert(object(row.input), `tool ${row.tool} has no object input`)
  return row.input
}

function commandOf(row: ToolRow): string {
  const input = inputOf(row)
  return typeof input.command === 'string' ? input.command : ''
}

function shellJobOf(result: string): { readonly target?: string; readonly id: string } | undefined {
  const line = result.split('\n').find((item) => item.startsWith('job: '))
  if (line === undefined) return undefined
  const value: unknown = JSON.parse(line.slice('job: '.length))
  if (!object(value) || typeof value.id !== 'string') return undefined
  return {
    id: value.id,
    ...(typeof value.target === 'string' ? { target: value.target } : {}),
  }
}

function controllerJobOf(
  result: string,
  kind: 'code_mode' | 'transfer',
): { readonly id: string } | undefined {
  const marker = `${kind} running: `
  const start = result.indexOf(marker)
  if (start < 0) return undefined
  const rest = result.slice(start + marker.length)
  const end = rest.indexOf('. Use wait or job_kill')
  if (end < 0) return undefined
  const value: unknown = JSON.parse(rest.slice(0, end))
  return object(value) && typeof value.id === 'string' ? { id: value.id } : undefined
}

function parseReceiptText(text: string): {
  readonly receipt: Record<string, unknown>
  readonly details: readonly Record<string, unknown>[]
} {
  const [first, ...rest] = text.trim().split('\n')
  const receipt: unknown = JSON.parse(first ?? '')
  assert(object(receipt), 'transfer receipt is not an object')
  const details: Record<string, unknown>[] = []
  for (const line of rest) {
    if (line.trim() === '') continue
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      continue
    }
    if (object(value)) details.push(value)
  }
  return { receipt, details }
}

function firstJsonLine(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text.split('\n')[0] ?? '')
  assert(object(value), 'result is not a JSON object')
  return value
}

function waitIdsOf(row: ToolRow): string[] {
  const input = inputOf(row)
  const jobs = input.jobs
  if (!Array.isArray(jobs)) return []
  const ids: string[] = []
  for (const job of jobs) {
    if (object(job) && typeof job.id === 'string') ids.push(job.id)
  }
  return ids
}

function jobCellsOf(listing: string, jobId: string): string[] | undefined {
  const line = listing
    .replaceAll('\n↳', '')
    .split('\n')
    .find((item) => item.includes(`| ${jobId} |`))
  return line?.split('|').map((cell) => cell.trim())
}

function walkFiles(root: string): string[] {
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

function readTodoEvents(root: string): unknown[][] {
  const events: unknown[][] = []
  if (!fs.existsSync(root)) return events
  const files: string[] = []
  const visit = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (/^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/u.test(entry.name)) files.push(full)
    }
  }
  visit(root)
  for (const file of files) {
    const raw = fs.readFileSync(file)
    const text = file.endsWith('.zstd')
      ? zstdDecompressSync(raw).toString('utf8')
      : raw.toString('utf8')
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      let value: unknown
      try {
        value = JSON.parse(line)
      } catch {
        continue
      }
      if (!object(value) || value.type !== 'todo/write') continue
      const data = value.data
      if (object(data) && Array.isArray(data.todos)) events.push(data.todos)
    }
  }
  return events
}

export const s20CrossNode: Scenario = {
  id,
  task: 'Exercise mixed cross-node jobs, transfers, patches, search filters and host tools.',
  nodes: ['a', 'b'],
  memory: {},
  transforms: path.join(PACKAGE_ROOT, 'src', 'mode', 'cross-node-transforms.ts'),
  prepare() {
    put(path.join(transferSrc, 'binary.bin'), BINARY_BYTES)
    put(path.join(transferSrc, 'zero.bin'), Buffer.alloc(0))
    put(path.join(transferSrc, 'utf8.txt'), UTF8_TEXT)
    put(path.join(transferSrc, 'deep', 'a', 'b', 'c', 'd', 'nested.txt'), DEEP_TEXT)
    fs.mkdirSync(path.join(transferSrc, 'empty-dir'), { recursive: true })

    put(path.join(repoDir, '.gitignore'), GITIGNORE_TEXT)
    put(path.join(repoDir, 'src', 'app.txt'), APP_TEXT)
    put(path.join(repoDir, 'keep-tracked.log'), TRACKED_LOG_TEXT)
    put(path.join(repoDir, 'dropped.log'), 'untracked ignored\n')
    put(path.join(repoDir, 'ignored', 'cache.bin'), 'cache\n')
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    }
    execFileSync('git', ['init', '-q'], { cwd: repoDir, env: gitEnv, stdio: 'ignore' })
    execFileSync('git', ['add', '.gitignore', 'src/app.txt'], {
      cwd: repoDir,
      env: gitEnv,
      stdio: 'ignore',
    })
    execFileSync('git', ['add', '-f', 'keep-tracked.log'], {
      cwd: repoDir,
      env: gitEnv,
      stdio: 'ignore',
    })

    put(path.join(searchDir, 'src', 'a.ts'), 'needle alpha\n')
    put(path.join(searchDir, 'src', 'b.js'), 'needle bravo\n')
    put(path.join(searchDir, 'src', 'c.jsx'), 'needle charlie\n')
    put(path.join(searchDir, 'src', 'd.tsx'), 'needle delta\n')
    put(path.join(searchDir, 'src', 'e.md'), 'needle echo\n')
    put(path.join(searchDir, 'src', 'deep', 'f.ts'), 'needle foxtrot\n')
    put(path.join(searchDir, 'src', 'deep', 'g.tsx'), 'needle golf\n')

    put(path.join(patchDir, 'a.txt'), PATCH_A)
    put(path.join(patchDir, 'old.txt'), 'before\n')
    put(path.join(patchDir, 'gone.txt'), 'bye\n')
    put(path.join(patchDir, 'second.txt'), PATCH_SECOND)
    put(path.join(patchDir, 'unobserved.txt'), PATCH_UNOBSERVED)

    put(path.join(permissionSrcDir, 'note.txt'), 'permission source\n')
    fs.rmSync(deniedDir, { recursive: true, force: true })
    fs.mkdirSync(deniedDir, { recursive: true })
    fs.chmodSync(deniedDir, 0o555)

    put(path.join(ROOT_A, 'todo-anchor.txt'), 'todo anchor\n')
  },
  steps: [
    { tool: 'ws_open', args: { target: nodeA, path: ROOT_A, name: 'cross-a' } },
    { tool: 'ws_open', args: { target: nodeB, path: ROOT_B, name: 'cross-b' } },
    {
      tool: 'transfer',
      args: {
        from: { target: wsA, path: 'transfer-src' },
        to: { target: wsB, path: 'transfer-dst' },
        description: 'direct transfer',
        timeout_ms: 30000,
      },
    },
    {
      tool: 'transfer',
      args: {
        from: { target: wsA, path: 'repo-src' },
        to: { target: wsB, path: 'repo-dst' },
        description: 'gitignore transfer',
        gitignore: true,
        timeout_ms: 30000,
      },
    },
    codeStep(cmSelectedCode, { description: 'code mode transfer selection' }),
    {
      tool: 'transfer',
      args: {
        from: { target: wsA, path: 'permission-src' },
        to: { target: wsB, path: 'denied-dst/out.txt' },
        description: 'permission failure',
        timeout_ms: 30000,
      },
    },
    { tool: 'shell', args: { target: wsA, command: seedShellCommand, timeout_ms: 20000 } },
    { tool: 'shell', args: { target: wsA, command: inlineCommand, timeout_ms: 20000 } },
    {
      tool: 'shell',
      args: {
        target: wsA,
        command: autoShellCommand,
        description: 'auto shell handoff',
        wait_ms: 150,
        timeout_ms: 15000,
      },
    },
    codeStep(cmAutoCode, {
      description: 'auto kernel handoff',
      wait_ms: 150,
      timeout_ms: 20000,
    }),
    {
      tool: 'transfer',
      args: {
        from: { target: nodeA, path: transferSrc },
        to: { target: nodeB, path: autoDst },
        description: 'auto transfer handoff',
        wait_ms: 1,
        timeout_ms: 30000,
      },
    },
    codeStep('return CM_MARK', { description: 'queued closure read' }),
    { tool: 'job_ls', args: {} },
    {
      transform: 'waitForJobs',
      input: { tools: ['shell', 'code_mode', 'transfer'], timeout_ms: 10000 },
    },
    { tool: 'read', args: '$FINISHED_JOB' },
    { transform: 'readFinishedResult', input: { kind: 'code_mode', selector: ['1-2'] } },
    { transform: 'readFinishedResult', input: { kind: 'code_mode', selector: ['-2'] } },
    { tool: 'shell', args: { target: wsA, command: stateShellCommand, timeout_ms: 20000 } },
    {
      tool: 'shell',
      args: {
        target: wsA,
        command: bgShellCommand,
        description: 'cross bg shell',
        run_in_background: true,
        timeout_ms: 15000,
      },
    },
    codeStep("return 'iso:' + typeof CM_MARK", {
      description: 'cross bg isolated kernel',
      run_in_background: true,
      timeout_ms: 15000,
    }),
    {
      tool: 'transfer',
      args: {
        from: { target: nodeA, path: transferSrc },
        to: { target: nodeB, path: bgDst },
        description: 'cross bg transfer',
        run_in_background: true,
        timeout_ms: 30000,
      },
    },
    { delay_ms: 2000, tool: 'get_default_target', args: {} },
    {
      transform: 'waitForJobs',
      input: { tools: ['shell', 'code_mode', 'transfer'], timeout_ms: 10000 },
    },
    { tool: 'job_ls', args: {} },
    { tool: 'read', args: '$FINISHED_JOB' },
    {
      tool: 'shell',
      args: {
        target: wsA,
        command: guardCommand,
        description: 'kill guard',
        run_in_background: true,
        timeout_ms: 60000,
      },
    },
    {
      tool: 'wait',
      args: { jobs: [{ target: wsA, id: '$JOB_ID' }], mode: 'all', timeout_ms: 150 },
    },
    {
      tool: 'shell',
      args: {
        target: wsA,
        command: shortCommand,
        description: 'notice job',
        run_in_background: true,
        timeout_ms: 15000,
      },
    },
    { transform: 'waitForShellJobs', input: { count: 2, timeout_ms: 5000 } },
    { tool: 'read', args: '$FINISHED_JOB' },
    {
      transform: 'waitForFileThenKill',
      input: {
        file: shellKillReady,
        tool: 'shell',
        indexFromEnd: 1,
        reason: 'cross-node-stop',
        timeout_ms: 5000,
      },
    },
    { delay_ms: 800, tool: 'get_default_target', args: {} },
    { transform: 'waitForJob', input: { tool: 'shell', indexFromEnd: 1, timeout_ms: 10000 } },
    { tool: 'read', args: '$FINISHED_JOB' },
    codeStep(controllerKillCode, {
      description: 'cross controller kill',
      run_in_background: true,
      timeout_ms: 60000,
    }),
    {
      transform: 'waitForFileThenKill',
      input: {
        file: controllerReady,
        tool: 'code_mode',
        indexFromEnd: 0,
        reason: 'controller-stop',
        timeout_ms: 10000,
      },
    },
    { delay_ms: 800, tool: 'get_default_target', args: {} },
    { transform: 'waitForJob', input: { tool: 'code_mode', indexFromEnd: 0, timeout_ms: 10000 } },
    { tool: 'job_ls', args: {} },
    { tool: 'read', args: { target: wsA, path: 'patch-tree/a.txt' } },
    { tool: 'read', args: { target: wsA, path: 'patch-tree/old.txt' } },
    { tool: 'read', args: { target: wsA, path: 'patch-tree/gone.txt' } },
    { tool: 'read', args: { target: wsA, path: 'patch-tree/second.txt' } },
    { tool: 'apply_patch', args: { target: wsA, input: patchSuccessInput } },
    { tool: 'apply_patch', args: { target: wsA, input: patchBadHunkInput } },
    { tool: 'apply_patch', args: { target: wsA, input: patchUnobservedInput } },
    {
      tool: 'grep',
      args: { target: wsA, path: 'search-tree', pattern: 'needle', include: '*.ts' },
    },
    {
      tool: 'grep',
      args: {
        target: wsA,
        path: 'search-tree',
        pattern: 'needle',
        include: '*.{js,jsx}',
        mode: 'count',
      },
    },
    {
      tool: 'grep',
      args: { target: wsA, path: 'search-tree', pattern: 'needle', include: '*.py' },
    },
    {
      tool: 'grep',
      args: { target: wsA, path: 'search-tree', pattern: 'needle', include: '!*.ts' },
    },
    codeStep(grepCode, { description: 'code mode raw grep include' }),
    { tool: 'todo_write', args: { todos: directTodos } },
    codeStep(hostTodoCode, { description: 'code mode host todo' }),
    {
      tool: 'shell',
      args: {
        target: wsB,
        command: bridgeCommand,
        description: 'bridge host todo',
        timeout_ms: 20000,
      },
    },
    { text: 'Cross-node jobs, transfers, patches, search and host tools complete.' },
  ],
  check({ rows, logDir }) {
    const checks: Check[] = []
    const shellRow = (marker: string): ToolRow => {
      const row = rows.find((item) => item.tool === 'shell' && commandOf(item).includes(marker))
      assert(row, `missing shell call containing ${marker}`)
      return row
    }
    const codeRow = (marker: string): ToolRow => {
      const row = rows.find((item) => {
        if (item.tool !== 'code_mode') return false
        const input = inputOf(item)
        return typeof input.code === 'string' && input.code.includes(marker)
      })
      assert(row, `missing code_mode call containing ${marker}`)
      return row
    }
    const transferRow = (destination: string): ToolRow => {
      const row = rows.find((item) => {
        if (item.tool !== 'transfer') return false
        const input = inputOf(item)
        const to = input.to
        return object(to) && to.path === destination
      })
      assert(row, `missing transfer to ${destination}`)
      return row
    }
    const waitRows = rows.filter((item) => item.tool === 'wait')
    const waitWith = (ids: readonly string[], prefix: string): ToolRow => {
      const row = waitRows.find((item) => {
        if (!item.result.startsWith(prefix)) return false
        const own = waitIdsOf(item)
        return ids.every((jobId) => own.includes(jobId))
      })
      assert(row, `missing ${prefix} wait for ${ids.join(',')}`)
      return row
    }
    const userTexts = lastMessages(logDir, id, false)
      .filter((message) => message.role === 'user')
      .map(messageText)
    const controllerNotices = (kind: string, jobId: string): string[] => {
      const prefix = `[job_finished] ${kind} {"id":"${jobId}"}`
      return userTexts.filter((text) => text.startsWith(prefix))
    }
    const nodeNotices = (jobId: string): string[] => {
      const prefix = `[job finished] job ${jobId} finished`
      return userTexts.filter((text) => text.startsWith(prefix))
    }
    const noticeParts = (text: string) => {
      const newline = text.indexOf('\n')
      return newline < 0
        ? { header: text, body: '' }
        : { header: text.slice(0, newline), body: text.slice(newline + 1) }
    }

    const openA = rows.find((item) => item.tool === 'ws_open' && inputOf(item).name === 'cross-a')
    const openB = rows.find((item) => item.tool === 'ws_open' && inputOf(item).name === 'cross-b')
    checks.push([
      openA?.result.includes(`node=${NODES.a.alias} workspace=cross-a`) === true &&
        openB?.result.includes(`node=${NODES.b.alias} workspace=cross-b`) === true,
      'both Linux nodes open independent workspaces',
    ])

    // Transfer: direct directory, gitignore repo, Code Mode selection, permission failure.
    const directTransfer = transferRow('transfer-dst')
    const direct = parseReceiptText(directTransfer.result)
    checks.push([
      directTransfer.status === 'completed' &&
        direct.receipt.status === 'completed' &&
        direct.receipt.files === 4 &&
        direct.receipt.bytes === FULL_BYTES &&
        direct.receipt.directories_created === 7 &&
        direct.receipt.skipped === 0 &&
        direct.receipt.conflicts === 0 &&
        direct.details.length === 0,
      `direct dual-Linux directory transfer receipt: ${directTransfer.result.slice(0, 400)}`,
    ])
    const copiedRoot = fs.readdirSync(transferDst).toSorted()
    checks.push([
      JSON.stringify(copiedRoot) ===
        JSON.stringify(['binary.bin', 'deep', 'empty-dir', 'utf8.txt', 'zero.bin']) &&
        fs.readFileSync(path.join(transferDst, 'binary.bin')).equals(BINARY_BYTES) &&
        fs.readFileSync(path.join(transferDst, 'zero.bin')).length === 0 &&
        fs.readFileSync(path.join(transferDst, 'utf8.txt')).equals(UTF8_BYTES) &&
        fs
          .readFileSync(path.join(transferDst, 'deep', 'a', 'b', 'c', 'd', 'nested.txt'))
          .equals(DEEP_BYTES) &&
        fs.statSync(path.join(transferDst, 'empty-dir')).isDirectory() &&
        fs.readdirSync(path.join(transferDst, 'empty-dir')).length === 0,
      'transfer preserves binary, zero-byte, UTF-8 CRLF, deep and empty directory bytes',
    ])

    const repoTransfer = transferRow('repo-dst')
    const repo = parseReceiptText(repoTransfer.result)
    const repoSkip = repo.receipt.skip_reasons
    checks.push([
      repo.receipt.status === 'completed' &&
        repo.receipt.files === 3 &&
        repo.receipt.bytes === REPO_BYTES &&
        repo.receipt.skipped === 3 &&
        repo.receipt.gitignore === 'tracked' &&
        object(repoSkip) &&
        repoSkip.git_metadata === 1 &&
        repoSkip.gitignore === 2 &&
        repo.details.some(
          (line) =>
            line.status === 'skipped' && line.path === '.git' && line.reason === 'git_metadata',
        ) &&
        repo.details.some(
          (line) =>
            line.status === 'skipped' && line.path === 'dropped.log' && line.reason === 'gitignore',
        ),
      `gitignore transfer receipt and skipped details: ${repoTransfer.result.slice(0, 500)}`,
    ])
    checks.push([
      JSON.stringify(fs.readdirSync(repoDst).toSorted()) ===
        JSON.stringify(['.gitignore', 'keep-tracked.log', 'src']) &&
        fs.readFileSync(path.join(repoDst, 'keep-tracked.log'), 'utf8') === TRACKED_LOG_TEXT &&
        fs.readFileSync(path.join(repoDst, 'src', 'app.txt'), 'utf8') === APP_TEXT &&
        !fs.existsSync(path.join(repoDst, '.git')) &&
        !fs.existsSync(path.join(repoDst, 'dropped.log')) &&
        !fs.existsSync(path.join(repoDst, 'ignored')),
      'gitignore keeps tracked ignored file and omits .git plus untracked ignored files',
    ])

    const selectedRow = codeRow("path: 'cm-selected-dst'")
    const selected = firstJsonLine(selectedRow.result)
    const selectedSkip = selected.skip_reasons
    checks.push([
      selectedRow.status === 'completed' &&
        selected.status === 'completed' &&
        selected.files === 1 &&
        selected.bytes === UTF8_BYTES.length &&
        object(selectedSkip) &&
        typeof selectedSkip.not_included === 'number' &&
        selectedSkip.not_included >= 3 &&
        typeof selectedSkip.excluded === 'number' &&
        selectedSkip.excluded >= 1 &&
        JSON.stringify(fs.readdirSync(cmSelectedDst).toSorted()) === JSON.stringify(['utf8.txt']) &&
        fs.readFileSync(path.join(cmSelectedDst, 'utf8.txt')).equals(UTF8_BYTES),
      `Code Mode transfer returns the awaited receipt and honors include/exclude: ${selectedRow.result.slice(0, 400)}`,
    ])

    const deniedTransfer = transferRow('denied-dst/out.txt')
    const denied = parseReceiptText(deniedTransfer.result)
    const deniedFailure = denied.receipt.failed
    let deniedEntries: string[] = []
    try {
      deniedEntries = fs.readdirSync(deniedDir)
    } finally {
      fs.chmodSync(deniedDir, 0o755)
    }
    checks.push([
      denied.receipt.status === 'failed' &&
        denied.receipt.files === 0 &&
        denied.receipt.conflicts === 0 &&
        object(deniedFailure) &&
        deniedFailure.side === 'destination' &&
        deniedFailure.code === 'upstream_error' &&
        deniedFailure.reason === 'io_error' &&
        typeof deniedFailure.message === 'string' &&
        /permission denied/iu.test(deniedFailure.message) &&
        denied.details.some(
          (line) =>
            line.status === 'failed' && line.side === 'destination' && line.reason === 'io_error',
        ) &&
        deniedEntries.length === 0,
      `permission failure returns a failed transfer receipt without target debris: ${deniedTransfer.result.slice(0, 500)}`,
    ])

    // K2/K3 jobs: automatic handoff, mixed wait, independent backgrounds, kills and notices.
    const autoShell = shellRow('shell-once.log')
    const autoRef = shellJobOf(autoShell.result)
    const autoShellHint = parseResultReadHint(autoShell.result)
    checks.push([
      autoShell.result.startsWith('started ') &&
        autoRef !== undefined &&
        autoRef.target === wsA &&
        !autoRef.id.includes(':') &&
        autoShellHint !== undefined &&
        isResultPath(autoShellHint.path) &&
        autoShellHint.path !== autoRef.id &&
        autoShellHint.selector.length === 1 &&
        autoShellHint.selector[0] === '-200',
      `automatic Shell handoff returns the node job and result receipt: ${autoShell.result.slice(0, 300)}`,
    ])
    const autoCode = codeRow("'HEAD-'")
    const autoCtrl = controllerJobOf(autoCode.result, 'code_mode')
    checks.push([
      autoCode.result.includes('code_mode running: {"id":"ctl:') &&
        autoCtrl !== undefined &&
        autoCtrl.id.startsWith('ctl:'),
      `automatic Code Mode handoff returns a controller reference: ${autoCode.result.slice(0, 300)}`,
    ])
    const queuedCode = rows.find((item) => {
      const { code } = inputOf(item)
      return (
        item.tool === 'code_mode' && typeof code === 'string' && code.trim() === 'return CM_MARK'
      )
    })
    checks.push([
      queuedCode?.result.trim() === 'kernel-once' &&
        fs.readFileSync(cmOnceFile, 'utf8') === 'once\n' &&
        fs.readFileSync(cmLogFile, 'utf8') === 'cm-done\n' &&
        fs.readFileSync(shellOnceLog, 'utf8') === 'shell-start:shell-mark\nshell-end\n',
      'queued kernel call sees the persistent closure; handoff side effects ran exactly once',
    ])
    const autoTransfer = transferRow(autoDst)
    const autoTransferCtrl = controllerJobOf(autoTransfer.result, 'transfer')
    checks.push([
      autoTransfer.result.includes('transfer running: {"id":"ctl:') &&
        autoTransferCtrl !== undefined &&
        autoTransferCtrl.id.startsWith('ctl:'),
      `automatic transfer handoff returns a controller reference: ${autoTransfer.result.slice(0, 300)}`,
    ])
    const autoWait = waitWith(
      [autoRef?.id ?? '', autoCtrl?.id ?? '', autoTransferCtrl?.id ?? ''],
      '[ready]',
    )
    checks.push([
      autoWait.result.includes('[ready]') &&
        autoWait.result.includes(
          `job {"target":"${wsA}","id":"${autoRef?.id ?? ''}"} (completed)`,
        ) &&
        autoWait.result.includes(`job {"id":"${autoCtrl?.id ?? ''}"} (completed)`) &&
        autoWait.result.includes(`job {"id":"${autoTransferCtrl?.id ?? ''}"} (completed)`),
      `mixed wait resolves Shell, Code Mode and Transfer jobs: ${autoWait.result.slice(0, 400)}`,
    ])

    const jobLists = rows.filter((item) => item.tool === 'job_ls')
    const [listAuto, listExplicit, listFinal] = jobLists
    const autoShellCells = listAuto ? jobCellsOf(listAuto.result, autoRef?.id ?? '') : undefined
    const autoCodeCells = listAuto ? jobCellsOf(listAuto.result, autoCtrl?.id ?? '') : undefined
    const autoTransferCells = listAuto
      ? jobCellsOf(listAuto.result, autoTransferCtrl?.id ?? '')
      : undefined
    checks.push([
      jobLists.length === 3 &&
        listAuto !== undefined &&
        autoShellCells !== undefined &&
        autoShellCells[3] === 'completed' &&
        autoShellCells[4] === 'bash' &&
        autoShellCells[6] === 'auto shell handoff' &&
        autoCodeCells !== undefined &&
        autoCodeCells[3] === 'completed' &&
        autoCodeCells[4] === 'code_mode' &&
        autoTransferCells !== undefined &&
        autoTransferCells[3] === 'completed' &&
        autoTransferCells[4] === 'transfer' &&
        !listAuto.result.includes('inline-once'),
      `job_ls lists all three kinds without a ghost inline job: ${listAuto?.result.slice(0, 500)}`,
    ])

    const codeHead = rows.find(
      (item) =>
        item.tool === 'read' && JSON.stringify(inputOf(item).selector) === JSON.stringify(['1-2']),
    )
    const codeTail = rows.find(
      (item) =>
        item.tool === 'read' && JSON.stringify(inputOf(item).selector) === JSON.stringify(['-2']),
    )
    const autoCodeNotice =
      autoCtrl === undefined ? undefined : controllerNotices('code_mode', autoCtrl.id)
    const codeNotice = autoCodeNotice?.[0]
    const codeHint = codeNotice === undefined ? undefined : parseResultReadHint(codeNotice)
    checks.push([
      codeHead !== undefined &&
        codeTail !== undefined &&
        inputOf(codeHead).target === 'result' &&
        inputOf(codeTail).target === 'result' &&
        inputOf(codeHead).path === inputOf(codeTail).path &&
        codeHint !== undefined &&
        isResultPath(codeHint.path) &&
        inputOf(codeHead).path === codeHint.path &&
        codeHead.result.includes('HEAD-kernel-once') &&
        codeTail.result.includes('TAIL-kernel-once') &&
        codeHead.result !== codeTail.result,
      `stored Code Mode output is readable through the notice hint across pages: ${codeHead?.result.slice(0, 200)}`,
    ])

    const stateShell = shellRow('state=%s')
    const stateInput = inputOf(stateShell)
    checks.push([
      shellRow('shell-seed.txt').result.includes('[exit 0]') &&
        stateShell.result.includes('[exit 0]') &&
        stateShell.result.includes('state=shell-mark') &&
        stateShell.result.includes('Shell cwd:') &&
        typeof stateInput.command === 'string' &&
        stateInput.command.includes('$CROSS_SHELL_MARK'),
      `persistent Shell state survives the automatic handoff in place: ${stateShell.result.slice(0, 300)}`,
    ])

    const bgShell = shellRow('bg-shell.done')
    const bgShellRef = shellJobOf(bgShell.result)
    const bgCode = codeRow("'iso:'")
    const bgCodeCtrl = controllerJobOf(bgCode.result, 'code_mode')
    const bgTransfer = transferRow(bgDst)
    const bgTransferCtrl = controllerJobOf(bgTransfer.result, 'transfer')
    const explicitWait = waitWith(
      [bgShellRef?.id ?? '', bgCodeCtrl?.id ?? '', bgTransferCtrl?.id ?? ''],
      '[ready]',
    )
    checks.push([
      bgShellRef !== undefined &&
        bgCodeCtrl !== undefined &&
        bgTransferCtrl !== undefined &&
        bgShellRef.id !== autoRef?.id &&
        bgCodeCtrl.id !== autoCtrl?.id &&
        bgTransferCtrl.id !== autoTransferCtrl?.id &&
        explicitWait.result.includes(
          `job {"target":"${wsA}","id":"${bgShellRef.id}"} (completed)`,
        ) &&
        explicitWait.result.includes(`job {"id":"${bgCodeCtrl.id}"} (completed)`) &&
        explicitWait.result.includes(`job {"id":"${bgTransferCtrl.id}"} (completed)`),
      `explicit backgrounds run as independent mixed jobs: ${explicitWait.result.slice(0, 400)}`,
    ])
    const bgCells = listExplicit ? jobCellsOf(listExplicit.result, bgShellRef?.id ?? '') : undefined
    checks.push([
      listExplicit !== undefined &&
        bgCells !== undefined &&
        bgCells[3] === 'completed' &&
        bgCells[6] === 'cross bg shell' &&
        jobCellsOf(listExplicit.result, bgCodeCtrl?.id ?? '')?.[3] === 'completed' &&
        jobCellsOf(listExplicit.result, bgTransferCtrl?.id ?? '')?.[3] === 'completed',
      `job_ls includes the explicit background jobs: ${listExplicit?.result.slice(0, 500)}`,
    ])
    const bgShellRead = rows.find(
      (item) => item.tool === 'read' && item.result.includes('bg-shell-mark=unset'),
    )
    checks.push([
      bgShellRead !== undefined &&
        inputOf(bgShellRead).target === 'result' &&
        !bgShellRead.result.includes('bg-shell-mark=shell-mark') &&
        fs.readFileSync(path.join(ROOT_A, 'bg-shell.done'), 'utf8') === 'bg-shell-done\n' &&
        fs.readFileSync(path.join(ROOT_A, 'shell-seed.txt'), 'utf8') === 'seed\n' &&
        fs.existsSync(path.join(autoDst, 'binary.bin')) &&
        fs.readFileSync(path.join(autoDst, 'binary.bin')).equals(BINARY_BYTES) &&
        fs.existsSync(path.join(bgDst, 'binary.bin')) &&
        fs.readFileSync(path.join(bgDst, 'binary.bin')).equals(BINARY_BYTES) &&
        fs.readFileSync(path.join(autoDst, 'utf8.txt')).equals(UTF8_BYTES) &&
        fs.readFileSync(path.join(bgDst, 'utf8.txt')).equals(UTF8_BYTES) &&
        fs.readFileSync(path.join(autoDst, 'zero.bin')).length === 0 &&
        fs.readFileSync(path.join(bgDst, 'zero.bin')).length === 0 &&
        fs.statSync(path.join(autoDst, 'empty-dir')).isDirectory() &&
        fs.statSync(path.join(bgDst, 'empty-dir')).isDirectory(),
      'explicit background Shell is independent and background transfers copied real bytes',
    ])

    const guard = shellRow('shell-kill.ready')
    const guardRef = shellJobOf(guard.result)
    const short = shellRow('notice-body')
    const shortRef = shellJobOf(short.result)
    const timeoutWait = waitWith([guardRef?.id ?? ''], '[timeout]')
    checks.push([
      guardRef !== undefined &&
        timeoutWait.result.startsWith('[timeout]') &&
        timeoutWait.result.includes(`pending jobs: {"target":"${wsA}","id":"${guardRef.id}"}`),
      `a wait timeout leaves the guard job pending: ${timeoutWait.result.slice(0, 300)}`,
    ])
    const messageWait = waitWith([guardRef?.id ?? '', shortRef?.id ?? ''], '[message]')
    const pendingLine = messageWait.result
      .split('\n')
      .find((line) => line.startsWith('pending jobs:'))
    checks.push([
      guardRef !== undefined &&
        shortRef !== undefined &&
        messageWait.result.startsWith('[message]') &&
        pendingLine?.includes(`{"target":"${wsA}","id":"${guardRef.id}"}`) === true,
      `a completion notice interrupts the mixed shell wait with the guard pending: ${messageWait.result.slice(0, 300)}`,
    ])
    const shortRead = rows.find(
      (item) => item.tool === 'read' && item.result.includes('notice-body'),
    )
    checks.push([
      shortRef !== undefined &&
        shortRead !== undefined &&
        inputOf(shortRead).target === 'result' &&
        isResultPath(inputOf(shortRead).path) &&
        nodeNotices(shortRef.id).length === 1 &&
        nodeNotices(shortRef.id)[0]?.includes('(completed,') === true,
      `the short notice job completed and its result is readable: ${shortRead?.result.slice(0, 200)}`,
    ])

    const killGuard = rows.find(
      (item) => item.tool === 'job_kill' && inputOf(item).reason === 'cross-node-stop',
    )
    checks.push([
      guardRef !== undefined &&
        killGuard !== undefined &&
        killGuard.result.startsWith(`cancellation requested for ${guardRef.id}`) &&
        killGuard.result.includes('reason: cross-node-stop'),
      `job_kill sends the reason to the node executor: ${killGuard?.result}`,
    ])
    const killedGuardWait = waitWith([guardRef?.id ?? ''], '[ready]')
    checks.push([
      guardRef !== undefined &&
        killedGuardWait.result.includes(`job {"target":"${wsA}","id":"${guardRef.id}"} (killed)`),
      `wait observes the cancelled Shell job as killed: ${killedGuardWait.result.slice(0, 300)}`,
    ])
    const guardRead = rows.find(
      (item) => item.tool === 'read' && item.result.includes('before-kill'),
    )
    const guardNotice = guardRef === undefined ? undefined : nodeNotices(guardRef.id)[0]
    const guardHint = guardNotice === undefined ? undefined : parseFinishedJobNotice(guardNotice)
    checks.push([
      guardRef !== undefined &&
        guardRead !== undefined &&
        guardNotice !== undefined &&
        nodeNotices(guardRef.id).length === 1 &&
        guardNotice.includes('(killed,') &&
        guardHint !== undefined &&
        inputOf(guardRead).path === guardHint.path &&
        inputOf(guardRead).target === 'result' &&
        guardRead.result.includes('before-kill'),
      `killed Shell output remains readable and closes with one notice: ${guardRead?.result.slice(0, 200)}`,
    ])

    const ctrlKill = codeRow('controller-ready.txt')
    const ctrlKillRef = controllerJobOf(ctrlKill.result, 'code_mode')
    const killCtrl = rows.find((item) => {
      const { id, reason } = inputOf(item)
      return (
        item.tool === 'job_kill' &&
        reason === 'controller-stop' &&
        typeof id === 'string' &&
        id.startsWith('ctl:')
      )
    })
    checks.push([
      ctrlKillRef !== undefined &&
        killCtrl !== undefined &&
        inputOf(killCtrl).id === ctrlKillRef.id &&
        killCtrl.result.includes('cancellation-requested') &&
        killCtrl.result.includes('controller-stop'),
      `job_kill records a reason on the controller job: ${killCtrl?.result}`,
    ])
    const killedCtrlWait = waitWith([ctrlKillRef?.id ?? ''], '[ready]')
    const ctrlKillNotice =
      ctrlKillRef === undefined ? undefined : controllerNotices('code_mode', ctrlKillRef.id)[0]
    const ctrlKillParts = ctrlKillNotice === undefined ? undefined : noticeParts(ctrlKillNotice)
    checks.push([
      ctrlKillRef !== undefined &&
        killedCtrlWait.result.includes(`job {"id":"${ctrlKillRef.id}"} (killed)`) &&
        controllerNotices('code_mode', ctrlKillRef.id).length === 1 &&
        ctrlKillParts?.header.includes(' killed') === true &&
        ctrlKillParts?.body.includes('controller-stop') === true,
      `controller kill settles once with its reason in the notice: ${ctrlKillNotice?.slice(0, 300)}`,
    ])

    const guardFinalCells = listFinal ? jobCellsOf(listFinal.result, guardRef?.id ?? '') : undefined
    const ctrlFinalCells = listFinal
      ? jobCellsOf(listFinal.result, ctrlKillRef?.id ?? '')
      : undefined
    checks.push([
      listFinal !== undefined &&
        guardFinalCells !== undefined &&
        guardFinalCells[3] === 'killed' &&
        guardFinalCells[7].includes('killed: cross-node-stop') &&
        ctrlFinalCells !== undefined &&
        ctrlFinalCells[3] === 'killed' &&
        ctrlFinalCells[7].includes('controller-stop'),
      `final job_ls keeps kill reasons for both node and controller jobs: ${listFinal?.result.slice(0, 500)}`,
    ])

    const autoShellNotice = autoRef === undefined ? undefined : nodeNotices(autoRef.id)[0]
    const autoShellHintNotice =
      autoShellNotice === undefined ? undefined : parseFinishedJobNotice(autoShellNotice)
    const autoTransferNotice =
      autoTransferCtrl === undefined
        ? undefined
        : controllerNotices('transfer', autoTransferCtrl.id)[0]
    const autoTransferParts =
      autoTransferNotice === undefined ? undefined : noticeParts(autoTransferNotice)
    const autoTransferReceipt =
      autoTransferParts === undefined ? undefined : parseReceiptText(autoTransferParts.body).receipt
    const bgCodeNotice =
      bgCodeCtrl === undefined ? undefined : controllerNotices('code_mode', bgCodeCtrl.id)[0]
    const bgCodeParts = bgCodeNotice === undefined ? undefined : noticeParts(bgCodeNotice)
    const bgTransferNotice =
      bgTransferCtrl === undefined ? undefined : controllerNotices('transfer', bgTransferCtrl.id)[0]
    const bgTransferParts =
      bgTransferNotice === undefined ? undefined : noticeParts(bgTransferNotice)
    const bgTransferReceipt =
      bgTransferParts === undefined ? undefined : parseReceiptText(bgTransferParts.body).receipt
    checks.push([
      autoRef !== undefined &&
        autoShellNotice !== undefined &&
        nodeNotices(autoRef.id).length === 1 &&
        autoShellNotice.includes('(completed,') &&
        autoShellHintNotice !== undefined &&
        autoShellHint !== undefined &&
        autoShellHintNotice.path === autoShellHint.path &&
        autoCtrl !== undefined &&
        autoCodeNotice !== undefined &&
        autoCodeNotice.length === 1 &&
        autoCodeNotice[0]?.startsWith(
          `[job_finished] code_mode {"id":"${autoCtrl.id}"} completed`,
        ) === true &&
        autoTransferCtrl !== undefined &&
        autoTransferNotice !== undefined &&
        controllerNotices('transfer', autoTransferCtrl.id).length === 1 &&
        autoTransferParts?.header.includes(' completed') === true &&
        autoTransferReceipt !== undefined &&
        autoTransferReceipt.status === 'completed' &&
        autoTransferReceipt.files === 4 &&
        autoTransferReceipt.bytes === FULL_BYTES,
      `automatic handoff jobs seal one completion notice each with readable output: ${autoShellNotice} ${autoTransferNotice?.slice(0, 200)}`,
    ])
    checks.push([
      bgCodeCtrl !== undefined &&
        bgCodeNotice !== undefined &&
        controllerNotices('code_mode', bgCodeCtrl.id).length === 1 &&
        bgCodeParts?.header.includes(' completed') === true &&
        bgCodeParts?.body.includes('iso:undefined') === true &&
        bgTransferCtrl !== undefined &&
        bgTransferNotice !== undefined &&
        controllerNotices('transfer', bgTransferCtrl.id).length === 1 &&
        bgTransferParts?.header.includes(' completed') === true &&
        bgTransferReceipt !== undefined &&
        bgTransferReceipt.status === 'completed' &&
        bgTransferReceipt.files === 4 &&
        bgTransferReceipt.bytes === FULL_BYTES,
      `explicit background jobs seal one completion notice each with their own effect: ${bgCodeNotice} ${bgTransferNotice?.slice(0, 200)}`,
    ])

    // D1 apply_patch.
    const reads = rows.filter((item) => item.tool === 'read')
    const readOf = (file: string): ToolRow | undefined =>
      reads.find((item) => inputOf(item).target === wsA && inputOf(item).path === file)
    checks.push([
      readOf('patch-tree/a.txt')?.result.includes('two') === true &&
        readOf('patch-tree/old.txt')?.result.includes('before') === true &&
        readOf('patch-tree/gone.txt')?.result.includes('bye') === true &&
        readOf('patch-tree/second.txt')?.result.includes('beta') === true,
      'patch fixture files were observed before mutation',
    ])
    const patchSuccess = rows.find(
      (item) => item.tool === 'apply_patch' && inputOf(item).input === patchSuccessInput,
    )
    const patchReport = patchSuccess === undefined ? undefined : firstJsonLine(patchSuccess.result)
    const applied = patchReport?.applied
    const unattempted = patchReport?.unattempted
    checks.push([
      patchSuccess?.status === 'completed' &&
        patchReport?.failed === undefined &&
        Array.isArray(unattempted) &&
        unattempted.length === 0 &&
        Array.isArray(applied) &&
        applied.length === 4 &&
        object(applied[0]) &&
        applied[0].operation === 'add' &&
        applied[0].path === 'patch-tree/new.txt' &&
        object(applied[1]) &&
        applied[1].operation === 'update' &&
        applied[1].path === 'patch-tree/a.txt' &&
        object(applied[2]) &&
        applied[2].operation === 'move' &&
        applied[2].from === 'patch-tree/old.txt' &&
        applied[2].path === 'patch-tree/moved.txt' &&
        object(applied[3]) &&
        applied[3].operation === 'delete' &&
        applied[3].path === 'patch-tree/gone.txt',
      `apply_patch reports Add/Update/Move/Delete across files: ${patchSuccess?.result.slice(0, 500)}`,
    ])
    checks.push([
      fs.readFileSync(path.join(patchDir, 'new.txt'), 'utf8') === 'hello\nworld\n' &&
        fs.readFileSync(path.join(patchDir, 'a.txt'), 'utf8') === PATCH_A_AFTER &&
        fs.readFileSync(path.join(patchDir, 'moved.txt'), 'utf8') === 'after\n' &&
        !fs.existsSync(path.join(patchDir, 'old.txt')) &&
        !fs.existsSync(path.join(patchDir, 'gone.txt')) &&
        fs.readFileSync(path.join(patchDir, 'second.txt'), 'utf8') === PATCH_SECOND &&
        fs.readFileSync(path.join(patchDir, 'unobserved.txt'), 'utf8') === PATCH_UNOBSERVED,
      'apply_patch wrote exact bytes and left untouched files alone',
    ])
    const patchBad = rows.find(
      (item) => item.tool === 'apply_patch' && inputOf(item).input === patchBadHunkInput,
    )
    checks.push([
      patchBad !== undefined &&
        patchBad.status === 'completed' &&
        patchBad.result.includes('edit_no_match') &&
        patchBad.result.includes('patch_hunk_no_match') &&
        fs.readFileSync(path.join(patchDir, 'a.txt'), 'utf8') === PATCH_A_AFTER &&
        fs.readFileSync(path.join(patchDir, 'second.txt'), 'utf8') === PATCH_SECOND,
      `a later mismatched hunk writes nothing: ${patchBad?.result.slice(0, 300)}`,
    ])
    const patchUnobserved = rows.find(
      (item) => item.tool === 'apply_patch' && inputOf(item).input === patchUnobservedInput,
    )
    checks.push([
      patchUnobserved !== undefined &&
        patchUnobserved.status === 'completed' &&
        patchUnobserved.result.includes('precondition_failed') &&
        patchUnobserved.result.includes('not_observed') &&
        fs.readFileSync(path.join(patchDir, 'unobserved.txt'), 'utf8') === PATCH_UNOBSERVED,
      `apply_patch requires a prior observation: ${patchUnobserved?.result.slice(0, 300)}`,
    ])

    // D2 grep include.
    const tsGrep = rows.find(
      (item) =>
        item.tool === 'grep' &&
        inputOf(item).include === '*.ts' &&
        inputOf(item).mode === undefined,
    )
    checks.push([
      tsGrep !== undefined &&
        tsGrep.status === 'completed' &&
        tsGrep.result.includes('a.ts:1: needle alpha') &&
        tsGrep.result.includes('f.ts:1: needle foxtrot') &&
        !tsGrep.result.includes('b.js') &&
        !tsGrep.result.includes('d.tsx') &&
        !tsGrep.result.includes('e.md'),
      `grep include *.ts filters before matching: ${tsGrep?.result.slice(0, 400)}`,
    ])
    const countGrep = rows.find((item) => item.tool === 'grep' && inputOf(item).mode === 'count')
    checks.push([
      countGrep !== undefined &&
        countGrep.status === 'completed' &&
        countGrep.result.includes('b.js: 1') &&
        countGrep.result.includes('c.jsx: 1') &&
        !countGrep.result.includes('a.ts') &&
        !countGrep.result.includes('d.tsx') &&
        !countGrep.result.includes('e.md') &&
        !countGrep.result.includes('f.ts'),
      `grep count include *.{js,jsx} counts only js/jsx files: ${countGrep?.result.slice(0, 400)}`,
    ])
    const noMatchGrep = rows.find(
      (item) => item.tool === 'grep' && inputOf(item).include === '*.py',
    )
    checks.push([
      noMatchGrep !== undefined &&
        noMatchGrep.status === 'completed' &&
        noMatchGrep.result.includes('No matches.'),
      `grep include with no matching files returns empty: ${noMatchGrep?.result}`,
    ])
    const badGrep = rows.find((item) => item.tool === 'grep' && inputOf(item).include === '!*.ts')
    checks.push([
      badGrep !== undefined &&
        badGrep.status === 'completed' &&
        badGrep.result.includes('bad_frame') &&
        badGrep.result.includes('include') &&
        /positive|negation/iu.test(badGrep.result),
      `grep refuses a negated include pattern: ${badGrep?.result.slice(0, 300)}`,
    ])
    const rawGrep = codeRow('fs.grep')
    const rawResult = firstJsonLine(rawGrep.result)
    const rawMatches = rawResult.matches
    checks.push([
      rawGrep.status === 'completed' &&
        rawResult.total === 1 &&
        Array.isArray(rawMatches) &&
        rawMatches.length === 1 &&
        object(rawMatches[0]) &&
        typeof rawMatches[0].path === 'string' &&
        rawMatches[0].path.includes('a.ts') &&
        rawMatches[0].line === 1 &&
        rawMatches[0].text === 'needle alpha',
      `Code Mode fs.grep applies the same include and path semantics: ${rawGrep.result.slice(0, 400)}`,
    ])

    // C2 host todo_write: direct, Code Mode and command bridge.
    const directTodo = rows.find((item) => item.tool === 'todo_write')
    const codeTodo = codeRow('host.todo_write')
    const codeTodoValue = firstJsonLine(codeTodo.result)
    const codeTodoUpdated = codeTodoValue.updated
    const codeTodoCounts = object(codeTodoUpdated)
      ? object(codeTodoUpdated.counts)
        ? codeTodoUpdated.counts
        : undefined
      : undefined
    const bridgeShell = shellRow('bridge-todo.json')
    const bridgeResult: unknown = JSON.parse(
      fs.readFileSync(path.join(ROOT_B, 'bridge-todo.json'), 'utf8'),
    )
    const bridgeCounts = object(bridgeResult)
      ? object(bridgeResult.counts)
        ? bridgeResult.counts
        : undefined
      : undefined
    const hostList: unknown = JSON.parse(fs.readFileSync(path.join(ROOT_B, 'host-ls.json'), 'utf8'))
    const hostTools = object(hostList) && Array.isArray(hostList.tools) ? hostList.tools : undefined
    const hostHelp: unknown = JSON.parse(
      fs.readFileSync(path.join(ROOT_B, 'host-help.json'), 'utf8'),
    )
    checks.push([
      directTodo !== undefined &&
        directTodo.status === 'completed' &&
        directTodo.result.includes('Updated todo list: 1 pending, 1 in progress, 0 completed.') &&
        codeTodo.status === 'completed' &&
        codeTodoValue.listed === true &&
        codeTodoValue.described === true &&
        object(codeTodoUpdated) &&
        codeTodoCounts !== undefined &&
        codeTodoCounts.pending === 0 &&
        codeTodoCounts.inProgress === 1 &&
        codeTodoCounts.completed === 1 &&
        bridgeShell.result.includes('[exit 0]') &&
        bridgeShell.result.includes('<bridge-todo') &&
        object(bridgeResult) &&
        bridgeCounts !== undefined &&
        bridgeCounts.pending === 1 &&
        bridgeCounts.inProgress === 0 &&
        bridgeCounts.completed === 2 &&
        hostTools !== undefined &&
        hostTools.some((tool: unknown) => object(tool) && tool.name === 'todo_write') &&
        !hostTools.some((tool: unknown) => object(tool) && tool.name === 'create_goal') &&
        object(hostHelp) &&
        hostHelp.name === 'host todo_write' &&
        hostHelp.tool === 'todo_write',
      `todo_write runs through direct, Code Mode, and command bridge with discovery/help: ${codeTodo.result.slice(0, 300)}`,
    ])
    checks.push([
      fs.existsSync(path.join(ROOT_B, 'denied.out')) &&
        fs.statSync(path.join(ROOT_B, 'denied.out')).size === 0 &&
        fs.existsSync(path.join(ROOT_B, 'denied.err')) &&
        fs.statSync(path.join(ROOT_B, 'denied.err')).size > 0,
      'the node host bridge refuses a host tool outside the remote matrix',
    ])

    const todoEvents = readTodoEvents(path.join(CONTEXT.runRoot, id, 'dsh-home', 'sessions'))
    const normalized = todoEvents.map((todos) =>
      todos.map((todo) => (object(todo) ? [todo.content, todo.status] : [undefined, undefined])),
    )
    checks.push([
      todoEvents.length === 3 &&
        JSON.stringify(normalized) ===
          JSON.stringify([
            directTodos.map((todo) => [todo.content, todo.status]),
            codeTodos.map((todo) => [todo.content, todo.status]),
            bridgeTodos.map((todo) => [todo.content, todo.status]),
          ]),
      `each todo_write path produces exactly one session event: ${JSON.stringify(normalized)}`,
    ])

    const tempDebris = walkFiles(ROOT_B).filter((file) =>
      path.basename(file).startsWith('.grimoire-transfer-'),
    )
    checks.push([
      tempDebris.length === 0,
      `no transfer staging files remain on the destination node: ${tempDebris.join(', ')}`,
    ])

    return checks
  },
}
