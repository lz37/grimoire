import assert from 'node:assert/strict'
import test from 'node:test'

import { transforms } from './result-transform.ts'

import type { TransformContext } from 'e2e/harness/scripted'

const id = '0123456789abcdef0123456789abcdef'
const oldId = 'old-id'

function context(
  results: TransformContext['results'],
  messages: TransformContext['messages'] = [],
  input?: unknown,
): TransformContext {
  return {
    request: 1,
    step: 0,
    delegated: false,
    phase: 'solve',
    input,
    messages,
    results,
    latest: results.slice(-1),
  }
}

function shell(content: string) {
  return { callId: 'shell', tool: 'shell', content }
}

function listing(tool: 'read' | 'result_ls', identity: string) {
  return {
    callId: 'list',
    tool,
    content: `1:| Result | Status | Lines | Bytes |\n2:| --- | --- | --- | --- |\n3:| ${identity} | closed | 12000 | 60894 |`,
  }
}

await test('scripted result probe follows actual read-result receipts for list, first read and continuation', () => {
  const hint = shell(
    `[exit 0]\n…; read with read { target: "result", path: "${id}", selector: ["-200"] }`,
  )
  const listed = listing('read', id)
  const list = transforms.resultList(context([hint]))
  assert.deepEqual(list, { tool: 'read', args: { target: 'result', path: '.' } })
  const first = transforms.resultRead(context([hint, listed]))
  assert.deepEqual(first, { tool: 'read', args: { target: 'result', path: id } })
  assert.throws(
    () =>
      transforms.resultRead(
        context([
          hint,
          {
            callId: 'list',
            tool: 'read',
            content:
              '1:| Result | Status | Lines | Bytes |\n2:| --- | --- | --- | --- |\n3:| ffffffffffffffffffffffffffffffff | closed | 1 | 1 |',
          },
        ]),
      ),
    /does not contain/u,
  )
  const nextContent = `1:x\nnext: read { target: "result", path: "${id}", selector: ["folded:2001-4000"] }`
  const next = transforms.resultNext(
    context(
      [hint, { callId: 'read-1', tool: 'read', content: nextContent }],
      [
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              callId: 'read-1',
              tool: 'read',
              arguments: JSON.stringify({ target: 'result', path: id }),
            },
          ],
        },
      ],
    ),
  )
  assert.deepEqual(next, {
    tool: 'read',
    args: { target: 'result', path: id, selector: ['folded:2001-4000'] },
  })
})

await test('scripted result probe keeps the frozen arm compatible with old or new contracts', () => {
  const hint = shell(
    `[exit 0]\n…; read with result_read { target: "ws:lab", id: "${oldId}", selector: ["-200"] }`,
  )
  assert.deepEqual(transforms.resultList(context([hint])), {
    tool: 'result_ls',
    args: { target: 'ws:lab' },
  })
  assert.deepEqual(transforms.resultRead(context([hint, listing('result_ls', oldId)])), {
    tool: 'result_read',
    args: { target: 'ws:lab', id: oldId },
  })
  const nextContent = `1:x\nnext: result_read { target: "ws:lab", id: "${oldId}", selector: ["201-400"] }`
  const next = transforms.resultNext(
    context(
      [hint, { callId: 'legacy-1', tool: 'result_read', content: nextContent }],
      [
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              callId: 'legacy-1',
              tool: 'result_read',
              arguments: JSON.stringify({ target: 'ws:lab', id: oldId }),
            },
          ],
        },
      ],
    ),
  )
  assert.deepEqual(next, {
    tool: 'result_read',
    args: { target: 'ws:lab', id: oldId, selector: ['201-400'] },
  })
  const newHint = shell(`read with read { target: "result", path: "${id}", selector: ["-200"] }`)
  assert.deepEqual(transforms.resultList(context([newHint], [], { arm: 'before' })), {
    tool: 'read',
    args: { target: 'result', path: '.' },
  })
})

await test('scripted result probe forces read(target:result) on the after arm despite legacy receipts', () => {
  const legacyHint = shell(
    `read with result_read { target: "ws:lab", id: "${oldId}", selector: ["-200"] }`,
  )
  const legacyList = listing('result_ls', oldId)
  assert.throws(
    () => transforms.resultList(context([legacyHint, legacyList], [], { arm: 'after' })),
    /After arm requires a read/u,
  )
  assert.throws(
    () => transforms.resultRead(context([legacyHint, legacyList], [], { arm: 'after' })),
    /After arm requires a read/u,
  )
  const hint = shell(`read with read { target: "result", path: "${id}", selector: ["-200"] }`)
  assert.deepEqual(transforms.resultList(context([hint, legacyList], [], { arm: 'after' })), {
    tool: 'read',
    args: { target: 'result', path: '.' },
  })
  assert.throws(
    () => transforms.resultRead(context([hint, legacyList], [], { arm: 'after' })),
    /No result list receipt validates/u,
  )
  const readList = listing('read', id)
  assert.deepEqual(
    transforms.resultRead(context([hint, legacyList, readList], [], { arm: 'after' })),
    { tool: 'read', args: { target: 'result', path: id } },
  )
  const messages: TransformContext['messages'] = [
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          callId: 'read-1',
          tool: 'read',
          arguments: JSON.stringify({ target: 'result', path: id }),
        },
        {
          callId: 'legacy-1',
          tool: 'result_read',
          arguments: JSON.stringify({ target: 'ws:lab', id: oldId }),
        },
      ],
    },
  ]
  const results = [
    hint,
    {
      callId: 'read-1',
      tool: 'read',
      content: `1:x\nnext: read { target: "result", path: "${id}", selector: ["folded:2001-4000"] }`,
    },
    {
      callId: 'legacy-1',
      tool: 'result_read',
      content: `1:x\nnext: result_read { target: "ws:lab", id: "${oldId}", selector: ["201-400"] }`,
    },
  ]
  assert.deepEqual(transforms.resultNext(context(results, messages, { arm: 'after' })), {
    tool: 'read',
    args: { target: 'result', path: id, selector: ['folded:2001-4000'] },
  })
})

await test('scripted result probe refuses missing, changed or repeated continuation receipts', () => {
  const hint = shell(`read with read { target: "result", path: "${id}", selector: ["-200"] }`)
  assert.throws(() => transforms.resultList(context([shell('no hint')])), /stored result hint/u)
  const messages: TransformContext['messages'] = [
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          callId: 'read-1',
          tool: 'read',
          arguments: JSON.stringify({ target: 'result', path: id }),
        },
      ],
    },
  ]
  const build = (content: string) =>
    context([hint, { callId: 'read-1', tool: 'read', content }], messages)
  assert.throws(
    () =>
      transforms.resultNext(
        build(`next: read { target: "result", path: "${'f'.repeat(32)}", selector: ["1-2"] }`),
      ),
    /changed result path/u,
  )
  assert.throws(
    () =>
      transforms.resultNext(build(`next: read { target: "result", path: "${id}", selector: [] }`)),
    /did not replace the selector/u,
  )
  assert.throws(
    () =>
      transforms.resultNext(
        context([hint, { callId: 'read-1', tool: 'read', content: '1:x' }], messages),
      ),
    /lacks next page/u,
  )
  const another = {
    callId: 'read-2',
    tool: 'read',
    content: `1:y\nnext: read { target: "result", path: "${id}", selector: ["2-2"] }`,
  }
  assert.throws(() => transforms.resultNext(context([hint, another], messages)), /lacks next page/u)
  const duplicate = { ...another, callId: 'read-1' }
  assert.throws(
    () => transforms.resultNext(context([hint, duplicate, duplicate], messages)),
    /Ambiguous/u,
  )
  assert.throws(() => transforms.resultNext(context([hint])), /previous stored result read/u)
})
