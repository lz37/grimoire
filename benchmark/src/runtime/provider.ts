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
import { waitLog } from 'e2e/harness/wait'

import { scriptedScenario, scenarioTransform } from '../calibration/scripted-scenario.ts'

import { DELEGATED_SOLVE_LIMIT, PROVIDER_PORT, REVIEW_LIMIT, solveLimit } from './config.ts'
import { stop } from './lab.ts'
import { modelResponse } from './model.ts'

import type { ProviderCall } from 'e2e/harness/arguments'
import type { ProviderEntry, ProviderSurface, ToolAudit } from 'e2e/harness/events'

import type { ProviderOptions } from '../calibration/scripted-scenario.ts'
import type { Task } from '../tasks/catalog.ts'

import type { BenchmarkConfig } from './config.ts'
import type { RequestReceipt } from './wire.ts'

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export async function provider(
  dir: string,
  task: Task,
  config: BenchmarkConfig,
  options: ProviderOptions = {},
) {
  const { live, model, gateway, key } = config
  const maxTokens = config.maxTokens[task]
  const port = PROVIDER_PORT
  const token = randomUUID()
  const api = live ? 'anthropic-messages' : 'openai-completions'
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
- id: agent-default-model
  config:
    provider: bench
    model: ${JSON.stringify(model)}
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
  const readyLogs = async () => {
    await waitLog(`${dir}/node.log`, 'authenticated', 'isolated weaved', 20000)
    if (task === 'drift')
      await waitLog(`${dir}/node-b.log`, 'authenticated', 'isolated weaved peer', 20000)
  }
  if (!live) {
    const file = `${dir}/scenario.json`
    const gate = `${dir}/provider.go`
    const scenario = scriptedScenario(task, options)
    fs.writeFileSync(file, JSON.stringify(scenario))
    const transformModule = scenarioTransform(task, options.path)
    const child = start(
      process.execPath,
      [
        fileURLToPath(import.meta.resolve('e2e/servers/provider')),
        file,
        dir,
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
    const allRequests = () =>
      readNdjson<
        ProviderEntry & {
          priorAssistant?: boolean
          feedbackVisible?: boolean
          phase?: string
          delegated?: boolean
          toolCalls?: number
        } & RequestReceipt
      >(`${dir}/provider-requests.ndjson`)
    const requests = () => allRequests().filter((entry) => entry.kind !== 'title')
    const calls = () => readNdjson<ProviderCall>(`${dir}/provider-calls.ndjson`)
    return {
      token,
      yaml,
      maxTokens,
      ready: async () => {
        await readyLogs()
        fs.writeFileSync(gate, 'ready')
      },
      get wire() {
        const steps = requests().slice(offset)
        const surface = steps.find(
          (entry) => entry.delegated !== true && entry.surface !== undefined,
        )
        return {
          requests: steps.length,
          feedbackVisible: steps.some((entry) => entry.feedbackVisible),
          priorAssistant: steps[0]?.priorAssistant,
          titles: allRequests()
            .filter((entry) => entry.kind === 'title')
            .slice(titleOffset).length,
          ...(surface?.surface === undefined ? {} : { surface: surface.surface }),
          ...(surface?.toolAudit === undefined ? {} : { tools: surface.toolAudit }),
          calls: calls().slice(callOffset),
          entries: steps,
          error: '',
        }
      },
      beginReview() {
        // Only a committed end of the scripted solve may advance the fixture.
        offset = requests().length
        callOffset = calls().length
        titleOffset = allRequests().filter((entry) => entry.kind === 'title').length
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
      // As in scripted calibration, tool-free title requests are not task turns.
      // Their budget can be smaller than a large task's response limit.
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
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      }
      if (typeof req.headers['anthropic-beta'] === 'string')
        headers['anthropic-beta'] = req.headers['anthropic-beta']
      if (counters.surface === undefined) {
        const inspected = auditTools(parsed.tools)
        counters.surface = inspected.surface
        counters.tools = inspected.audit
      }
      const request = counters.requests++
      const measured = measureRequest(liveMeasure, parsed, body.length)
      const logged = {
        index: request,
        kind: 'pending',
        phase: active,
        maxTokens: parsed.max_tokens,
        toolCalls: 0,
        ...measured,
      }
      counters.entries.push(logged)
      const trace = modelResponse(request, parsed.stream === true, counters.calls)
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
        if (!remote.ok) counters.error = `gateway HTTP ${httpStatus}`
        res.writeHead(remote.status, {
          'content-type': remote.headers.get('content-type') ?? 'text/event-stream',
        })
        if (remote.body)
          for await (const chunk of remote.body) {
            res.write(chunk)
            if (remote.ok) trace.write(chunk)
          }
        disconnected = false
      } finally {
        Object.assign(logged, trace.finish(httpStatus, disconnected))
      }
      res.end()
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
      await readyLogs()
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
