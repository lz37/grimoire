use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::error::ProtocolError;
use crate::rpc::workspace::WorkspaceStatus;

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

/// Which dialect a `selector` is written in.
///
/// The same action answers two different reading surfaces: the structured one this
/// protocol has always sent, and a text document rendered from the same server
/// answer. A caller that names a range has to say which of the two its tokens
/// count, because `1-5` is five items in one dialect and five lines in the other.
///
/// * `item` — the default: `selector` counts entries of the structured rows, `raw`
///   is rejected, and each row keeps its own `total`/`truncated`/`next_selector`.
/// * `logical` — the answer is rendered as text, `selector` counts that document's
///   logical lines (or `folded:` lines), `raw` drops the line numbers, and the page
///   itself is the only page: the structured rows are empty and no row carries a
///   continuation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SelectorProfile {
  /// Structured entries, counted as items.
  Item,
  /// A rendered text document, counted as logical lines.
  Logical,
}

impl SelectorProfile {
  /// Every profile, in emitted order.
  pub const ALL: [Self; 2] = [Self::Item, Self::Logical];

  /// The wire spelling, which is also the generated TypeScript literal.
  pub fn as_str(self) -> &'static str {
    match self {
      Self::Item => "item",
      Self::Logical => "logical",
    }
  }
}

/// One page of the text document a `logical` selector profile reads.
///
/// It is the same envelope `read` returns: the rendered lines this page holds, the
/// line numbers they came from, how many lines the whole document has, and the
/// selector that continues after this page. It is never present in `item` mode,
/// where the structured rows are the page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspSelectorPage {
  /// The rendered page, with `N:` line numbers unless `raw` was asked for.
  pub text: String,
  /// First line the document holds, or 1 when it holds none.
  pub first_line: u64,
  /// Last line this page returned, or 0 when it returned none.
  pub last_line: u64,
  /// Number of logical lines in the whole rendered document.
  pub total_lines: u64,
  /// The page stopped at its line budget or left lines unread.
  #[serde(default)]
  pub truncated: bool,
  /// What to read next, in the same logical/folded grammar.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub next_selector: Option<Vec<String>>,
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
  ///
  /// With `selector_profile: "logical"` these tokens instead count the lines of
  /// the rendered document, and the answer carries `page` with `servers` empty.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
  /// Which dialect `selector` is written in; absent means [`SelectorProfile::Item`].
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector_profile: Option<SelectorProfile>,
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
  /// The rendered document, present only for `selector_profile: "logical"`.
  ///
  /// When it is set, `servers` is empty: the page is the answer, and `version` is
  /// still the document version the diagnostics describe.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub page: Option<LspSelectorPage>,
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
/// `column` and `symbol` are alternatives: a caller that cannot count a column
/// names a literal substring of the line instead, and a `#N` suffix selects the
/// Nth occurrence. The node reads the line either way, so both forms address the
/// same character, and a symbol that does not occur is the call's error rather
/// than a guess.
///
/// `server` narrows the answer to one configured entry; absent asks every entry
/// that already tracks the document.
///
/// `include_declaration` is read by `lsp.references` only; absent means `true`,
/// which is the LSP default. The other methods ignore it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspPositionParams {
  pub workspace: String,
  pub path: String,
  /// 1-based line, counted in characters.
  pub line: u32,
  /// 1-based column within that line, counted in characters.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub column: Option<u32>,
  /// Literal substring of that line, with an optional `#N` occurrence suffix.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub symbol: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub server: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub include_declaration: Option<bool>,
  /// Location item ranges applied independently to each server.
  ///
  /// `lsp.definition`, `lsp.hover` and `lsp.implementation` also read
  /// `selector_profile`: with `"logical"` these tokens count the lines of the
  /// rendered document instead of items. `lsp.references` and
  /// `lsp.type_definition` are item-only and refuse `"logical"`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
  /// Which dialect `selector` is written in; absent means [`SelectorProfile::Item`].
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector_profile: Option<SelectorProfile>,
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
  /// The rendered document, present only for `selector_profile: "logical"`.
  ///
  /// When it is set, `servers` is empty: the page is the answer.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub page: Option<LspSelectorPage>,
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
  /// The rendered document, present only for `selector_profile: "logical"`.
  ///
  /// When it is set, `servers` is empty and the row counts above describe that
  /// empty page; read the page's own `next_selector` and `truncated` instead.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub page: Option<LspSelectorPage>,
}

/// `lsp.symbols` parameters.
///
/// `path` names one document, or is exactly `"*"` for a workspace symbol search.
/// A document symbol request starts the servers that handle the file and queues
/// its current bytes, exactly as diagnostics do, so a document nobody wrote yet
/// can still be listed. A workspace search asks the servers the workspace
/// configures and passes `query` through unchanged; an absent query is the empty
/// query every server must accept.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspSymbolsParams {
  pub workspace: String,
  pub path: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub server: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub query: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
}

/// One symbol a server named.
///
/// `kind` is LSP's own `SymbolKind` number passed through, because a projection
/// that renamed it would have to keep a second copy of that enumeration.
/// `container` is the enclosing symbol for a hierarchical answer; `path` and the
/// position are what a `read` call takes, and they are already target-native.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspSymbol {
  pub name: String,
  pub kind: u32,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub container: Option<String>,
  pub path: String,
  pub line: u32,
  pub column: u32,
}

/// One server's answer to `lsp.symbols`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspSymbolsServer {
  pub server: String,
  pub symbols: Vec<LspSymbol>,
  /// Number of symbols this server named, not the number returned.
  #[serde(default)]
  pub total: u32,
  /// The selector left symbols unread.
  #[serde(default)]
  pub truncated: bool,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub next_selector: Option<Vec<String>>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub error: Option<ProtocolError>,
}

/// Result of `lsp.symbols`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspSymbolsResult {
  pub workspace: String,
  /// The document path, or `"*"` for a workspace symbol search.
  pub path: String,
  pub servers: Vec<LspSymbolsServer>,
}

/// One text replacement, in the same 1-based character spelling as [`LspPoint`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspTextEdit {
  pub start: LspPoint,
  pub end: LspPoint,
  pub new_text: String,
}

/// Every edit one file of a workspace edit names.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspFileEdits {
  /// Target-native absolute path.
  pub path: String,
  pub edits: Vec<LspTextEdit>,
}

/// One file operation a workspace edit asked for, beside its text edits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspFileOperation {
  pub kind: LspFileOperationKind,
  /// The file the step names: the file to create or delete, or the source of a
  /// rename.
  pub path: String,
  /// The destination of a rename.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub to: Option<String>,
  /// The server asked for the step to tolerate an existing or missing target.
  #[serde(default)]
  pub ignore: bool,
}

/// Which file operation one step of a workspace edit is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum LspFileOperationKind {
  Create,
  Rename,
  Delete,
}

impl LspFileOperationKind {
  /// Every kind, in emitted order.
  pub const ALL: [Self; 3] = [Self::Create, Self::Rename, Self::Delete];

  /// The wire spelling, which is also the generated TypeScript literal.
  pub fn as_str(self) -> &'static str {
    match self {
      Self::Create => "create",
      Self::Rename => "rename",
      Self::Delete => "delete",
    }
  }
}

/// `lsp.code_actions` parameters.
///
/// `column` and `symbol` are alternatives, as in [`LspPositionParams`]. `query`
/// names the action to apply: a title substring, or a 1-based index when it is
/// all digits, matched against the actions the servers listed in declared order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspCodeActionsParams {
  pub workspace: String,
  pub path: String,
  pub line: u32,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub column: Option<u32>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub symbol: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub query: Option<String>,
  /// Apply the selected action; absent lists only.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub apply: Option<bool>,
  /// Action item ranges, or — with `selector_profile: "logical"` — the lines of
  /// the rendered listing.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
  /// Which dialect `selector` is written in; absent means [`SelectorProfile::Item`].
  ///
  /// `query` always indexes the server's full action list, never the rendered page.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector_profile: Option<SelectorProfile>,
}

/// One code action a server offered, as a listing needs it.
///
/// The server's full object stays on the node: an action's `edit` is a workspace
/// edit and its `data` is opaque payload, and neither belongs in a page listing.
/// `has_edit` says whether applying it rewrites files, `command` names the command
/// it would execute, and `disabled` carries the server's own refusal reason.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspCodeAction {
  pub title: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub kind: Option<String>,
  #[serde(default)]
  pub has_edit: bool,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub command: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub disabled: Option<String>,
}

/// One server's actions for one position.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspCodeActionsServer {
  pub server: String,
  pub actions: Vec<LspCodeAction>,
  /// Number of actions this server offered, not the number returned.
  #[serde(default)]
  pub total: u32,
  /// The selector left actions unread.
  #[serde(default)]
  pub truncated: bool,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub next_selector: Option<Vec<String>>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub error: Option<ProtocolError>,
}

/// What applying one code action did.
///
/// `applied` is true only when the node carried the whole action out: every text
/// edit reached the disk `edit_count` edits at a time, and a command the action
/// carried was accepted by the server that offered it. `edits` is what the action
/// named, in character coordinates, and it is present for a listing too.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspAppliedAction {
  pub server: String,
  pub title: String,
  pub applied: bool,
  #[serde(default)]
  pub edits: Vec<LspFileEdits>,
  #[serde(default)]
  pub operations: Vec<LspFileOperation>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub command: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub error: Option<ProtocolError>,
}

/// Result of `lsp.code_actions`: the listing every time, plus what an `apply`
/// actually did.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspCodeActionsResult {
  pub workspace: String,
  pub path: String,
  pub servers: Vec<LspCodeActionsServer>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub applied: Option<LspAppliedAction>,
  /// The rendered listing, present only for `selector_profile: "logical"`.
  ///
  /// When it is set, `servers` is empty: the page is the listing, and `applied`
  /// still describes what an `apply` did.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub page: Option<LspSelectorPage>,
}

/// `lsp.rename` parameters.
///
/// `apply` defaults to `true`. `apply: false` answers the edits the server would
/// make without touching a file, so a preview and a real rename describe the same
/// `edits`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspRenameParams {
  pub workspace: String,
  pub path: String,
  pub line: u32,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub column: Option<u32>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub symbol: Option<String>,
  pub new_name: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub apply: Option<bool>,
}

/// Result of `lsp.rename`.
///
/// `applied` is true only when every edit was written and queued for the servers
/// that track the file. A preview answers `apply: false` with the same `edits` and
/// `applied: false`, so a caller can never read an unapplied edit as applied.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspRenameResult {
  pub workspace: String,
  pub path: String,
  pub new_name: String,
  pub apply: bool,
  #[serde(default)]
  pub edits: Vec<LspFileEdits>,
  #[serde(default)]
  pub operations: Vec<LspFileOperation>,
  pub applied: bool,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub error: Option<ProtocolError>,
}

/// `lsp.rename_file` parameters.
///
/// `path` is the current file and `new_name` the destination, both following the
/// `fs.*` rule. `apply` defaults to `true`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspRenameFileParams {
  pub workspace: String,
  pub path: String,
  pub new_name: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub apply: Option<bool>,
}

/// Result of `lsp.rename_file`.
///
/// `moved` is true only when the file was renamed on disk. The reference rewrites
/// the servers answered with are `edits`, applied in the same call, and a preview
/// names them without writing anything.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspRenameFileResult {
  pub workspace: String,
  pub from: String,
  pub to: String,
  pub apply: bool,
  #[serde(default)]
  pub edits: Vec<LspFileEdits>,
  #[serde(default)]
  pub operations: Vec<LspFileOperation>,
  pub moved: bool,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub error: Option<ProtocolError>,
}

/// `lsp.request` parameters.
///
/// `method` is sent as it is. `payload` is that method's parameters object; when
/// it is absent the node builds them: a document path becomes `textDocument.uri`,
/// a resolved position becomes `position`, `workspace/symbol` carries `query`, and
/// anything else is sent as an empty object. An explicit `null` is not absent: the
/// node builds nothing and the parameters reach the server as `params: null`, which
/// is what a method whose parameters are the JSON value `null` asked for. `server`
/// picks one entry; absent picks the first startable entry the workspace declares.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspRequestParams {
  pub workspace: String,
  pub method: String,
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "present_payload"
  )]
  #[ts(optional)]
  #[ts(type = "unknown")]
  pub payload: Option<serde_json::Value>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub path: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub line: Option<u32>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub column: Option<u32>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub symbol: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub server: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub query: Option<String>,
}

/// Read a `payload` member that is present, whatever JSON value it holds.
///
/// `Option<Value>` alone folds a missing member and an explicit `null` into `None`,
/// and here they are two different instructions: a missing payload lets the node
/// build the method's parameters, while `null` is the caller's own answer and is
/// sent as it stands. With this reader every present member is `Some`, and only a
/// missing one falls back to the field's default `None`.
fn present_payload<'de, D>(deserializer: D) -> Result<Option<serde_json::Value>, D::Error>
where
  D: serde::Deserializer<'de>,
{
  serde_json::Value::deserialize(deserializer).map(Some)
}

/// Result of `lsp.request`: the server that answered and its own result object,
/// passed through unchanged.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspRequestResult {
  pub workspace: String,
  pub server: String,
  pub method: String,
  #[ts(type = "unknown")]
  pub result: serde_json::Value,
}

/// One `$/progress` window a server reported.
///
/// `token` is the server's own token, a string or a number, kept as it was sent.
/// `title`, `message` and `percentage` are the parts a progress window carries; a
/// window that reports none of them still appears, because the fact that something
/// is running is what `lsp.stat` owes its caller.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspProgress {
  #[ts(type = "string | number")]
  pub token: serde_json::Value,
  pub kind: LspProgressKind,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub title: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub message: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub percentage: Option<u32>,
}

/// Which of the three `$/progress` windows one entry records.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum LspProgressKind {
  Begin,
  Report,
  End,
}

impl LspProgressKind {
  /// Every kind, in emitted order.
  pub const ALL: [Self; 3] = [Self::Begin, Self::Report, Self::End];

  /// The wire spelling, which is also the generated TypeScript literal.
  pub fn as_str(self) -> &'static str {
    match self {
      Self::Begin => "begin",
      Self::Report => "report",
      Self::End => "end",
    }
  }
}

/// `lsp.status` parameters: one workspace, named.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspStatusParams {
  pub workspace: String,
}

/// One server's live lifecycle and what it is doing.
///
/// `status` is the same value `workspace.status` reports, `initialized` says
/// whether this process finished its handshake and therefore has capabilities,
/// and `indexing` holds the progress windows it has opened and not yet ended.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspServerStatus {
  pub server: String,
  pub status: WorkspaceStatus,
  #[serde(default)]
  pub initialized: bool,
  #[serde(default)]
  pub indexing: Vec<LspProgress>,
}

/// Result of `lsp.status`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspStatusResult {
  pub workspace: String,
  pub servers: Vec<LspServerStatus>,
}

/// `lsp.capabilities` parameters: one workspace, and an optional document path
/// that narrows the answer to the entries that handle that file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspCapabilitiesParams {
  pub workspace: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub path: Option<String>,
}

/// One server's `initialize` answer.
///
/// `capabilities` is exactly the object the server sent; `initialized` is false
/// when the process has not completed its handshake, which is the only honest
/// answer for a server whose capabilities are unknown. The call starts a server
/// that is not running, so `initialized` is false only for one that could not
/// start.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspServerCapabilities {
  pub server: String,
  #[serde(default)]
  pub initialized: bool,
  #[ts(type = "unknown")]
  pub capabilities: serde_json::Value,
}

/// Result of `lsp.capabilities`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspCapabilitiesResult {
  pub workspace: String,
  pub servers: Vec<LspServerCapabilities>,
}

/// `lsp.reload` parameters.
///
/// `server` names one configured entry; absent or `"*"` reloads every entry the
/// workspace configures.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspReloadParams {
  pub workspace: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub server: Option<String>,
}

/// One server's outcome of a reload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspReloadServer {
  pub server: String,
  pub status: WorkspaceStatus,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub error: Option<ProtocolError>,
}

/// Result of `lsp.reload`, one entry per server the reload reconciled.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspReloadResult {
  pub workspace: String,
  pub servers: Vec<LspReloadServer>,
}
