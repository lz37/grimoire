import assert from 'node:assert/strict'

import { object } from '../harness/arguments.ts'
import { isResultPath, parseResultReadHint } from '../harness/result-hints.ts'

import type { ScriptedTransforms } from '../harness/scripted.ts'

function shellLiteral(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function storedPath(messages: readonly { readonly content: string }[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const hint = parseResultReadHint(messages[index]?.content ?? '')
    if (hint !== undefined && isResultPath(hint.path)) return hint.path
  }
  throw new Error('residentResultPage needs a prior stored-result hint')
}

function selectorTokens(value: unknown): string[] {
  assert(
    Array.isArray(value) && value.every((token) => typeof token === 'string'),
    'residentResultPage needs a string selector list',
  )
  return [...value]
}

function nextSelectorOf(content: string): string[] {
  const match = /"next_selector":\s*(\[[^\]\n]*\])/u.exec(content)
  assert(match, 'residentResultPage needs a printed next_selector')
  const value: unknown = JSON.parse(match[1])
  return selectorTokens(value)
}

export const transforms: ScriptedTransforms = {
  residentResultPage({ input, messages, latest }) {
    assert(object(input), 'residentResultPage needs an input object')
    const { target, advance, page } = input
    assert(typeof target === 'string', 'residentResultPage needs a shell target')
    assert(
      typeof page === 'string' && /^[A-Za-z0-9._-]+$/u.test(page),
      'residentResultPage needs a page filename',
    )
    const path = storedPath(messages)
    const selector =
      advance === true
        ? nextSelectorOf(latest.at(-1)?.content ?? '')
        : selectorTokens(input.selector)
    const payload = shellLiteral(JSON.stringify({ path, selector }))
    // Shell display folds long lines with a continuation marker, which would
    // corrupt compact JSON in the tool text. Keep the page in a workspace file
    // and print only the short continuation selector for the next call.
    return {
      tool: 'shell',
      args: {
        target,
        workdir: '.',
        timeout_ms: 20_000,
        command: [
          'set -eu',
          `targetcall --json result read -j ${payload} > ${shellLiteral(page)}`,
          `grep -o '"next_selector":\\[[^]]*\\]' ${shellLiteral(page)}`,
        ].join('\n'),
      },
    }
  },
}
