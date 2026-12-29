//! Protocol constants: version, endpoint path, heartbeat budget and close codes.

/// Wire protocol version carried by `hello`/`welcome` and signed during auth.
///
/// This constant is the only place the version is written down: `hello`,
/// `welcome`, the signed auth payload and the handshake check all read it.
///
/// Version `4` replaced `3` because the wire carries new handshake, request,
/// workspace and result fields: authenticated request bindings, durable
/// workspace registration identity, node result-retention advertisement, and
/// opt-in bounded program data on read, search, LSP and MCP answers. A
/// version-`3` peer does not parse or enforce those fields, so it is refused at
/// the handshake instead of being served a frame shape it cannot honour.
/// Version `4` peers opt into persistent shells through `shell_session`:
/// without the advertisement, `shell.run` retains its original one-shot shape.
/// The additive `shell_result_recovery` capability opts into foreground result
/// submissions; older peers continue to send and receive the original shapes.
/// File transfer is an opt-in `transfer` capability: both nodes must advertise
/// it before the controller sends any of its RPC methods. Existing frames,
/// handshake fields and limits are unchanged.
/// Version `5` requires the workspace environment source and the link-owned
/// shell handoff protocol. A v4 peer cannot honour those ownership transitions.
/// `scoped_reload` and optional discovery fields extend v5 without changing
/// the behavior of legacy messages.
pub const PROTOCOL_VERSION: &str = "5";

/// Exact WebSocket path served by the dsh plugin.
pub const SIGIL_WS_PATH: &str = "/sigil";

/// Largest JSON text message accepted on the sigil link. Two 1 MiB shell tails
/// plus their response envelope must fit without truncating contracted output.
pub const MAX_FRAME_BYTES: usize = 2 * 1024 * 1024 + 64 * 1024;

/// Heartbeat values advertised in `welcome` (milliseconds).
pub const HEARTBEAT_PING_INTERVAL_MS: u64 = 20_000;
/// Heartbeat values advertised in `welcome` (milliseconds).
pub const HEARTBEAT_PONG_TIMEOUT_MS: u64 = 45_000;

/// Public key is untrusted, or the handshake signature did not verify.
pub const CLOSE_UNAUTHORIZED: u16 = 4001;
/// `hello.protocol_version` is not supported.
pub const CLOSE_VERSION_MISMATCH: u16 = 4002;
/// A different connection took over this `node_id` (M0b).
pub const CLOSE_REPLACED: u16 = 4003;
/// Too many in-flight requests (M1+).
pub const CLOSE_OVERLOADED: u16 = 4004;
/// The server is shutting down.
pub const CLOSE_SHUTDOWN: u16 = 4005;
/// Malformed JSON, malformed frame, or a frame that is invalid in this phase.
pub const CLOSE_BAD_FRAME: u16 = 4006;
/// Another online node already uses this registry name.
pub const CLOSE_NAME_CONFLICT: u16 = 4007;

/// Reason text sent alongside a close code. Never machine-parsed.
pub fn close_reason(code: u16) -> &'static str {
  match code {
    CLOSE_UNAUTHORIZED => "unauthorized",
    CLOSE_VERSION_MISMATCH => "version_mismatch",
    CLOSE_REPLACED => "replaced",
    CLOSE_OVERLOADED => "overloaded",
    CLOSE_SHUTDOWN => "shutdown",
    CLOSE_BAD_FRAME => "bad_frame",
    CLOSE_NAME_CONFLICT => "name_conflict",
    _ => "closed",
  }
}

/// Whether this implementation can speak the given wire version.
pub fn is_compatible_version(version: &str) -> bool {
  version == PROTOCOL_VERSION
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn close_codes_match_the_frozen_contract() {
    assert_eq!(CLOSE_UNAUTHORIZED, 4001);
    assert_eq!(CLOSE_VERSION_MISMATCH, 4002);
    assert_eq!(CLOSE_REPLACED, 4003);
    assert_eq!(CLOSE_OVERLOADED, 4004);
    assert_eq!(CLOSE_SHUTDOWN, 4005);
    assert_eq!(CLOSE_BAD_FRAME, 4006);
    assert_eq!(CLOSE_NAME_CONFLICT, 4007);
  }

  #[test]
  fn close_codes_have_distinct_reasons() {
    let codes = [
      CLOSE_UNAUTHORIZED,
      CLOSE_VERSION_MISMATCH,
      CLOSE_REPLACED,
      CLOSE_OVERLOADED,
      CLOSE_SHUTDOWN,
      CLOSE_BAD_FRAME,
      CLOSE_NAME_CONFLICT,
    ];
    let mut reasons: Vec<&str> = codes.iter().map(|code| close_reason(*code)).collect();
    reasons.sort_unstable();
    reasons.dedup();
    assert_eq!(reasons.len(), codes.len());
    assert_eq!(close_reason(1000), "closed");
  }

  #[test]
  fn only_the_current_version_is_compatible() {
    assert!(is_compatible_version("5"));
    assert!(!is_compatible_version("4"));
    assert!(!is_compatible_version("3"));
    assert!(!is_compatible_version("2"));
    assert!(!is_compatible_version("1"));
    assert!(!is_compatible_version("0"));
    assert!(!is_compatible_version(""));
  }

  #[test]
  fn endpoint_and_heartbeat_are_frozen() {
    assert_eq!(SIGIL_WS_PATH, "/sigil");
    assert_eq!(PROTOCOL_VERSION, "5");
    assert_eq!(HEARTBEAT_PING_INTERVAL_MS, 20_000);
    assert_eq!(HEARTBEAT_PONG_TIMEOUT_MS, 45_000);
    const { assert!(HEARTBEAT_PONG_TIMEOUT_MS > HEARTBEAT_PING_INTERVAL_MS) }
  }
}
