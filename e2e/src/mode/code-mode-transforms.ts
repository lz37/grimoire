import assert from 'node:assert/strict'
import fs from 'node:fs'

import { isResultPath, parseResultReadHint } from '../harness/result-hints.ts'

import type { ScriptedTransforms } from '../harness/scripted.ts'

export const transforms: ScriptedTransforms = {
  publishAggregateAndReadFirst({ input, latest, delegated }) {
    assert(delegated && typeof input === 'string')
    const reply = latest.find(({ tool }) => tool === 'code_mode')
    const hint = reply === undefined ? undefined : parseResultReadHint(reply.content)
    assert(hint && isResultPath(hint.path), 'Code Mode did not publish an opaque aggregate path')
    fs.writeFileSync(input, hint.path)
    return {
      tool: 'code_mode',
      args: {
        code: `return (await target('result').read({path:${JSON.stringify(hint.path)},selector:['1-1']})).text;`,
      },
    }
  },
  readChildResult({ input, delegated }) {
    assert(!delegated && typeof input === 'string')
    const path = fs.readFileSync(input, 'utf8')
    assert(isResultPath(path))
    return { tool: 'read', args: { target: 'result', path, selector: ['-1'] } }
  },
}
