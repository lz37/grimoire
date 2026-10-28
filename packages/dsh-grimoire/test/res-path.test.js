import assert from 'node:assert/strict'
import test from 'node:test'
import { nodeNameMatcher, parseNodeListPath, parseNodeStatusPath } from '../lib/res-path.js'

test('list accepts the bare registry root', () => {
  assert.deepEqual(parseNodeListPath('res://node'), { kind: 'all' })
})

test('list accepts exactly one name-glob segment', () => {
  assert.deepEqual(parseNodeListPath('res://node/alpha'), { kind: 'glob', glob: 'alpha' })
  assert.deepEqual(parseNodeListPath('res://node/build-*'), { kind: 'glob', glob: 'build-*' })
  assert.deepEqual(parseNodeListPath('res://node/wo?k-1'), { kind: 'glob', glob: 'wo?k-1' })
})

test('list rejects every other path instead of widening it', () => {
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
    assert.equal(parseNodeListPath(path), undefined, path)
  }
})

test('status accepts one exact name and refuses wildcards', () => {
  assert.equal(parseNodeStatusPath('res://node/alpha'), 'alpha')
  assert.equal(parseNodeStatusPath('res://node/build-1.x_y-z'), 'build-1.x_y-z')
  for (const path of [
    'res://node/*',
    'res://node/al*',
    'res://node/al?ha',
    'res://node',
    'res://node/',
  ]) {
    assert.equal(parseNodeStatusPath(path), undefined, path)
  }
})

test('globs anchor at both ends', () => {
  assert.deepEqual(['alpha', 'alpha-2', 'xalpha'].map(nodeNameMatcher('alpha')), [
    true,
    false,
    false,
  ])
  assert.deepEqual(['anything.at.all'].map(nodeNameMatcher('*')), [true])
  assert.deepEqual(['build-3', 'rebuild-3'].map(nodeNameMatcher('build-*')), [true, false])
  assert.deepEqual(['abc', 'ac', 'abbc'].map(nodeNameMatcher('a?c')), [true, false, false])
})

test('regex metacharacters in a name are literal', () => {
  assert.deepEqual(['a.b', 'axb'].map(nodeNameMatcher('a.b')), [true, false])
  assert.deepEqual(['a+b', 'aab'].map(nodeNameMatcher('a+b')), [true, false])
  assert.deepEqual(['a(b)'].map(nodeNameMatcher('a(b)')), [true])
})
