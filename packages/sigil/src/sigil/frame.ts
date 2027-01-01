import { isNodeName } from '#sigil/names'
import {
  MAX_DESCRIPTION_BYTES,
  NOTIFY_COMMAND_CANCELLED,
  NOTIFY_COMMAND_CHANNEL_CLOSED,
  NOTIFY_COMMAND_REQUEST,
} from '#sigil/protocol.gen'

import type {
  CommandCancelled,
  CommandChannelClosed,
  CommandRequest,
  Frame,
  Hello,
  ProtocolError,
  ResultRetention,
} from '#sigil/protocol.gen'

/** The subset of the protocol frame union a node may send. */
export type NodeFrame = Extract<Frame, { type: 'hello' | 'auth' | 'response' | 'event' | 'notify' }>

/** One streaming fragment of an in-flight request, as a node sends it. */
export type RequestEvent = Extract<NodeFrame, { type: 'event' }>

/** One unsolicited notice, as a node sends it. It answers no request. */
export type NodeNotice = Extract<NodeFrame, { type: 'notify' }>

/** Notices that dispatch, cancel, or revoke shell CLI calls. */
export type CommandNotice =
  | { readonly kind: typeof NOTIFY_COMMAND_REQUEST; readonly data: CommandRequest }
  | { readonly kind: typeof NOTIFY_COMMAND_CHANNEL_CLOSED; readonly data: CommandChannelClosed }
  | { readonly kind: typeof NOTIFY_COMMAND_CANCELLED; readonly data: CommandCancelled }

// Expose only protocol field names until the decoder has checked their values.
type WireKeys<T> = T extends unknown ? keyof T : never
type WireFields<T> = { readonly [K in WireKeys<T>]?: unknown }

/** Check an unsolicited command notice at the authenticated wire boundary. */
export function decodeCommandNotice(notice: NodeNotice): CommandNotice | undefined {
  const { kind, data } = notice
  if (
    kind !== NOTIFY_COMMAND_REQUEST &&
    kind !== NOTIFY_COMMAND_CHANNEL_CLOSED &&
    kind !== NOTIFY_COMMAND_CANCELLED
  ) {
    return undefined
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return undefined
  const { channel, id, command, args, stdin }: WireFields<CommandRequest> = data
  if (!isIdentifier(channel)) return undefined
  if (kind === NOTIFY_COMMAND_CHANNEL_CLOSED) return { kind, data: { channel } }
  if (!isIdentifier(id)) return undefined
  if (kind === NOTIFY_COMMAND_CANCELLED) return { kind, data: { channel, id } }
  if (
    !isIdentifier(command) ||
    !Array.isArray(args) ||
    !args.every((arg: unknown) => typeof arg === 'string') ||
    (stdin !== undefined && typeof stdin !== 'string')
  ) {
    return undefined
  }
  return {
    kind,
    data: { channel, id, command, args, ...(stdin === undefined ? {} : { stdin }) },
  }
}

/** Decoded frame, or the reason the bytes are not one. */
export type FrameDecode =
  | { readonly ok: true; readonly frame: NodeFrame }
  | { readonly ok: false; readonly detail: string }

function bad(detail: string): FrameDecode {
  return { ok: false, detail }
}

/** Node ids are opaque, but they are not free-form text: bound their size. */
function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
}

function decodeHello(record: WireFields<Hello>): FrameDecode {
  const { protocol_version, node_id, name, pubkey, os, arch, shells, capabilities } = record
  const agentsRoot = record.agents_root
  const workdir = record.default_workdir
  if (
    workdir !== undefined &&
    (typeof workdir !== 'string' || !workdir || workdir.includes('\0'))
  ) {
    return bad('hello.default_workdir must be a non-empty path')
  }
  let shellLimits: Hello['shell_limits']
  if (record.shell_limits !== undefined) {
    const limits = record.shell_limits
    if (
      !limits ||
      typeof limits !== 'object' ||
      !('node_scope_enabled' in limits) ||
      !('default_shell' in limits) ||
      !('max_output_bytes' in limits) ||
      !('output_ceiling_bytes' in limits)
    )
      return bad('incomplete hello.shell_limits')
    const { node_scope_enabled, default_shell, max_output_bytes, output_ceiling_bytes } = limits
    if (
      typeof node_scope_enabled !== 'boolean' ||
      (default_shell !== 'bash' &&
        default_shell !== 'sh' &&
        default_shell !== 'zsh' &&
        default_shell !== 'fish' &&
        default_shell !== 'pwsh' &&
        default_shell !== 'cmd') ||
      typeof max_output_bytes !== 'number' ||
      !Number.isSafeInteger(max_output_bytes) ||
      max_output_bytes < 0 ||
      typeof output_ceiling_bytes !== 'number' ||
      !Number.isSafeInteger(output_ceiling_bytes) ||
      output_ceiling_bytes < 0
    )
      return bad('invalid hello.shell_limits')
    shellLimits = { node_scope_enabled, default_shell, max_output_bytes, output_ceiling_bytes }
  }
  // An older node's frame has no description at all; that is the documented
  // backward-compatible default, not a malformed frame. Anything else must be
  // text: `null` is not "no description".
  const description = record.description === undefined ? '' : record.description
  // `machine` is a report, not a requirement: a node that declares no grouping
  // omits it, and the empty string is what its row then carries.
  const machine = record.machine === undefined ? '' : record.machine
  if (typeof protocol_version !== 'string') {
    return bad('hello.protocol_version must be a string')
  }
  if (!isIdentifier(node_id)) {
    return bad('hello.node_id must be a non-empty string of at most 256 characters')
  }
  if (typeof name !== 'string' || !isNodeName(name)) {
    return bad('hello.name must be a registry name')
  }
  if (typeof pubkey !== 'string') {
    return bad('hello.pubkey must be a string')
  }
  if (typeof os !== 'string' || typeof arch !== 'string') {
    return bad('hello.os and hello.arch must be strings')
  }
  if (typeof shells !== 'object' || shells === null || Array.isArray(shells)) {
    return bad('hello.shells must be an object map')
  }
  if (!Array.isArray(capabilities) || !capabilities.every((item) => typeof item === 'string')) {
    return bad('hello.capabilities must be an array of strings')
  }
  if (typeof description !== 'string') {
    return bad('hello.description must be a string')
  }
  if (description.includes('\0')) {
    return bad('hello.description may not contain a NUL byte')
  }
  if (typeof machine !== 'string') {
    return bad('hello.machine must be a string')
  }
  if (machine.includes('\0')) {
    return bad('hello.machine may not contain a NUL byte')
  }
  // An older node omits the field; a node with a writable agent state reports
  // an absolute path. Absence and "no node tier" are the same fact, so an
  // explicit null is not accepted as a third state.
  if (
    agentsRoot !== undefined &&
    (typeof agentsRoot !== 'string' || agentsRoot.length === 0 || agentsRoot.includes('\0'))
  ) {
    return bad('hello.agents_root must be a non-empty string without a NUL byte when present')
  }
  let resultRetention: ResultRetention | undefined
  if (record.result_retention !== undefined) {
    const raw = record.result_retention
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return bad('hello.result_retention must be an object when present')
    }
    const { idle_ttl_ms, max_lifetime_ms, store_id }: WireFields<ResultRetention> = raw
    if (
      store_id !== undefined &&
      (typeof store_id !== 'string' || !/^[0-9a-f]{32}$/u.test(store_id))
    ) {
      return bad('hello.result_retention.store_id must be a 32-character hexadecimal identity')
    }
    if (typeof idle_ttl_ms !== 'number' || !Number.isSafeInteger(idle_ttl_ms) || idle_ttl_ms < 0) {
      return bad('hello.result_retention.idle_ttl_ms must be a non-negative safe integer')
    }
    if (
      typeof max_lifetime_ms !== 'number' ||
      !Number.isSafeInteger(max_lifetime_ms) ||
      max_lifetime_ms < 0
    ) {
      return bad('hello.result_retention.max_lifetime_ms must be a non-negative safe integer')
    }
    resultRetention = {
      idle_ttl_ms,
      max_lifetime_ms,
      ...(store_id === undefined ? {} : { store_id }),
    }
  }
  if (Buffer.byteLength(description, 'utf8') > MAX_DESCRIPTION_BYTES) {
    return bad(`hello.description must be at most ${MAX_DESCRIPTION_BYTES} bytes of UTF-8`)
  }
  return {
    ok: true,
    frame: {
      type: 'hello',
      protocol_version,
      node_id,
      name,
      pubkey,
      os,
      arch,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The frame checks that shells is a map but forwards the node's entries unchanged.
      shells: shells as Hello['shells'],
      capabilities: capabilities,
      description,
      machine,
      ...(agentsRoot === undefined ? {} : { agents_root: agentsRoot }),
      ...(workdir === undefined ? {} : { default_workdir: workdir }),
      ...(shellLimits === undefined ? {} : { shell_limits: shellLimits }),
      ...(resultRetention === undefined ? {} : { result_retention: resultRetention }),
    },
  }
}

function decodeResponse(record: WireFields<Extract<NodeFrame, { type: 'response' }>>): FrameDecode {
  const { id, ok } = record
  if (!isIdentifier(id)) {
    return bad('response.id must be a non-empty string of at most 256 characters')
  }
  if (typeof ok !== 'boolean') {
    return bad('response.ok must be a boolean')
  }
  if (ok) {
    if (!('result' in record)) {
      return bad('response.result is required when ok is true')
    }
    // Exactly one outcome: a frame that also carries `error` states two, and the
    // Rust decoder rejects it, so accepting it here would hide a protocol bug.
    if ('error' in record) {
      return bad('response.error must be absent when ok is true')
    }
    return { ok: true, frame: { type: 'response', id, ok: true, result: record.result } }
  }
  if ('result' in record) {
    return bad('response.result must be absent when ok is false')
  }
  const error = record.error
  if (typeof error !== 'object' || error === null || Array.isArray(error)) {
    return bad('response.error must be an object')
  }
  const body: WireFields<ProtocolError> = error
  if (!isIdentifier(body.code)) {
    return bad('response.error.code must be a non-empty string')
  }
  if (typeof body.message !== 'string') {
    return bad('response.error.message must be a string')
  }
  const wire: ProtocolError = {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Unknown codes from newer nodes are reported verbatim rather than rejected at the frame gate.
    code: body.code as ProtocolError['code'],
    message: body.message,
    ...(body.data === undefined ? {} : { data: body.data }),
  }
  return { ok: true, frame: { type: 'response', id, ok: false, error: wire } }
}

function decodeEvent(record: WireFields<RequestEvent>): FrameDecode {
  const { id, stream, seq, data, lost } = record
  if (!isIdentifier(id)) {
    return bad('event.id must be a non-empty string of at most 256 characters')
  }
  if (typeof stream !== 'string') {
    return bad('event.stream must be a string')
  }
  // The Rust side types `seq` as u64, so a negative, fractional, or unsafe
  // number would be accepted here and rejected there; refuse it in both.
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
    return bad('event.seq must be a non-negative safe integer')
  }
  if (typeof data !== 'string') {
    return bad('event.data must be a string')
  }
  if (lost !== undefined && typeof lost !== 'boolean') {
    return bad('event.lost must be a boolean when present')
  }
  return {
    ok: true,
    frame: { type: 'event', id, stream, seq, data, ...(lost === undefined ? {} : { lost }) },
  }
}

/**
 * A notice is the one node frame that answers nothing: it names what happened and
 * carries its own payload, so the gate checks the two halves and leaves the
 * payload to the kind's consumer.
 */
function decodeNotify(record: WireFields<NodeNotice>): FrameDecode {
  const { kind } = record
  if (!isIdentifier(kind)) {
    return bad('notify.kind must be a non-empty string of at most 256 characters')
  }
  // The Rust type is `Value`, so any JSON is acceptable here; only the field's
  // presence is part of the frame's shape.
  if (!('data' in record)) {
    return bad('notify must carry a data payload')
  }
  return { ok: true, frame: { type: 'notify', kind, data: record.data } }
}

/**
 * Validate one parsed JSON value as a node frame.
 *
 * Only node-to-sigil frames are accepted. A `challenge`, `welcome`, `request`, or
 * `cancel` arriving from a node is a protocol violation, and the caller closes
 * 4006.
 * @param raw - `JSON.parse` output from the socket, of any shape.
 * @returns the frame, or the reason it is not one.
 */
export function decodeNodeFrame(raw: unknown): FrameDecode {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return bad('frame must be a JSON object')
  }
  const record: WireFields<NodeFrame> = raw
  switch (record.type) {
    case 'hello':
      return decodeHello(record)
    case 'auth': {
      const { signature } = record
      if (typeof signature !== 'string') return bad('auth.signature must be a string')
      return { ok: true, frame: { type: 'auth', signature } }
    }
    case 'response':
      return decodeResponse(record)
    case 'event':
      return decodeEvent(record)
    case 'notify':
      return decodeNotify(record)
    case undefined:
      return bad('frame.type is required')
    default:
      return bad(`frame type ${JSON.stringify(record.type)} is not sent by a node`)
  }
}

/**
 * Parse and validate one WebSocket text payload.
 * @param text - UTF-8 payload of one message.
 * @returns the frame, or the reason the payload is not one.
 */
export function decodeNodeMessage(text: string): FrameDecode {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return bad('frame is not JSON')
  }
  return decodeNodeFrame(raw)
}
