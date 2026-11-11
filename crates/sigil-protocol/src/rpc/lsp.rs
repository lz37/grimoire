use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::error::ProtocolError;

/// One language server a written or edited document version was queued for.
///
/// A result carries one receipt per server that accepted the version, and every
/// receipt from one call names the same `version`: the bytes reached the disk
/// once, and each server was handed that one revision. A caller that wants the
/// diagnostics for what it just changed passes the receipts to
/// `lsp.diagnostics` instead of racing the servers' own reads of the file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspSync {
    /// Language server the version was queued for, as the workspace names it.
    pub server: String,
    /// Document version the server will see; monotonic per path.
    pub version: u64,
}

/// What one formatting pass did to the bytes that were written.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum FormatStatus {
    /// The server returned edits that changed the document; the file holds them.
    Formatted,
    /// A server that can format was asked and its edits leave the bytes as they are.
    Unchanged,
    /// A server that can format was asked and the pass failed; the written bytes stay.
    Failed,
}

impl FormatStatus {
    /// Every status, in emitted order.
    pub const ALL: [Self; 3] = [Self::Formatted, Self::Unchanged, Self::Failed];

    /// The wire spelling, which is also the generated TypeScript literal.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Formatted => "formatted",
            Self::Unchanged => "unchanged",
            Self::Failed => "failed",
        }
    }
}

/// One formatting pass a write or edit performed, and what came of it.
///
/// A result carries this only when the mutation asked for formatting *and* a
/// matching server advertised `documentFormattingProvider`: a workspace with no
/// formatter omits the field rather than reporting a pass that never happened.
/// `server` is always present, including for [`FormatStatus::Failed`], because the
/// same server is what the error describes. `after` on the result is the final
/// bytes either way, so a failed pass is visible as an observation about those
/// bytes and never as a second write outcome.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspFormat {
    /// Language server that performed — or failed — the pass.
    pub server: String,
    pub status: FormatStatus,
    /// Why the pass failed. Set only for [`FormatStatus::Failed`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<ProtocolError>,
}

/// `lsp.diagnostics` parameters.
///
/// `path` follows the `fs.*` rule: a target-native absolute path when `workspace`
/// is absent, and a path relative to that registered workspace otherwise. An
/// absolute path needs no guessed workspace: the node associates it with the
/// deepest open workspace root that contains it, exactly as `fs.write` does.
///
/// `server` and `version` pin the answer to write or edit receipts. Absent
/// `server` means every language server the node associates with this document;
/// absent `version` means "the newest version the node holds". `wait_ms` is the
/// budget the node may spend waiting for those servers to publish for that
/// version, not the RPC deadline: the request's own `deadline_ms` still bounds
/// the whole call. An expired per-server wait gives that server a `timeout`
/// error and empty diagnostics; it never substitutes an older version.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspDiagnosticsParams {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub server: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub version: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub wait_ms: Option<u64>,
    /// Diagnostic item ranges applied independently to each server.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub selector: Option<Vec<String>>,
}

/// One language server's answer for the requested document version.
///
/// `diagnostics` is that server's `publishDiagnostics` objects exactly as it sent
/// them: positions, ranges, severities, codes and tags keep their LSP spelling,
/// and a field this crate has never heard of still reaches the caller. `error` is
/// set instead when this server had nothing to report for the version — it was
/// not running, refused the file, or failed before publishing — so one failed
/// server leaves the other answers intact rather than failing the whole call.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspServerDiagnostics {
    pub server: String,
    // The server's own `publishDiagnostics` objects, passed through untyped.
    #[ts(type = "Array<unknown>")]
    pub diagnostics: Vec<serde_json::Value>,
    /// Number of diagnostics this server published, not the number returned.
    #[serde(default)]
    pub total: u32,
    /// The selector left diagnostics unread.
    #[serde(default)]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_selector: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<ProtocolError>,
}

/// `lsp.diagnostics` result.
///
/// `workspace` and `path` are the resolved workspace name and canonical
/// target-native absolute path. `version` is the document version every entry
/// describes, so a caller that passed receipts can tell whether it waited for its
/// own write. `servers` holds one answer per matching language server in the
/// workspace's declared order, so a partial answer is visible per server rather
/// than collapsed into one overall failure.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspDiagnosticsResult {
    pub workspace: String,
    pub path: String,
    pub version: u64,
    pub servers: Vec<LspServerDiagnostics>,
}

/// Parameters of `lsp.definition`, `lsp.references` and `lsp.hover`.
///
/// `path` follows the `fs.*` rule and `workspace` names the registered root it is
/// relative to; both are required here because a navigation is about one open
/// project.
///
/// `line` and `column` are 1-based and counted in **characters**, not bytes and
/// not UTF-16 code units: that is what a caller reading a file as text can count.
/// The node converts the pair to the UTF-16 position LSP speaks by reading the
/// document, so a line with non-ASCII text before the column still addresses the
/// character the caller meant.
///
/// `include_declaration` is read by `lsp.references` only; absent means `true`,
/// which is the LSP default. The other two methods ignore it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspPositionParams {
    pub workspace: String,
    pub path: String,
    /// 1-based line, counted in characters.
    pub line: u32,
    /// 1-based column within that line, counted in characters.
    pub column: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub include_declaration: Option<bool>,
    /// Location item ranges applied independently to each server.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub selector: Option<Vec<String>>,
}

/// One position inside one file, both numbers 1-based and counted in characters.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspPoint {
    pub line: u32,
    pub column: u32,
}

/// One range inside one file, in the same spelling as [`LspPoint`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspRange {
    pub start: LspPoint,
    pub end: LspPoint,
}

/// One place a server named, as a field triple: the file and its start position.
///
/// `path` is a target-native absolute path — the file the server pointed at, which
/// need not be the document that was asked about. Nothing here is an address a
/// caller has to parse; the fields are already the values a `read` call takes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspLocation {
    pub path: String,
    /// 1-based line, counted in characters.
    pub line: u32,
    /// 1-based column, counted in characters.
    pub column: u32,
}

/// One server's answer to `lsp.definition` or `lsp.references`.
///
/// `locations` is empty when the server found nothing, which is a valid answer and
/// not an error. `error` is set instead when this server could not answer — it was
/// not tracking the document, its session ended, or it answered with an error — so
/// one failed server leaves the other answers intact.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspLocationsServer {
    pub server: String,
    pub locations: Vec<LspLocation>,
    /// Number of locations this server named, not the number returned.
    #[serde(default)]
    pub total: u32,
    /// The selector left locations unread.
    #[serde(default)]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_selector: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<ProtocolError>,
}

/// Result of `lsp.definition` and `lsp.references`.
///
/// `servers` holds one entry per language server that was already tracking the
/// document, in the workspace's declared order. It is empty when no server tracks
/// it: nothing is started to answer a query, so an empty list means "ask again
/// after something has opened this file", not "nothing is defined".
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspLocationsResult {
    pub workspace: String,
    pub path: String,
    pub servers: Vec<LspLocationsServer>,
}

/// One server's answer to `lsp.hover`.
///
/// `contents` is the server's hover text flattened to plain text: markup content
/// keeps its text, and a `MarkedString`/array answer is joined with blank lines, so
/// the caller renders prose instead of decoding LSP's union. `range` is the span
/// the server attributed the hover to, when it named one.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspHoverServer {
    pub server: String,
    pub contents: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub range: Option<LspRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<ProtocolError>,
}

/// Result of `lsp.hover`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspHoverResult {
    pub workspace: String,
    pub path: String,
    pub servers: Vec<LspHoverServer>,
    /// Number of server answers, not the number returned.
    #[serde(default)]
    pub total: u32,
    /// The selector left server answers unread.
    #[serde(default)]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_selector: Option<Vec<String>>,
}
