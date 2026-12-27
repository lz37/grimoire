import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { fileURLToPath } from 'node:url'

import { readNdjson } from 'e2e/harness/events'
import { auditTools, createRequestMeasurement, measureRequest } from 'e2e/harness/metrics'
import { waitPort } from 'e2e/harness/ports'
import { start } from 'e2e/harness/process'
import { messagesCompat } from 'e2e/harness/profile'
import { sleep } from 'e2e/harness/wait'

import { scriptedScenario, scenarioTransform } from '../calibration/scripted-scenario.ts'
import { analyzeRequestBody, appendAudit } from '../memory/audit.ts'

import { DELEGATED_SOLVE_LIMIT, PROVIDER_PORT, REVIEW_LIMIT, solveLimit } from './config.ts'
import { stop } from './lab.ts'
import { modelResponse } from './model.ts'

import type { ProviderCall } from 'e2e/harness/arguments'
import type { ProviderEntry, ProviderSurface, ToolAudit } from 'e2e/harness/events'

import type { ProviderOptions } from '../calibration/scripted-scenario.ts'
import type { Task } from '../tasks/catalog.ts'

import type { BenchmarkConfig } from './config.ts'
import type { RequestReceipt } from './wire.ts'

type TrustedNode = 'bench' | 'peer'

export interface RuntimeProviderOptions extends ProviderOptions {
  readonly trustedNodes?: readonly TrustedNode[]
  readonly compaction?: { readonly text: string }
}

interface NodeLog {
  readonly node: TrustedNode
  readonly file: string
  readonly offset: number
}

async function waitForAuthentication(logs: readonly NodeLog[]) {
  await Promise.all(
    logs.map(async ({ node, file, offset }) => {
      const fd = fs.openSync(file, 'r')
      try {
        const deadline = performance.now() + 20_000
        let scanned = offset
        while (performance.now() < deadline) {
          const { size } = fs.fstatSync(fd)
          if (size > scanned) {
            const tail = Buffer.allocUnsafe(size - offset)
            const read = fs.readSync(fd, tail, 0, tail.length, offset)
            if (tail.subarray(0, read).includes('weaved: authenticated;')) return
            scanned = offset + read
          }
          // oxlint-disable-next-line no-await-in-loop -- Poll this node's authentication log until it confirms handshake
          await sleep(100)
        }
        throw new Error(`Isolated weaved ${node} did not authenticate for this SDK process`)
      } finally {
        fs.closeSync(fd)
      }
    }),
  )
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export async function provider(
  dir: string,
  task: Task,
  config: BenchmarkConfig,
  options: RuntimeProviderOptions = {},
) {
  const { live, model, gateway, key } = config
  const maxTokens = config.maxTokens[task]
  const port = PROVIDER_PORT
  const logDir = options.logDir ?? dir
  const nodeDir = options.nodeDir ?? dir
  // A lab can outlive several SDK processes. Snapshot before spawning this SDK,
  // not when ready() is called: its authentication might already have landed.
  const trustedNodes: readonly TrustedNode[] =
    options.trustedNodes ?? (task === 'drift' ? ['bench', 'peer'] : ['bench'])
  const nodeLogs = trustedNodes.map((node) => {
    const file = `${nodeDir}/${node === 'peer' ? 'node-b' : 'node'}.log`
    return { node, file, offset: fs.statSync(file).size }
  })
  const token = randomUUID()
  const api = live ? 'anthropic-messages' : 'openai-completions'
  const compaction =
    options.compaction === undefined
      ? undefined
      : {
          model: `${model}-compaction`,
          text: options.compaction.text,
          maxTokens: Math.min(maxTokens, 256),
        }
  const yaml = `- id: llm-pi-ai
  config:
    providers:
      bench:
        displayName: Benchmark
        api: ${api}
        baseURL: http://127.0.0.1:${port}${live ? '' : '/v1'}
        apiKeyEnv: BENCH_LOCAL_KEY
        ${live ? messagesCompat(model) : 'compat: { supportsUsageInStreaming: false, maxTokensField: max_tokens }'}
        models:
          - id: ${JSON.stringify(model)}
            contextWindow: 65536
            maxTokens: ${maxTokens}
            input: [text]
${
  compaction === undefined
    ? ''
    : `          - id: ${JSON.stringify(compaction.model)}
            contextWindow: 65536
            maxTokens: ${compaction.maxTokens}
            input: [text]
- id: compaction-basic
  config:
    auto: false
    retainTail: true
    retainTokens: 0
    headroomTokens: 1024
    summarizationProvider: bench
    summarizationModel: ${JSON.stringify(compaction.model)}
    maxTokens: ${compaction.maxTokens}
`
}- id: agent-default-model
  config:
    provider: bench
    model: ${JSON.stringify(model)}
- id: auxiliary-model-session-title
  config: { model: primary }
`
  let phase: 'solve' | 'review' = 'solve'
  const blankWire = {
    requests: 0,
    auxiliaryRejected: 0,
    initialMessages: 0,
    priorAssistant: false,
    feedbackVisible: false,
    error: '',
  }
  // Review keeps the conversation (and its retransmitted solve results).
  const liveMeasure = createRequestMeasurement()
  let current: {
    requests: number
    requestLimit: number
    auxiliaryRejected: number
    initialMessages: number
    priorAssistant: boolean
    feedbackVisible: boolean
    error: string
    entries: RequestReceipt[]
    calls: ProviderCall[]
    surface?: readonly ProviderSurface[]
    tools?: ToolAudit
  } = {
    ...blankWire,
    requestLimit: solveLimit(task),
    entries: [],
    calls: [],
  }
  if (!live) {
    const file = `${logDir}/scenario.json`
    const gate = `${logDir}/provider.go`
    const scenario = options.scenario ?? scriptedScenario(task, options)
    fs.mkdirSync(logDir, { recursive: true, mode: 0o700 })
    fs.rmSync(gate, { force: true })
    fs.writeFileSync(
      file,
      JSON.stringify(
        compaction === undefined
          ? scenario
          : { ...scenario, compaction: { model: compaction.model, text: compaction.text } },
      ),
    )
    const transformModule = scenarioTransform(task, options.path)
    const child = start(
      process.execPath,
      [
        fileURLToPath(import.meta.resolve('e2e/servers/provider')),
        file,
        logDir,
        'provider',
        String(port),
        ...(transformModule ? [transformModule] : []),
      ],
      { env: { PATH: process.env.PATH, E2E_GATE: gate, E2E_CALL_SHAPES: '1' } },
    )
    try {
      await waitPort(port, 'local provider', 4000)
    } catch (error) {
      await stop(child)
      throw error
    }
    let offset = 0
    let callOffset = 0
    let titleOffset = 0
    function readRequests() {
      const steps: (ProviderEntry & RequestReceipt)[] = []
      let titles = 0
      for (const entry of readNdjson<ProviderEntry & RequestReceipt>(
        `${logDir}/provider-requests.ndjson`,
      )) {
        if (entry.kind === 'title') titles++
        else if (entry.kind !== 'compact') steps.push(entry)
      }
      return { steps, titles }
    }
    const calls = () => readNdjson<ProviderCall>(`${logDir}/provider-calls.ndjson`)
    return {
      token,
      yaml,
      maxTokens,
      ready: async () => {
        await waitForAuthentication(nodeLogs)
        fs.writeFileSync(gate, 'ready')
      },
      get wire() {
        const { steps: requests, titles } = readRequests()
        const steps = requests.slice(offset)
        const surface = steps.find(
          (entry) => entry.delegated !== true && entry.surface !== undefined,
        )
        return {
          requests: steps.length,
          feedbackVisible: steps.some((entry) => entry.feedbackVisible),
          priorAssistant: steps[0]?.priorAssistant,
          titles: titles - titleOffset,
          ...(surface?.surface === undefined ? {} : { surface: surface.surface }),
          ...(surface?.toolAudit === undefined ? {} : { tools: surface.toolAudit }),
          calls: calls().slice(callOffset),
          entries: steps,
          error: '',
        }
      },
      beginReview() {
        // Only a committed end of the scripted solve may advance the fixture.
        const { steps, titles } = readRequests()
        offset = steps.length
        callOffset = calls().length
        titleOffset = titles
        if (offset !== scenario.steps.findIndex((step) => 'text' in step) + 1)
          throw new Error('Calibration steps crossed the solve/review boundary')
      },
      close: () => stop(child),
    }
  }
  if (!gateway || !key)
    throw new Error('Live comparison requires LITELLM_BASE_URL and LITELLM_API_KEY')
  const gate = Promise.withResolvers<void>()
  const abort = new AbortController()
  const forward = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: Buffer<ArrayBuffer> | string,
    counters: { error: string },
    observation?: {
      write(chunk: Uint8Array): void
      finish(httpStatus: number | undefined, disconnected: boolean): void
    },
  ) => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
    }
    if (typeof req.headers['anthropic-beta'] === 'string')
      headers['anthropic-beta'] = req.headers['anthropic-beta']
    let httpStatus: number | undefined
    let disconnected = true
    try {
      const remote = await fetch(`${gateway}/v1/messages`, {
        method: 'POST',
        headers,
        body,
        signal: abort.signal,
        redirect: 'error',
      })
      httpStatus = remote.status
      if (!remote.ok)
        counters.error = `${observation === undefined ? 'compaction gateway' : 'gateway'} HTTP ${httpStatus}`
      res.writeHead(remote.status, {
        'content-type': remote.headers.get('content-type') ?? 'text/event-stream',
      })
      if (remote.body)
        for await (const chunk of remote.body) {
          res.write(chunk)
          if (remote.ok) observation?.write(chunk)
        }
      disconnected = false
    } finally {
      observation?.finish(httpStatus, disconnected)
    }
    res.end()
  }
  // The ephemeral local key, not the gateway credential, goes into the dsh process.
  const server = http.createServer(async (req, res) => {
    if (
      req.method !== 'POST' ||
      req.url?.split('?')[0] !== '/v1/messages' ||
      (req.headers['x-api-key'] !== token && req.headers.authorization !== `Bearer ${token}`)
    ) {
      res.writeHead(403).end()
      return
    }
    await gate.promise
    const active = phase
    const counters = current
    try {
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        if (!Buffer.isBuffer(chunk)) throw new TypeError('Expected binary HTTP body')
        chunks.push(chunk)
      }
      const body = Buffer.concat(chunks)
      const parsed: unknown = JSON.parse(body.toString())
      if (
        !record(parsed) ||
        !Array.isArray(parsed.messages) ||
        typeof parsed.max_tokens !== 'number' ||
        !Number.isInteger(parsed.max_tokens) ||
        parsed.max_tokens < 1
      ) {
        counters.error = 'invalid inference request'
        res.writeHead(400).end(counters.error)
        return
      }
      if (compaction !== undefined && parsed.model === compaction.model) {
        if (
          (parsed.tools !== undefined && !Array.isArray(parsed.tools)) ||
          parsed.max_tokens > compaction.maxTokens
        ) {
          counters.error = 'invalid compaction inference request'
          res.writeHead(400).end(counters.error)
          return
        }
        // Native compaction replays tool definitions with its history. Route by
        // the auxiliary alias without counting it as a solve or memory delivery.
        parsed.model = model
        await forward(req, res, JSON.stringify(parsed), counters)
        return
      }
      // As in scripted calibration, tool-free title requests are not task turns.
      if (!Array.isArray(parsed.tools) || !parsed.tools.length) {
        counters.auxiliaryRejected++
        res.writeHead(400).end('auxiliary inference is not a benchmark step')
        return
      }
      if (counters.requests >= counters.requestLimit) {
        counters.error = 'request cap reached'
        res.writeHead(400).end(counters.error)
        return
      }
      if (counters.requests === 0) {
        counters.initialMessages = parsed.messages.length
        counters.priorAssistant = parsed.messages.some(
          (m: unknown) => record(m) && m.role === 'assistant',
        )
        counters.feedbackVisible = body.includes('blame')
        if (
          (active === 'solve' && counters.feedbackVisible) ||
          (active === 'review' && !counters.priorAssistant)
        ) {
          counters.error =
            active === 'solve'
              ? 'feedback tool exposed during solve'
              : 'missing prior assistant history'
          res.writeHead(400).end(counters.error)
          return
        }
      }
      if (active === 'solve' && body.includes('blame')) {
        counters.feedbackVisible = true
        counters.error = 'feedback tool exposed during solve'
        res.writeHead(400).end(counters.error)
        return
      }
      if (parsed.model !== model || parsed.max_tokens > maxTokens) {
        counters.error = 'unexpected model or token cap'
        res.writeHead(400).end('benchmark model or output cap exceeded')
        return
      }
      if (counters.surface === undefined) {
        const inspected = auditTools(parsed.tools)
        counters.surface = inspected.surface
        counters.tools = inspected.audit
      }
      const request = counters.requests++
      if (options.audit) {
        appendAudit(options.audit.path, {
          request,
          phase: active,
          ...analyzeRequestBody(parsed, options.audit.sentinels, options.audit.probes),
        })
      }
      const measured = measureRequest(liveMeasure, parsed, body.length)
      const entry = {
        index: request,
        kind: 'pending',
        phase: active,
        maxTokens: parsed.max_tokens,
        toolCalls: 0,
        ...measured,
      }
      counters.entries.push(entry)
      const trace = modelResponse(request, parsed.stream === true, counters.calls)
      await forward(req, res, body, counters, {
        write: (chunk) => trace.write(chunk),
        finish(httpStatus, disconnected) {
          Object.assign(entry, trace.finish(httpStatus, disconnected))
        },
      })
    } catch {
      if (!abort.signal.aborted) counters.error = 'gateway connection failed'
      res.destroy()
    }
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return {
    get wire() {
      return {
        ...current,
        titles: current.auxiliaryRejected,
        // This gateway cannot identify a child conversation reliably.
        attributionUnknown: current.calls.some(
          (call) => call.tool === 'subagent' || call.tool === 'subagent_fork',
        ),
      }
    },
    token,
    yaml,
    maxTokens,
    ready: async () => {
      await waitForAuthentication(nodeLogs)
      gate.resolve()
    },
    onSubagentStarted() {
      // Keep the shared count intact, even if several children start.
      if (phase === 'solve') current.requestLimit = DELEGATED_SOLVE_LIMIT
    },
    beginReview: () => {
      phase = 'review'
      current = {
        ...blankWire,
        requestLimit: REVIEW_LIMIT,
        entries: [],
        calls: [],
      }
    },
    close: async () => {
      gate.resolve()
      abort.abort()
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    },
  }
}
