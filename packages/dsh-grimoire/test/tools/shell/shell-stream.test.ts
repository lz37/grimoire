/**
 * The bounded per-stream collection one `shell.run` call keeps while it waits.
 *
 * A failed command's output is the only evidence of how far it got, so the
 * collector is tested directly: order, the tail cap, and every way a fragment
 * can go missing. Each case asserts the retained text and the `lost` flag, which
 * is what the failure message and the rendered markers are built from.
 */
import { describe, expect, it } from 'vitest'
import type { RequestEvent } from '#src/sigil/frame'
import { SHELL_STREAM_TAIL_BYTES, ShellStreamTails } from '#src/tools/shell/stream'

const ID = '01K00000000000000000000000'

/** One stdout/stderr fragment, shaped exactly as the link delivers it. */
function fragment(stream: string, seq: number, data: string, lost?: boolean): RequestEvent {
  return { type: 'event', id: ID, stream, seq, data, ...(lost === undefined ? {} : { lost }) }
}

describe('shell stream collection', () => {
  it('keeps a one-megabyte tail per stream by default', () => {
    // The declared cap is part of the contract, not an implementation detail.
    expect(SHELL_STREAM_TAIL_BYTES).toBe(1024 * 1024)
  })

  it('keeps both streams in arrival order and reports no loss', () => {
    const tails = new ShellStreamTails(64)
    tails.accept(fragment('stdout', 0, 'one\n'))
    tails.accept(fragment('stderr', 0, 'warn\n'))
    tails.accept(fragment('stdout', 1, 'two\n'))

    expect(tails.output()).toEqual({
      stdout: 'one\ntwo\n',
      stderr: 'warn\n',
      stdout_lost: false,
      stderr_lost: false,
    })
  })

  it('keeps only the tail when a stream exceeds its cap', () => {
    const tails = new ShellStreamTails(4)
    tails.accept(fragment('stdout', 0, 'abc'))
    tails.accept(fragment('stdout', 1, 'def'))

    // The beginning is gone: four bytes of the six survived, so the stream is
    // reported incomplete.
    expect(tails.output().stdout).toBe('cdef')
    expect(tails.output().stdout_lost).toBe(true)
    expect(tails.output().stderr_lost).toBe(false)
  })

  it('trims the front of a fragment without splitting a code point', () => {
    const tails = new ShellStreamTails(4)
    // Two three-byte code points; four retained bytes would cut into the first.
    tails.accept(fragment('stdout', 0, 'ああ'))

    expect(tails.output().stdout).toBe('あ')
    expect(tails.output().stdout_lost).toBe(true)
  })

  it('marks a gap but keeps the fragments that did arrive', () => {
    const tails = new ShellStreamTails(64)
    tails.accept(fragment('stdout', 0, 'first\n'))
    tails.accept(fragment('stdout', 3, 'fourth\n'))

    expect(tails.output().stdout).toBe('first\nfourth\n')
    expect(tails.output().stdout_lost).toBe(true)
  })

  it('drops a replayed fragment instead of splicing it twice', () => {
    const tails = new ShellStreamTails(64)
    tails.accept(fragment('stdout', 0, 'a'))
    tails.accept(fragment('stdout', 1, 'b'))
    tails.accept(fragment('stdout', 1, 'b'))

    expect(tails.output().stdout).toBe('ab')
    expect(tails.output().stdout_lost).toBe(true)
  })

  it('honours the node’s own loss flag', () => {
    const tails = new ShellStreamTails(64)
    tails.accept(fragment('stderr', 0, 'partial', true))

    expect(tails.output()).toEqual({
      stdout: '',
      stderr: 'partial',
      stdout_lost: false,
      stderr_lost: true,
    })
  })

  it('ignores a stream this slice does not read', () => {
    const tails = new ShellStreamTails(64)
    tails.accept(fragment('meta', 0, 'not output'))

    expect(tails.output()).toEqual({
      stdout: '',
      stderr: '',
      stdout_lost: false,
      stderr_lost: false,
    })
  })
})
