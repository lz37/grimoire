import assert from 'node:assert/strict'
import test from 'node:test'

import { transforms } from './impact-transform.ts'

import type { ScriptedResult, TransformContext } from 'e2e/harness/scripted'

interface TestCall {
  readonly callId: string
  readonly tool: string
  readonly arguments: string
}

interface TestContextInput {
  readonly target?: string
  readonly index?: number
}

function context(
  results: TransformContext['results'],
  calls: readonly TestCall[],
  input?: TestContextInput,
): TransformContext {
  return {
    request: 1,
    step: 0,
    delegated: false,
    phase: 'solve',
    input,
    messages: [{ role: 'assistant', content: '', toolCalls: [...calls] }],
    results,
    latest: results.slice(-1),
  }
}

function numbered(text: string) {
  return text
    .split('\n')
    .map((line, index) => `${index + 1}:${line}`)
    .join('\n')
}

function ownerReply(callId: string, text: string, owner: string): ScriptedResult {
  return {
    callId,
    tool: 'mcp_tool_call',
    content: JSON.stringify({ owner, text: text.trim() }),
    json: { owner, text: text.trim() },
  }
}

await test('paired direct transforms derive locations from the direct LSP reply and preserve line text', () => {
  const consumerLine = 'export const alpha = OWNER_KEY'
  const registryLine = 'export const OWNER_KEY = 1'
  const registryReturn = '  return OWNER_KEY'
  const consumerColumn = consumerLine.indexOf('OWNER_KEY') + 1
  const registryColumn = registryLine.indexOf('OWNER_KEY') + 1
  const returnColumn = registryReturn.indexOf('OWNER_KEY') + 1
  const page = numbered(
    [
      '## semantic (4 locations)',
      '',
      '| Path | Line | Column |',
      '| --- | --- | --- |',
      `| src/consumer.mjs | 1 | ${consumerColumn} |`,
      `| src/registry.mjs | 1 | ${registryColumn} |`,
      `| src/registry.mjs | 3 | ${returnColumn} |`,
      `| src/registry.mjs | 3 | ${returnColumn} |`,
      '',
      '## broken',
      '',
      'error `upstream_error`: semantic index unavailable',
    ].join('\n'),
  )
  const referencesCall: TestCall = {
    callId: 'refs',
    tool: 'lsp_references',
    arguments: JSON.stringify({
      target: 'ws:lab',
      path: 'src/registry.mjs',
      line: 1,
      column: 14,
      include_declaration: true,
    }),
  }
  const referenceResult: ScriptedResult = {
    callId: 'refs',
    tool: 'lsp_references',
    content: page,
  }
  const readContext = context([referenceResult], [referencesCall], { target: 'ws:lab' })
  assert.deepEqual(transforms.pairedImpactRead(readContext), {
    calls: [
      { tool: 'read', args: { target: 'ws:lab', path: 'src/consumer.mjs', selector: ['raw'] } },
      { tool: 'read', args: { target: 'ws:lab', path: 'src/registry.mjs', selector: ['raw'] } },
    ],
  })
  const wrongTarget = context([referenceResult], [referencesCall], { target: 'ws:mirror' })
  assert.throws(() => transforms.pairedImpactRead(wrongTarget), /misaddressed/u)
  const wrongRequest = context(
    [referenceResult],
    [
      {
        ...referencesCall,
        arguments: JSON.stringify({
          target: 'ws:lab',
          path: 'src/registry.mjs',
          line: 2,
          column: 14,
          include_declaration: true,
        }),
      },
    ],
    { target: 'ws:lab' },
  )
  assert.throws(() => transforms.pairedImpactRead(wrongRequest), /Unexpected lsp_references/u)

  const readCalls: TestCall[] = [
    {
      callId: 'read-c',
      tool: 'read',
      arguments: JSON.stringify({ target: 'ws:lab', path: 'src/consumer.mjs', selector: ['raw'] }),
    },
    {
      callId: 'read-r',
      tool: 'read',
      arguments: JSON.stringify({ target: 'ws:lab', path: 'src/registry.mjs', selector: ['raw'] }),
    },
  ]
  const readResults: ScriptedResult[] = [
    referenceResult,
    { callId: 'read-c', tool: 'read', content: consumerLine },
    {
      callId: 'read-r',
      tool: 'read',
      content: `${registryLine}\n// OWNER_KEY in a comment\n${registryReturn}`,
    },
  ]
  const reply = transforms.pairedImpactReply(
    context(readResults, [referencesCall, ...readCalls], { target: 'ws:lab', index: 2 }),
  )
  assert.deepEqual(reply, {
    tool: 'mcp_tool_call',
    args: {
      target: 'ws:lab',
      server: 'owner',
      tool: 'owner',
      arguments: { text: registryReturn },
      timeout_ms: 5000,
    },
  })

  const ownerCalls: TestCall[] = [consumerLine, registryLine, registryReturn].map(
    (content, index) => ({
      callId: `owner-${index}`,
      tool: 'mcp_tool_call',
      arguments: JSON.stringify({
        target: 'ws:lab',
        server: 'owner',
        tool: 'owner',
        arguments: { text: content },
        timeout_ms: 5000,
      }),
    }),
  )
  const ownerResults = [consumerLine, registryLine, registryReturn].map((content, index) =>
    ownerReply(`owner-${index}`, content, `team-${index}`),
  )
  const write = transforms.pairedImpactWrite(
    context([...readResults, ...ownerResults], [referencesCall, ...readCalls, ...ownerCalls], {
      target: 'ws:lab',
    }),
  )
  assert.equal(write.tool, 'write')
  if (!('args' in write)) return assert.fail('write transform returned no arguments')
  const args = write.args
  if (typeof args !== 'object' || args === null)
    return assert.fail('write transform returned no arguments')
  if (!('content' in args) || typeof args.content !== 'string')
    return assert.fail('write transform returned no content')
  const answer: unknown = JSON.parse(args.content)
  if (typeof answer !== 'object' || answer === null || !('references' in answer))
    return assert.fail('write transform returned invalid JSON')
  assert.deepEqual(answer.references, [
    {
      path: 'src/consumer.mjs',
      line: 1,
      column: consumerColumn,
      content: consumerLine,
      owner: 'team-0',
    },
    {
      path: 'src/registry.mjs',
      line: 1,
      column: registryColumn,
      content: registryLine,
      owner: 'team-1',
    },
    {
      path: 'src/registry.mjs',
      line: 3,
      column: returnColumn,
      content: registryReturn,
      owner: 'team-2',
    },
  ])
})
