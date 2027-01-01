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

import type { LinkRequestOptions } from '#sigil/sigil/link'
import type { TransferLink } from '#sigil/sigil/transfer'

function requestParams(frame: unknown) {
  if (typeof frame !== 'object' || frame === null || !('params' in frame)) {
    throw new Error('expected a fixture transfer request')
  }
  const { params } = frame
  if (
    typeof params !== 'object' ||
    params === null ||
    !('transfer_id' in params) ||
    typeof params.transfer_id !== 'string'
  ) {
    throw new Error('expected a fixture transfer ID')
  }
  return { transferId: params.transfer_id, action: 'action' in params ? params.action : undefined }
}

const vectors: unknown = JSON.parse(
  readFileSync(
    new URL('../../../../crates/sigil-protocol/fixtures/transfer/frames.json', import.meta.url),
    'utf8',
  ),
)
if (
  typeof vectors !== 'object' ||
  vectors === null ||
  !('pull' in vectors) ||
  !('push' in vectors) ||
  !('chunk' in vectors) ||
  typeof vectors.chunk !== 'object' ||
  vectors.chunk === null ||
  !('ack' in vectors) ||
  !('ambiguous' in vectors) ||
  !('bad_chunk' in vectors)
) {
  throw new Error('expected transfer frame vectors')
}
const { pull, push, ack, ambiguous, bad_chunk: badChunk } = vectors
const chunk = vectors.chunk
const pullParams = requestParams(pull)
const pushParams = requestParams(push)
const options = { deadlineMs: 500, agent: 'reader' }

function link(frame: unknown, expected: string): TransferLink {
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
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Like the real link, the fixture returns the payload as sent; the transfer caller checks it.
      return decoded.frame.result as Result
    },
  }
}

function next(entry: object) {
  return transferSource(
    link({ ...chunk, result: { kind: 'entry', entry } }, METHOD_TRANSFER_SOURCE),
    pullParams.transferId,
    { op: 'next' },
    options,
  )
}

async function expectBadReply(reply: unknown) {
  await expect(
    transferSource(
      link(reply, METHOD_TRANSFER_SOURCE),
      pullParams.transferId,
      { op: 'chunk', offset: 0 },
      options,
    ),
  ).rejects.toMatchObject({ code: 'bad_frame', delivery: 'sent' })
}

describe('transfer wire vectors', () => {
  it('accepts the binary pull and matching receive position but rejects requests from a node', async () => {
    const { action } = pullParams
    if (
      typeof action !== 'object' ||
      action === null ||
      !('op' in action) ||
      action.op !== 'chunk' ||
      !('offset' in action) ||
      typeof action.offset !== 'number'
    ) {
      throw new Error('expected a source chunk action')
    }
    const read = await transferSource(
      link(chunk, METHOD_TRANSFER_SOURCE),
      pullParams.transferId,
      { op: action.op, offset: action.offset },
      options,
    )
    expect(read.kind).toBe('chunk')
    expect([...Buffer.from(read.chunk.base64, 'base64')]).toEqual([0, 1, 127, 128, 255])
    const written = await transferDestination(
      link(ack, METHOD_TRANSFER_DESTINATION),
      pushParams.transferId,
      { op: 'chunk', chunk: read.chunk },
      options,
    )
    expect(written.offset).toBe(read.chunk.offset + 5)
    for (const frame of [pull, push]) {
      expect(decodeNodeMessage(JSON.stringify(frame)).ok).toBe(false)
    }
  })

  it('requires a version in file metadata before the caller can pull a chunk', async () => {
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
    await expectBadReply(badChunk)
    await expectBadReply({
      ...chunk,
      result: {
        kind: 'chunk',
        chunk: { offset: 0, base64: Buffer.alloc(TRANSFER_CHUNK_BYTES + 1).toString('base64') },
      },
    })
    await expectBadReply(ack)
    const failure = decodeNodeMessage(JSON.stringify(ambiguous))
    expect(failure).toMatchObject({
      ok: true,
      frame: { ok: false, error: { data: { reason: REASON_TRANSFER_PUBLICATION_UNKNOWN } } },
    })
  })
})
