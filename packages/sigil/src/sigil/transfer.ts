import { SigilError } from '#sigil/errors'
import {
  METHOD_TRANSFER_ABORT,
  METHOD_TRANSFER_DESTINATION,
  METHOD_TRANSFER_SOURCE,
  TRANSFER_CHUNK_BYTES,
  TRANSFER_MAX_DEPTH,
  TRANSFER_MAX_ENTRIES,
  TRANSFER_MAX_POSITION,
  TRANSFER_PATH_BYTES,
} from '#sigil/protocol.gen'

import type {
  TransferAbortParams,
  TransferDestinationAction,
  TransferDestinationResult,
  TransferEntry,
  TransferGitignore,
  TransferSkip,
  TransferSourceAction,
  TransferSourceResult,
} from '#sigil/protocol.gen'
import type { LinkRequestOptions, SigilLink } from '#sigil/sigil/link'

/** An admission, not an alias or a router that can choose a replacement link. */
export type TransferLink = Pick<SigilLink, 'generation' | 'lifetime' | 'request' | 'supports'>

const sourceReplies = {
  open: ['opened'],
  next: ['entry', 'skipped', 'done'],
  chunk: ['chunk'],
  seal: ['sealed'],
} as const satisfies Record<TransferSourceAction['op'], readonly TransferSourceResult['kind'][]>

const destinationReplies = {
  open: ['opened'],
  entry: ['directory', 'ready'],
  chunk: ['written'],
  seal: ['sealed'],
  publish: ['published'],
} as const satisfies Record<
  TransferDestinationAction['op'],
  readonly TransferDestinationResult['kind'][]
>

type SourceReply<A extends TransferSourceAction> = Extract<
  TransferSourceResult,
  { kind: (typeof sourceReplies)[A['op']][number] }
>

type DestinationReply<A extends TransferDestinationAction> = Extract<
  TransferDestinationResult,
  { kind: (typeof destinationReplies)[A['op']][number] }
>

function isSourceReply<A extends TransferSourceAction>(
  result: unknown,
  action: A,
): result is SourceReply<A> {
  const expected: readonly TransferSourceResult['kind'][] = sourceReplies[action.op]
  return isSourceResult(result) && expected.includes(result.kind)
}

function isDestinationReply<A extends TransferDestinationAction>(
  result: unknown,
  action: A,
): result is DestinationReply<A> {
  const expected: readonly TransferDestinationResult['kind'][] = destinationReplies[action.op]
  return (
    isDestinationResult(result) &&
    expected.includes(result.kind) &&
    (action.op !== 'entry' ||
      result.kind === (action.entry.kind === 'file' ? 'ready' : 'directory'))
  )
}

export async function transferSource<A extends TransferSourceAction>(
  link: TransferLink,
  transferId: string,
  action: A,
  options: LinkRequestOptions,
): Promise<SourceReply<A>> {
  const result = await link.request(
    METHOD_TRANSFER_SOURCE,
    { transfer_id: transferId, action },
    options,
  )
  if (!isSourceReply(result, action)) {
    throw malformed(METHOD_TRANSFER_SOURCE)
  }
  return result
}

export async function transferDestination<A extends TransferDestinationAction>(
  link: TransferLink,
  transferId: string,
  action: A,
  options: LinkRequestOptions,
): Promise<DestinationReply<A>> {
  const result = await link.request(
    METHOD_TRANSFER_DESTINATION,
    { transfer_id: transferId, action },
    options,
  )
  if (!isDestinationReply(result, action)) {
    throw malformed(METHOD_TRANSFER_DESTINATION)
  }
  return result
}

export async function abortTransfer(
  link: TransferLink,
  params: TransferAbortParams,
  options: LinkRequestOptions,
): Promise<void> {
  const result = await link.request(METHOD_TRANSFER_ABORT, params, options)
  if (
    typeof result !== 'object' ||
    result === null ||
    Array.isArray(result) ||
    Object.keys(result).length !== 0
  ) {
    throw malformed(METHOD_TRANSFER_ABORT)
  }
}

/** Byte count of an already checked chunk; the controller need not decode it. */
export function transferChunkLength(base64: string): number {
  return (base64.length / 4) * 3 - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0)
}

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function isBase64(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > Math.ceil(TRANSFER_CHUNK_BYTES / 3) * 4 ||
    value.length % 4 !== 0 ||
    transferChunkLength(value) > TRANSFER_CHUNK_BYTES ||
    !/^[A-Za-z0-9+/]+={0,2}$/u.test(value)
  ) {
    return false
  }
  if (value.endsWith('==')) return (alphabet.indexOf(value.at(-3)!) & 15) === 0
  if (value.endsWith('=')) return (alphabet.indexOf(value.at(-2)!) & 3) === 0
  return true
}

function position(value: unknown, limit: number = TRANSFER_MAX_POSITION): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= limit
}

function isPath(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > TRANSFER_MAX_DEPTH) return false
  let total = 0
  for (const name of value as unknown[]) {
    if (
      typeof name !== 'string' ||
      name === '' ||
      name === '.' ||
      name === '..' ||
      name.includes('/') ||
      name.includes('\0')
    ) {
      return false
    }
    total += Buffer.byteLength(name) + 1
    if (total > TRANSFER_PATH_BYTES) return false
  }
  return true
}

function isEntry(value: unknown): value is TransferEntry {
  if (typeof value !== 'object' || value === null || !('kind' in value) || !('path' in value)) {
    return false
  }
  return (
    isPath(value.path) &&
    (value.kind === 'directory' ||
      (value.kind === 'file' &&
        'bytes' in value &&
        position(value.bytes) &&
        'version' in value &&
        typeof value.version === 'string' &&
        value.version.length > 0 &&
        value.version.length <= 256))
  )
}

const gitignoreModes: readonly TransferGitignore[] = ['disabled', 'rules_only', 'tracked']
const skipReasons: readonly TransferSkip[] = [
  'git_metadata',
  'transfer_temporary',
  'gitignore',
  'excluded',
  'not_included',
  'link_or_special',
  'non_utf8_name',
]

function isSourceResult(value: unknown): value is TransferSourceResult {
  if (typeof value !== 'object' || value === null || !('kind' in value)) return false
  const row = value as Record<string, unknown>
  switch (row.kind) {
    case 'opened':
      return (
        (row.root_kind === 'file' || row.root_kind === 'directory') &&
        (gitignoreModes as readonly unknown[]).includes(row.gitignore) &&
        position(row.entries, TRANSFER_MAX_ENTRIES)
      )
    case 'entry':
      return isEntry(row.entry)
    case 'skipped':
      return isPath(row.path) && (skipReasons as readonly unknown[]).includes(row.reason)
    case 'chunk': {
      const chunk = row.chunk
      return (
        typeof chunk === 'object' &&
        chunk !== null &&
        'offset' in chunk &&
        position(chunk.offset) &&
        'base64' in chunk &&
        isBase64(chunk.base64)
      )
    }
    case 'done':
    case 'sealed':
      return true
    default:
      return false
  }
}

function isDestinationResult(value: unknown): value is TransferDestinationResult {
  if (typeof value !== 'object' || value === null || !('kind' in value)) return false
  switch (value.kind) {
    case 'written':
      return 'offset' in value && position(value.offset)
    case 'directory':
      return 'created' in value && typeof value.created === 'boolean'
    case 'opened':
    case 'ready':
    case 'sealed':
    case 'published':
      return true
    default:
      return false
  }
}

function malformed(method: string): SigilError {
  // The node answered, but did not confirm a valid outcome. In particular, a
  // malformed publication acknowledgement is never proof of no write.
  return new SigilError('bad_frame', `invalid ${method} response`, { delivery: 'sent' })
}
