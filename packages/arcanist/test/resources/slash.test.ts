import { describe, expect, it } from 'vitest'

import { expandCommandTemplate, parseResourceSlash } from '#arcanist/resources/slash'

describe('resource slash syntax', () => {
  it('keeps hand-written input and all bytes after its one argument delimiter', () => {
    const input = '/skill global review\r\n  inspect ws:backend\n'
    expect(parseResourceSlash(input)).toEqual({
      kind: 'skill',
      name: 'review',
      target: 'global',
      originalInput: input,
      rawArguments: '  inspect ws:backend\n',
    })
    expect(parseResourceSlash('/cmd:review packages/api')).toMatchObject({
      kind: 'command',
      name: 'review',
      rawArguments: 'packages/api',
    })
  })

  it('accepts quoted directories and does not collapse a Windows share prefix', () => {
    expect(parseResourceSlash('/skill node:dev --from "/work/my repo" review')).toMatchObject({
      target: 'node:dev',
      from: '/work/my repo',
      name: 'review',
      rawArguments: '',
    })
    const share = String.raw`\\server\share\project files`
    expect(parseResourceSlash(`/skill node:dev --from "${share}" review`)).toMatchObject({
      from: share,
    })
  })

  it('leaves builtins and normal messages alone and rejects mis-scoped --from', () => {
    expect(
      parseResourceSlash('/skill:review', (command) => command === 'skill:review'),
    ).toBeUndefined()
    expect(parseResourceSlash('/review now')).toBeUndefined()
    expect(parseResourceSlash('please /skill:review')).toBeUndefined()
    expect(() => parseResourceSlash('/skill ws:a --from /project review')).toThrowError(
      /explicit node target/u,
    )
    expect(() => parseResourceSlash('/skill node:dev --from ../project review')).toThrowError(
      /absolute project directory/u,
    )
    expect(() => parseResourceSlash('/cmd:../other')).toThrowError(/invalid command resource name/u)
  })
})

describe('command templates are only text', () => {
  it('consumes adjacent digits as one position, unquotes fields, and never expands supplied text twice', () => {
    const args = String.raw`  "two words" '$1' "" four five six seven eight nine '\$(touch sentinel)'  `
    const template = '$1|$2|<$3>|$10$2|<$11>|$$1|$00|$ARGUMENTS_1|$ARGUMENTS'
    expect(expandCommandTemplate(template, args)).toBe(
      String.raw`two words|$1|<>|\$(touch sentinel)$1|<>|$1|$00|$ARGUMENTS_1|` + args,
    )
    expect(expandCommandTemplate('$1|$2', String.raw`one\ two "said \"yes\""`)).toBe(
      'one two|said "yes"',
    )
  })

  it('does not parse free-form arguments unless a positional argument is used', () => {
    expect(expandCommandTemplate('Review $ARGUMENTS', 'an unmatched "')).toBe(
      'Review an unmatched "',
    )
    expect(() => expandCommandTemplate('Review $1', 'an unmatched "')).toThrowError(
      /unclosed quote/u,
    )
    expect(() =>
      expandCommandTemplate('$ARGUMENTS '.repeat(20), 'x'.repeat(64 * 1024)),
    ).toThrowError(/too large to submit/u)
  })
})
