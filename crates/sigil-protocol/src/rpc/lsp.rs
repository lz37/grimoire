use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::error::ProtocolError;
use crate::rpc::shared::{ProgramData, ReadPage};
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
/// error and no diagnostics; it never substitutes an older version.
///
/// `selector` counts the lines of the rendered Markdown document, `raw` leaves
/// the line numbers off, and an absent selector names the default folded window.
/// A pinned `version` also carries the per-server answers as structured facts
/// beside the page; an unpinned read carries the page alone unless it opts in
/// with `facts: true`, which carries the complete rows the page served.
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
  /// Document line ranges over the rendered Markdown.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
  /// Ask for selected complete rows as structured facts beside the page.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub facts: Option<bool>,
  /// Ask for the complete, unpaged per-server answer as bounded program data.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program_bytes: Option<u64>,
}

/// One server's diagnostics for the document version a caller pinned.
///
/// This is not a second reading surface: the page is the answer, and these facts
/// exist only for a request that named `version` — a mutation's own receipts,
/// which ask "what did the servers that took *these* bytes publish". They carry
/// no item totals, no `truncated` and no continuation, because nothing here is
/// paged.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspDiagnosticFacts {
  pub server: String,
  // The server's own `publishDiagnostics` objects, passed through untyped.
  #[ts(type = "Array<unknown>")]
  pub diagnostics: Vec<serde_json::Value>,
  /// Set instead of diagnostics when this server had nothing to report for the
  /// version: it was not running, refused the file, or failed before publishing.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub error: Option<ProtocolError>,
}

/// `lsp.diagnostics` result.
///
/// `workspace` is the resolved workspace name, and `path` is the document the
/// call named: relative to that workspace's root when the call named one, the
/// target-native absolute path otherwise. `version` is the document version
/// every server's section describes, so a caller that passed receipts can tell
/// whether it waited for its own write. `page` is the one Markdown document:
/// every server that was asked keeps a section, in the workspace's declared
/// order, and a server that failed states its error there instead of dropping
/// the other answers.
///
/// `servers` carries structured facts only on request: when the request pinned
/// `version` it holds every server's answer for that version, and when an
/// unpinned request named `facts: true` it holds only the server rows (and
/// selected failure lines) the page completely served. Without either, the
/// field is absent.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspDiagnosticsResult {
  pub workspace: String,
  /// The target's model path, or the canonical document identity for a pinned version.
  pub path: String,
  pub version: u64,
  pub page: ReadPage,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub servers: Option<Vec<LspDiagnosticFacts>>,
  /// Complete unpaged per-server answer, present only when requested.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program: Option<ProgramData>,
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
///
/// `facts: true` asks the answer to carry the complete selected rows (or a
/// completely selected failure line, or a completely selected hover section) as
/// structured `servers` facts beside the page. Absent or `false` leaves the
/// response unchanged and carries the page alone.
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
  /// Document line ranges over the rendered Markdown.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
  /// Ask for selected complete rows as structured facts beside the page.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub facts: Option<bool>,
  /// Ask for the complete, unpaged per-server answer as bounded program data.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program_bytes: Option<u64>,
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
/// `path` names the file the server pointed at, which need not be the document
/// that was asked about: relative to the workspace root for a hit inside it, the
/// target-native absolute path for one beside the root. Nothing here is an
/// address a caller has to parse; the fields are already the values a `read` call
/// takes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspLocation {
  pub path: String,
  /// 1-based line, counted in characters.
  pub line: u32,
  /// 1-based column, counted in characters.
  pub column: u32,
}

/// One server's selected location rows, in the server's declared order.
///
/// `locations` carries only the location rows the answer's page completely
/// served, duplicates kept. `error` is set only when the server's failure line
/// was itself completely served by the page.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspServerLocations {
  pub server: String,
  pub locations: Vec<LspLocation>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub error: Option<ProtocolError>,
}

/// Result of `lsp.definition`, `lsp.references`, `lsp.implementation` and
/// `lsp.type_definition`.
///
/// `page` is the one Markdown document: one table per language server that was
/// already tracking the document, in the workspace's declared order, plus a
/// failure section for a server that could not answer. When no server tracks the
/// document the document is empty — nothing is started to answer a query, so an
/// empty page means "ask again after something has opened this file", not
/// "nothing is defined".
///
/// `servers` is present only when the request asked for `facts: true`, and then
/// holds only the server sections with a completely selected row or failure
/// line, in the same order as the document. A heading-only or row-clipped page
/// carries no location for that row.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspLocationsResult {
  pub workspace: String,
  pub path: String,
  pub page: ReadPage,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub servers: Option<Vec<LspServerLocations>>,
  /// Complete unpaged per-server answer, present only when requested.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program: Option<ProgramData>,
}

/// One server's hover facts when the page completely served its section.
///
/// `contents` is the server's flattened hover text and `range` is its span when
/// it named one. A failed server carries `error` instead when its error line
/// was completely served; `contents` is then empty.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspServerHover {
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
///
/// `page` is the one Markdown document: a heading per server, the server's own
/// hover text line for line, and the span it attributed the text to. A
/// `MarkedString`/array answer is joined with blank lines before it is supplied,
/// so the caller reads prose instead of decoding LSP's union.
///
/// `servers` is present only when the request asked for `facts: true`; a server
/// appears only when the page completely served its whole hover section, or its
/// failure line.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspHoverResult {
  pub workspace: String,
  pub path: String,
  pub page: ReadPage,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub servers: Option<Vec<LspServerHover>>,
  /// Complete unpaged per-server answer, present only when requested.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program: Option<ProgramData>,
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
  /// Document line ranges over the rendered Markdown.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
  /// Ask for selected complete rows as structured facts beside the page.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub facts: Option<bool>,
  /// Ask for the complete, unpaged per-server answer as bounded program data.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program_bytes: Option<u64>,
}

/// One symbol a server named.
///
/// `kind` is LSP's own `SymbolKind` number passed through, because a projection
/// that renamed it would have to keep a second copy of that enumeration.
/// `container` is the enclosing symbol for a hierarchical answer; `path` and the
/// position are what a `read` call takes. `path` is relative to the workspace
/// root for a symbol inside it and target-native absolute otherwise.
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

/// One server's selected symbol rows, in the server's declared order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspServerSymbols {
  pub server: String,
  pub symbols: Vec<LspSymbol>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub error: Option<ProtocolError>,
}

/// Result of `lsp.symbols`.
///
/// `page` is the one Markdown document: a table per server, in the workspace's
/// declared order, plus a failure section for a server that could not answer.
///
/// `servers` is present only when the request asked for `facts: true`, and then
/// holds only the server sections with a completely selected row or failure
/// line, in the same order as the document.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspSymbolsResult {
  pub workspace: String,
  /// The document path, or `"*"` for a workspace symbol search.
  pub path: String,
  pub page: ReadPage,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub servers: Option<Vec<LspServerSymbols>>,
  /// Complete unpaged per-server answer, present only when requested.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program: Option<ProgramData>,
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
  /// The file's model path: relative to the workspace root, or the server's own
  /// absolute spelling when the path lies beside that root.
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
  /// Document line ranges over the rendered listing.
  ///
  /// `query` always indexes the server's full action list, never the rendered page.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
  /// Ask for the complete, unpaged action list as bounded program data.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program_bytes: Option<u64>,
}

/// One code action a server offered, as the rendered listing needs it.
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

/// Result of `lsp.code_actions`: the one rendered listing every time, plus what
/// an `apply` actually did.
///
/// The page is the listing: the chosen server's table, or its failure section.
/// `applied` is a receipt about the call, not a second listing, and it is present
/// only when the request asked to apply an action.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspCodeActionsResult {
  pub workspace: String,
  pub path: String,
  pub page: ReadPage,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub applied: Option<LspAppliedAction>,
  /// Complete unpaged action choices and metadata, present only when requested.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program: Option<ProgramData>,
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
///
/// `page` is the reply as one Markdown document: a string result is supplied line
/// for line, and every other JSON value becomes one deterministic fenced JSON
/// block, so a real `null` answer stays distinguishable from a failed call. The
/// method runs exactly once; a document too long for the inline budget is sealed
/// in the caller's result store, and `result_id` names it. `page.next_selector`
/// is a `result.read` selector for that stored document — following it never
/// replays the method.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspRequestResult {
  pub workspace: String,
  pub server: String,
  pub method: String,
  #[ts(type = "unknown")]
  pub result: serde_json::Value,
  pub page: ReadPage,
  /// The sealed result holding the whole document, present only when it did not
  /// fit the inline budget.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub result_id: Option<String>,
  /// Bytes kept by the sealed result, present only with `result_id`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub result_bytes: Option<u64>,
  /// Logical lines in the sealed result, present only with `result_id`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub result_lines: Option<u64>,
  /// Creation time of the sealed result in Unix seconds, present only with
  /// `result_id`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub result_created_s: Option<i64>,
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
  /// Document line ranges over the rendered Markdown.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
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
///
/// `page` is the same facts as one Markdown table: one row per server, ordered by
/// server name, with the lifecycle, whether the handshake finished and the
/// progress windows that are still open.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspStatusResult {
  pub workspace: String,
  pub servers: Vec<LspServerStatus>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub pending_config: Option<Vec<super::workspace::ConfigChange>>,
  pub page: ReadPage,
}

/// `lsp.capabilities` parameters: one workspace, and an optional document path
/// that narrows the answer to the entries that handle that file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspCapabilitiesParams {
  pub workspace: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub path: Option<String>,
  /// Document line ranges over the rendered Markdown.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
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
///
/// `page` is the same facts as one Markdown section per server, ordered by server
/// name: the handshake state in the heading and the `initialize` answer as one
/// fenced JSON block, supplied exactly as the server sent it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LspCapabilitiesResult {
  pub workspace: String,
  pub servers: Vec<LspServerCapabilities>,
  pub page: ReadPage,
}

/// `lsp.reload` parameters.
///
/// `server` names one configured entry; absent or `"*"` reloads every entry the
/// workspace configures. Expiry answers `timeout` with
/// `data.reason: "lsp_reload_in_progress"` while the accepted reload continues.
///
/// `timeout_ms` is the caller's wait budget, separate from the request's
/// `deadline_ms` on purpose: the transport deadline carries headroom past the
/// budget so the structured `timeout` answer still crosses the link, while the
/// node spends exactly the budget the caller asked for. Absent falls back to
/// `deadline_ms`, which is the whole budget for a caller that sends no field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LspReloadParams {
  pub workspace: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub server: Option<String>,
  /// Caller's wait budget in milliseconds; absent spends `deadline_ms` instead.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub timeout_ms: Option<u64>,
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
