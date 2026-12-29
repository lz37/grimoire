import { CLOSE_UNAUTHORIZED, CLOSE_VERSION_MISMATCH, PROTOCOL_VERSION } from '#sigil/protocol.gen'
import { findTrustedKey, parsePublicKey } from '#sigil/sigil/auth'

import type { Hello } from '#sigil/protocol.gen'
import type { TrustedKey } from '#sigil/sigil/auth'
import type { NodeIdentity } from '#sigil/sigil/registry'

/** Verdict on one `hello` frame. */
export type HelloVerdict =
  | { readonly ok: true; readonly identity: NodeIdentity; readonly publicKey: Buffer }
  | { readonly ok: false; readonly code: number; readonly detail: string }

/**
 * Decide whether a `hello` may proceed to the challenge.
 *
 * Handshake admission policy, kept a pure decision: given one decoded `hello`
 * and the trust list, may this peer proceed to the challenge, and if not, with
 * which close code?
 *
 * Version is checked before trust. An incompatible peer cannot be spoken to
 * correctly even when its key is trusted, so the version mismatch is the
 * actionable answer; the key check follows.
 *
 * The admitted identity's `name` is the configured alias of the matching trust
 * entry, never the name the peer reported. `hello.name` is a self-report for
 * logs and meta only: it cannot rename the peer or take over another alias, and
 * a self-report that disagrees with configuration is not an auth failure.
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
  const entry = findTrustedKey(trusted, publicKey)
  if (entry === undefined) {
    return {
      ok: false,
      code: CLOSE_UNAUTHORIZED,
      detail: `node ${hello.node_id} (${hello.name}) presented untrusted public key ${hello.pubkey}`,
    }
  }
  return {
    ok: true,
    publicKey,
    // Routing name comes from configuration only; the self-reported `hello.name`
    // is deliberately not used, so no peer-supplied string can steer an address.
    identity: {
      node_id: hello.node_id,
      name: entry.name,
      os: hello.os,
      arch: hello.arch,
      capabilities: hello.capabilities,
      shells: hello.shells,
      ...(hello.default_workdir === undefined ? {} : { default_workdir: hello.default_workdir }),
      ...(hello.shell_limits === undefined ? {} : { shell_limits: hello.shell_limits }),
      // Notes are the node's own prose, stored verbatim and never interpreted
      // as routing or authorization input.
      description: hello.description,
      // The operator's machine grouping, reported as-is; it groups rows and
      // routes nothing.
      machine: hello.machine,
      // The node tier's address, when the platform has a writable agent state.
      // Absence is a fact worth keeping absent: it means "no node tier here",
      // never "somewhere else".
      ...(hello.agents_root === undefined ? {} : { agents_root: hello.agents_root }),
      // The node's own result-store retention, kept for the registry after the
      // authenticated handshake admits this identity.
      ...(hello.result_retention === undefined ? {} : { result_retention: hello.result_retention }),
    },
  }
}
