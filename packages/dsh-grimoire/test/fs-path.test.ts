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
import { parseFsPath, parseFsReadPath, parsePathSelector } from '../lib/fs-path.js'

/** Parse one path and fail the test unless it is accepted. */
function accept(value: string): { node: string; path: string } {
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

  it('resolves only the abs form in this milestone', () => {
    expect(refuse('res://fs/alpha/ws/proj/src/a.ts')).toBe('form_unsupported')
    expect(refuse('res://fs/alpha/src/a.ts')).toBe('form_missing')
    expect(refuse('res://fs/alpha/abs')).toBe('path_empty')
    expect(refuse('res://fs/alpha/abs/')).toBe('path_empty')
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

  it('refuses a bad path even when a selector is well formed', () => {
    expect(parseFsReadPath('res://fs/alpha/ws/proj/x.ts:10-20')).toMatchObject({
      ok: false,
      reason: 'form_unsupported',
    })
    expect(parseFsReadPath('/home/x.ts:10-20')).toMatchObject({ ok: false, reason: 'not_fs' })
    expect(parseFsReadPath('res://fs/a/abs/x\0:10-20')).toMatchObject({
      ok: false,
      reason: 'path_nul',
    })
  })
})
