import { once } from 'node:events'
import { createServer } from 'node:http'

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'

import { compactWindow } from '#modify-memory/native/compact'

import type { Route } from '#modify-memory/native/config'
import type { Item } from '#modify-memory/native/wire'

const opaque = {
  type: 'compaction',
  id: 'new_state',
  encrypted_content: 'fresh-fixture-state',
} as const
const signal = new AbortController().signal

async function capture(
  response: object,
  mode: Route['protocol'],
  test: (
    ctx: Context,
    route: Route,
    received: {
      path: string | undefined
      auth: string | undefined
      account: string | undefined
      body: unknown
    }[],
  ) => Promise<void>,
): Promise<void> {
  const received: {
    path: string | undefined
    auth: string | undefined
    account: string | undefined
    body: unknown
  }[] = []
  await using server = createServer((req, res) => {
    req.setEncoding('utf8')
    let text = ''
    req.on('data', (part: string) => {
      text += part
    })
    req.once('end', () => {
      const account = req.headers['chatgpt-account-id']
      received.push({
        path: req.url,
        auth: req.headers.authorization,
        account: typeof account === 'string' ? account : undefined,
        body: JSON.parse(text),
      })
      if (mode === 'codex') {
        res.setHeader('content-type', 'text/event-stream')
        res.end(`data: ${JSON.stringify(response)}\n\n`)
      } else {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(response))
      }
    })
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string')
    throw new Error('Fixture did not bind a TCP port')
  await test(
    new Context(),
    {
      protocol: mode,
      provider: 'fixture',
      model: 'fixture-model',
      responseModel: 'fixture-model',
      endpoint: `http://127.0.0.1:${address.port}/${mode === 'codex' ? 'backend-api/codex' : 'v1'}/responses`,
      authorizationDomain: 'fixture-domain',
    },
    received,
  )
}

describe('explicit native compaction wire', () => {
  it('sends the current window, then keeps the entire compacted window and restores configuration', async () => {
    const prior: Item = {
      type: 'compaction',
      id: 'prior_state',
      encrypted_content: 'old-fixture-state',
    }
    const retained = {
      type: 'message',
      id: 'keep_user',
      role: 'user',
      content: 'retain me',
    } as const
    const current: Item[] = [
      prior,
      { type: 'configuration_update', reasoning: { effort: 'medium' } },
      retained,
      { type: 'configuration_update', text: { format: { type: 'text' } } },
      { type: 'configuration_update', reasoning: { effort: 'high' } },
    ]
    const output = [
      retained,
      opaque,
      { type: 'message', role: 'assistant', content: 'window tail' },
    ]
    await capture(
      { object: 'response.compaction', output },
      'responses',
      async (ctx, route, received) => {
        const result = await compactWindow(ctx, {
          route,
          input: current,
          signal,
          auth: { token: 'fixture-key' },
        })
        expect(received).toEqual([
          {
            path: '/v1/responses/compact',
            auth: 'Bearer fixture-key',
            account: undefined,
            body: { model: route.model, input: [prior, retained] },
          },
        ])
        expect(result.items).toEqual([
          ...output,
          {
            type: 'configuration_update',
            reasoning: { effort: 'high' },
            text: { format: { type: 'text' } },
          },
        ])
      },
    )
  })

  it('sends the signed-in Codex control item without using the public Responses compact endpoint', async () => {
    const retained = { type: 'message', role: 'user', content: 'retain me' } as const
    const output = [retained, opaque]
    const syntheticGrant = 'example-synthetic-grant'
    await capture(
      { type: 'response.done', response: { status: 'completed', model: 'fixture-model', output } },
      'codex',
      async (ctx, route, received) => {
        const result = await compactWindow(ctx, {
          route: { ...route, accountId: 'fixture-account' },
          input: [retained],
          signal,
          instructions: 'fixture instructions',
          auth: { token: syntheticGrant, accountId: 'fixture-account' },
          tools: [
            {
              name: 'lookup',
              description: 'Read a synthetic record',
              parameters: { type: 'object' },
            },
          ],
        })
        expect(received).toEqual([
          {
            path: '/backend-api/codex/responses',
            auth: `Bearer ${syntheticGrant}`,
            account: 'fixture-account',
            body: {
              model: route.model,
              input: [retained, { type: 'compaction_trigger' }],
              store: false,
              stream: true,
              include: ['reasoning.encrypted_content'],
              instructions: 'fixture instructions',
              tool_choice: 'auto',
              parallel_tool_calls: true,
              tools: [
                {
                  type: 'function',
                  name: 'lookup',
                  description: 'Read a synthetic record',
                  parameters: { type: 'object' },
                  strict: false,
                },
              ],
            },
          },
        ])
        expect(result.items).toEqual(output)
      },
    )
  })

  it('rejects a standalone response which merely echoes the old state', async () => {
    await capture(
      { object: 'response.compaction', output: [opaque] },
      'responses',
      async (ctx, route, received) => {
        await expect(
          compactWindow(ctx, { route, input: [opaque], signal, auth: {} }),
        ).rejects.toThrow('did not return a complete new window')
        expect(received.map(({ path }) => path)).toEqual(['/v1/responses/compact'])
      },
    )
  })
})
