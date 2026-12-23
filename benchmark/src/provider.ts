import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { fileURLToPath } from 'node:url'

import { readNdjson } from 'e2e/harness/events'
import { createRequestMeasurement, measureRequest } from 'e2e/harness/metrics'
import { waitPort } from 'e2e/harness/ports'
import { start } from 'e2e/harness/process'
import { messagesCompat } from 'e2e/harness/profile'
import { waitLog } from 'e2e/harness/wait'

import { impactSteps } from './impact.ts'
import { stop } from './lab.ts'
import { modelResponse } from './model.ts'

import type { ProviderCall } from 'e2e/harness/arguments'
import type { ProviderEntry } from 'e2e/harness/events'

import type { Task } from './lab.ts'
import type { CallMode, RequestReceipt } from './trace.ts'

export const live = process.argv.includes('--live')
export const solveLimit = (task: Task) => (task === 'computer' ? 12 : 9)
export const model = live
  ? (process.env.GRIMOIRE_E2E_MODEL ?? 'deepseek-v4.1-flash')
  : 'grimoire-smoke'
const port = 43857
const gateway = process.env.LITELLM_BASE_URL?.replace(/\/+$/u, '').replace(/\/v1$/u, '')
const key = process.env.LITELLM_API_KEY
// No subsequent subprocess (including `weaved init`) needs gateway credentials.
delete process.env.LITELLM_BASE_URL
delete process.env.LITELLM_API_KEY

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export interface ProviderOptions {
  readonly callMode?: CallMode
  readonly seed?: number
}

// Calibration exercises the same judge and real processes, never a model score.
function script(task: Task, options: ProviderOptions = {}) {
  const target = 'ws:lab'
  const open = { tool: 'ws_open', args: { target: 'node:bench', path: '/work', name: 'lab' } }
  const peerOpen = { tool: 'ws_open', args: { target: 'node:peer', path: '/work', name: 'mirror' } }
  const readA = { tool: 'read', args: { target, path: 'inventory.jsonl' } }
  const readB = { tool: 'read', args: { target: 'ws:mirror', path: 'inventory.jsonl' } }
  const call = (server: string, tool: string, args: Record<string, unknown>) => ({
    tool: 'mcp_tool_call',
    args: { target, server, tool, arguments: args, timeout: 10000 },
  })
  const steps: unknown[] = {
    code: [
      { tool: 'read', args: { target, path: 'price.mjs' } },
      {
        tool: 'write',
        args: {
          target,
          path: 'price.mjs',
          content:
            'export function calculateTotal(p,q) { const s = p*q; return Math.round((s * (s >= 100 ? 0.9 : 1) + (s < 50 ? 5 : 0)) * 100) / 100 }\n',
        },
      },
    ],
    cli: [
      {
        tool: 'shell',
        args: {
          target,
          workdir: '.',
          command: `awk '{print $7}' access.log | sort | uniq -c | sort -k1,1nr -k2 | head -3 | awk '{print $2,$1}' > report.txt`,
          timeout: 5000,
        },
      },
    ],
    repair: [
      { tool: 'read', args: { target, path: 'src/orders.js' } },
      {
        tool: 'edit',
        args: {
          target,
          path: 'src/orders.js',
          old_string: 'time <= end',
          new_string: 'time < end',
        },
      },
      {
        tool: 'shell',
        args: { target, workdir: '.', command: 'node --test test/*.test.js', timeout: 5000 },
      },
    ],
    computer: [
      call('desktop', 'list_windows', {}),
      call('desktop', 'get_app_state', { include_screenshot: false, tree_detail: 'minimal' }),
      call('desktop', 'click', { name: 'Fern', role: 'button' }),
    ],
    drift: [
      peerOpen,
      ...(options.callMode === 'multi' ? [{ calls: [readA, readB] }] : [readA, readB]),
      { transform: 'driftWrite' },
    ],
    impact: task === 'impact' ? impactSteps(target, options.callMode === 'multi') : [],
  }[task]
  const review = [
    { tool: 'ws_stat', args: { target } },
    { tool: 'mcp_ls', args: { target } },
    { tool: 'mcp_reload', args: { target, server: 'blame', timeout: 10000 } },
    { tool: 'mcp_ls', args: { target, server: 'blame' } },
    // The ticket window closed on submission; AT-SPI still answers on an empty desktop.
    ...(task === 'computer' ? [call('desktop', 'list_apps', {})] : []),
    call('blame', 'blame', {
      issues: 'calibration',
      limitations: 'no model',
      suggestions: 'none',
    }),
  ]
  return {
    steps: [
      open,
      { tool: 'mcp_ls', args: { target } },
      ...steps,
      { text: 'calibration done' },
      ...review,
      { text: 'calibration done' },
    ],
  }
}

export async function provider(dir: string, task: Task, options: ProviderOptions = {}) {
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
            maxTokens: 1536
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
  let current = {
    ...blankWire,
    entries: [] as RequestReceipt[],
    calls: [] as ProviderCall[],
  }
  const readyLogs = async () => {
    await waitLog(`${dir}/node.log`, 'authenticated', 'isolated weaved', 20000)
    if (task === 'drift')
      await waitLog(`${dir}/node-b.log`, 'authenticated', 'isolated weaved peer', 20000)
  }
  if (!live) {
    const file = `${dir}/scenario.json`
    const gate = `${dir}/provider.go`
    const scenario = script(task, options)
    fs.writeFileSync(file, JSON.stringify(scenario))
    const transformModule =
      task === 'drift'
        ? fileURLToPath(new URL('./drift-transform.ts', import.meta.url))
        : task === 'impact'
          ? fileURLToPath(new URL('./impact-transform.ts', import.meta.url))
          : undefined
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
        }
      >(`${dir}/provider-requests.ndjson`)
    const requests = () => allRequests().filter((entry) => entry.kind !== 'title')
    const calls = () => readNdjson<ProviderCall>(`${dir}/provider-calls.ndjson`)
    return {
      token,
      yaml,
      ready: async () => {
        await readyLogs()
        fs.writeFileSync(gate, 'ready')
      },
      get wire() {
        const steps = requests().slice(offset)
        const surface = steps.find(
          (entry) =>
            entry.delegated !== true && (entry as { surface?: unknown }).surface !== undefined,
        ) as { surface?: unknown } | undefined
        return {
          requests: steps.length,
          feedbackVisible: steps.some((entry) => entry.feedbackVisible),
          priorAssistant: steps[0]?.priorAssistant,
          titles: allRequests()
            .filter((entry) => entry.kind === 'title')
            .slice(titleOffset).length,
          ...(surface?.surface === undefined ? {} : { surface: surface.surface }),
          calls: calls().slice(callOffset),
          entries: steps as unknown as readonly RequestReceipt[],
          error: '',
        }
      },
      beginReview() {
        // Only a committed end of the scripted solve may advance the fixture.
        offset = requests().length
        callOffset = calls().length
        titleOffset = allRequests().filter((entry) => entry.kind === 'title').length
        if (
          offset !==
          scenario.steps.findIndex((step) => 'text' in (step as Record<string, unknown>)) + 1
        )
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
    const limit = active === 'review' ? 8 : solveLimit(task)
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
        typeof parsed.max_tokens !== 'number'
      ) {
        counters.error = 'invalid inference request'
        res.writeHead(400).end(counters.error)
        return
      }
      const tools: unknown[] = Array.isArray(parsed.tools) ? parsed.tools : []
      // dsh also asks for a tool-free session title with a larger budget. It is
      // neither a benchmark step nor a reason to spend extra gateway tokens.
      if (!tools.length && parsed.max_tokens > 1536) {
        counters.auxiliaryRejected++
        res.writeHead(400).end('auxiliary inference exceeds benchmark cap')
        return
      }
      if (counters.requests >= limit) {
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
      if (parsed.model !== model || parsed.max_tokens > 1536) {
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
      const request = counters.requests++
      const measured = measureRequest(liveMeasure, parsed, body.length)
      const logged = {
        index: request,
        kind: 'pending',
        phase: active,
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
    ready: async () => {
      await readyLogs()
      gate.resolve()
    },
    beginReview: () => {
      phase = 'review'
      current = {
        ...blankWire,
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
