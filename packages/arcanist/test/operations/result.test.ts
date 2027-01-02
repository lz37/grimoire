import { describe, expect, it, vi } from 'vitest'

import { CoreError } from '#arcanist/domain/errors'
import { readStored } from '#arcanist/operations/result'

import { makeContext } from '../support/context.js'

import type { Mock } from 'vitest'

import type { Json } from '#arcanist/domain/errors'
import type { FsSource, GlobalSource, ResultSource } from '#arcanist/sources/types'
import type { OperationContext } from '#arcanist/tools/pipeline'
import type { Produced } from '#arcanist/tools/produced'

const storedPath = '8c3f2a91b4d74e6f9a0c1d2e3f4a5b6c'

const listed: Produced = {
  value: {
    results: [
      {
        path: storedPath,
        bytes: 5,
        lines: 1,
        created_s: 1,
        last_read_s: 1,
        closed: true,
      },
    ],
    total: 1,
    page: {
      text: '1:8c3f2a91b4d74e6f9a0c1d2e3f4a5b6c',
      first_line: 1,
      last_line: 1,
      total_lines: 1,
      truncated: false,
    },
  },
  text: '1:8c3f2a91b4d74e6f9a0c1d2e3f4a5b6c',
}

const page: Produced = {
  value: {
    text: 'line',
    first_line: 1,
    last_line: 1,
    total_lines: 1,
    truncated: false,
    closed: true,
    facts: {
      bytes_seen: 5,
      bytes_kept: 5,
      total_lines: 1,
      head_dropped: false,
      partial_first_line: false,
      source_complete: true,
    },
  },
  text: 'line',
}

interface ResultSpies {
  readonly ctx: OperationContext
  readonly list: Mock<ResultSource['list']>
  readonly read: Mock<ResultSource['read']>
  readonly fsRead: Mock<FsSource['read']>
  readonly globalList: Mock<GlobalSource['list']>
  readonly globalRead: Mock<GlobalSource['read']>
  readonly setDefaultTarget: Mock<OperationContext['setDefaultTarget']>
}

function context(): ResultSpies {
  const base = makeContext()
  const list = vi.fn<ResultSource['list']>(async () => listed)
  const read = vi.fn<ResultSource['read']>(async () => page)
  const fsRead = vi.fn<FsSource['read']>(async () => listed)
  const globalList = vi.fn<GlobalSource['list']>(async () => listed)
  const globalRead = vi.fn<GlobalSource['read']>(async () => page)
  const setDefaultTarget = vi.fn<OperationContext['setDefaultTarget']>(async () => {})
  const ctx: OperationContext = {
    ...base,
    target: undefined,
    results: { list, read },
    fs: { ...base.fs, read: fsRead },
    global: { ...base.global, list: globalList, read: globalRead },
    setDefaultTarget,
  }
  return { ctx, list, read, fsRead, globalList, globalRead, setDefaultTarget }
}

async function failureOf(call: () => Promise<unknown>): Promise<CoreError> {
  try {
    await call()
  } catch (error) {
    if (error instanceof CoreError) return error
    throw error
  }
  throw new Error('expected the call to fail')
}

describe('read on the result target', () => {
  it('lists visible results for exactly "." and forwards the selector', async () => {
    const { ctx, list, read } = context()

    const produced = await readStored({ target: 'result', path: '.', selector: ['1-5'] }, ctx)

    expect(produced).toBe(listed)
    expect(list.mock.calls).toEqual([[['1-5'], { signal: ctx.signal }]])
    expect(read).not.toHaveBeenCalled()
  })

  it('lists with an absent selector and accepts raw', async () => {
    const { ctx, list } = context()

    await readStored({ target: 'result', path: '.' }, ctx)
    await readStored({ target: 'result', path: '.', selector: ['raw'] }, ctx)

    expect(list.mock.calls).toEqual([
      [undefined, { signal: ctx.signal }],
      [['raw'], { signal: ctx.signal }],
    ])
  })

  it('forwards the per-call snapshot guard with its selector and cancellation', async () => {
    const base = context()
    const checkMemorySnapshot = vi.fn()
    const ctx: OperationContext = { ...base.ctx, checkMemorySnapshot }

    await readStored({ target: 'result', path: '.', selector: ['1-5'] }, ctx)
    await readStored({ target: 'result', path: storedPath, selector: ['raw'] }, ctx)

    expect(base.list.mock.calls).toEqual([
      [['1-5'], { signal: ctx.signal, checkSnapshot: checkMemorySnapshot }],
    ])
    expect(base.read.mock.calls).toEqual([
      [storedPath, { selector: ['raw'], signal: ctx.signal, checkSnapshot: checkMemorySnapshot }],
    ])
  })

  it('reads one issued logical path and forwards its logical selector unchanged', async () => {
    const { ctx, read, list } = context()

    const produced = await readStored(
      { target: 'result', path: storedPath, selector: ['raw'] },
      ctx,
    )

    expect(produced).toBe(page)
    expect(read.mock.calls).toEqual([[storedPath, { selector: ['raw'], signal: ctx.signal }]])
    expect(list).not.toHaveBeenCalled()
  })

  it('passes an absent selector for a first page', async () => {
    const { ctx, read } = context()

    await readStored({ target: 'result', path: storedPath }, ctx)

    expect(read.mock.calls).toEqual([[storedPath, { selector: undefined, signal: ctx.signal }]])
  })

  it('forwards a folded continuation selector to the same logical path', async () => {
    const { ctx, read } = context()

    await readStored({ target: 'result', path: storedPath, selector: ['folded:2001-4000'] }, ctx)

    expect(read.mock.calls).toEqual([
      [storedPath, { selector: ['folded:2001-4000'], signal: ctx.signal }],
    ])
  })

  it('rejects every malformed path before asking a provider, with correction and no echo', async () => {
    const { ctx, list, read } = context()
    const secret = 'super-secret-value'
    const invalidPaths: readonly (string | null | undefined)[] = [
      undefined,
      null,
      '',
      ' ',
      '\t\n',
      './',
      './.',
      './/',
      '..',
      '../x',
      'a/b',
      '/abs',
      'a\\b',
      `${storedPath}/x`,
      storedPath.toUpperCase(),
      storedPath.slice(1),
      `${storedPath}0`,
      'g'.repeat(32),
      `${storedPath} `,
      ` ${storedPath}`,
      'r1',
      '3-1k',
      `result://${storedPath}`,
      `result://user:${secret}@example.test/${storedPath}`,
      `https://example.test/results/${secret}`,
    ]

    for (const path of invalidPaths) {
      const args: Record<string, Json> =
        path === undefined ? { target: 'result' } : { target: 'result', path }
      // oxlint-disable-next-line no-await-in-loop -- each malformed path is rejected in turn through the shared spies
      const error = await failureOf(() => readStored(args, ctx))
      expect(error.code, String(path)).toBe('bad_frame')
      expect(error.data, String(path)).toMatchObject({
        reason: 'invalid_params',
        field: 'path',
      })
      expect(error.message).toContain('"."')
      expect(error.message).toContain('32-character')
      expect(error.message).toContain('lowercase hexadecimal')
      expect(`${error.message} ${JSON.stringify(error.data)}`).not.toContain(secret)
    }
    expect(list).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })

  it('keeps distinct list and content selector capabilities', async () => {
    const { ctx, list, read } = context()

    await expect(
      readStored({ target: 'result', path: '.', selector: ['1-2', 'folded:1-1'] }, ctx),
    ).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'selector_unsupported', kind: 'mixed_units', action: 'result.list' },
    })
    await expect(
      readStored({ target: 'result', path: storedPath, selector: ['1-2', 'folded:1-1'] }, ctx),
    ).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'selector_unsupported', kind: 'mixed_units', action: 'result.read' },
    })
    expect(list).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })

  it('rejects malformed selectors before either provider is asked', async () => {
    const { ctx, list, read } = context()

    await expect(
      readStored({ target: 'result', path: '.', selector: ['0-1'] }, ctx),
    ).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'invalid_selector', action: 'result.list' },
    })
    await expect(
      readStored({ target: 'result', path: storedPath, selector: ['1--2'] }, ctx),
    ).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'invalid_selector', action: 'result.read' },
    })
    await expect(
      readStored({ target: 'result', path: storedPath, selector: ['raw', 'folded:1-1'] }, ctx),
    ).rejects.toMatchObject({
      code: 'bad_frame',
      data: { reason: 'selector_unsupported', kind: 'raw_folded', action: 'result.read' },
    })
    expect(list).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })

  it('rejects image selectors for list and content reads', async () => {
    const { ctx, list, read } = context()
    const imageSelectors = [['img'], ['img:rect=0,0,1,1'], ['img:scale=2']]

    for (const selector of imageSelectors) {
      // oxlint-disable-next-line no-await-in-loop -- each image selector is rejected before the next
      await expect(
        readStored({ target: 'result', path: '.', selector }, ctx),
      ).rejects.toMatchObject({
        code: 'bad_frame',
        data: {
          reason: 'selector_unsupported',
          field: 'selector',
          kind: 'img_unsupported',
          action: 'result.list',
        },
      })
      // oxlint-disable-next-line no-await-in-loop -- each image selector is rejected before the next
      await expect(
        readStored({ target: 'result', path: storedPath, selector }, ctx),
      ).rejects.toMatchObject({
        code: 'bad_frame',
        data: {
          reason: 'selector_unsupported',
          field: 'selector',
          kind: 'img_unsupported',
          action: 'result.read',
        },
      })
    }
    expect(list).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })

  it('reads without a default target, file observation, or global file access', async () => {
    const { ctx, list, read, fsRead, globalList, globalRead, setDefaultTarget } = context()

    await readStored({ target: 'result', path: '.' }, ctx)
    await readStored({ target: 'result', path: storedPath, selector: ['1-1'] }, ctx)

    expect(list).toHaveBeenCalledOnce()
    expect(read).toHaveBeenCalledOnce()
    expect(setDefaultTarget).not.toHaveBeenCalled()
    expect(fsRead).not.toHaveBeenCalled()
    expect(globalList).not.toHaveBeenCalled()
    expect(globalRead).not.toHaveBeenCalled()
  })
})
