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
    // A node may literally be called `meta` or `status`; a single segment is a
    // glob, so neither word is reserved as a path.
    expect(parseNodeListPath('res://node/meta')).toEqual({ kind: 'glob', glob: 'meta' })
    expect(parseNodeListPath('res://node/status')).toEqual({ kind: 'glob', glob: 'status' })
  })

  it('list accepts one exact node meta resource', () => {
    expect(parseNodeListPath('res://node/alpha/meta')).toEqual({ kind: 'meta', name: 'alpha' })
    expect(parseNodeListPath('res://node/build-1.x_y-z/meta')).toEqual({
      kind: 'meta',
      name: 'build-1.x_y-z',
    })
  })

  it('list rejects every other path instead of widening it', () => {
    for (const path of [
      'res://node/',
      'res://node//',
      'res://node/alpha/extra',
      'res://node/alpha/meta/extra',
      'res://node/alpha/status',
      'res://node/*/meta',
      'res://node/alpha/META',
      'res://node/Alpha/meta',
      'res://node/alpha beta/meta',
      'res://nodes',
      'res://node/Alpha',
      'res://node/alpha beta',
      'res://node/alpha%2Fbeta',
      'res://node/../node',
      'res://node/../meta',
      'node/alpha',
      '/res://node',
      '',
    ]) {
      expect(parseNodeListPath(path), path).toBeUndefined()
    }
  })

  it('status accepts exactly one node status resource', () => {
    expect(parseNodeStatusPath('res://node/alpha/status')).toBe('alpha')
    expect(parseNodeStatusPath('res://node/build-1.x_y-z/status')).toBe('build-1.x_y-z')
    for (const path of [
      'res://node/alpha',
      'res://node/*',
      'res://node/al*/status',
      'res://node/al?ha/status',
      'res://node/alpha/meta',
      'res://node/alpha/status/extra',
      'res://node/status',
      'res://node',
      'res://node/',
      'res://node//status',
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
