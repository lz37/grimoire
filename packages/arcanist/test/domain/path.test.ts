import { describe, expect, it } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { assertPathShape, isAbsolutePath } from '#arcanist/domain/path'

import type { Scope } from '#arcanist/domain/scope'

const withWorkspace: Scope = { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' }
const nodeOnly: Scope = { node: 'dev' }

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn()
    return undefined
  } catch (error) {
    return error instanceof CoreError ? error.code : 'not-core'
  }
}

describe('path shape', () => {
  it('recognises POSIX, drive, and UNC absolute paths', () => {
    expect(isAbsolutePath('/home/dev')).toBe(true)
    expect(isAbsolutePath('C:/work')).toBe(true)
    expect(isAbsolutePath('C:\\work')).toBe(true)
    expect(isAbsolutePath('//nas/share')).toBe(true)
    expect(isAbsolutePath('\\\\nas\\share')).toBe(true)
    expect(isAbsolutePath('src/a.ts')).toBe(false)
  })

  it('accepts a relative path with a workspace', () => {
    expect(codeOf(() => assertPathShape(withWorkspace, 'src/a.ts'))).toBeUndefined()
  })

  it('refuses an absolute path with a workspace', () => {
    expect(codeOf(() => assertPathShape(withWorkspace, '/etc/passwd'))).toBe('path_invalid')
  })

  it('accepts an absolute path without a workspace', () => {
    expect(codeOf(() => assertPathShape(nodeOnly, '/etc/hosts'))).toBeUndefined()
  })

  it('refuses a relative path without a workspace', () => {
    expect(codeOf(() => assertPathShape(nodeOnly, 'src/a.ts'))).toBe('path_invalid')
  })

  it('refuses traversal, NUL, and empty paths', () => {
    expect(codeOf(() => assertPathShape(withWorkspace, 'src/../secret'))).toBe('path_invalid')
    expect(codeOf(() => assertPathShape(withWorkspace, 'src/a\0b'))).toBe('path_invalid')
    expect(codeOf(() => assertPathShape(withWorkspace, ''))).toBe('path_invalid')
  })
})
