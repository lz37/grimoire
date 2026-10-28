/**
 * Handshake admission policy, separated from socket plumbing so it is a pure
 * decision: given one decoded `hello` and the trust list, may this peer proceed
 * to the challenge, and if not, with which close code?
 *
 * Version is checked before trust. An incompatible peer cannot be spoken to
 * correctly even when its key is trusted, so the version mismatch is the
 * actionable answer; the key check follows.
 */
import type { Hello } from './protocol.gen.js'
import { CLOSE_UNAUTHORIZED, CLOSE_VERSION_MISMATCH, PROTOCOL_VERSION } from './protocol.gen.js'
import { findTrustedKey, parsePublicKey, type TrustedKey } from './auth.js'
import type { NodeIdentity } from './registry.js'

/** Verdict on one `hello` frame. */
export type HelloVerdict =
  | { readonly ok: true; readonly identity: NodeIdentity; readonly publicKey: Buffer }
  | { readonly ok: false; readonly code: number; readonly detail: string }

/**
 * Decide whether a `hello` may proceed to the challenge.
 * @param hello - decoded `hello` frame.
 * @param trusted - parsed trust list.
 * @returns the identity to admit after auth, or the close code and log detail.
 */
export function evaluateHello(hello: Hello, trusted: readonly TrustedKey[]): HelloVerdict {
  if (hello.protocol_version !== PROTOCOL_VERSION) {
    return {
      ok: false,
      code: CLOSE_VERSION_MISMATCH,
      detail: `node ${hello.node_id} speaks protocol version ${JSON.stringify(hello.protocol_version)}; this sigil speaks ${PROTOCOL_VERSION}`,
    }
  }
  const publicKey = parsePublicKey(hello.pubkey)
  if (publicKey === undefined) {
    return {
      ok: false,
      code: CLOSE_UNAUTHORIZED,
      detail: `node ${hello.node_id} (${hello.name}) presented a malformed public key ${hello.pubkey}`,
    }
  }
  if (findTrustedKey(trusted, publicKey) === undefined) {
    return {
      ok: false,
      code: CLOSE_UNAUTHORIZED,
      detail: `node ${hello.node_id} (${hello.name}) presented untrusted public key ${hello.pubkey}`,
    }
  }
  return {
    ok: true,
    publicKey,
    identity: {
      node_id: hello.node_id,
      name: hello.name,
      os: hello.os,
      arch: hello.arch,
      capabilities: hello.capabilities,
      shells: hello.shells,
    },
  }
}
