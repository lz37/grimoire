import assert from 'node:assert/strict'
import test from 'node:test'

import { object } from '../harness/arguments.ts'

import {
  assistantMessage,
  compactionItem,
  configurationUpdate,
  functionCallItem,
  functionCallOutput,
  reasoningItem,
  userMessage,
} from './protocol.ts'
import { startResponsesProvider, startStrippingProxy } from './provider.ts'

import type { JsonRecord } from './protocol.ts'
import type { ProviderHandler } from './provider.ts'

function dataFrames(text: string): JsonRecord[] {
  return text
    .split('\n\n')
    .map((block) => block.split('\n').find((line) => line.startsWith('data:')))
    .filter((line): line is string => line !== undefined)
    .map((line) => line.slice(5).trim())
    .filter((data) => data !== '[DONE]')
    .map((data) => {
      const frame: unknown = JSON.parse(data)
      assert(object(frame))
      return frame
    })
}

function terminalOutput(frames: JsonRecord[]): JsonRecord[] {
  const response = frames.at(-1)?.['response']
  assert(object(response))
  const output = response['output']
  assert(Array.isArray(output))
  return output.filter((item): item is JsonRecord => object(item))
}

async function postJson(url: string, body: JsonRecord, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

const autoBody: JsonRecord = {
  model: 'fixture-model',
  input: [userMessage('msg_u1', 'hello')],
  stream: true,
  store: false,
  include: ['reasoning.encrypted_content'],
  context_management: [{ type: 'compaction', compact_threshold: 2000 }],
}

void test('direct provider streams ordered items and terminal output with the same ids', async () => {
  const ordered = [
    compactionItem('cmp_1'),
    configurationUpdate('cu_1', { effort: 'high' }),
    reasoningItem('rs_1', 'thinking'),
    assistantMessage('msg_a1', 'answer'),
    functionCallItem('fc_1', 'call_1', 'read', { file_path: 'x.txt' }),
  ]
  const provider = await startResponsesProvider({
    model: 'fixture-model',
    handler: () => ({ kind: 'items', responseId: 'resp_1', items: ordered }),
  })
  try {
    const response = await postJson(`${provider.baseURL}/responses`, autoBody, {
      authorization: 'Bearer stub-token',
      accept: 'text/event-stream',
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/u)
    const frames = dataFrames(await response.text())
    assert.equal(frames[0]?.type, 'response.created')
    const completed = frames.at(-1)
    assert.equal(completed?.type, 'response.completed')
    const output = terminalOutput(frames)
    assert.deepEqual(
      output.map((item) => item['id']),
      ['cmp_1', 'cu_1', 'rs_1', 'msg_a1', 'fc_1'],
    )
    const addedIds = frames
      .filter((frame) => frame.type === 'response.output_item.added')
      .map((frame) => {
        const item = frame.item
        assert(object(item))
        return item['id']
      })
    assert.deepEqual(addedIds, ['cmp_1', 'cu_1', 'rs_1', 'msg_a1', 'fc_1'])
    const providerRequest = provider.requests[0]
    assert.equal(providerRequest?.endpoint, 'responses')
    assert.deepEqual(providerRequest?.body['context_management'], [
      { type: 'compaction', compact_threshold: 2000 },
    ])
    assert.equal(providerRequest?.body['store'], false)
    assert.deepEqual(providerRequest?.body['include'], ['reasoning.encrypted_content'])
  } finally {
    await provider.close()
  }
})

void test('provider compact endpoint returns the complete ordered window', async () => {
  const window = [
    userMessage('msg_keep', 'retained context'),
    compactionItem('cmp_beta'),
    assistantMessage('msg_tail', 'tail'),
  ]
  const provider = await startResponsesProvider({
    handler: (request) => {
      assert.equal(request.endpoint, 'compact')
      return { kind: 'window', responseId: 'cmp_resp_1', output: window }
    },
  })
  try {
    const response = await postJson(`${provider.baseURL}/responses/compact`, {
      model: 'fixture-model',
      input: [userMessage('msg_u1', 'old history')],
    })
    assert.equal(response.status, 200)
    const body: unknown = await response.json()
    assert(object(body))
    assert.equal(body['object'], 'response.compaction')
    const output = body['output']
    assert(Array.isArray(output))
    assert.deepEqual(
      output.map((item: unknown) => {
        assert(object(item))
        return item['id']
      }),
      ['msg_keep', 'cmp_beta', 'msg_tail'],
    )
    assert.equal(provider.requests[0]?.endpoint, 'compact')
  } finally {
    await provider.close()
  }
})

const codexHandler: ProviderHandler = (request) => {
  assert.equal(request.endpoint, 'codex')
  const input = request.body['input']
  assert(Array.isArray(input))
  const last: unknown = input.at(-1)
  assert(object(last))
  assert.equal(last['type'], 'compaction_trigger')
  return {
    kind: 'items',
    responseId: 'resp_codex',
    terminalEvent: 'response.done',
    items: [compactionItem('cmp_codex')],
  }
}

void test('Codex fixture enforces synthetic auth and consumes compaction_trigger', async () => {
  const provider = await startResponsesProvider({
    model: 'gpt-codex-fixture',
    codex: { enforceAuth: true, token: 'codex-token', accountId: 'account-a' },
    handler: codexHandler,
  })
  try {
    const url = `${provider.origin}/backend-api/codex/responses`
    const body = {
      model: 'gpt-codex-fixture',
      store: false,
      stream: true,
      input: [userMessage('msg_u1', 'remember'), { type: 'compaction_trigger' }],
    }
    const missing = await postJson(url, body)
    assert.equal(missing.status, 401)
    const wrongAccount = await postJson(url, body, {
      authorization: 'Bearer codex-token',
      'chatgpt-account-id': 'account-b',
    })
    assert.equal(wrongAccount.status, 403)
    const ok = await postJson(url, body, {
      authorization: 'Bearer codex-token',
      'chatgpt-account-id': 'account-a',
    })
    assert.equal(ok.status, 200)
    const frames = dataFrames(await ok.text())
    const terminal = frames.at(-1)
    assert.equal(terminal?.type, 'response.done')
    const output = terminalOutput(frames)
    assert.equal(output[0]?.['type'], 'compaction')
    assert.equal(output[0]?.['id'], 'cmp_codex')
  } finally {
    await provider.close()
  }
})

void test('stripping proxy removes request fields and rejects compact with recorded exchange', async () => {
  const provider = await startResponsesProvider({
    handler: (request) => {
      const hasContext = request.body['context_management'] !== undefined
      return {
        kind: 'items',
        items: [
          assistantMessage(
            'msg_a1',
            hasContext ? 'saw-context-management' : 'no-context-management',
          ),
        ],
      }
    },
  })
  const proxy = await startStrippingProxy({
    upstreamOrigin: provider.origin,
    stripRequestFields: ['context_management'],
    rejectCompactStatus: 404,
  })
  try {
    const response = await postJson(`${proxy.baseURL}/responses`, autoBody)
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.match(text, /no-context-management/u)
    assert.equal(provider.requests[0]?.body['context_management'], undefined)
    assert.deepEqual(proxy.exchanges[0]?.clientBody['context_management'], [
      { type: 'compaction', compact_threshold: 2000 },
    ])
    assert.equal(proxy.exchanges[0]?.forwardedBody['context_management'], undefined)

    const rejected = await postJson(`${proxy.baseURL}/responses/compact`, {
      model: 'fixture-model',
      input: [userMessage('msg_u1', 'old')],
    })
    assert.equal(rejected.status, 404)
    assert.equal(provider.requestsOf('compact').length, 0)
    assert.equal(proxy.exchanges[1]?.rejected, 'compact endpoint unsupported')
  } finally {
    await proxy.close()
    await provider.close()
  }
})

void test('stripping proxy removes compaction items from response stream and terminal output', async () => {
  const provider = await startResponsesProvider({
    handler: () => ({
      kind: 'items',
      items: [
        compactionItem('cmp_1'),
        configurationUpdate('cu_1'),
        assistantMessage('msg_a1', 'visible'),
      ],
    }),
  })
  const proxy = await startStrippingProxy({
    upstreamOrigin: provider.origin,
    stripResponseItemTypes: ['compaction'],
  })
  try {
    const response = await postJson(`${proxy.baseURL}/responses`, autoBody)
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.doesNotMatch(text, /"cmp_1"/u)
    const frames = dataFrames(text)
    const output = terminalOutput(frames)
    assert.deepEqual(
      output.map((item) => item['id']),
      ['cu_1', 'msg_a1'],
    )
    assert.equal(provider.requests.length, 1)
  } finally {
    await proxy.close()
    await provider.close()
  }
})

void test('failed, aborted and missing-terminal replies are distinguishable by the client', async () => {
  let mode: 'failed' | 'abort' | 'hang' = 'failed'
  const provider = await startResponsesProvider({
    handler: () => {
      if (mode === 'failed') {
        return { kind: 'failed', responseId: 'resp_f', code: 'server_error', message: 'boom' }
      }
      if (mode === 'abort') {
        return {
          kind: 'abort',
          events: [
            {
              event: 'response.output_item.done',
              data: {
                type: 'response.output_item.done',
                output_index: 0,
                item: compactionItem('cmp_partial'),
              },
            },
          ],
        }
      }
      return {
        kind: 'hang',
        events: [
          {
            event: 'response.output_item.done',
            data: {
              type: 'response.output_item.done',
              output_index: 0,
              item: compactionItem('cmp_partial'),
            },
          },
        ],
      }
    },
  })
  try {
    const failed = dataFrames(
      await (await postJson(`${provider.baseURL}/responses`, autoBody)).text(),
    )
    assert.equal(failed.at(-1)?.type, 'response.failed')

    mode = 'abort'
    await assert.rejects(async () => {
      const response = await postJson(`${provider.baseURL}/responses`, autoBody)
      const text = await response.text()
      if (!text.includes('response.completed')) throw new Error('stream aborted before terminal')
    })

    mode = 'hang'
    const controller = new AbortController()
    const pending = fetch(`${provider.baseURL}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(autoBody),
      signal: controller.signal,
    })
    const response = await pending
    const reader = response.body?.getReader()
    assert(reader !== undefined)
    const first = await reader.read()
    const chunk = new TextDecoder().decode(first.value)
    assert.match(chunk, /cmp_partial/u)
    controller.abort()
    await reader.cancel().catch(() => undefined)
  } finally {
    await provider.close()
  }
})

void test('scripted handler can see previous requests for multi-turn logic', async () => {
  const provider = await startResponsesProvider({
    handler: (request, requests) => {
      const input = request.body['input']
      assert(Array.isArray(input))
      const toolResults = input
        .filter((item: unknown) => object(item) && item['type'] === 'function_call_output')
        .map((item: unknown) => {
          assert(object(item))
          return item
        })
      if (toolResults.length === 0) {
        return {
          kind: 'items',
          items: [functionCallItem('fc_1', 'call_1', 'read', { file_path: 'probe.txt' })],
        }
      }
      assert.equal(requests.length > 1, true)
      return { kind: 'items', items: [assistantMessage('msg_done', 'tool roundtrip done')] }
    },
  })
  try {
    const first = await postJson(`${provider.baseURL}/responses`, {
      model: 'fixture-model',
      input: [userMessage('msg_u1', 'use the tool')],
      stream: true,
      store: false,
    })
    const frames = dataFrames(await first.text())
    const output = terminalOutput(frames)
    assert.equal(output[0]?.['type'], 'function_call')
    const second = await postJson(`${provider.baseURL}/responses`, {
      model: 'fixture-model',
      input: [
        userMessage('msg_u1', 'use the tool'),
        ...output,
        functionCallOutput('call_1', 'file contents'),
      ],
      stream: true,
      store: false,
    })
    const secondFrames = dataFrames(await second.text())
    const secondOutput = terminalOutput(secondFrames)
    assert.equal(secondOutput[0]?.['id'], 'msg_done')
  } finally {
    await provider.close()
  }
})
