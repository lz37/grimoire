import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import {
  METHOD_TRANSFER_DESTINATION,
  METHOD_TRANSFER_SOURCE,
  REASON_TRANSFER_PUBLICATION_UNKNOWN,
  TRANSFER_CHUNK_BYTES,
} from '#sigil/protocol.gen'
import { decodeNodeMessage } from '#sigil/sigil/frame'
import { transferDestination, transferSource } from '#sigil/sigil/transfer'

import type { TransferDestinationParams, TransferSourceParams } from '#sigil/protocol.gen'
import type { LinkRequestOptions } from '#sigil/sigil/link'
import type { TransferLink } from '#sigil/sigil/transfer'

const vectors = JSON.parse(
  readFileSync(
    new URL('../../../../crates/sigil-protocol/fixtures/transfer/frames.json', import.meta.url),
    'utf8',
  ),
) as {
  readonly pull: { readonly method: string; readonly params: TransferSourceParams }
  readonly push: { readonly method: string; readonly params: TransferDestinationParams }
  readonly chunk: object
  readonly ack: object
  readonly ambiguous: object
  readonly bad_chunk: object
}
const options = { deadlineMs: 500, agent: 'reader' }

function link(frame: object, expected: string): TransferLink {
  return {
    generation: 1,
    lifetime: new AbortController().signal,
    supports: () => true,
    async request<Result>(method: string, _params: unknown, _options: LinkRequestOptions) {
      expect(method).toBe(expected)
      const decoded = decodeNodeMessage(JSON.stringify(frame))
      if (!decoded.ok || decoded.frame.type !== 'response' || !decoded.frame.ok) {
        throw new Error('test expected a successful response frame')
      }
      return decoded.frame.result as Result
    },
  }
}

describe('transfer wire vectors', () => {
  it('accepts the binary pull and matching receive position but rejects requests from a node', async () => {
    const { pull, chunk, push, ack } = vectors
    const read = await transferSource(
      link(chunk, METHOD_TRANSFER_SOURCE),
      pull.params.transfer_id,
      pull.params.action,
      options,
    )
    expect(read.kind).toBe('chunk')
    if (read.kind !== 'chunk') throw new Error('expected a chunk')
    expect([...Buffer.from(read.chunk.base64, 'base64')]).toEqual([0, 1, 127, 128, 255])
    const written = await transferDestination(
      link(ack, METHOD_TRANSFER_DESTINATION),
      push.params.transfer_id,
      { op: 'chunk', chunk: read.chunk },
      options,
    )
    expect(written.offset).toBe(read.chunk.offset + 5)
    for (const frame of [pull, push]) {
      expect(decodeNodeMessage(JSON.stringify(frame)).ok).toBe(false)
    }
  })

  it('requires a version in file metadata before the caller can pull a chunk', async () => {
    const next = (entry: object) =>
      transferSource(
        link({ ...vectors.chunk, result: { kind: 'entry', entry } }, METHOD_TRANSFER_SOURCE),
        vectors.pull.params.transfer_id,
        { op: 'next' },
        options,
      )
    await expect(next({ kind: 'file', path: [], bytes: 0 })).rejects.toMatchObject({
      code: 'bad_frame',
    })
    await expect(
      next({ kind: 'file', path: [], bytes: 0, version: 'opaque-source-version' }),
    ).resolves.toMatchObject({
      kind: 'entry',
      entry: { version: 'opaque-source-version' },
    })
    await expect(next({ kind: 'directory', path: [] })).resolves.toMatchObject({
      kind: 'entry',
      entry: { kind: 'directory' },
    })
  })

  it('refuses noncanonical, oversized and wrong-phase replies after send', async () => {
    const bad = [
      vectors.bad_chunk,
      {
        ...vectors.chunk,
        result: {
          kind: 'chunk',
          chunk: { offset: 0, base64: Buffer.alloc(TRANSFER_CHUNK_BYTES + 1).toString('base64') },
        },
      },
      vectors.ack,
    ]
    for (const reply of bad) {
      await expect(
        transferSource(
          link(reply, METHOD_TRANSFER_SOURCE),
          vectors.pull.params.transfer_id,
          { op: 'chunk', offset: 0 },
          options,
        ),
      ).rejects.toMatchObject({ code: 'bad_frame', delivery: 'sent' })
    }
    const failure = decodeNodeMessage(JSON.stringify(vectors.ambiguous))
    expect(failure).toMatchObject({
      ok: true,
      frame: { ok: false, error: { data: { reason: REASON_TRANSFER_PUBLICATION_UNKNOWN } } },
    })
  })
})
