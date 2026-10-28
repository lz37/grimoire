//! Stable error codes and the structured error body carried by a failed response.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Stable error identifier. Codes are never reused; `message` is free-form and
/// must not be parsed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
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
    ShellUnavailable,
    LspUnavailable,
    McpUnavailable,
    Gone,
    UpstreamError,
}

impl ErrorCode {
    /// Every code, in wire-registry order.
    pub const ALL: [ErrorCode; 25] = [
        ErrorCode::NodeUnknown,
        ErrorCode::NodeOffline,
        ErrorCode::NodeDegraded,
        ErrorCode::Unauthorized,
        ErrorCode::NameConflict,
        ErrorCode::WsUnknown,
        ErrorCode::WsNameTaken,
        ErrorCode::WsPathTaken,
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
        ErrorCode::ShellUnavailable,
        ErrorCode::LspUnavailable,
        ErrorCode::McpUnavailable,
        ErrorCode::Gone,
        ErrorCode::UpstreamError,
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
            ErrorCode::ShellUnavailable => "shell_unavailable",
            ErrorCode::LspUnavailable => "lsp_unavailable",
            ErrorCode::McpUnavailable => "mcp_unavailable",
            ErrorCode::Gone => "gone",
            ErrorCode::UpstreamError => "upstream_error",
        }
    }
}

/// Body of a failed response: `{ code, message, data? }`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProtocolError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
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
        assert_eq!(spellings.len(), 25);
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
