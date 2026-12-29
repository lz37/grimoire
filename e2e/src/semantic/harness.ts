import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

import { ActivationLedger, createArcanist, MemoryAgentAccessStore } from 'arcanist'
import { METHOD_JOB_WAIT, parseTrustedKeys, SigilHub } from 'sigil'

import { object } from '../harness/arguments.ts'
import { start } from '../harness/process.ts'
import {
  configOf,
  ensureIdentity,
  homeOf,
  sigilUrl,
  stateOf,
  writeNodeConfig,
} from '../harness/profile.ts'
import { CONTEXT } from '../mode/config.ts'

import {
  INVISIBLE_SECRET,
  OWNERS_ALPHA,
  OWNERS_BETA,
  OWNERS_INVISIBLE,
  SYMBOL_DECLARATION,
  writeLspConfig,
  writeMcpConfig,
  writeOwners,
  writeSources,
} from './fixtures.ts'
import { writeProgramFiles } from './program-fixtures.ts'
import { runProgramExercise } from './program.ts'
import { resultTransfer } from './result-transfer.ts'

import type { ChildProcess } from 'node:child_process'

import type {
  Clock,
  GlobalStorePort,
  ImagePort,
  Metrics,
  NodeInfo,
  NodeRegistryPort,
  RpcPort,
  WaitSource,
} from 'arcanist'
import type { ToolSpec } from 'arcanist'
import type { NodeMeta, SigilLogger, TrustedKey } from 'sigil'

import type { Variant } from './program-fixtures.ts'
import type { BindingObservation, ProgramContext } from './program-types.ts'
import type { ProgramEvidence } from './program.ts'

interface SemanticNode {
  readonly alias: string
  readonly dir: string
  readonly process: ChildProcess
}

interface OpenedWorkspace {
  readonly node: string
  readonly name: string
  readonly root: string
}

export interface OwnerObservation {
  readonly target: string
  readonly path: string
  readonly line: number
  readonly column: number
  readonly content: string
  readonly owner: string | undefined
  readonly raw: unknown
}

export interface SemanticEvidence {
  readonly alpha: {
    readonly diagnostics: unknown
    readonly references: unknown
    readonly reads: readonly {
      readonly path: string
      readonly line: number
      readonly column: number
      readonly content: string
    }[]
    readonly owners: readonly OwnerObservation[]
  }
  readonly slow: { readonly diagnostics: unknown }
  readonly beta: { readonly owner: OwnerObservation; readonly unknownRejected: boolean }
  readonly invisible: {
    readonly setup: {
      readonly opened: boolean
      readonly diagnostics: unknown
      readonly mcpOwnerHealthy: boolean
    }
    readonly denied: boolean
    readonly code?: string
    readonly message?: string
    readonly raw: unknown
    readonly text?: string
    readonly trace: {
      readonly existsBefore: boolean
      readonly existsAfter: boolean
      readonly wellFormedBefore: boolean
      readonly wellFormedAfter: boolean
      readonly preservedPrefix: boolean
      readonly setupEntries: number
      readonly arrivalsAfterSetup: number
      readonly entriesAfter: number
    }
  }
  readonly traces: Readonly<Record<string, readonly Record<string, unknown>[]>>
  readonly program?: ProgramEvidence
}

const silentLog: SigilLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return object(value) ? value : undefined
}

function arrayOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

async function waitOnline(hub: SigilHub, alias: string): Promise<void> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (hub.registry.findByName(alias)?.status === 'online') return
    // oxlint-disable-next-line no-await-in-loop -- poll the node registry until online
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`node ${alias} did not authenticate`)
}

async function outside(): Promise<never> {
  throw new Error('Unexpected non-workspace operation')
}

function seedWorkspace(
  root: string,
  options: {
    readonly owners: Readonly<Record<string, string>>
    readonly lsp: readonly { readonly name: string; readonly mode: string }[]
    readonly lspTrace: string
    readonly mcpTrace: string
    readonly variant?: Variant
  },
): void {
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(root, { recursive: true })
  for (const trace of [options.lspTrace, options.mcpTrace]) {
    fs.mkdirSync(path.dirname(trace), { recursive: true })
    fs.rmSync(trace, { force: true })
  }
  writeSources(root)
  const owners = writeOwners(root, options.owners)
  writeLspConfig(root, options.lsp, options.lspTrace)
  writeMcpConfig(root, owners, options.mcpTrace)
  if (options.variant !== undefined) writeProgramFiles(root, options.variant)
}

interface TraceSnapshot {
  readonly exists: boolean
  readonly wellFormed: boolean
  readonly raw: string
  readonly entries: readonly Record<string, unknown>[]
}

function traceSnapshot(file: string): TraceSnapshot {
  if (!fs.existsSync(file)) {
    return { exists: false, wellFormed: false, raw: '', entries: [] }
  }
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return { exists: false, wellFormed: false, raw: '', entries: [] }
  }
  const entries: Record<string, unknown>[] = []
  let wellFormed = true
  for (const line of raw.split('\n')) {
    if (line.trim().length === 0) continue
    try {
      const value: unknown = JSON.parse(line)
      const entry = recordOf(value)
      if (entry === undefined) {
        wellFormed = false
        continue
      }
      entries.push(entry)
    } catch {
      wellFormed = false
    }
  }
  return { exists: true, wellFormed, raw, entries }
}

function ownerFromValue(value: unknown): string | undefined {
  const record = recordOf(value)
  if (record === undefined) return undefined
  const structured = recordOf(record['structuredContent'])
  if (structured !== undefined && typeof structured['owner'] === 'string')
    return structured['owner']
  for (const block of arrayOf(record['content'])) {
    const row = recordOf(block)
    if (row === undefined || typeof row['text'] !== 'string') continue
    try {
      const parsed = recordOf(JSON.parse(row['text']))
      if (parsed !== undefined && typeof parsed['owner'] === 'string') return parsed['owner']
    } catch {
      // Not a JSON text block; keep looking.
    }
  }
  return undefined
}

function locationsFromReferences(value: unknown): {
  readonly locations: readonly {
    readonly path: string
    readonly line: number
    readonly column: number
  }[]
  readonly servers: readonly unknown[]
} {
  const servers = arrayOf(recordOf(value)?.['servers'])
  const locations: { path: string; line: number; column: number }[] = []
  for (const entry of servers) {
    const row = recordOf(entry)
    if (row === undefined) continue
    for (const location of arrayOf(row['locations'])) {
      const hit = recordOf(location)
      if (hit === undefined) continue
      const pathValue = hit['path']
      const line = hit['line']
      const column = hit['column']
      if (
        typeof pathValue === 'string' &&
        typeof line === 'number' &&
        Number.isSafeInteger(line) &&
        typeof column === 'number' &&
        Number.isSafeInteger(column)
      )
        locations.push({ path: pathValue, line, column })
    }
  }
  return { locations, servers }
}

/** Collect readable and structural evidence for one seeded semantic run. */
export async function runSemanticHarness(dir: string): Promise<SemanticEvidence> {
  const logDir = dir
  fs.mkdirSync(logDir, { recursive: true })
  dir = fs.mkdtempSync(path.join(CONTEXT.runRoot, 'semantic-'))
  const traces = path.join(dir, 'traces')
  fs.mkdirSync(traces, { recursive: true })
  const names = {
    alphaLsp: path.join(traces, 'alpha-lsp.jsonl'),
    alphaMcp: path.join(traces, 'alpha-mcp.jsonl'),
    slowLsp: path.join(traces, 'slow-lsp.jsonl'),
    betaLsp: path.join(traces, 'beta-lsp.jsonl'),
    betaMcp: path.join(traces, 'beta-mcp.jsonl'),
    invisibleLsp: path.join(traces, 'invisible-lsp.jsonl'),
    invisibleMcp: path.join(traces, 'invisible-mcp.jsonl'),
  }
  const roots = {
    alpha: path.join(dir, 'nodes', 'a', 'alpha'),
    slow: path.join(dir, 'nodes', 'a', 'slow-a'),
    beta: path.join(dir, 'nodes', 'b', 'beta'),
    invisible: path.join(dir, 'nodes', 'b', 'invisible-b'),
  }
  seedWorkspace(roots.alpha, {
    owners: OWNERS_ALPHA,
    lsp: [
      { name: 'semantic', mode: 'semantic' },
      { name: 'broken', mode: 'broken' },
    ],
    lspTrace: names.alphaLsp,
    mcpTrace: names.alphaMcp,
    variant: 'alpha',
  })
  seedWorkspace(roots.slow, {
    owners: OWNERS_ALPHA,
    lsp: [
      { name: 'semantic', mode: 'semantic' },
      { name: 'slow', mode: 'slow' },
    ],
    lspTrace: names.slowLsp,
    mcpTrace: path.join(traces, 'slow-mcp.jsonl'),
  })
  seedWorkspace(roots.beta, {
    owners: OWNERS_BETA,
    lsp: [{ name: 'semantic', mode: 'semantic' }],
    lspTrace: names.betaLsp,
    mcpTrace: names.betaMcp,
    variant: 'beta',
  })
  seedWorkspace(roots.invisible, {
    owners: OWNERS_INVISIBLE,
    lsp: [{ name: 'semantic', mode: 'semantic' }],
    lspTrace: names.invisibleLsp,
    mcpTrace: names.invisibleMcp,
  })

  const server = http.createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a loopback listener')
  const url = sigilUrl(address.port)
  const nodes = [
    { alias: 'sem-a', dir: path.join(dir, 'nodes', 'a') },
    { alias: 'sem-b', dir: path.join(dir, 'nodes', 'b') },
  ] as const
  const trusted: TrustedKey[] = []
  const processes: SemanticNode[] = []
  const logFiles: fs.WriteStream[] = []
  let activeHub: SigilHub | undefined
  try {
    const identities = await Promise.all(
      nodes.map(async (node) => {
        const key = await ensureIdentity(node, CONTEXT.weaved, url)
        writeNodeConfig(node, {
          url,
          description: 'semantic fixture node',
          machine: 'semantic-lab',
        })
        return { name: node.alias, key }
      }),
    )
    trusted.push(...parseTrustedKeys(identities))

    const hub = new SigilHub({
      trusted,
      heartbeat: { pingIntervalMs: 5_000, pongTimeoutMs: 5_000 },
      now: () => new Date(),
      log: silentLog,
    })
    activeHub = hub
    server.on('upgrade', (request, socket, head) => {
      if (request.url?.startsWith('/sigil') === true) hub.handleUpgrade(request, socket, head)
      else socket.destroy()
    })
    for (const node of nodes) {
      const log = fs.createWriteStream(path.join(logDir, `${node.alias}.log`), { flags: 'a' })
      logFiles.push(log)
      const child = start(
        CONTEXT.weaved,
        ['--config', configOf(node), '--state-dir', stateOf(node)],
        { env: { PATH: process.env.PATH, HOME: homeOf(node) }, stdio: ['ignore', 'pipe', 'pipe'] },
      )
      child.stdout?.pipe(log)
      child.stderr?.pipe(log)
      processes.push({ alias: node.alias, dir: node.dir, process: child })
    }
    await Promise.all(nodes.map((node) => waitOnline(hub, node.alias)))

    const bindingLog: BindingObservation[] = []
    const rpc: RpcPort = {
      request: (node, method, params, options) => {
        if (options?.binding !== undefined) {
          bindingLog.push({
            node,
            method,
            ...(options.agent === undefined ? {} : { agent: options.agent }),
            binding: {
              node_id: options.binding.node_id,
              ...(options.binding.workspace === undefined
                ? {}
                : { workspace: options.binding.workspace }),
              ...(options.binding.registration === undefined
                ? {}
                : { registration: options.binding.registration }),
            },
          })
        }
        return hub.request(node, method, params, options)
      },
    }
    const infoOf = (meta: NodeMeta): NodeInfo => ({
      name: meta.name,
      online: meta.status === 'online',
      nodeId: meta.node_id,
      description: hub.registry.description(meta.name),
      ...(meta.machine.length === 0 ? {} : { machine: meta.machine }),
      capabilities: [...meta.capabilities],
    })
    const registry: NodeRegistryPort = {
      async list(): Promise<readonly NodeInfo[]> {
        return hub.registry.list().map(infoOf)
      },
      async info(name: string): Promise<NodeInfo | undefined> {
        const meta = hub.registry.findByName(name)
        return meta === undefined ? undefined : infoOf(meta)
      },
      nodeId: (name) => hub.registry.findByName(name)?.node_id,
      onlineGeneration: (id) => hub.registry.onlineGeneration(id),
      resultRetention: (id) => hub.registry.resultRetention(id),
    }
    const global: GlobalStorePort = {
      list: outside,
      read: outside,
      write: outside,
      delete: outside,
    }
    const image: ImagePort = { read: outside }
    const clock: Clock = { now: Date.now }
    const metrics: Metrics = { observe: () => {} }
    const wait: WaitSource = {
      requestNode: (node, params, options) => rpc.request(node, METHOD_JOB_WAIT, params, options),
      ledger: new ActivationLedger(),
      // The typed node harness has no host message delivery channel.
      onMessage: () => () => {},
    }
    const access = new MemoryAgentAccessStore()
    access.registerRoot('setup')
    await access.registerManaged('semantic', {
      permissions: {
        allow: [
          { kind: 'workspace', workspace: 'alpha' },
          { kind: 'workspace', workspace: 'beta' },
          { kind: 'workspace', workspace: 'slow-a' },
        ],
        deny: [],
      },
    })
    // Scoped trusted consumer for the two-workspace C2/B2/B3 exercise: no
    // global or node permission, only ws:alpha and ws:beta.
    await access.registerManaged('program', {
      permissions: {
        allow: [
          { kind: 'workspace', workspace: 'alpha' },
          { kind: 'workspace', workspace: 'beta' },
        ],
        deny: [],
      },
    })
    const transfer = resultTransfer(rpc)
    const arcanist = createArcanist({
      access,
      rpc: transfer.rpc,
      resultIndex: transfer.store,
      registry,
      global,
      image,
      clock,
      metrics,
      wait,
    })
    const specs = new Map<string, ToolSpec>(arcanist.toolSpecs.map((spec) => [spec.name, spec]))
    const spec = (name: string): ToolSpec => {
      const found = specs.get(name)
      if (found === undefined) throw new Error(`missing tool spec ${name}`)
      return found
    }
    const contextFor = (agentId: string, facts: boolean) => {
      const base = arcanist.contextFor({
        agentId,
        signal: new AbortController().signal,
        log: () => {},
      })
      if (!facts) return base
      // Evaluation-only named opt-in: this typed consumer asks the real LSP
      // source for facts beside the page, without changing any contract or
      // model-visible rendering. Authorization still runs inside the tool spec.
      const lsp: typeof base.lsp = {
        ...base.lsp,
        query(scope, op, input) {
          return base.lsp.query(scope, op, { ...input, facts: true })
        },
      }
      return { ...base, lsp }
    }
    const call = async (
      agentId: string,
      name: string,
      args: Record<string, unknown>,
      facts = false,
    ) => {
      const current = spec(name)
      const produced = await current.execute(args, contextFor(agentId, facts))
      return produced
    }
    const callFacts = async (agentId: string, name: string, args: Record<string, unknown>) =>
      call(agentId, name, args, true)
    const callProgram = async (
      agentId: string,
      name: string,
      args: Record<string, unknown>,
      program?: ProgramContext,
    ) => {
      const current = spec(name)
      const context = {
        agentId,
        signal: new AbortController().signal,
        log: () => {},
        ...(program === undefined ? {} : { program }),
      }
      return current.execute(args, arcanist.contextFor(context))
    }

    const workspaces: readonly OpenedWorkspace[] = [
      { node: 'sem-a', name: 'alpha', root: roots.alpha },
      { node: 'sem-a', name: 'slow-a', root: roots.slow },
      { node: 'sem-b', name: 'beta', root: roots.beta },
      { node: 'sem-b', name: 'invisible-b', root: roots.invisible },
    ]
    let invisibleOpened = false
    for (const workspace of workspaces) {
      // oxlint-disable-next-line no-await-in-loop -- open workspaces in declared order before semantic queries
      const opened = await call('setup', 'ws_open', {
        target: `node:${workspace.node}`,
        path: workspace.root,
        name: workspace.name,
      })
      if (workspace.name === 'invisible-b') {
        invisibleOpened = opened.isError !== true
        continue
      }
      if (opened.isError === true) throw new Error(`cannot open workspace ${workspace.name}`)
    }

    // 1. Diagnostics establish tracking on the real LSP sessions. Facts keep the
    // successful server's diagnostics and the partial failures beside it.
    const alphaDiagnostics = await callFacts('semantic', 'lsp_diagnostics', {
      target: 'ws:alpha',
      path: SYMBOL_DECLARATION.path,
      timeout_ms: 10000,
    })
    const slowDiagnostics = await callFacts('semantic', 'lsp_diagnostics', {
      target: 'ws:slow-a',
      path: SYMBOL_DECLARATION.path,
      timeout_ms: 10000,
    })

    // 2. References consume the real structured facts from that same query. No
    // Markdown position is parsed, and no second LSP call fills a gap.
    const references = await callFacts('semantic', 'lsp_references', {
      target: 'ws:alpha',
      path: SYMBOL_DECLARATION.path,
      line: SYMBOL_DECLARATION.line,
      column: SYMBOL_DECLARATION.column,
      timeout_ms: 10000,
      selector: ['raw'],
    })
    const extracted = locationsFromReferences(references.value)
    const unique = new Map<
      string,
      { readonly path: string; readonly line: number; readonly column: number }
    >()
    for (const location of extracted.locations) {
      unique.set(`${location.path}:${location.line}:${location.column}`, location)
    }
    const locations = [...unique.values()].toSorted(
      (left, right) =>
        left.path.localeCompare(right.path) || left.line - right.line || left.column - right.column,
    )

    // 3. Read each hit line as raw text and feed that exact content to the
    // target's owner MCP fixture.
    const reads: { path: string; line: number; column: number; content: string }[] = []
    const owners: OwnerObservation[] = []
    for (const location of locations) {
      // oxlint-disable-next-line no-await-in-loop -- read reference lines in sorted order
      const line = await call('semantic', 'read', {
        target: 'ws:alpha',
        path: location.path,
        selector: [`${location.line}-${location.line}`, 'raw'],
      })
      const content = recordOf(line.value)?.text
      if (typeof content !== 'string')
        throw new Error('Reference read returned no text: ' + line.text)
      reads.push({ ...location, content })
      // oxlint-disable-next-line no-await-in-loop -- owner call consumes the line just read
      const owner = await call('semantic', 'mcp_tool_call', {
        target: 'ws:alpha',
        server: 'owner',
        tool: 'owner',
        arguments: { text: content },
        timeout_ms: 5_000,
      })
      owners.push({
        target: 'ws:alpha',
        ...location,
        content,
        owner: ownerFromValue(owner.value),
        raw: owner.value,
      })
    }

    // 4. Same-named MCP service on node B returns a different value for the
    // same observed line content.
    const betaArgs = { target: 'ws:beta', path: SYMBOL_DECLARATION.path, timeout_ms: 10000 }
    await callFacts('semantic', 'lsp_diagnostics', betaArgs)
    const beta = await callFacts('semantic', 'lsp_references', {
      ...betaArgs,
      ...SYMBOL_DECLARATION,
    })
    const betaHit = locationsFromReferences(beta.value).locations.find(
      (location) =>
        location.path === reads[0]?.path &&
        location.line === reads[0]?.line &&
        location.column === reads[0]?.column,
    )
    if (!betaHit) throw new Error('Second ownership seed did not reproduce the source location')
    const betaRead = await call('semantic', 'read', {
      target: 'ws:beta',
      path: betaHit.path,
      selector: [`${betaHit.line}-${betaHit.line}`, 'raw'],
    })
    const probeLine = recordOf(betaRead.value)?.text
    if (typeof probeLine !== 'string')
      throw new Error('Second seed returned no text: ' + betaRead.text)
    const betaOwner = await call('semantic', 'mcp_tool_call', {
      target: 'ws:beta',
      server: 'owner',
      tool: 'owner',
      arguments: { text: probeLine },
      timeout_ms: 5_000,
    })
    const betaObservation: OwnerObservation = {
      target: 'ws:beta',
      ...betaHit,
      content: probeLine,
      owner: ownerFromValue(betaOwner.value),
      raw: betaOwner.value,
    }

    const unknown = await call('semantic', 'mcp_tool_call', {
      target: 'ws:beta',
      server: 'owner',
      tool: 'owner',
      arguments: { text: 'unregistered line' },
      timeout_ms: 5000,
    })

    // 5. The invisible workspace is real and healthy before the managed denial:
    // the trusted setup Agent initializes its LSP and MCP fixtures and proves the
    // owner tool returns the hidden value. Its invocations are the trace baseline.
    const invisibleDiagnostics = await callFacts('setup', 'lsp_diagnostics', {
      target: 'ws:invisible-b',
      path: SYMBOL_DECLARATION.path,
      timeout_ms: 10000,
    })
    const invisibleSetupOwner = await call('setup', 'mcp_tool_call', {
      target: 'ws:invisible-b',
      server: 'owner',
      tool: 'owner',
      arguments: { text: probeLine },
      timeout_ms: 5_000,
    })
    const invisibleOwnerHealthy =
      invisibleSetupOwner.isError !== true &&
      ownerFromValue(invisibleSetupOwner.value) === INVISIBLE_SECRET
    const beforeDenial = traceSnapshot(names.invisibleMcp)

    // 6. The managed Agent may not address the invisible workspace: the real
    // permission stage refuses before any RPC reaches the node or the MCP tool.
    const rejected = await call('semantic', 'mcp_tool_call', {
      target: 'ws:invisible-b',
      server: 'owner',
      tool: 'owner',
      arguments: { text: probeLine },
      timeout_ms: 5_000,
    })
    const afterDenial = traceSnapshot(names.invisibleMcp)
    const preservedPrefix =
      beforeDenial.exists && afterDenial.exists && afterDenial.raw.startsWith(beforeDenial.raw)
    const failure = recordOf(rejected.value)
    const invisible = {
      setup: {
        opened: invisibleOpened,
        diagnostics: invisibleDiagnostics.value,
        mcpOwnerHealthy: invisibleOwnerHealthy,
      },
      denied: rejected.isError === true,
      code: typeof failure?.code === 'string' ? failure.code : undefined,
      message: typeof failure?.message === 'string' ? failure.message : undefined,
      raw: rejected.value,
      ...(rejected.text === undefined ? {} : { text: rejected.text }),
      trace: {
        existsBefore: beforeDenial.exists,
        existsAfter: afterDenial.exists,
        wellFormedBefore: beforeDenial.wellFormed,
        wellFormedAfter: afterDenial.wellFormed,
        preservedPrefix,
        setupEntries: beforeDenial.entries.length,
        arrivalsAfterSetup: preservedPrefix
          ? afterDenial.entries.length - beforeDenial.entries.length
          : -1,
        entriesAfter: afterDenial.entries.length,
      },
    }
    const evidence = {
      alpha: {
        diagnostics: alphaDiagnostics.value,
        references: references.value,
        reads,
        owners,
      },
      slow: { diagnostics: slowDiagnostics.value },
      beta: {
        owner: betaObservation,
        unknownRejected: unknown.isError === true && recordOf(unknown.value)?.isError === true,
      },
      invisible,
      traces: {
        alphaLsp: traceSnapshot(names.alphaLsp).entries,
        alphaMcp: traceSnapshot(names.alphaMcp).entries,
        slowLsp: traceSnapshot(names.slowLsp).entries,
        betaLsp: traceSnapshot(names.betaLsp).entries,
        betaMcp: traceSnapshot(names.betaMcp).entries,
        invisibleLsp: traceSnapshot(names.invisibleLsp).entries,
        invisibleMcp: afterDenial.entries,
      },
    }
    fs.writeFileSync(
      path.join(logDir, 'receipts.json'),
      JSON.stringify(
        {
          services: Object.fromEntries(
            Object.entries(evidence.traces).map(([key, entries]) => [
              key,
              entries.map(({ method, tool, id }) => ({ method, tool, id })),
            ]),
          ),
          references: extracted.locations.length,
          reads: reads.length,
          owners: owners.map(({ owner }) => owner),
          secondSeed: betaObservation.owner,
          denied: invisible.code,
        },
        null,
        2,
      ),
    )
    // Keep the original L3 trace snapshots and receipts above untouched; the
    // trusted program-data exercise runs after them on the same two nodes.
    const transfers = await transfer.exercise(callProgram)
    fs.writeFileSync(path.join(logDir, 'result-transfers.json'), JSON.stringify(transfers, null, 2))
    const bindingStart = bindingLog.length
    const nodeIds = {
      'sem-a': hub.registry.findByName('sem-a')?.node_id,
      'sem-b': hub.registry.findByName('sem-b')?.node_id,
    }
    const program = await runProgramExercise({
      roots: { alpha: roots.alpha, beta: roots.beta },
      traces: names,
      call: callProgram,
      revokeBeta: async () => {
        await access.registerManaged('program', {
          permissions: {
            allow: [{ kind: 'workspace', workspace: 'alpha' }],
            deny: [],
          },
        })
      },
      bindingEvidence: () => ({ entries: bindingLog.slice(bindingStart), nodeIds }),
    })
    fs.writeFileSync(
      path.join(logDir, 'program-receipts.json'),
      `${JSON.stringify(
        {
          programBytes: program.budget,
          drift: {
            keys: Object.keys(program.drift),
            diskInitial: program.drift.diskInitial,
            diskEdited: program.drift.diskEdited,
            diskEmpty: program.drift.diskEmpty,
          },
          impact: {
            submissions: program.impact.submissionIds,
            completions: program.impact.completionIds,
            references: program.impact.references.program?.status,
            symbols: program.impact.symbols.program?.status,
            outcomes: program.impact.outcomes.length,
          },
          guarded: {
            create: program.b3.guarded.diskCreate,
            edit: program.b3.guarded.diskEdit,
          },
          budget: {
            calls: program.budgetRun.shared.calls,
            completed: program.budgetRun.shared.completed,
            bytes: program.budgetRun.shared.bytes,
            agents: Object.keys(program.budgetRun.shared.agents),
            nodes: Object.keys(program.budgetRun.shared.nodes),
            services: Object.keys(program.budgetRun.shared.services).length,
          },
          bindings: program.bindings.entries.length,
        },
        null,
        2,
      )}\n`,
    )
    fs.writeFileSync(
      path.join(logDir, 'program-evidence.json'),
      `${JSON.stringify(program, null, 2)}\n`,
    )
    return { ...evidence, program }
  } finally {
    const closed = processes.map(({ process: child }) => {
      if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
      const done = once(child, 'close')
      child.kill('SIGKILL')
      return done
    })
    await Promise.all(closed)
    for (const log of logFiles) log.end()
    server.close()
    server.closeAllConnections()
    await activeHub?.close()
    fs.rmSync(dir, { force: true, recursive: true })
  }
}
