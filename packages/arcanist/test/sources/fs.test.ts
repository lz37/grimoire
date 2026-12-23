import { CONTINUATION_MARK } from 'sigil'
import { describe, expect, it, vi } from 'vitest'

import { fsSource } from '#arcanist/sources/fs'

import type { RpcPort } from '#arcanist/ports/types'

const scope = { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' }

function makeRpc(handler: (node: string, method: string, params: unknown) => unknown) {
  const request = vi.fn(async (node: string, method: string, params: unknown) =>
    handler(node, method, params),
  )
  return { port: { request: request as unknown as RpcPort['request'] }, request }
}

/** One `fs.read` page, as the node answers it. */
function page(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    path: '/roots/dev/proj/src/a.ts',
    text: '1:hello',
    first_line: 1,
    last_line: 1,
    total_lines: 1,
    truncated: false,
    version: 'v1',
    resolved_as: 'literal',
    ...overrides,
  }
}

describe('fs source', () => {
  it('reads one page with the shared selector', async () => {
    const calls: unknown[] = []
    const { port } = makeRpc((_node, method, params) => {
      calls.push([method, params])
      if (method === 'fs.stat') return { kind: 'file' }
      return page({
        text: '2:b\n3:c\n6:f\n7:g',
        last_line: 7,
        total_lines: 120,
        resolved_as: 'lines',
      })
    })
    const source = fsSource(port)
    const outcome = await source.read(scope, 'src/a.ts', {
      selector: ['6-7', '2-3'],
      mode: 'text',
    })

    expect(outcome.text).toBe('2:b\n3:c\n6:f\n7:g')
    expect(calls).toEqual([
      ['fs.stat', { path: 'src/a.ts', workspace: 'proj' }],
      ['fs.read', { path: 'src/a.ts', workspace: 'proj', selector: ['6-7', '2-3'] }],
    ])
    // The page is the value, so the fields a mutation needs survive the render.
    expect(outcome.value).toMatchObject({
      version: 'v1',
      resolved_as: 'lines',
      first_line: 1,
      last_line: 7,
      total_lines: 120,
      truncated: false,
    })
  })

  it('sends neither a selector nor a budget when the read names none', async () => {
    const { port, request } = makeRpc((_node, method) =>
      method === 'fs.stat' ? { kind: 'file' } : page(),
    )
    const source = fsSource(port)
    await source.read(scope, 'src/a.ts', { mode: 'text' })

    expect(request).toHaveBeenLastCalledWith('dev', 'fs.read', {
      path: 'src/a.ts',
      workspace: 'proj',
    })
  })

  it('sends a selector and never a page budget', async () => {
    const { port, request } = makeRpc((_node, method) =>
      method === 'fs.stat' ? { kind: 'file' } : page(),
    )
    const source = fsSource(port)
    await source.read(scope, 'src/a.ts', { selector: ['1-2'], mode: 'text' })

    expect(request).toHaveBeenLastCalledWith('dev', 'fs.read', {
      path: 'src/a.ts',
      workspace: 'proj',
      selector: ['1-2'],
    })
    const params = request.mock.calls.at(-1)?.[2] as Record<string, unknown>
    expect(params).not.toHaveProperty('max_bytes')
  })

  it('renders a raw page exactly as the node folded it', async () => {
    const { port } = makeRpc((_node, method) =>
      method === 'fs.stat'
        ? { kind: 'file' }
        : page({
            text: `first\n${CONTINUATION_MARK}continued\nsecond`,
            last_line: 2,
            total_lines: 2,
          }),
    )
    const source = fsSource(port)
    const outcome = await source.read(scope, 'src/a.ts', { selector: ['1-2', 'raw'], mode: 'text' })

    expect(outcome.text).toBe(`first\n${CONTINUATION_MARK}continued\nsecond`)
  })

  it('uses the node-projected file path in the continuation', async () => {
    const { port } = makeRpc((_node, method) =>
      method === 'fs.stat'
        ? { kind: 'file' }
        : page({
            path: 'src/a.ts',
            text: '1:a\n2:b',
            last_line: 2,
            total_lines: 40,
            truncated: true,
            next_selector: ['3-40'],
          }),
    )
    const source = fsSource(port)
    const outcome = await source.read(scope, './src/a.ts', { selector: ['1-20'], mode: 'text' })

    expect(outcome.text).toBe(
      '1:a\n2:b\nnext: read { target: "ws:proj", path: "src/a.ts", selector: ["3-40"] }',
    )
  })

  it('adds no note when the selector covered the whole page', async () => {
    const { port } = makeRpc((_node, method) =>
      method === 'fs.stat'
        ? { kind: 'file' }
        : page({ text: '1:a very long li', last_line: 1, total_lines: 1, truncated: false }),
    )
    const source = fsSource(port)
    const outcome = await source.read(scope, 'src/a.ts', { mode: 'text' })

    expect(outcome.text).toBe('1:a very long li')
  })

  it('refuses a mixed-coordinate directory selector before fs.list', async () => {
    const { port, request } = makeRpc((_node, method) =>
      method === 'fs.stat' ? { kind: 'directory' } : { entries: [], total: 0 },
    )
    const source = fsSource(port)
    await expect(
      source.read(scope, '.', { selector: ['1-2', 'folded:1-2'], mode: 'text' }),
    ).rejects.toMatchObject({ data: { reason: 'selector_unsupported', kind: 'mixed_units' } })
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith('dev', 'fs.stat', {
      path: '.',
      workspace: 'proj',
    })
  })

  it('lists a directory from the node-rendered table', async () => {
    const table = '1:| Name | Kind | Size |\n2:| --- | --- | --- |\n3:| a.ts | file | 12 B |'
    const { port, request } = makeRpc((_node, method) => {
      if (method === 'fs.stat') return { kind: 'directory' }
      return {
        path: '.',
        entries: [{ name: 'a.ts', kind: 'file', size: 12 }],
        total: 2,
        page: {
          text: table,
          first_line: 1,
          last_line: 3,
          total_lines: 4,
          truncated: true,
          next_selector: ['folded:4-5'],
        },
      }
    })
    const source = fsSource(port)
    const outcome = await source.read(scope, './', { mode: 'text' })

    expect(outcome.text).toBe(
      `${table}\nnext: read { target: "ws:proj", path: ".", selector: ["folded:4-5"] }`,
    )
    expect(outcome.value).toMatchObject({ path: '.', total: 2 })
    expect(request).toHaveBeenLastCalledWith('dev', 'fs.list', {
      path: './',
      workspace: 'proj',
    })
  })

  it('writes, edits, and deletes with field params', async () => {
    const methods: string[] = []
    const { port } = makeRpc((_node, method) => {
      methods.push(method)
      if (method === 'fs.delete')
        return { path: 'a.ts', count: 1, deleted: [{ path: 'a.ts', kind: 'file' }], failed: [] }
      return { path: 'a.ts', version: 'v1', replacements: 1 }
    })
    const source = fsSource(port)

    await source.write(scope, 'a.ts', 'x')
    await source.edit(scope, 'a.ts', { oldString: 'x', newString: 'y', replaceAll: false })
    await source.delete(scope, 'a.ts', false)

    expect(methods).toEqual(['fs.write', 'fs.edit', 'fs.delete'])
  })

  it('renders a glob document and its continuation', async () => {
    const document = '1:| Path | Kind |\n2:| --- | --- |\n3:| /x/a.ts | file |'
    const { port, request } = makeRpc(() => ({
      path: '.',
      matches: [{ path: '/x/a.ts', kind: 'file' }],
      total: 2,
      page: {
        text: document,
        first_line: 1,
        last_line: 3,
        total_lines: 3,
        truncated: false,
      },
    }))
    const source = fsSource(port)
    const outcome = await source.glob(scope, '.', '*.ts')

    expect(outcome.text).toBe(document)
    // No count budget is sent: the document holds every match.
    expect(request).toHaveBeenCalledWith('dev', 'search.glob', {
      path: '.',
      workspace: 'proj',
      pattern: '*.ts',
    })

    const paged = fsSource(
      makeRpc(() => ({
        path: '.',
        matches: [{ path: '/x/a.ts', kind: 'file' }],
        total: 2,
        page: {
          text: '1:| Path | Kind |',
          first_line: 1,
          last_line: 1,
          total_lines: 3,
          truncated: true,
          next_selector: ['folded:2-3'],
        },
      })).port,
    )
    const first = await paged.glob(scope, './', '*.ts')
    expect(first.text).toBe(
      '1:| Path | Kind |\nnext: glob { target: "ws:proj", path: ".", pattern: "*.ts", selector: ["folded:2-3"] }',
    )
  })

  it('searches with field params and prints the node document', async () => {
    const { port, request } = makeRpc(() => ({
      path: '.',
      rows: { mode: 'content', matches: [{ path: '/x/a.ts', line: 1, text: 'ok' }] },
      total: 1,
      page: {
        text: '1:/x/a.ts:1: ok',
        first_line: 1,
        last_line: 1,
        total_lines: 1,
        truncated: false,
      },
    }))
    const source = fsSource(port)
    const outcome = await source.grep(scope, '.', 'ok', { mode: 'content' })

    expect(outcome.text).toBe('1:/x/a.ts:1: ok')
    expect(request).toHaveBeenCalledWith(
      'dev',
      'search.grep',
      expect.objectContaining({ path: '.', workspace: 'proj', pattern: 'ok' }),
    )
    const params = request.mock.calls.at(-1)?.[2] as Record<string, unknown>
    expect(params).not.toHaveProperty('max_results')
    expect(params).not.toHaveProperty('mode')
  })

  it('asks the node to count every match and pages that document', async () => {
    const { port, request } = makeRpc(() => ({
      path: '.',
      rows: { mode: 'count', counts: [{ path: '/x/b.ts', count: 3 }] },
      total: 2,
      page: {
        text: '2:/x/b.ts: 3',
        first_line: 2,
        last_line: 2,
        total_lines: 2,
        truncated: true,
        next_selector: ['3-4'],
      },
    }))
    const source = fsSource(port)
    const outcome = await source.grep(scope, './', 'ok', {
      mode: 'count',
      selector: ['2-2'],
    })

    expect(outcome.text).toBe(
      '2:/x/b.ts: 3\nnext: grep { target: "ws:proj", path: ".", pattern: "ok", mode: "count", selector: ["3-4"] }',
    )
    expect(outcome.value).toMatchObject({ total: 2 })
    // The node counts the complete set, so the selector goes straight to it.
    expect(request).toHaveBeenCalledWith('dev', 'search.grep', {
      path: './',
      workspace: 'proj',
      pattern: 'ok',
      mode: 'count',
      selector: ['2-2'],
    })
  })

  it('keeps the served glob rows and page facts from one answer', async () => {
    const result = {
      path: '.',
      matches: [{ path: 'src/同名.txt', kind: 'file' }],
      total: 5,
      page: {
        text: '3:| src/同名.txt | file |',
        first_line: 3,
        last_line: 3,
        total_lines: 7,
        truncated: true,
        next_selector: ['4-4'],
      },
    }
    const { port, request } = makeRpc(() => result)
    const source = fsSource(port)
    const outcome = await source.glob(scope, '.', '*.txt', ['3-3'])

    expect(outcome.value).toEqual(result)
    expect(outcome.text).toBe(
      '3:| src/同名.txt | file |\nnext: glob { target: "ws:proj", path: ".", pattern: "*.txt", selector: ["4-4"] }',
    )
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('keeps grep selected rows separate from the complete total and empty pages without a continuation', async () => {
    const selected = {
      path: '.',
      rows: {
        mode: 'content',
        matches: [{ path: 'src/a.ts', line: 2, text: 'needle' }],
      },
      total: 4,
      page: {
        text: '2:    src/a.ts:2: needle',
        first_line: 2,
        last_line: 2,
        total_lines: 4,
        truncated: true,
        next_selector: ['3-3'],
      },
    }
    const { port } = makeRpc(() => selected)
    const outcome = await fsSource(port).grep(scope, '.', 'needle', {
      mode: 'content',
      selector: ['2-2'],
    })
    expect(outcome.value).toEqual(selected)
    expect(outcome.text).toBe(
      '2:    src/a.ts:2: needle\nnext: grep { target: "ws:proj", path: ".", pattern: "needle", selector: ["3-3"] }',
    )

    const empty = {
      path: '.',
      rows: { mode: 'content', matches: [] },
      total: 4,
      page: {
        text: '',
        first_line: 9,
        last_line: 0,
        total_lines: 4,
        truncated: false,
      },
    }
    const outcomeEmpty = await fsSource(makeRpc(() => empty).port).grep(scope, '.', 'needle', {
      selector: ['9-9'],
    })
    expect(outcomeEmpty).toEqual({ value: empty, text: '' })
  })

  it('forwards raw folded text and CRLF-stripped lines without inventing bytes', async () => {
    const text = `first\n${CONTINUATION_MARK}literal\nlong-${'x'.repeat(240)}\n${CONTINUATION_MARK}${'x'.repeat(10)}`
    const result = page({
      text,
      first_line: 1,
      last_line: 3,
      total_lines: 3,
      truncated: false,
    })
    const { port } = makeRpc((_node, method) => (method === 'fs.stat' ? { kind: 'file' } : result))
    const outcome = await fsSource(port).read(scope, 'edges.txt', {
      selector: ['1-3', 'raw'],
      mode: 'text',
    })

    expect(outcome.text).toBe(text)
    expect(outcome.value).toEqual(result)
    // No structured raw-line or byte field is fabricated from the rendered page.
    expect(outcome.value).not.toHaveProperty('lines')
    expect(outcome.value).not.toHaveProperty('bytes')
  })

  it('keeps directory entries served and total separate from unrequested rows', async () => {
    const listed = {
      path: '.',
      entries: [{ name: 'b.ts', kind: 'file', size: 12 }],
      total: 3,
      page: {
        text: '4:| b.ts | file | 12 B |',
        first_line: 4,
        last_line: 4,
        total_lines: 5,
        truncated: true,
        next_selector: ['5-5'],
      },
    }
    const { port } = makeRpc((_node, method) =>
      method === 'fs.stat' ? { kind: 'directory' } : listed,
    )
    const outcome = await fsSource(port).read(scope, '.', {
      selector: ['4-4'],
      mode: 'text',
    })

    expect(outcome.value).toEqual(listed)
    expect(outcome.text).toBe(
      '4:| b.ts | file | 12 B |\nnext: read { target: "ws:proj", path: ".", selector: ["5-5"] }',
    )
  })

  it('omits path from searches when the caller leaves the root to the node', async () => {
    const { port, request } = makeRpc((_node, method) =>
      method === 'search.glob'
        ? {
            path: '.',
            matches: [],
            total: 0,
            page: {
              text: '1:| Path | Kind |',
              first_line: 1,
              last_line: 1,
              total_lines: 1,
              truncated: false,
            },
          }
        : {
            path: '.',
            rows: { mode: 'content', matches: [] },
            total: 0,
            page: {
              text: '',
              first_line: 1,
              last_line: 0,
              total_lines: 0,
              truncated: false,
            },
          },
    )
    const source = fsSource(port)

    await source.glob(scope, undefined, '*.ts')
    await source.grep({ node: 'dev' }, undefined, 'ok', { mode: 'content' })

    expect(request.mock.calls[0]?.[2]).toEqual({ workspace: 'proj', pattern: '*.ts' })
    expect(request.mock.calls[0]?.[2]).not.toHaveProperty('path')
    expect(request.mock.calls[1]?.[2]).toEqual({ pattern: 'ok' })
    expect(request.mock.calls[1]?.[2]).not.toHaveProperty('workspace')
    expect(request.mock.calls[1]?.[2]).not.toHaveProperty('path')
  })
})

describe('fs program data', () => {
  it('keeps complete raw text in program while value and text stay the display page', async () => {
    const raw = [
      '第一行',
      `${CONTINUATION_MARK}literal`,
      '长'.repeat(300),
      ...Array.from({ length: 2050 }, (_, index) => `line ${String(index)}`),
    ].join('\r\n')
    const display = page({ text: '1:display only', total_lines: 3 })
    const program = { status: 'complete', value: raw }
    const { port } = makeRpc((_node, method) =>
      method === 'fs.stat' ? { kind: 'file' } : { ...display, program },
    )

    const outcome = await fsSource(port).read(scope, 'a.txt', { mode: 'text' })

    expect(outcome.value).toEqual(display)
    expect(outcome.value).not.toHaveProperty('program')
    expect(outcome.text).toBe(display.text)
    expect(outcome.program).toEqual(program)
    expect(outcome.program?.value).toBe(raw)
    expect(typeof outcome.program?.value).toBe('string')
  })

  it('keeps structured program objects off the directory, glob, and grep displays', async () => {
    const pageShape = {
      text: '1:display',
      first_line: 1,
      last_line: 1,
      total_lines: 1,
      truncated: false,
    }
    const listed = { path: '.', entries: [], total: 0, page: pageShape }
    const listProgram = { status: 'complete', value: { path: '.', entries: [], total: 0 } }
    const directory = await fsSource(
      makeRpc((_node, method) =>
        method === 'fs.stat' ? { kind: 'directory' } : { ...listed, program: listProgram },
      ).port,
    ).read(scope, '.', { mode: 'text' })
    expect(directory.value).toEqual(listed)
    expect(directory.program).toEqual(listProgram)

    const glob = { path: '.', matches: [], total: 0, page: pageShape }
    const globProgram = { status: 'complete', value: { path: '.', matches: [], total: 0 } }
    const globbed = await fsSource(makeRpc(() => ({ ...glob, program: globProgram })).port).glob(
      scope,
      '.',
      '*.ts',
    )
    expect(globbed.value).toEqual(glob)
    expect(globbed.program).toEqual(globProgram)

    const grep = { path: '.', rows: { mode: 'content', matches: [] }, total: 0, page: pageShape }
    const grepProgram = { status: 'complete', value: { path: '.', matches: [], total: 0 } }
    const grepped = await fsSource(makeRpc(() => ({ ...grep, program: grepProgram })).port).grep(
      scope,
      '.',
      'x',
      { mode: 'content' },
    )
    expect(grepped.value).toEqual(grep)
    expect(grepped.program).toEqual(grepProgram)
  })

  it('carries an over-budget limit without a value and keeps display fields intact', async () => {
    const display = page({ text: '1:display' })
    const limit = { status: 'limit', reason: 'program_bytes' }
    const { port } = makeRpc((_node, method) =>
      method === 'fs.stat' ? { kind: 'file' } : { ...display, program: limit },
    )

    const outcome = await fsSource(port).read(scope, 'a.txt', { mode: 'text' })

    expect(outcome.value).toEqual(display)
    expect(outcome.value).not.toHaveProperty('program')
    expect(outcome.text).toBe('1:display')
    expect(outcome.program).toEqual(limit)
    expect(outcome.program).not.toHaveProperty('value')
  })

  it('keeps an empty complete program string distinct from a missing value', async () => {
    const display = page({ text: '', first_line: 1, last_line: 0, total_lines: 0 })
    const program = { status: 'complete', value: '' }
    const { port } = makeRpc((_node, method) =>
      method === 'fs.stat' ? { kind: 'file' } : { ...display, program },
    )

    const outcome = await fsSource(port).read(scope, 'empty.txt', { mode: 'text' })

    expect(outcome.program).toEqual(program)
    expect(outcome.program).toHaveProperty('value', '')
    expect(outcome.value).toEqual(display)
    expect(outcome.text).toBe('')
  })
})

describe('fs image reads', () => {
  it('reads an image through the image port instead of a text page', async () => {
    const { port, request } = makeRpc(() => ({}))
    const read = vi.fn(async () => ({
      path: '/roots/dev/proj/pic.png',
      image: {
        attachmentId: 'att_1',
        mediaType: 'image/png',
        bytes: 68,
        width: 4,
        height: 3,
      },
    }))
    const source = fsSource(port, { read })

    const outcome = await source.read(scope, 'pic.png', { mode: 'img' })

    expect(read).toHaveBeenCalledWith(scope, 'pic.png')
    expect(request).not.toHaveBeenCalled()
    expect(outcome.text).toBe(
      '<path>/roots/dev/proj/pic.png</path>\n<type>image</type>\n<content>\nimage/png image, 4x3 px, 68 bytes\n</content>',
    )
    expect(outcome.parts).toEqual([
      {
        type: 'attachment',
        attachment: {
          attachmentId: 'att_1',
          mediaType: 'image/png',
          bytes: 68,
          width: 4,
          height: 3,
        },
      },
    ])
    expect(outcome.value).toEqual({
      path: '/roots/dev/proj/pic.png',
      image: { attachmentId: 'att_1', mediaType: 'image/png', bytes: 68, width: 4, height: 3 },
    })
  })

  it('passes the selector transform to the image port', async () => {
    const { port } = makeRpc(() => ({}))
    const read = vi.fn(async () => ({
      path: '/roots/dev/proj/pic.jpg',
      image: {
        attachmentId: 'att_3',
        mediaType: 'image/png',
        bytes: 120,
        width: 3,
        height: 4,
      },
    }))
    const source = fsSource(port, { read })

    await source.read(scope, 'pic.jpg', { mode: 'img', selector: ['img:rect=1,2,3,4'] })
    await source.read(scope, 'pic.jpg', { mode: 'img', selector: ['img:scale=0.5'] })

    expect(read).toHaveBeenNthCalledWith(1, scope, 'pic.jpg', {
      transform: { kind: 'rect', x: 1, y: 2, width: 3, height: 4 },
    })
    expect(read).toHaveBeenNthCalledWith(2, scope, 'pic.jpg', {
      transform: { kind: 'scale', scale: 0.5 },
    })
  })

  it('refuses a selector that mixes img with a text window before the port is asked', async () => {
    const { port } = makeRpc(() => ({}))
    const read = vi.fn(async () => ({
      path: '/roots/dev/proj/pic.png',
      image: { attachmentId: 'att_4', mediaType: 'image/png', bytes: 8, width: 1, height: 1 },
    }))
    const source = fsSource(port, { read })

    await expect(
      source.read(scope, 'pic.png', { mode: 'img', selector: ['img', 'raw'] }),
    ).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'selector_unsupported', kind: 'img_combined', action: 'read.img' },
    })
    await expect(
      source.read(scope, 'pic.png', { mode: 'img', selector: ['img:scale=0'] }),
    ).rejects.toMatchObject({
      data: { reason: 'invalid_selector', token: 'img:scale=0' },
    })
    await expect(
      source.read(scope, 'pic.png', { mode: 'img', selector: ['1-2'] }),
    ).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'selector_unsupported', kind: 'img_combined', action: 'read.img' },
    })
    expect(read).not.toHaveBeenCalled()
  })

  it('names the downscale factor when the store normalized the image', async () => {
    const { port } = makeRpc(() => ({}))
    const source = fsSource(port, {
      read: async () => ({
        path: '/roots/dev/proj/big.png',
        image: {
          attachmentId: 'att_2',
          mediaType: 'image/png',
          bytes: 900,
          width: 500,
          height: 250,
          originalDimensions: { width: 2000, height: 1000 },
        },
      }),
    })

    const outcome = await source.read(scope, 'big.png', { mode: 'img' })

    expect(outcome.text).toEqual(expect.stringContaining('multiply coordinates by 4.00'))
  })

  it('keeps image mode a hard failure when the deployment has no image port', async () => {
    const source = fsSource({ request: vi.fn() })

    await expect(source.read(scope, 'pic.png', { mode: 'img' })).rejects.toMatchObject({
      code: 'upstream_error',
    })
  })
})
