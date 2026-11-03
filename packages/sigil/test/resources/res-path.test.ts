import { describe, expect, it } from 'vitest'
import {
  formatMcpToolPath,
  formatNodeDescriptionPath,
  formatWorkspacePath,
  isMcpServerName,
  isWorkspaceName,
  nodeNameMatcher,
  parseMcpToolPath,
  parseNodeDescriptionPath,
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
      'res://node/alpha/description',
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

  it('description accepts exactly one node description resource', () => {
    expect(parseNodeDescriptionPath('res://node/alpha/description')).toEqual({ name: 'alpha' })
    expect(parseNodeDescriptionPath('res://node/build-1.x_y-z/description')).toEqual({
      name: 'build-1.x_y-z',
    })
    for (const path of [
      'res://node/alpha',
      'res://node/description',
      'res://node/*',
      'res://node/al*/description',
      'res://node/al?ha/description',
      'res://node/alpha/meta',
      'res://node/alpha/status',
      'res://node/alpha/description/extra',
      'res://node/alpha/description/status',
      'res://node/alpha/DESCRIPTION',
      'res://node/Alpha/description',
      'res://node/alpha beta/description',
      'res://node/alpha%2Fbeta/description',
      'res://node/../description',
      'res://node/./description',
      'res://node//description',
      'res://node/',
      'node/alpha/description',
    ]) {
      expect(parseNodeDescriptionPath(path), path).toBeUndefined()
    }
  })

  it('formats the description address node metadata reports', () => {
    expect(formatNodeDescriptionPath('alpha')).toBe('res://node/alpha/description')
    expect(parseNodeDescriptionPath(formatNodeDescriptionPath('build-1.x_y-z'))).toEqual({
      name: 'build-1.x_y-z',
    })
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

describe('res://mcp resources', () => {
  it('parses one exact tool on one workspace-owned server', () => {
    expect(parseMcpToolPath('res://mcp/alpha/proj/git/status')).toEqual({
      node: 'alpha',
      workspace: 'proj',
      server: 'git',
      tool: 'status',
    })
    expect(parseMcpToolPath('res://mcp/build-1.x_y-z/a.b_c-1/filesystem/read_file')).toEqual({
      node: 'build-1.x_y-z',
      workspace: 'a.b_c-1',
      server: 'filesystem',
      tool: 'read_file',
    })
  })

  it('decodes exactly the percent-encoded tool segment', () => {
    expect(parseMcpToolPath('res://mcp/alpha/proj/git/read%20file')?.tool).toBe('read file')
    expect(parseMcpToolPath('res://mcp/alpha/proj/git/a%2Fb')?.tool).toBe('a/b')
    expect(parseMcpToolPath('res://mcp/alpha/proj/git/100%25')?.tool).toBe('100%')
    expect(parseMcpToolPath('res://mcp/alpha/proj/git/what%3F')?.tool).toBe('what?')
    expect(parseMcpToolPath('res://mcp/alpha/proj/git/hash%23tag')?.tool).toBe('hash#tag')
    expect(parseMcpToolPath('res://mcp/alpha/proj/git/%E4%B8%AD%E6%96%87')?.tool).toBe('中文')
    expect(parseMcpToolPath('res://mcp/alpha/proj/git/.')?.tool).toBe('.')
    expect(parseMcpToolPath('res://mcp/alpha/proj/git/..')?.tool).toBe('..')
    expect(parseMcpToolPath('res://mcp/alpha/proj/git/%2E')?.tool).toBe('.')
    expect(parseMcpToolPath('res://mcp/alpha/proj/git/%2E%2E')?.tool).toBe('..')
    // The node, workspace and server segments are names, never encoded names.
    expect(parseMcpToolPath('res://mcp/%61lpha/proj/git/status')).toBeUndefined()
    expect(parseMcpToolPath('res://mcp/alpha/pro%20j/git/status')).toBeUndefined()
    expect(parseMcpToolPath('res://mcp/alpha/proj/g%69t/status')).toBeUndefined()
  })

  it('formats an address that parses back to the same tool', () => {
    for (const tool of [
      'status',
      'read file',
      'a/b',
      '100%',
      'what?',
      'hash#tag',
      '中文',
      '.',
      '..',
    ]) {
      const ref = { node: 'alpha', workspace: 'proj', server: 'git', tool }
      const address = formatMcpToolPath(ref)
      expect(address.startsWith('res://mcp/alpha/proj/git/'), address).toBe(true)
      expect(parseMcpToolPath(address), address).toEqual(ref)
    }
    expect(formatMcpToolPath({ node: 'a', workspace: 'b', server: 'c', tool: 'read file' })).toBe(
      'res://mcp/a/b/c/read%20file',
    )
  })

  it('rejects malformed addresses instead of guessing at a tool', () => {
    for (const path of [
      'res://mcp',
      'res://mcp/',
      'res://mcp/alpha',
      'res://mcp/alpha/proj',
      'res://mcp/alpha/proj/git',
      'res://mcp/alpha/proj/git/status/extra',
      'res://mcp//proj/git/status',
      'res://mcp/alpha//git/status',
      'res://mcp/alpha/proj//status',
      'res://mcp/alpha/proj/git/',
      'res://mcp/Alpha/proj/git/status',
      'res://mcp/alpha/Proj/git/status',
      'res://mcp/alpha/proj/Git/status',
      'res://mcp/al*/proj/git/status',
      'res://mcp/alpha/proj/../git/status',
      'res://mcp/alpha/proj/git/../status',
      'res://mcp/alpha/proj/git/%',
      'res://mcp/alpha/proj/git/%2',
      'res://mcp/alpha/proj/git/%ZZ',
      'res://mcp/alpha/proj/git/%C0%AF',
      'res://mcp/alpha/proj/git/%00',
      'res://mcpx/alpha/proj/git/status',
      'res://ws/alpha/proj',
      '',
    ]) {
      expect(parseMcpToolPath(path), path).toBeUndefined()
    }
  })

  it('shares the resource-name alphabet with server segments', () => {
    for (const name of ['git', 'a.b_c-1', 'x', '0']) {
      expect(isMcpServerName(name), name).toBe(true)
    }
    for (const name of ['Git', 'a b', 'a/b', 'a*b', '..', '.', '', 'git:1', 'git*']) {
      expect(isMcpServerName(name), name).toBe(false)
    }
  })
})
