import { describe, expect, it } from 'vitest'
import {
  formatWorkspacePath,
  isWorkspaceName,
  nodeNameMatcher,
  parseNodeListPath,
  parseNodeStatusPath,
  parseWorkspaceListPath,
  parseWorkspacePath,
  parseWorkspaceStatusPath,
} from '#sigil/resources/res-path'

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

describe('res://ws resources', () => {
  it('list accepts one node collection and one workspace meta', () => {
    expect(parseWorkspaceListPath('res://ws/alpha')).toEqual({ kind: 'collection', node: 'alpha' })
    expect(parseWorkspaceListPath('res://ws/build-1.x_y-z')).toEqual({
      kind: 'collection',
      node: 'build-1.x_y-z',
    })
    expect(parseWorkspaceListPath('res://ws/alpha/proj/meta')).toEqual({
      kind: 'meta',
      node: 'alpha',
      name: 'proj',
    })
  })

  it('list rejects everything else instead of widening the collection', () => {
    for (const path of [
      'res://ws',
      'res://ws/',
      'res://ws//',
      'res://ws/alpha/',
      'res://ws/alpha/proj',
      'res://ws/alpha/proj/status',
      'res://ws/alpha/proj/meta/x',
      'res://ws/*/proj/meta',
      'res://ws/al*/meta',
      'res://ws/alpha/Proj/meta',
      'res://ws/alpha/proj beta/meta',
      'res://ws/Alpha',
      'res://wsx/alpha',
      'res://node/alpha',
      '',
    ]) {
      expect(parseWorkspaceListPath(path), path).toBeUndefined()
    }
  })

  it('close and reload take exactly one workspace address', () => {
    expect(parseWorkspacePath('res://ws/alpha/proj')).toEqual({ node: 'alpha', name: 'proj' })
    expect(parseWorkspacePath('res://ws/build-1.x_y-z/a.b_c-1')).toEqual({
      node: 'build-1.x_y-z',
      name: 'a.b_c-1',
    })
    for (const path of [
      'res://ws/alpha',
      'res://ws/alpha/proj/',
      'res://ws/alpha/proj/meta',
      'res://ws/alpha/proj/status',
      'res://ws/alpha/proj/extra',
      'res://ws/alpha/../proj',
      'res://ws/alpha/Proj',
      'res://ws/alpha/pro%20j',
      'res://ws',
      'res://node/alpha',
    ]) {
      expect(parseWorkspacePath(path), path).toBeUndefined()
    }
  })

  it('status accepts exactly one workspace status resource', () => {
    expect(parseWorkspaceStatusPath('res://ws/alpha/proj/status')).toEqual({
      node: 'alpha',
      name: 'proj',
    })
    for (const path of [
      'res://ws/alpha',
      'res://ws/alpha/proj',
      'res://ws/alpha/proj/meta',
      'res://ws/alpha/proj/status/extra',
      'res://ws/alpha/st*/status',
      'res://ws/alpha/proj/STATUS',
      'res://node/alpha/status',
    ]) {
      expect(parseWorkspaceStatusPath(path), path).toBeUndefined()
    }
  })

  it('formats the one address every later action and ws file path is built from', () => {
    expect(formatWorkspacePath({ node: 'alpha', name: 'proj' })).toBe('res://ws/alpha/proj')
    // The address parses back to the same pair, so a result is never a dead end.
    expect(parseWorkspacePath(formatWorkspacePath({ node: 'alpha', name: 'proj' }))).toEqual({
      node: 'alpha',
      name: 'proj',
    })
    expect(
      parseWorkspaceStatusPath(`${formatWorkspacePath({ node: 'a', name: 'b' })}/status`),
    ).toEqual({ node: 'a', name: 'b' })
  })

  it('shares the one resource-name alphabet with node names', () => {
    for (const name of ['proj', 'a.b_c-1', 'x', '0']) {
      expect(isWorkspaceName(name), name).toBe(true)
    }
    for (const name of ['Proj', 'a b', 'a/b', 'a*b', '..', '.', '', 'proj:1']) {
      expect(isWorkspaceName(name), name).toBe(false)
    }
  })
})
