//! Stable error codes and the structured error body carried by a failed response.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

macro_rules! codes {
  ($($(#[$meta:meta])* $variant:ident => $wire:literal),* $(,)?) => {
    /// Stable error identifier. Codes are never reused; `message` is free-form and
    /// must not be parsed.
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
    #[serde(rename_all = "snake_case")]
    pub enum ErrorCode {
      $($(#[$meta])* #[serde(rename = $wire)] $variant,)*
    }

    impl ErrorCode {
      /// Every code, in wire-registry order.
      pub const ALL: &'static [ErrorCode] = &[$(ErrorCode::$variant),*];

      /// Wire spelling of this code.
      #[must_use]
      pub const fn as_str(self) -> &'static str {
        match self {
          $(ErrorCode::$variant => $wire,)*
        }
      }
    }
  };
}

codes! {
  NodeUnknown => "node_unknown",
  NodeOffline => "node_offline",
  NodeDegraded => "node_degraded",
  Unauthorized => "unauthorized",
  NameConflict => "name_conflict",
  WsUnknown => "ws_unknown",
  WsNameTaken => "ws_name_taken",
  WsPathTaken => "ws_path_taken",
  /// A workspace policy asks for access the node policy does not allow.
  WsConfigDenied => "ws_config_denied",
  /// direnv is requested where the node cannot run it.
  EnvironmentUnsupported => "environment_unsupported",
  /// `direnv export json` exceeded its budget.
  EnvironmentTimeout => "environment_timeout",
  /// The workspace's `.envrc` has not been approved by a human.
  EnvironmentUntrusted => "environment_untrusted",
  /// direnv returned something this node cannot use as an environment.
  EnvironmentInvalid => "environment_invalid",
  TargetRequired => "target_required",
  ScopeInvalid => "scope_invalid",
  ScopeTooBroad => "scope_too_broad",
  ScopeEmpty => "scope_empty",
  Timeout => "timeout",
  Cancelled => "cancelled",
  VersionMismatch => "version_mismatch",
  BadFrame => "bad_frame",
  Overloaded => "overloaded",
  WsNotStarted => "ws_not_started",
  PathInvalid => "path_invalid",
  ShellUnavailable => "shell_unavailable",
  LspUnavailable => "lsp_unavailable",
  McpUnavailable => "mcp_unavailable",
  /// The MCP server did not declare the capability the call needs, so it cannot
  /// answer at all — distinct from an empty answer.
  McpUnsupported => "mcp_unsupported",
  Gone => "gone",
  UpstreamError => "upstream_error",
  /// A write or edit precondition was not satisfied. `data.reason` is
  /// [`REASON_ALREADY_EXISTS`] for a failed absent/create guard and
  /// [`REASON_STALE_VERSION`] for any failed version guard, including the
  /// target disappearing.
  PreconditionFailed => "precondition_failed",
  /// `fs.edit` found no occurrence of `old_string`.
  EditNoMatch => "edit_no_match",
  /// `fs.edit` with `replace_all = false` found more than one occurrence of
  /// `old_string`.
  EditAmbiguous => "edit_ambiguous",
}

/// `precondition_failed` `data.reason`: an absent/create guard failed because
/// the target exists.
pub const REASON_ALREADY_EXISTS: &str = "already_exists";

/// `precondition_failed` `data.reason`: a version guard failed, either because
/// the target changed or because it disappeared.
pub const REASON_STALE_VERSION: &str = "stale_version";

/// `precondition_failed` `data.reason`: a write asked to be compared against what
/// this connection read, and this connection never read that path (or never read
/// that version). The caller reads again.
pub const REASON_NOT_OBSERVED: &str = "not_observed";

/// `precondition_failed` `data.reason`: the connection's last read of the path is
/// older than the node's window. The caller reads again.
pub const REASON_WATCH_EXPIRED: &str = "watch_expired";

/// Body of a failed response: `{ code, message, data? }`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProtocolError {
  pub code: ErrorCode,
  pub message: String,
  // `data` is the upstream's own JSON; the generated type says so rather than
  // declaring a second schema for it.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(type = "unknown")]
  pub data: Option<Value>,
}

impl ProtocolError {
  pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
    Self {
      code,
      message: message.into(),
      data: None,
    }
  }

  pub fn with_data(mut self, data: Value) -> Self {
    self.data = Some(data);
    self
  }

  /// `upstream_error` with a structured `data.reason`.
  pub fn upstream(reason: &str, message: impl Into<String>) -> Self {
    Self::new(ErrorCode::UpstreamError, message).with_data(serde_json::json!({ "reason": reason }))
  }

  /// `precondition_failed` with a structured `data.reason`.
  ///
  /// `reason` is [`REASON_ALREADY_EXISTS`] when an absent/create guard failed
  /// because the target already exists, and [`REASON_STALE_VERSION`] when a
  /// version guard failed because the target changed or disappeared.
  pub fn precondition(reason: &str, message: impl Into<String>) -> Self {
    Self::new(ErrorCode::PreconditionFailed, message)
      .with_data(serde_json::json!({ "reason": reason }))
  }

  /// The `data.reason` discriminator, when present.
  pub fn reason(&self) -> Option<&str> {
    self.data.as_ref()?.get("reason")?.as_str()
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn every_code_matches_its_serialised_spelling() {
    for code in ErrorCode::ALL {
      let value = serde_json::to_value(code).expect("serialises");
      assert_eq!(value.as_str(), Some(code.as_str()), "code {code:?} drifted");
    }
  }

  #[test]
  fn codes_are_unique() {
    let mut spellings: Vec<&str> = ErrorCode::ALL.iter().map(|code| code.as_str()).collect();
    spellings.sort_unstable();
    spellings.dedup();
    assert_eq!(spellings.len(), ErrorCode::ALL.len());
  }

  #[test]
  fn m1c_codes_have_their_exact_wire_spellings() {
    let codes = [
      (ErrorCode::PreconditionFailed, "precondition_failed"),
      (ErrorCode::EditNoMatch, "edit_no_match"),
      (ErrorCode::EditAmbiguous, "edit_ambiguous"),
    ];
    for (code, spelling) in codes {
      assert_eq!(code.as_str(), spelling);
      let value = serde_json::to_value(code).expect("serialises");
      assert_eq!(value.as_str(), Some(spelling), "code {code:?} drifted");
      let parsed: ErrorCode = serde_json::from_value(value).expect("round trips");
      assert_eq!(parsed, code);
      assert!(
        ErrorCode::ALL.contains(&code),
        "code {code:?} is not registered"
      );
    }
  }

  #[test]
  fn m1c_codes_are_unique_against_the_whole_registry() {
    let added = [
      ErrorCode::PreconditionFailed,
      ErrorCode::EditNoMatch,
      ErrorCode::EditAmbiguous,
    ];
    for code in added {
      let spelling = code.as_str();
      // No underscore-free alias, no case drift, no reuse of a neighbour.
      assert!(
        spelling.chars().all(|c| c.is_ascii_lowercase() || c == '_'),
        "{spelling} is not snake_case"
      );
      assert!(!spelling.starts_with('_') && !spelling.ends_with('_'));
      assert!(!spelling.contains("__"));
      let matches = ErrorCode::ALL
        .iter()
        .filter(|other| other.as_str() == spelling)
        .count();
      assert_eq!(matches, 1, "{spelling} appears {matches} times");
      assert_ne!(spelling, ErrorCode::UpstreamError.as_str());
      assert_ne!(spelling, ErrorCode::PathInvalid.as_str());
    }
  }

  #[test]
  fn precondition_failed_carries_the_reason_vocabulary() {
    assert_eq!(REASON_ALREADY_EXISTS, "already_exists");
    assert_eq!(REASON_STALE_VERSION, "stale_version");

    let exists = ProtocolError::precondition(REASON_ALREADY_EXISTS, "target exists");
    assert_eq!(exists.code, ErrorCode::PreconditionFailed);
    assert_eq!(exists.reason(), Some("already_exists"));
    let json = serde_json::to_value(&exists).expect("serialises");
    assert_eq!(json["code"], "precondition_failed");
    assert_eq!(json["data"]["reason"], "already_exists");

    let stale = ProtocolError::precondition(REASON_STALE_VERSION, "version v1 is gone");
    assert_eq!(stale.code, ErrorCode::PreconditionFailed);
    assert_eq!(stale.reason(), Some("stale_version"));
    let json = serde_json::to_value(&stale).expect("serialises");
    assert_eq!(json["code"], "precondition_failed");
    assert_eq!(json["data"]["reason"], "stale_version");
  }

  #[test]
  fn edit_codes_are_their_own_codes() {
    for code in [ErrorCode::EditNoMatch, ErrorCode::EditAmbiguous] {
      let error = ProtocolError::new(code, "edit failed");
      let json = serde_json::to_value(&error).expect("serialises");
      assert_eq!(json["code"], code.as_str());
      assert!(json.get("data").is_none());
      assert_ne!(code, ErrorCode::UpstreamError);
      assert_ne!(code, ErrorCode::PreconditionFailed);
    }
  }

  #[test]
  fn upstream_errors_carry_a_reason() {
    let error = ProtocolError::upstream(crate::frame::REASON_METHOD_UNKNOWN, "unknown method");
    assert_eq!(error.code, ErrorCode::UpstreamError);
    assert_eq!(error.reason(), Some("method_unknown"));
    let json = serde_json::to_value(&error).expect("serialises");
    assert_eq!(json["code"], "upstream_error");
    assert_eq!(json["data"]["reason"], "method_unknown");
  }

  #[test]
  fn data_is_omitted_when_absent() {
    let error = ProtocolError::new(ErrorCode::Timeout, "deadline exceeded");
    let json = serde_json::to_value(&error).expect("serialises");
    assert!(json.get("data").is_none());
    assert_eq!(json["code"], "timeout");
  }
}
