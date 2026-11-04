//! Stable error codes and the structured error body carried by a failed response.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

/// Stable error identifier. Codes are never reused; `message` is free-form and
/// must not be parsed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    NodeUnknown,
    NodeOffline,
    NodeDegraded,
    Unauthorized,
    NameConflict,
    WsUnknown,
    WsNameTaken,
    WsPathTaken,
    /// A workspace policy asks for access the node policy does not allow.
    WsConfigDenied,
    /// direnv is requested where the node cannot run it.
    EnvironmentUnsupported,
    /// `direnv export json` exceeded its budget.
    EnvironmentTimeout,
    /// The workspace's `.envrc` has not been approved by a human.
    EnvironmentUntrusted,
    /// direnv returned something this node cannot use as an environment.
    EnvironmentInvalid,
    TargetRequired,
    ScopeInvalid,
    ScopeTooBroad,
    ScopeEmpty,
    Timeout,
    Cancelled,
    VersionMismatch,
    BadFrame,
    Overloaded,
    WsNotStarted,
    PathInvalid,
    PathDenied,
    /// A target resolved outside every grant root the request declared. Grants
    /// are checked before deny roots, so a path that is also under a deny root
    /// still reports this code.
    GrantDenied,
    ShellUnavailable,
    LspUnavailable,
    McpUnavailable,
    Gone,
    UpstreamError,
    /// A write or edit precondition was not satisfied. `data.reason` is
    /// [`REASON_ALREADY_EXISTS`] for a failed absent/create guard and
    /// [`REASON_STALE_VERSION`] for any failed version guard, including the
    /// target disappearing.
    PreconditionFailed,
    /// `fs.edit` found no occurrence of `old_string`.
    EditNoMatch,
    /// `fs.edit` with `replace_all = false` found more than one occurrence of
    /// `old_string`.
    EditAmbiguous,
}

/// `precondition_failed` `data.reason`: an absent/create guard failed because
/// the target exists.
pub const REASON_ALREADY_EXISTS: &str = "already_exists";

/// `precondition_failed` `data.reason`: a version guard failed, either because
/// the target changed or because it disappeared.
pub const REASON_STALE_VERSION: &str = "stale_version";

impl ErrorCode {
    /// Every code, in wire-registry order.
    pub const ALL: [ErrorCode; 34] = [
        ErrorCode::NodeUnknown,
        ErrorCode::NodeOffline,
        ErrorCode::NodeDegraded,
        ErrorCode::Unauthorized,
        ErrorCode::NameConflict,
        ErrorCode::WsUnknown,
        ErrorCode::WsNameTaken,
        ErrorCode::WsPathTaken,
        ErrorCode::WsConfigDenied,
        ErrorCode::EnvironmentUnsupported,
        ErrorCode::EnvironmentTimeout,
        ErrorCode::EnvironmentUntrusted,
        ErrorCode::EnvironmentInvalid,
        ErrorCode::TargetRequired,
        ErrorCode::ScopeInvalid,
        ErrorCode::ScopeTooBroad,
        ErrorCode::ScopeEmpty,
        ErrorCode::Timeout,
        ErrorCode::Cancelled,
        ErrorCode::VersionMismatch,
        ErrorCode::BadFrame,
        ErrorCode::Overloaded,
        ErrorCode::WsNotStarted,
        ErrorCode::PathInvalid,
        ErrorCode::PathDenied,
        ErrorCode::GrantDenied,
        ErrorCode::ShellUnavailable,
        ErrorCode::LspUnavailable,
        ErrorCode::McpUnavailable,
        ErrorCode::Gone,
        ErrorCode::UpstreamError,
        ErrorCode::PreconditionFailed,
        ErrorCode::EditNoMatch,
        ErrorCode::EditAmbiguous,
    ];

    /// Wire spelling of this code.
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::NodeUnknown => "node_unknown",
            ErrorCode::NodeOffline => "node_offline",
            ErrorCode::NodeDegraded => "node_degraded",
            ErrorCode::Unauthorized => "unauthorized",
            ErrorCode::NameConflict => "name_conflict",
            ErrorCode::WsUnknown => "ws_unknown",
            ErrorCode::WsNameTaken => "ws_name_taken",
            ErrorCode::WsPathTaken => "ws_path_taken",
            ErrorCode::WsConfigDenied => "ws_config_denied",
            ErrorCode::EnvironmentUnsupported => "environment_unsupported",
            ErrorCode::EnvironmentTimeout => "environment_timeout",
            ErrorCode::EnvironmentUntrusted => "environment_untrusted",
            ErrorCode::EnvironmentInvalid => "environment_invalid",
            ErrorCode::TargetRequired => "target_required",
            ErrorCode::ScopeInvalid => "scope_invalid",
            ErrorCode::ScopeTooBroad => "scope_too_broad",
            ErrorCode::ScopeEmpty => "scope_empty",
            ErrorCode::Timeout => "timeout",
            ErrorCode::Cancelled => "cancelled",
            ErrorCode::VersionMismatch => "version_mismatch",
            ErrorCode::BadFrame => "bad_frame",
            ErrorCode::Overloaded => "overloaded",
            ErrorCode::WsNotStarted => "ws_not_started",
            ErrorCode::PathInvalid => "path_invalid",
            ErrorCode::PathDenied => "path_denied",
            ErrorCode::GrantDenied => "grant_denied",
            ErrorCode::ShellUnavailable => "shell_unavailable",
            ErrorCode::LspUnavailable => "lsp_unavailable",
            ErrorCode::McpUnavailable => "mcp_unavailable",
            ErrorCode::Gone => "gone",
            ErrorCode::UpstreamError => "upstream_error",
            ErrorCode::PreconditionFailed => "precondition_failed",
            ErrorCode::EditNoMatch => "edit_no_match",
            ErrorCode::EditAmbiguous => "edit_ambiguous",
        }
    }
}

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
        Self::new(ErrorCode::UpstreamError, message)
            .with_data(serde_json::json!({ "reason": reason }))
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
        assert_eq!(spellings.len(), 34);
    }

    #[test]
    fn grant_denied_is_its_own_wire_code() {
        let code = ErrorCode::GrantDenied;
        assert_eq!(code.as_str(), "grant_denied");
        let value = serde_json::to_value(code).expect("serialises");
        assert_eq!(value.as_str(), Some("grant_denied"));
        let parsed: ErrorCode = serde_json::from_value(value).expect("round trips");
        assert_eq!(parsed, code);
        assert!(ErrorCode::ALL.contains(&code));
        assert_ne!(code, ErrorCode::PathDenied);
        assert_ne!(code, ErrorCode::PathInvalid);
        assert_ne!(code, ErrorCode::UpstreamError);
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
            assert_ne!(spelling, ErrorCode::PathDenied.as_str());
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
