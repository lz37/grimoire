/**
 * `res://fs` parsing: the path forms this milestone resolves, the two forms it
 * refuses, and the selector split that keeps literal filenames readable.
 *
 * These are pure-path assertions on purpose: every accepted value here becomes
 * a string the node opens verbatim, so the tail must survive exactly as the
 * model wrote it (`..`, spaces, CJK, `#`, `?`, `%`) and the three absolute
 * shapes must map to the target's own spelling, not ours.
 */
import { describe, expect, it } from 'vitest'
import { parsePathSelector } from 'sigil'
import { formatFsPath, parseFsPath, parseFsReadPath, parseFsSearchPath } from '#src/tools/fs/path'

/** Parse one path and fail the test unless it is accepted. */
function accept(value: string): { node: string; path: string; workspace?: string } {
  const parsed = parseFsPath(value)
  if (!parsed.ok) throw new Error(`expected ${value} to parse: ${parsed.detail}`)
  return parsed.target
}

/** Parse one path and return the refusal reason. */
function refuse(value: string): string {
  const parsed = parseFsPath(value)
  if (parsed.ok) throw new Error(`expected ${value} to be refused, got ${parsed.target.path}`)
  return parsed.reason
}

describe('res://fs absolute paths', () => {
  it('maps a POSIX tail onto one leading slash', () => {
    expect(accept('res://fs/alpha/abs/home/zero/notes.md')).toEqual({
      node: 'alpha',
      path: '/home/zero/notes.md',
    })
    expect(accept('res://fs/alpha/abs/home')).toEqual({ node: 'alpha', path: '/home' })
  })

  it('keeps a drive letter as the target wrote it', () => {
    expect(accept('res://fs/win-box/abs/C:/work/proj/a.ts')).toEqual({
      node: 'win-box',
      path: 'C:/work/proj/a.ts',
    })
    expect(accept('res://fs/win-box/abs/d:/x')).toEqual({ node: 'win-box', path: 'd:/x' })
  })

  it('gives a UNC tail its second leading slash back', () => {
    expect(accept('res://fs/nas/abs//share/dir/x.txt')).toEqual({
      node: 'nas',
      path: '//share/dir/x.txt',
    })
  })

  it('treats the tail as opaque: no decoding, normalization, or .. collapsing', () => {
    expect(accept('res://fs/a/abs/home/x/../y')).toEqual({ node: 'a', path: '/home/x/../y' })
    expect(accept('res://fs/a/abs/home/中文 文件[1]#x?y%20z')).toEqual({
      node: 'a',
      path: '/home/中文 文件[1]#x?y%20z',
    })
  })

  it('refuses NUL and the Windows long-path prefix', () => {
    expect(refuse('res://fs/a/abs/home/x\0')).toBe('path_nul')
    expect(refuse('res://fs/a/abs/\\\\?\\C:/work')).toBe('path_long_prefix')
    expect(refuse('res://fs/a/abs//?/C:/work')).toBe('path_long_prefix')
  })

  it('refuses the namespace root and non-fs resources', () => {
    expect(refuse('res://fs')).toBe('not_fs')
    expect(refuse('res://node/alpha/meta')).toBe('not_fs')
    expect(refuse('/home/zero/notes.md')).toBe('not_fs')
    expect(refuse('./relative.txt')).toBe('not_fs')
  })

  it('needs an exact node name before the form', () => {
    expect(refuse('res://fs/alpha')).toBe('node_missing')
    expect(refuse('res://fs//abs/home')).toBe('node_missing')
    expect(refuse('res://fs/Alpha/abs/home')).toBe('node_invalid')
    expect(refuse('res://fs/al*/abs/home')).toBe('node_invalid')
    expect(refuse('res://fs/al?ha/abs/home')).toBe('node_invalid')
  })

  it('keeps the absolute form byte-identical to its pre-workspace behavior', () => {
    // Nothing about `abs` changes when the ws form arrives: no workspace key is
    // fabricated, and the tail is still the whole path.
    expect(accept('res://fs/alpha/abs/home/zero/x')).toEqual({
      node: 'alpha',
      path: '/home/zero/x',
    })
    expect('workspace' in accept('res://fs/alpha/abs/home/zero/x')).toBe(false)
    expect(refuse('res://fs/alpha/src/a.ts')).toBe('form_missing')
    expect(refuse('res://fs/alpha/abs')).toBe('path_empty')
    expect(refuse('res://fs/alpha/abs/')).toBe('path_empty')
  })
})

describe('res://fs workspace-relative paths', () => {
  it('resolves the ws form to a workspace plus a relative path', () => {
    expect(accept('res://fs/alpha/ws/proj/src/a.ts')).toEqual({
      node: 'alpha',
      workspace: 'proj',
      path: 'src/a.ts',
    })
    // The tail is relative, so nothing here gains a leading slash.
    expect(accept('res://fs/alpha/ws/proj/a.ts')).toEqual({
      node: 'alpha',
      workspace: 'proj',
      path: 'a.ts',
    })
    // `.` is a legal relative path: it names the workspace root itself.
    expect(accept('res://fs/alpha/ws/proj/.')).toEqual({
      node: 'alpha',
      workspace: 'proj',
      path: '.',
    })
  })

  it('keeps a relative tail opaque: no decoding, normalization, or separator rewriting', () => {
    expect(accept('res://fs/a/ws/p/x//y.ts')).toEqual({
      node: 'a',
      workspace: 'p',
      path: 'x//y.ts',
    })
    expect(accept('res://fs/a/ws/p/中文 文件[1]#x?y%20z')).toEqual({
      node: 'a',
      workspace: 'p',
      path: '中文 文件[1]#x?y%20z',
    })
    expect(accept('res://fs/a/ws/p/dir./x')).toEqual({ node: 'a', workspace: 'p', path: 'dir./x' })
  })

  it('refuses what a relative path may not be', () => {
    expect(refuse('res://fs/a/ws/p/x\0')).toBe('path_nul')
    expect(refuse('res://fs/a/ws/p//home/x')).toBe('path_absolute')
    expect(refuse('res://fs/a/ws/p/\\\\nas\\share\\x')).toBe('path_absolute')
    expect(refuse('res://fs/a/ws/p/C:/work/x')).toBe('path_absolute')
    expect(refuse('res://fs/a/ws/p/d:/x')).toBe('path_absolute')
    expect(refuse('res://fs/a/ws/p/x/../y')).toBe('path_traversal')
    expect(refuse('res://fs/a/ws/p/x/..')).toBe('path_traversal')
    expect(refuse('res://fs/a/ws/p/..')).toBe('path_traversal')
    expect(refuse('res://fs/a/ws/p/x\\..\\y')).toBe('path_traversal')
    // A name that merely contains dots is not traversal.
    expect(accept('res://fs/a/ws/p/x..y/...z')).toMatchObject({ path: 'x..y/...z' })
  })

  it('needs a legal workspace name and a path after it', () => {
    expect(refuse('res://fs/a/ws/Proj/x')).toBe('workspace_invalid')
    expect(refuse('res://fs/a/ws/pro j/x')).toBe('workspace_invalid')
    expect(refuse('res://fs/a/ws/*/x')).toBe('workspace_invalid')
    expect(refuse('res://fs/a/ws//x')).toBe('workspace_invalid')
    expect(refuse('res://fs/a/ws')).toBe('path_empty')
    expect(refuse('res://fs/a/ws/')).toBe('path_empty')
    expect(refuse('res://fs/a/ws/p')).toBe('path_empty')
    expect(refuse('res://fs/a/ws/p/')).toBe('path_empty')
  })
})

describe('res://fs search roots', () => {
  /** Parse one search root and fail the test unless it is accepted. */
  function acceptRoot(value: string): { node: string; path: string; workspace?: string } {
    const parsed = parseFsSearchPath(value)
    if (!parsed.ok) throw new Error(`expected ${value} to parse: ${parsed.detail}`)
    return parsed.target
  }

  it('names a bare workspace address as its own root', () => {
    // A search is allowed to cover a whole workspace; the node resolves `.`
    // inside the root it holds.
    expect(acceptRoot('res://fs/alpha/ws/proj')).toEqual({
      node: 'alpha',
      workspace: 'proj',
      path: '.',
    })
    expect(acceptRoot('res://fs/alpha/ws/proj/')).toEqual({
      node: 'alpha',
      workspace: 'proj',
      path: '.',
    })
  })

  it('keeps an absolute or workspace subtree exactly as written', () => {
    expect(acceptRoot('res://fs/alpha/abs/home/zero/src')).toEqual({
      node: 'alpha',
      path: '/home/zero/src',
    })
    expect(acceptRoot('res://fs/alpha/ws/proj/src')).toEqual({
      node: 'alpha',
      workspace: 'proj',
      path: 'src',
    })
  })

  it('refuses an absolute root with no path, as a file path would', () => {
    const parsed = parseFsSearchPath('res://fs/alpha/abs/')
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.reason).toBe('path_empty')
  })
})

describe('res://fs display', () => {
  it('formats each target in the form it was parsed from', () => {
    expect(formatFsPath({ node: 'a', path: '/home/x' })).toBe('res://fs/a/abs/home/x')
    expect(formatFsPath({ node: 'win', path: 'C:/work/x' })).toBe('res://fs/win/abs/C:/work/x')
    expect(formatFsPath({ node: 'nas', path: '//share/x' })).toBe('res://fs/nas/abs//share/x')
    // A ws target is never rewritten into an abs path this side cannot know.
    expect(formatFsPath({ node: 'a', workspace: 'p', path: 'src/x.ts' })).toBe(
      'res://fs/a/ws/p/src/x.ts',
    )
    expect(formatFsPath({ node: 'a', workspace: 'p', path: '.' })).toBe('res://fs/a/ws/p/.')
  })

  it('round-trips every accepted form', () => {
    for (const value of [
      'res://fs/a/abs/home/x',
      'res://fs/win/abs/C:/work/x',
      'res://fs/nas/abs//share/x',
      'res://fs/a/ws/p/src/x.ts',
      'res://fs/a/ws/p/x//y',
    ]) {
      expect(formatFsPath(accept(value)), value).toBe(value)
    }
  })
})

describe('line selectors', () => {
  it('splits the documented forms without computing any window', () => {
    // What the suffix names belongs to the node's fallback pass; this side only
    // recognizes the form so the literal path can be tried unencumbered.
    expect(parsePathSelector('res://fs/a/abs/x.ts:120-180')).toEqual({
      path: 'res://fs/a/abs/x.ts',
      selector: ':120-180',
    })
    expect(parsePathSelector('/home/x.ts:50+150')).toEqual({
      path: '/home/x.ts',
      selector: ':50+150',
    })
    expect(parsePathSelector('/home/x.ts:50')).toEqual({ path: '/home/x.ts', selector: ':50' })
    expect(parsePathSelector('/home/x.ts:50-')).toEqual({ path: '/home/x.ts', selector: ':50-' })
    // Descending ranges are legal on the wire; the node normalizes them.
    expect(parsePathSelector('/home/x.ts:180-120')).toEqual({
      path: '/home/x.ts',
      selector: ':180-120',
    })
  })

  it('keeps the file-length and bare forms', () => {
    expect(parsePathSelector('/home/x.ts:-60')).toEqual({ path: '/home/x.ts', selector: ':-60' })
    expect(parsePathSelector('/home/x.ts:raw')).toEqual({ path: '/home/x.ts', selector: ':raw' })
    expect(parsePathSelector('/home/x.ts:')).toEqual({ path: '/home/x.ts', selector: ':' })
  })

  it('never treats a drive colon or an unparsed suffix as a selector', () => {
    expect(parsePathSelector('res://fs/w/abs/C:/work')).toBeUndefined()
    expect(parsePathSelector('res://fs/w/abs/C:/work/x.ts:raw')).toMatchObject({
      path: 'res://fs/w/abs/C:/work/x.ts',
      selector: ':raw',
    })
    // An unrecognized suffix stays part of the literal filename it probably is.
    expect(parsePathSelector('/home/x.ts:0')).toBeUndefined()
    expect(parsePathSelector('/home/x.ts:notes')).toBeUndefined()
    expect(parsePathSelector('/home/a:b/c.txt')).toBeUndefined()
  })

  it('combines the selector with the strict absolute parse', () => {
    const parsed = parseFsReadPath('res://fs/alpha/abs/home/x.ts:120-180')
    expect(parsed).toEqual({
      ok: true,
      target: { node: 'alpha', path: '/home/x.ts', selector: ':120-180' },
    })
  })

  it('combines the selector with the workspace-relative parse', () => {
    // Same fallback semantics in the ws form: the relative path is the literal
    // candidate and the suffix is only the second one.
    expect(parseFsReadPath('res://fs/alpha/ws/proj/src/x.ts:120-180')).toEqual({
      ok: true,
      target: { node: 'alpha', workspace: 'proj', path: 'src/x.ts', selector: ':120-180' },
    })
    expect(parseFsReadPath('res://fs/alpha/ws/proj/src/x.ts')).toEqual({
      ok: true,
      target: { node: 'alpha', workspace: 'proj', path: 'src/x.ts' },
    })
  })

  it('refuses a bad path even when a selector is well formed', () => {
    expect(parseFsReadPath('res://fs/alpha/ws/proj/../x.ts:10-20')).toMatchObject({
      ok: false,
      reason: 'path_traversal',
    })
    expect(parseFsReadPath('/home/x.ts:10-20')).toMatchObject({ ok: false, reason: 'not_fs' })
    expect(parseFsReadPath('res://fs/a/abs/x\0:10-20')).toMatchObject({
      ok: false,
      reason: 'path_nul',
    })
  })
})
