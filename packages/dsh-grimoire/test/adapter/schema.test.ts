import { validateArgs } from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'

import { toDshParameters } from '#dsh-grimoire/adapter/schema'

import type { JsonSchema, JsonSchemaObject } from 'arcanist'

const nested: JsonSchemaObject = {
  type: 'object',
  properties: {
    limits: {
      type: 'object',
      additionalProperties: false,
      description: 'Limits for one page',
      properties: {
        max_bytes: { type: 'integer', minimum: 1, maximum: 64, description: 'Byte budget' },
        mode: { type: 'string', enum: ['text', 'img'], description: 'Read mode' },
      },
      required: ['max_bytes'],
    },
    tags: { type: 'array', items: { type: 'string' }, description: 'Tags to attach' },
  },
  required: ['limits', 'tags'],
}

describe('toDshParameters nested schemas', () => {
  it('keeps nested properties, requiredness, openness, items, enums and descriptions', () => {
    expect(toDshParameters(nested)).toEqual({
      limits: {
        type: 'object',
        additionalProperties: false,
        description: 'Limits for one page',
        properties: {
          max_bytes: {
            type: 'integer',
            description: 'Byte budget; between 1 and 64',
            required: true,
          },
          mode: { type: 'string', enum: ['text', 'img'], description: 'Read mode' },
        },
        required: true,
      },
      tags: {
        type: 'array',
        items: { type: 'string' },
        description: 'Tags to attach',
        required: true,
      },
    })
  })

  it('keeps a __proto__ property as data instead of a prototype', () => {
    const entries: [string, JsonSchema][] = [
      ['__proto__', { type: 'string', description: 'from data' }],
      ['plain', { type: 'boolean' }],
    ]
    const parameters = toDshParameters({
      type: 'object',
      properties: Object.fromEntries(entries),
      required: ['__proto__'],
    })

    expect(Object.getOwnPropertyNames(parameters)).toContain('__proto__')
    expect(parameters['__proto__']).toEqual({
      type: 'string',
      description: 'from data',
      required: true,
    })
    expect(Object.getPrototypeOf(parameters)).toBe(Object.prototype)
  })
})

describe('converted schema validation', () => {
  const parameters = toDshParameters(nested)

  it('accepts a nested closed object and an array', () => {
    expect(
      validateArgs(parameters, { limits: { max_bytes: 3, mode: 'text' }, tags: ['a'] }),
    ).toEqual([])
  })

  it('reports an undeclared nested property against the closed set', () => {
    expect(
      validateArgs(parameters, { limits: { max_bytes: 3, surprise: true }, tags: [] }),
    ).toEqual(['"limits.surprise" is not a declared property (additionalProperties: false)'])
  })

  it('reports a missing nested required property', () => {
    expect(validateArgs(parameters, { limits: { mode: 'text' }, tags: [] })).toEqual([
      'missing required property "limits.max_bytes"',
    ])
  })

  it('reports an array item and an enum outside the declaration', () => {
    expect(validateArgs(parameters, { limits: { max_bytes: 3 }, tags: [7] })).toEqual([
      '"tags[0]" must be a string',
    ])
    expect(
      validateArgs(parameters, { limits: { max_bytes: 3, mode: 'binary' }, tags: [] }),
    ).toEqual(['"limits.mode" must be one of ["text","img"]'])
  })
})
