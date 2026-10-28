import { describe, expect, it } from 'vitest'
import { nodeNameMatcher, parseNodeListPath, parseNodeStatusPath } from '../lib/res-path.js'

describe('res://node paths', () => {
  it('list accepts the bare registry root', () => {
    expect(parseNodeListPath('res://node')).toEqual({ kind: 'all' })
  })

  it('list accepts exactly one name-glob segment', () => {
    expect(parseNodeListPath('res://node/alpha')).toEqual({ kind: 'glob', glob: 'alpha' })
    expect(parseNodeListPath('res://node/build-*')).toEqual({ kind: 'glob', glob: 'build-*' })
    expect(parseNodeListPath('res://node/wo?k-1')).toEqual({ kind: 'glob', glob: 'wo?k-1' })
  })

  it('list rejects every other path instead of widening it', () => {
    for (const path of [
      'res://node/',
      'res://node//',
      'res://node/alpha/extra',
      'res://nodes',
      'res://node/Alpha',
      'res://node/alpha beta',
      'res://node/alpha%2Fbeta',
      'res://node/../node',
      'node/alpha',
      '/res://node',
      '',
    ]) {
      expect(parseNodeListPath(path), path).toBeUndefined()
    }
  })

  it('status accepts one exact name and refuses wildcards', () => {
    expect(parseNodeStatusPath('res://node/alpha')).toBe('alpha')
    expect(parseNodeStatusPath('res://node/build-1.x_y-z')).toBe('build-1.x_y-z')
    for (const path of [
      'res://node/*',
      'res://node/al*',
      'res://node/al?ha',
      'res://node',
      'res://node/',
    ]) {
      expect(parseNodeStatusPath(path), path).toBeUndefined()
    }
  })

  it('globs anchor at both ends', () => {
    expect(['alpha', 'alpha-2', 'xalpha'].map(nodeNameMatcher('alpha'))).toEqual([
      true,
      false,
      false,
    ])
    expect(['anything.at.all'].map(nodeNameMatcher('*'))).toEqual([true])
    expect(['build-3', 'rebuild-3'].map(nodeNameMatcher('build-*'))).toEqual([true, false])
    expect(['abc', 'ac', 'abbc'].map(nodeNameMatcher('a?c'))).toEqual([true, false, false])
  })

  it('regex metacharacters in a name are literal', () => {
    expect(['a.b', 'axb'].map(nodeNameMatcher('a.b'))).toEqual([true, false])
    expect(['a+b', 'aab'].map(nodeNameMatcher('a+b'))).toEqual([true, false])
    expect(['a(b)'].map(nodeNameMatcher('a(b)'))).toEqual([true])
  })
})
