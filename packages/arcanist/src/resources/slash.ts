import { CoreError } from '#arcanist/domain/errors'
import { GLOBAL_BODY_MAX_BYTES } from '#arcanist/domain/global'
import { assertResourceSelector, definitionPath } from '#arcanist/resources/paths'

import type { ParsedResourceSlash, ResourceKind } from '#arcanist/resources/types'

export const RESOURCE_TASK_MAX_BYTES = 2 * GLOBAL_BODY_MAX_BYTES

function separator(char: string | undefined): boolean {
  return char !== undefined && /\s/u.test(char)
}

function skipSpace(text: string, at: number): number {
  while (separator(text[at])) at++
  return at
}

function plainWord(text: string, start: number): { text: string; end: number } {
  let end = start
  while (end < text.length && !separator(text[end])) end++
  return { text: text.slice(start, end), end }
}

function malformed(message: string): never {
  throw new CoreError('bad_frame', message, { reason: 'resource_slash_invalid' })
}

function tooLarge(): never {
  throw new CoreError('result_too_large', 'expanded resource task is too large to submit', {
    reason: 'resource_task_too_large',
    maxBytes: RESOURCE_TASK_MAX_BYTES,
  })
}

/** Quotes group text; outside single quotes, backslash quotes spaces, quotes and itself. */
function argument(text: string, start: number, literalPath = false): { text: string; end: number } {
  let quote: '"' | "'" | undefined
  let value = ''
  let end = start
  for (; end < text.length; end++) {
    const char = text.charAt(end)
    if (quote === undefined && separator(char)) break
    if (char === quote) {
      quote = undefined
    } else if (quote === undefined && (char === '"' || char === "'")) {
      quote = char
    } else if (!literalPath && char === '\\' && quote !== "'") {
      const next = text.charAt(end + 1)
      if (next === '\\' || next === '"' || next === "'" || separator(next)) {
        value += next
        end++
      } else {
        value += char
      }
    } else {
      value += char
    }
  }
  if (quote !== undefined) malformed('unclosed quote in resource arguments')
  return { text: value, end }
}

/** Parse only Grimoire's reserved words; unrelated input is left to the host. */
export function parseResourceSlash(
  input: string,
  isBuiltin?: (command: string) => boolean,
): ParsedResourceSlash | undefined {
  if (!input.startsWith('/')) return undefined
  const command = plainWord(input, 1)
  let kind: ResourceKind
  if (command.text === 'skill' || command.text.startsWith('skill:')) kind = 'skill'
  else if (command.text === 'cmd' || command.text.startsWith('cmd:')) kind = 'command'
  else return undefined
  if (isBuiltin?.(command.text)) return undefined
  if (Buffer.byteLength(input) > RESOURCE_TASK_MAX_BYTES) tooLarge()

  const colon = command.text.indexOf(':')
  let target: string | undefined
  let from: string | undefined
  let name = colon === -1 ? '' : command.text.slice(colon + 1)
  let end = command.end
  if (colon === -1) {
    let word = plainWord(input, skipSpace(input, end))
    if (word.text === 'global' || word.text.startsWith('node:') || word.text.startsWith('ws:')) {
      target = word.text
      word = plainWord(input, skipSpace(input, word.end))
    }
    if (word.text === '--from') {
      const root = argument(input, skipSpace(input, word.end), true)
      from = root.text
      word = plainWord(input, skipSpace(input, root.end))
    }
    name = word.text
    end = word.end
  }
  if (!name) malformed('pass a resource name after /skill or /cmd')
  definitionPath(kind, name)
  const selector = {
    ...(target === undefined ? {} : { target }),
    ...(from === undefined ? {} : { from }),
  }
  assertResourceSelector(selector)
  // One whitespace delimiter belongs to the syntax; everything after it belongs to the user.
  const rawStart = end + (input.startsWith('\r\n', end) ? 2 : 1)
  return { kind, name, ...selector, originalInput: input, rawArguments: input.slice(rawStart) }
}

/** Expand text once. Unknown tokens and zero-prefixed numbers are literal; missing $N is empty. */
export function expandCommandTemplate(template: string, rawArguments: string): string {
  const placeholders = /\$\$|\$ARGUMENTS(?![A-Za-z0-9_])|\$[0-9]+/gu
  let argumentsByPosition: string[] | undefined
  let output = ''
  let bytes = 0
  let last = 0
  function append(text: string): void {
    bytes += Buffer.byteLength(text)
    if (bytes > RESOURCE_TASK_MAX_BYTES) tooLarge()
    output += text
  }
  for (const match of template.matchAll(placeholders)) {
    const token = match[0]
    append(template.slice(last, match.index))
    if (token === '$$') {
      append('$')
    } else if (token === '$ARGUMENTS') {
      append(rawArguments)
    } else if (token.startsWith('$0')) {
      append(token)
    } else {
      if (argumentsByPosition === undefined) {
        argumentsByPosition = []
        for (let at = skipSpace(rawArguments, 0); at < rawArguments.length;) {
          const word = argument(rawArguments, at)
          argumentsByPosition.push(word.text)
          at = skipSpace(rawArguments, word.end)
        }
      }
      append(argumentsByPosition[Number(token.slice(1)) - 1] ?? '')
    }
    last = match.index + token.length
  }
  append(template.slice(last))
  return output
}

export function skillTask(body: string, rawArguments: string): string {
  if (rawArguments.length === 0) return body
  const separator = '\n\nUser request:\n'
  if (
    Buffer.byteLength(body) + Buffer.byteLength(separator) + Buffer.byteLength(rawArguments) >
    RESOURCE_TASK_MAX_BYTES
  ) {
    tooLarge()
  }
  return `${body}${separator}${rawArguments}`
}
