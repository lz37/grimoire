import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  CLOSE_UNAUTHORIZED,
  HEARTBEAT_PING_INTERVAL_MS,
  HEARTBEAT_PONG_TIMEOUT_MS,
  METHOD_NODE_PING,
  METHOD_SHELL_RUN,
  METHOD_WORKSPACE_IDENTITY,
  NOTIFY_MCP_IDLE_STOPPED,
  PROTOCOL_VERSION,
  REASON_METHOD_UNKNOWN,
} from '#sigil/protocol.gen'
import {
  authPayload,
  decodeSignature,
  encodeBase64,
  parsePublicKey,
  parseTrustedKeys,
} from '#sigil/sigil/auth'
import { decodeNodeMessage } from '#sigil/sigil/frame'
import { evaluateHello } from '#sigil/sigil/handshake'

import type { ShellRunParams, ShellRunResult } from '#sigil/protocol.gen'
import type { NodeFrame } from '#sigil/sigil/frame'

const FIXTURE_ROOT = fileURLToPath(
  new URL('../../../../crates/sigil-protocol/fixtures/', import.meta.url),
)

const NODE_ID = '8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f'
const REQUEST_ID = '01JBQ6Z3K8V7Q2N4M5X6P7R8S9'
const PUBKEY = 'ed25519:d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'
/** Standard padded base64 of the 32 bytes 0x00..=0x1f, the shared nonce. */
const NONCE = Buffer.from(Array.from({ length: 32 }, (_, index) => index)).toString('base64')
/** Standard padded base64 of the 64 bytes 0x00..=0x3f, the shared signature. */
const SIGNATURE = Buffer.from(Array.from({ length: 64 }, (_, index) => index)).toString('base64')
/** Length of the bytes a node signs: nonce, then node id and version as UTF-8. */
const PAYLOAD_BYTES = 32 + NODE_ID.length + PROTOCOL_VERSION.length

/** Which side of the link a fixture is decoded on. */
type Direction = 'weaved_to_sigil' | 'sigil_to_weaved'

/** The direction a frame tag belongs to; `undefined` for a type no side sends. */
function directionOfType(type: unknown): Direction | undefined {
  switch (type) {
    case 'hello':
    case 'auth':
    case 'response':
    case 'event':
    case 'notify':
      return 'weaved_to_sigil'
    case 'challenge':
    case 'welcome':
    case 'request':
    case 'cancel':
      return 'sigil_to_weaved'
    default:
      return undefined
  }
}

/** Sorted fixture file names in one group, so the table can be held to disk. */
function fixtureNames(group: 'valid' | 'invalid'): string[] {
  return readdirSync(join(FIXTURE_ROOT, group)).toSorted()
}

/** One `valid/` fixture a node may send, plus its expected decoded shape. */
interface NodeCase {
  readonly file: string
  readonly direction: 'weaved_to_sigil'
  readonly verify: (frame: NodeFrame) => void
}

/** One `valid/` fixture sigil sends: refused by the node gate, and its payload
 * must agree with the generated constants. */
interface SigilCase {
  readonly file: string
  readonly direction: 'sigil_to_weaved'
  readonly type: string
  readonly verify: (value: unknown) => void
}

/**
 * How an `invalid/` fixture is rejected. A `detail` is the frame gate refusing
 * the payload for that exact reason; `afterGate` marks the two fixtures whose
 * only defect is the encoding of a string, which the shape gate does not read.
 */
type Outcome = { readonly detail: string } | { readonly afterGate: 'signature' | 'pubkey' }

/** One `invalid/` fixture and the exact rejection it must produce. */
interface InvalidCase {
  readonly file: string
  readonly direction: Direction
  readonly outcome: Outcome
}

const NODE_CASES: readonly NodeCase[] = [
  {
    file: 'hello.json',
    direction: 'weaved_to_sigil',
    verify: (frame) => {
      expect(frame).toEqual({
        type: 'hello',
        protocol_version: PROTOCOL_VERSION,
        node_id: NODE_ID,
        name: 'win-box',
        pubkey: PUBKEY,
        os: 'windows',
        arch: 'x86_64',
        // The shared fixture carries no description, so the gate's default is
        // what a node with no prose yields; the Rust decoder agrees via `serde`.
        description: '',
        machine: 'desk-1',
        agents_root: 'C:\\Users\\dev\\.agents',
        result_retention: { idle_ttl_ms: 3600000, max_lifetime_ms: 86400000 },
        shells: {
          pwsh: { available: true, path: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' },
          bash: { available: false },
        },
        capabilities: [],
      })
    },
  },
  {
    file: 'auth.json',
    direction: 'weaved_to_sigil',
    verify: (frame) => {
      expect(frame).toEqual({ type: 'auth', signature: SIGNATURE })
      if (frame.type !== 'auth') throw new Error('expected an auth frame')
      const signature = decodeSignature(frame.signature)
      expect(signature?.length).toBe(64)
      expect(signature?.[0]).toBe(0)
      expect(signature?.[63]).toBe(63)
      expect(signature === undefined ? undefined : encodeBase64(signature)).toBe(SIGNATURE)
    },
  },
  {
    file: 'response_ok.json',
    direction: 'weaved_to_sigil',
    verify: (frame) => {
      expect(frame).toEqual({ type: 'response', id: REQUEST_ID, ok: true, result: {} })
    },
  },
  {
    file: 'response_shell_session.json',
    direction: 'weaved_to_sigil',
    verify: (frame) => {
      const result: ShellRunResult = {
        resolved_as: 'bash',
        tail: { stdout: '/work/proj/src\n', stderr: '' },
        facts: {
          bytes_seen: 15,
          bytes_kept: 15,
          total_lines: 1,
          head_dropped: false,
          partial_first_line: false,
          source_complete: true,
          exit_code: 0,
        },
        session: { workdir: '/work/proj/src', reset: 'workspace environment changed' },
      }
      expect(frame).toEqual({ type: 'response', id: REQUEST_ID, ok: true, result })
    },
  },
  {
    file: 'response_workspace_identity.json',
    direction: 'weaved_to_sigil',
    verify: (frame) => {
      expect(frame).toEqual({
        type: 'response',
        id: REQUEST_ID,
        ok: true,
        result: { directory: 'v1-2049-42', remote: 'github.com/Acme/Grimoire' },
      })
    },
  },
  {
    file: 'response_err.json',
    direction: 'weaved_to_sigil',
    verify: (frame) => {
      expect(frame).toEqual({
        type: 'response',
        id: REQUEST_ID,
        ok: false,
        error: {
          code: 'upstream_error',
          message: 'unknown method: fs.read',
          data: { reason: REASON_METHOD_UNKNOWN },
        },
      })
    },
  },
  {
    file: 'event.json',
    direction: 'weaved_to_sigil',
    verify: (frame) => {
      expect(frame).toEqual({
        type: 'event',
        id: REQUEST_ID,
        stream: 'stdout',
        seq: 12,
        data: 'pnpm build\n',
      })
    },
  },
  {
    file: 'event_lost.json',
    direction: 'weaved_to_sigil',
    verify: (frame) => {
      expect(frame).toEqual({
        type: 'event',
        id: REQUEST_ID,
        stream: 'stderr',
        seq: 13,
        data: '\ufffd',
        lost: true,
      })
    },
  },
  {
    file: 'notify.json',
    direction: 'weaved_to_sigil',
    verify: (frame) => {
      expect(frame).toEqual({
        type: 'notify',
        kind: NOTIFY_MCP_IDLE_STOPPED,
        data: { workspace: 'proj', server: 'docs', idle_ms: 900000 },
      })
      if (frame.type !== 'notify') throw new Error('expected a notify frame')
      // A notice answers no request, so there is no id to correlate with one.
      expect(frame).not.toHaveProperty('id')
    },
  },
]

const SIGIL_CASES: readonly SigilCase[] = [
  {
    file: 'challenge.json',
    direction: 'sigil_to_weaved',
    type: 'challenge',
    verify: (value) => {
      expect(value).toEqual({ type: 'challenge', nonce: NONCE })
    },
  },
  {
    file: 'welcome.json',
    direction: 'sigil_to_weaved',
    type: 'welcome',
    verify: (value) => {
      expect(value).toEqual({
        type: 'welcome',
        node_id: NODE_ID,
        protocol_version: PROTOCOL_VERSION,
        heartbeat: {
          ping_interval_ms: HEARTBEAT_PING_INTERVAL_MS,
          pong_timeout_ms: HEARTBEAT_PONG_TIMEOUT_MS,
        },
      })
    },
  },
  {
    file: 'request.json',
    direction: 'sigil_to_weaved',
    type: 'request',
    verify: (value) => {
      expect(value).toEqual({
        type: 'request',
        id: REQUEST_ID,
        method: METHOD_NODE_PING,
        params: {},
        agent: 'agent-7f3',
        session: 'sess-2a1',
        deadline_ms: 5000,
      })
    },
  },
  {
    file: 'request_minimal.json',
    direction: 'sigil_to_weaved',
    type: 'request',
    verify: (value) => {
      expect(value).toEqual({
        type: 'request',
        id: REQUEST_ID,
        method: METHOD_NODE_PING,
        params: {},
        deadline_ms: 5000,
      })
    },
  },
  {
    file: 'request_shell_session.json',
    direction: 'sigil_to_weaved',
    type: 'request',
    verify: (value) => {
      const params: ShellRunParams = {
        command: 'pwd',
        workdir: 'src',
        timeout_ms: 250,
        workspace: 'proj',
        session: 'incarnation-1',
      }
      expect(value).toEqual({
        type: 'request',
        id: REQUEST_ID,
        method: METHOD_SHELL_RUN,
        params,
        agent: 'agent-7f3',
        deadline_ms: 5250,
        binding: { node_id: NODE_ID, workspace: 'proj', registration: 'registration-1' },
      })
    },
  },
  {
    file: 'request_workspace_identity.json',
    direction: 'sigil_to_weaved',
    type: 'request',
    verify: (value) => {
      expect(value).toEqual({
        type: 'request',
        id: REQUEST_ID,
        method: METHOD_WORKSPACE_IDENTITY,
        params: { name: 'proj' },
        deadline_ms: 5000,
      })
    },
  },
  {
    file: 'cancel.json',
    direction: 'sigil_to_weaved',
    type: 'cancel',
    verify: (value) => {
      expect(value).toEqual({ type: 'cancel', id: REQUEST_ID, reason: 'cancelled' })
    },
  },
]

const INVALID_CASES: readonly InvalidCase[] = [
  {
    file: 'hello_bad_pubkey.json',
    direction: 'weaved_to_sigil',
    outcome: { afterGate: 'pubkey' },
  },
  {
    file: 'hello_missing_node_id.json',
    direction: 'weaved_to_sigil',
    outcome: { detail: 'hello.node_id must be a non-empty string of at most 256 characters' },
  },
  {
    file: 'challenge_bad_nonce.json',
    direction: 'sigil_to_weaved',
    outcome: { detail: 'frame type "challenge" is not sent by a node' },
  },
  {
    file: 'auth_bad_signature.json',
    direction: 'weaved_to_sigil',
    outcome: { afterGate: 'signature' },
  },
  {
    file: 'unknown_frame_type.json',
    direction: 'sigil_to_weaved',
    outcome: { detail: 'frame type "telemetry" is not sent by a node' },
  },
  {
    file: 'request_missing_deadline.json',
    direction: 'sigil_to_weaved',
    outcome: { detail: 'frame type "request" is not sent by a node' },
  },
  {
    file: 'response_ok_with_error.json',
    direction: 'weaved_to_sigil',
    outcome: { detail: 'response.error must be absent when ok is true' },
  },
  {
    file: 'response_without_payload.json',
    direction: 'weaved_to_sigil',
    outcome: { detail: 'response.error must be an object' },
  },
  {
    file: 'welcome_missing_heartbeat_field.json',
    direction: 'sigil_to_weaved',
    outcome: { detail: 'frame type "welcome" is not sent by a node' },
  },
  {
    file: 'bad_json.json',
    direction: 'weaved_to_sigil',
    outcome: { detail: 'frame is not JSON' },
  },
  {
    file: 'trailing_garbage.json',
    direction: 'weaved_to_sigil',
    outcome: { detail: 'frame is not JSON' },
  },
  {
    file: 'event_missing_seq.json',
    direction: 'weaved_to_sigil',
    outcome: { detail: 'event.seq must be a non-negative safe integer' },
  },
  {
    file: 'event_negative_seq.json',
    direction: 'weaved_to_sigil',
    outcome: { detail: 'event.seq must be a non-negative safe integer' },
  },
  {
    file: 'event_bad_lost.json',
    direction: 'weaved_to_sigil',
    outcome: { detail: 'event.lost must be a boolean when present' },
  },
  {
    file: 'cancel_missing_reason.json',
    direction: 'sigil_to_weaved',
    outcome: { detail: 'frame type "cancel" is not sent by a node' },
  },
  {
    file: 'cancel_bad_id.json',
    direction: 'sigil_to_weaved',
    outcome: { detail: 'frame type "cancel" is not sent by a node' },
  },
  {
    file: 'notify_missing_kind.json',
    direction: 'weaved_to_sigil',
    outcome: {
      detail: 'notify.kind must be a non-empty string of at most 256 characters',
    },
  },
  {
    file: 'notify_missing_data.json',
    direction: 'weaved_to_sigil',
    outcome: { detail: 'notify must carry a data payload' },
  },
]

/** The one `valid/` fixture that is not a frame: the bytes a node signs. */
const PAYLOAD_FIXTURE = 'auth_payload.json'

const VALID_CASES: readonly { readonly file: string; readonly direction: Direction }[] = [
  ...NODE_CASES,
  ...SIGIL_CASES,
]

/** Read one fixture exactly as committed, without newline translation. */
function fixtureText(group: 'valid' | 'invalid', file: string): string {
  return readFileSync(join(FIXTURE_ROOT, group, file), 'utf8')
}

/** Decode one payload as a node frame, failing with the decoder's own detail. */
function nodeFrame(text: string): NodeFrame {
  const decoded = decodeNodeMessage(text)
  expect(decoded.ok, text).toBe(true)
  if (!decoded.ok) throw new Error(decoded.detail)
  return decoded.frame
}

/** Require the direction gate to refuse a payload for exactly `detail`. */
function refused(text: string, detail: string): void {
  expect(decodeNodeMessage(text)).toEqual({ ok: false, detail })
}

/**
 * The Rust crate's shared JSON fixtures, decoded through the TypeScript gate.
 *
 * `crates/sigil-protocol/fixtures` is the single copy of the wire contract, and
 * `crates/sigil-protocol/tests/fixtures.rs` decodes it. This suite decodes the
 * same files with the runtime decoder the socket actually uses, so the two
 * implementations cannot disagree about what a frame is:
 *
 * - a `valid/` frame a node may send must decode here, field for field;
 * - a `valid/` frame sigil sends must be refused by the direction gate, because
 *   a `challenge`, `welcome`, `request`, or `cancel` arriving from a node is a
 *   violation;
 * - an `invalid/` frame must be rejected, with the exact rejection pinned.
 *
 * Two `invalid/` fixtures are malformed in the *encoding* of a string field
 * rather than in the frame shape. Rust rejects those inside `Deserialize`;
 * TypeScript keeps the shape gate and the encoding rules in separate modules, so
 * those cases pin the second half of the chain (`decodeSignature`,
 * `parsePublicKey`/`evaluateHello`) instead of pretending the gate notices.
 *
 * The table is compared against the fixture directory, so a fixture added on the
 * Rust side without a case here fails instead of going unread.
 */
describe('shared fixture table', () => {
  it('covers every fixture on disk', () => {
    expect([...VALID_CASES.map((testCase) => testCase.file), PAYLOAD_FIXTURE].toSorted()).toEqual(
      fixtureNames('valid'),
    )
    expect(INVALID_CASES.map((testCase) => testCase.file).toSorted()).toEqual(
      fixtureNames('invalid'),
    )
  })

  it('declares the direction the frame tag already implies', () => {
    const validNames = fixtureNames('valid')
    for (const testCase of [...VALID_CASES, ...INVALID_CASES]) {
      const name = testCase.file
      const text = fixtureText(validNames.includes(name) ? 'valid' : 'invalid', name)
      let value: unknown
      try {
        value = JSON.parse(text)
      } catch {
        // Not JSON at all: the payload is refused before any direction applies.
        continue
      }
      const tag =
        typeof value === 'object' && value !== null && 'type' in value ? value.type : undefined
      const implied = directionOfType(tag)
      if (implied === undefined) {
        // A tag no side sends can only be an invalid fixture; its rejection is
        // pinned by the invalid table below.
        expect('outcome' in testCase, name).toBe(true)
        continue
      }
      expect(implied, name).toBe(testCase.direction)
    }
  })
})

describe('valid fixtures a node sends', () => {
  for (const testCase of NODE_CASES) {
    it(`${testCase.file} decodes exactly`, () => {
      testCase.verify(nodeFrame(fixtureText('valid', testCase.file)))
    })
  }
})

describe('valid fixtures sigil sends', () => {
  for (const testCase of SIGIL_CASES) {
    it(`${testCase.file} is refused by the node gate`, () => {
      const text = fixtureText('valid', testCase.file)
      refused(text, `frame type "${testCase.type}" is not sent by a node`)
      testCase.verify(JSON.parse(text))
    })
  }
})

describe('invalid fixtures', () => {
  for (const testCase of INVALID_CASES) {
    it(`${testCase.file} is rejected`, () => {
      const text = fixtureText('invalid', testCase.file)
      const { outcome } = testCase
      if ('detail' in outcome) {
        refused(text, outcome.detail)
        return
      }
      const frame = nodeFrame(text)
      if (outcome.afterGate === 'signature') {
        // 32 signed bytes where the contract fixes 64: a well-shaped frame whose
        // only defect is the field's encoding.
        expect(frame).toEqual({ type: 'auth', signature: NONCE })
        expect(decodeSignature(NONCE)).toBeUndefined()
        return
      }
      if (frame.type !== 'hello') throw new Error('expected a hello frame')
      // Uppercase hex where the contract fixes lowercase: the same bytes, so the
      // canonical form parses and only the wire spelling is wrong.
      expect(parsePublicKey(frame.pubkey)).toBeUndefined()
      expect(parsePublicKey(frame.pubkey.toLowerCase())?.toString('hex')).toBe(
        PUBKEY.slice('ed25519:'.length),
      )
      // A hello is only ever consumed through `evaluateHello`, so the chain ends
      // at the verdict the socket would turn into a close.
      const verdict = evaluateHello(frame, parseTrustedKeys([]))
      expect(verdict.ok).toBe(false)
      if (verdict.ok) throw new Error('expected a rejection')
      expect(verdict.code).toBe(CLOSE_UNAUTHORIZED)
      expect(verdict.detail).toContain('malformed public key')
    })
  }
})

describe('the shared authentication payload', () => {
  it('is the payload this side builds, byte for byte', () => {
    const fixture: unknown = JSON.parse(fixtureText('valid', PAYLOAD_FIXTURE))
    const nonce = Buffer.from(NONCE, 'base64')
    const payload = authPayload(nonce, NODE_ID, PROTOCOL_VERSION)

    expect(fixture).toEqual({
      nonce: NONCE,
      node_id: NODE_ID,
      protocol_version: PROTOCOL_VERSION,
      payload_hex: payload.toString('hex'),
    })
    expect(payload.length).toBe(PAYLOAD_BYTES)
    expect(payload.subarray(0, nonce.length)).toEqual(nonce)
    expect(payload.subarray(nonce.length).toString('utf8')).toBe(`${NODE_ID}${PROTOCOL_VERSION}`)
  })
})
