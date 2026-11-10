//! Method names and the frozen payload shapes of the M1 and M2a RPC surface.
//!
//! A `request` carries `params` as opaque JSON on the wire; these types are the
//! one place a method's parameters and result are written down. The TypeScript
//! declarations are generated from them ([`crate::export`]), so a field renamed
//! here can only reach the plugin by being regenerated there.
//!
//! Field spelling is deliberately mixed: the wire keeps snake_case for
//! everything this protocol names, and `selectorFallback` keeps the camelCase
//! that the dsh `read` tool already uses. Renames are declared next to the field
//! they apply to so the exception is visible where it is read.
//!
//! M1 covers the per-call surface (`fs.*`, `shell.run`). M2a adds the
//! `workspace.*` family plus the optional `workspace` argument that binds one
//! `fs.*` or `shell.run` call to a named workspace: when `workspace` is absent
//! the M1 absolute-path semantics apply unchanged, so an M1 caller's JSON stays
//! byte-identical.
//!
//! M3a adds the `search.*` pair: `search.glob` lists entries whose root-relative
//! path matches a glob, and `search.grep` reports the lines of matching files
//! that match a regular expression. Both take the same optional `workspace`
//! binding as `fs.*`, so an absolute tree and a workspace subtree are searched
//! through one shape, and both cap their result at
//! [`MAX_SEARCH_RESULTS`] entries.
//!
//! The LSP slice adds `lsp.diagnostics` plus the `lsp` receipts on `fs.write` and
//! `fs.edit` results. A write or edit answers with one receipt per language server
//! that took the new version, all sharing that version; `lsp.diagnostics` asks one
//! or every server tracking the document and answers once per server, so a server
//! that failed is reported next to the servers that published.
//!
//! Format-on-write rides on the same two calls rather than a method of its own: an
//! `fs.write`/`fs.edit` may ask for `format: true`, and the result then carries the
//! one formatting pass a matching server performed, plus the final bytes that pass
//! left behind. Both fields are optional, so a caller that never asks for formatting
//! and a node that never performs it exchange exactly the payloads they always did.
//!
//! The background-jobs slice adds `shell.start` plus the `job.*` family. `shell.start`
//! registers one command as a job and answers immediately with its id; `job.list`,
//! `job.get`, `job.output` and `job.kill` observe and stop it later. A job belongs to
//! the node, not to the link that started it: it keeps running when the link drops and
//! is still listed by the next link, while a restarted weaved answers `gone` because
//! the job ids died with the process. The command's output is one ordered sequence
//! across both pipes, so `job.output` resumes with the `next_seq` it last returned.
//!
//! `fs.image` streams one image's bytes as standard padded base64 `event` frames and
//! then answers with the metadata: path, media type, byte count, chunk count and the
//! version the bytes came from. The media type follows the extension when there is
//! one and the magic number when there is not, and a file whose declared type and
//! content disagree is refused rather than guessed at.
//!
//! The MCP slice adds the `mcp.*` family. `mcp.start`, `mcp.stop` and
//! `mcp.restart` act on selected servers of one workspace and answer with one
//! state each, so a server that failed to start is reported next to the servers
//! that did. `mcp.list` enumerates the tools of servers that are already
//! running, `mcp.describe` returns one tool's own JSON, and `mcp.call` runs one
//! tool. None of them starts a server implicitly: the catalog and the tool
//! description are observations of the current connection instance, so their
//! absence is `mcp_unavailable` rather than a reason to spawn one. Catalog
//! entries and call results are the upstream MCP objects as sent, not a second
//! schema declared here.
//!
//! `mcp.call` and `mcp.resource` are bounded like `shell.run`: `max_bytes` is the
//! inline budget of one answer, an answer that fits answers with the upstream
//! object unchanged in [`McpResult::value`], and a larger one is stored on the
//! node, with `id`, the facts and an [`McpSummary`] in place of the object. Only
//! text blocks enter the stored body; a binary block is named in `facts.parts`.
//!
//! The navigation slice adds `lsp.definition`, `lsp.references` and `lsp.hover`.
//! Every one of them asks only the language servers that already track the
//! document — nothing is started for a query — and answers once per server, so a
//! server that fails leaves the others' answers intact. Positions cross the wire as
//! 1-based characters and are converted to the UTF-16 code units LSP speaks by the
//! node, which reads the document text itself.
//!
//! The resource slice adds `mcp.resources` and `mcp.resource`. `mcp.resources`
//! answers one upstream page per server (with its `next_cursor`) plus that
//! server's templates, which are listed but never expanded. `mcp.resource` reads
//! one URI: text is passed through, and a binary resource is projected as
//! `[Binary content: <mime>, <n> base64 chars]` instead of its
//! bytes. A server that did not declare the `resources` capability answers
//! `mcp_unsupported` rather than an empty list.
//!
//! These are contract shapes only: this module declares and validates them.
//! Weaved answers every method above; whether a given node can is advertised in
//! `hello.capabilities`, so a payload type existing here is never proof that a
//! particular node answers it.
//!
//! The listing slice adds `fs.list`: one directory's immediate entries, sorted by
//! name, with the entry kinds a caller has to tell apart before it opens one.
//! `node.describe` answers one node's full operator-written description, which a
//! listing (`NodeMeta`) only ever summarises.
//!
//! The deletion slice adds `fs.delete`: one entry, or one whole directory tree
//! when `recursive` is set. The node enumerates the tree before removing
//! anything, bounds the walk at [`MAX_DELETE_ENTRIES`], and reports per-entry
//! failures next to the entries that are gone instead of aborting halfway
//! through. A mutation carries no consent field: every write is an ordinary
//! write, and the only guard is the caller's own precondition.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::error::ProtocolError;

/// The baseline RPC method. Protocol behavior, not a node capability.
pub const METHOD_NODE_PING: &str = "node.ping";
/// Report this node's full name and description.
pub const METHOD_NODE_DESCRIBE: &str = "node.describe";
/// Stat one path on the node.
pub const METHOD_FS_STAT: &str = "fs.stat";
/// List one directory's immediate entries.
pub const METHOD_FS_LIST: &str = "fs.list";
/// Read a line range from one file.
pub const METHOD_FS_READ: &str = "fs.read";
/// Create or replace one file under a version precondition.
pub const METHOD_FS_WRITE: &str = "fs.write";
/// Replace text inside one file under a version precondition.
pub const METHOD_FS_EDIT: &str = "fs.edit";
/// Remove one entry, or one directory tree, from the node.
pub const METHOD_FS_DELETE: &str = "fs.delete";
/// Run one command in a fresh shell.
pub const METHOD_SHELL_RUN: &str = "shell.run";
/// Register one command as a background job and answer with its id.
pub const METHOD_SHELL_START: &str = "shell.start";
/// List every job the node still holds.
pub const METHOD_JOB_LIST: &str = "job.list";
/// Report one job's lifecycle state.
pub const METHOD_JOB_GET: &str = "job.get";
/// Read a range of one stored result.
pub const METHOD_RESULT_READ: &str = "result.read";
/// List the results this caller still has on the node.
pub const METHOD_RESULT_LIST: &str = "result.list";
/// Delete one stored result.
pub const METHOD_RESULT_RELEASE: &str = "result.release";
/// Ask for one job to be stopped.
pub const METHOD_JOB_KILL: &str = "job.kill";
/// Stream one image's bytes and report its media type.
pub const METHOD_FS_IMAGE: &str = "fs.image";
/// Register a workspace root and read its declared service configuration.
pub const METHOD_WORKSPACE_OPEN: &str = "workspace.open";
/// Remove a workspace registration without changing its files.
pub const METHOD_WORKSPACE_CLOSE: &str = "workspace.close";
/// Reload a workspace's declared service configuration without changing its root.
pub const METHOD_WORKSPACE_RELOAD: &str = "workspace.reload";
/// Report one workspace's current state.
pub const METHOD_WORKSPACE_STATUS: &str = "workspace.status";
/// List every workspace the node knows.
pub const METHOD_WORKSPACE_LIST: &str = "workspace.list";
/// List entries whose root-relative path matches a glob.
pub const METHOD_SEARCH_GLOB: &str = "search.glob";
/// Report the lines of matching files that match a regular expression.
pub const METHOD_SEARCH_GREP: &str = "search.grep";
/// Report the diagnostics a workspace language server published for one path.
pub const METHOD_LSP_DIAGNOSTICS: &str = "lsp.diagnostics";
/// Ask the language servers tracking one document where a symbol is defined.
pub const METHOD_LSP_DEFINITION: &str = "lsp.definition";
/// Ask the language servers tracking one document where a symbol is referenced.
pub const METHOD_LSP_REFERENCES: &str = "lsp.references";
/// Ask the language servers tracking one document for the symbol at a position.
pub const METHOD_LSP_HOVER: &str = "lsp.hover";
/// Start the selected MCP servers of one workspace.
pub const METHOD_MCP_START: &str = "mcp.start";
/// Stop the selected MCP servers of one workspace.
pub const METHOD_MCP_STOP: &str = "mcp.stop";
/// Replace the selected MCP servers with freshly started processes.
pub const METHOD_MCP_RESTART: &str = "mcp.restart";
/// Enumerate the tools of the selected running MCP servers.
pub const METHOD_MCP_LIST: &str = "mcp.list";
/// Describe one tool of one running, enumerated MCP server.
pub const METHOD_MCP_DESCRIBE: &str = "mcp.describe";
/// Call one tool of one running MCP server.
pub const METHOD_MCP_CALL: &str = "mcp.call";
/// List the resources and resource templates of the selected MCP servers.
pub const METHOD_MCP_RESOURCES: &str = "mcp.resources";
/// Read one resource from one running MCP server.
pub const METHOD_MCP_RESOURCE: &str = "mcp.resource";

/// Every RPC method this protocol version defines.
///
/// A node dispatches exactly this set and nothing else: its own method policy
/// table is checked against this list, so a method added here without a policy (or
/// a policy for a method that does not exist) fails that test instead of reaching
/// production.
pub const METHODS: &[&str] = &[
    METHOD_NODE_PING,
    METHOD_NODE_DESCRIBE,
    METHOD_FS_STAT,
    METHOD_FS_LIST,
    METHOD_FS_READ,
    METHOD_FS_WRITE,
    METHOD_FS_EDIT,
    METHOD_FS_DELETE,
    METHOD_SHELL_RUN,
    METHOD_SHELL_START,
    METHOD_JOB_LIST,
    METHOD_JOB_GET,
    METHOD_JOB_KILL,
    METHOD_RESULT_READ,
    METHOD_RESULT_LIST,
    METHOD_RESULT_RELEASE,
    METHOD_FS_IMAGE,
    METHOD_WORKSPACE_OPEN,
    METHOD_WORKSPACE_CLOSE,
    METHOD_WORKSPACE_RELOAD,
    METHOD_WORKSPACE_STATUS,
    METHOD_WORKSPACE_LIST,
    METHOD_SEARCH_GLOB,
    METHOD_SEARCH_GREP,
    METHOD_LSP_DIAGNOSTICS,
    METHOD_LSP_DEFINITION,
    METHOD_LSP_REFERENCES,
    METHOD_LSP_HOVER,
    METHOD_MCP_START,
    METHOD_MCP_STOP,
    METHOD_MCP_RESTART,
    METHOD_MCP_LIST,
    METHOD_MCP_DESCRIBE,
    METHOD_MCP_CALL,
    METHOD_MCP_RESOURCES,
    METHOD_MCP_RESOURCE,
];

/// Most results one `search.*` call may return.
///
/// A larger `max_results` is a broken request (`bad_frame`), not a clamp: the
/// caller asked for more than the protocol allows, and silently returning less
/// would hide that. A search that reaches this many results stops and reports
/// `truncated`, so `truncated` means "at least `max_results`", not "more".
pub const MAX_SEARCH_RESULTS: u64 = 1000;

/// Most jobs one node retains at a time.
///
/// Admitting a job when every slot is taken evicts the oldest settled job; when
/// nothing has settled yet the node answers `overloaded` instead of growing.
pub const MAX_RETAINED_JOBS: u64 = 64;

/// Inline budget of one result (`X`) when the caller omits `max_bytes`.
///
/// It is one budget for the whole result, not one per channel: a command that
/// prints 30 KiB on each pipe has crossed it. A result within it is answered
/// inline and never gets an id.
pub const DEFAULT_RESULT_BYTES: u64 = 50 * 1024;

/// Bytes one page of a stored result returns when the caller names no budget.
pub const RESULT_PAGE_BYTES: u64 = 256 * 1024;

/// The marker that starts every continuation line of a folded result.
///
/// The node folds a rendered line at its grapheme budget and prefixes each
/// continuation with this marker; the host renders and unfolds with it too, so
/// the marker is part of the result contract rather than a node-local choice.
pub const CONTINUATION_MARK: &str = "↳";

/// Largest image `fs.image` will read, in bytes.
pub const MAX_IMAGE_BYTES: u64 = 8 * 1024 * 1024;
/// Raw bytes per `fs.image` event; each frame carries this many bytes' worth of
/// standard padded base64, independently encoded.
pub const IMAGE_CHUNK_BYTES: u64 = 256 * 1024;

/// Most entries one `fs.delete` call may enumerate.
///
/// The whole target tree is walked before anything is removed, and a tree larger
/// than this is refused as `path_invalid` with `data.reason:
/// "too_many_entries"` without deleting anything: a bound the caller cannot see
/// must not turn into a half-removed tree.
pub const MAX_DELETE_ENTRIES: u32 = 10_000;

/// Most entries one `fs.list` answer carries.
///
/// A directory with more entries is answered with its first
/// [`MAX_LIST_ENTRIES`] names in ascending order and `truncated: true`; `total`
/// still counts every entry, so a caller can tell how much it did not see.
pub const MAX_LIST_ENTRIES: u32 = 2000;

// The image-specific `data.detail` values. Every one of them travels with
// `path_invalid` and `data.reason = "illegal_on_target"`, exactly like the `fs.read`
// details for a non-regular file or non-UTF-8 bytes: the frozen error table has no
// code per image problem, so the code stays the path classification and `detail`
// says what about the file was wrong.

/// `data.detail` for a path that exists but is not a regular file.
pub const DETAIL_NOT_A_REGULAR_FILE: &str = "not_a_regular_file";
/// `data.detail` for bytes that are not UTF-8 text.
pub const DETAIL_NOT_UTF8: &str = "not_utf8";
/// `data.detail` for a line longer than a node will buffer or count.
pub const DETAIL_LINE_TOO_LONG: &str = "line_too_long";
/// `data.detail` for a name containing a NUL byte.
pub const DETAIL_NUL: &str = "nul";
/// `data.detail` for a path that is not absolute.
pub const DETAIL_NOT_ABSOLUTE: &str = "not_absolute";
/// `data.detail` for an existing file with no bytes.
pub const DETAIL_EMPTY: &str = "empty";
/// `data.detail` for a path whose extension is not an image extension.
pub const DETAIL_UNSUPPORTED_IMAGE_TYPE: &str = "unsupported_image_type";
/// `data.detail` for an extension-less file whose content is no known image.
pub const DETAIL_NOT_AN_IMAGE: &str = "not_an_image";
/// `data.detail` for a file whose extension and content name different types.
pub const DETAIL_IMAGE_TYPE_MISMATCH: &str = "image_type_mismatch";
/// `data.detail` for an image larger than [`MAX_IMAGE_BYTES`].
pub const DETAIL_IMAGE_TOO_LARGE: &str = "image_too_large";
/// `data.reason` for a file that changed between the two reads of it.
pub const REASON_FILE_CHANGED: &str = "file_changed";
/// `data.reason` for a job id the node does not hold, including one from before a
/// weaved restart.
pub const REASON_JOB_UNKNOWN: &str = "job_unknown";
/// `data.reason` for refusing to admit a job while every retained job is live.
pub const REASON_JOB_CAPACITY: &str = "job_capacity";
/// `data.reason` for a `job.output` cursor past everything the job produced.
pub const REASON_CURSOR_AHEAD: &str = "cursor_ahead";
/// `data.reason` for a request whose parameters do not fit the method.
pub const REASON_INVALID_PARAMS: &str = "invalid_params";
/// `data.reason` for a line or range selector outside the shared grammar.
pub const REASON_INVALID_SELECTOR: &str = "invalid_selector";
/// `data.reason` for a background task that ended without an answer.
pub const REASON_TASK_FAILED: &str = "task_failed";
/// `data.reason` for a path the OS refused to use for another reason.
pub const REASON_IO_ERROR: &str = "io_error";

/// What kind of entry a path names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    File,
    Directory,
    Other,
}

impl EntryKind {
    /// Every kind, in emitted order.
    pub const ALL: [Self; 3] = [Self::File, Self::Directory, Self::Other];

    /// The wire spelling, which is also the generated TypeScript literal.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::File => "file",
            Self::Directory => "directory",
            Self::Other => "other",
        }
    }
}

/// `node.describe` parameters: the name the caller already resolved.
///
/// The answer always names the node that actually answered, so `name` is the
/// caller's expectation rather than a filter: a caller whose alias resolved to a
/// different machine sees that in `result.name` instead of being served prose
/// from a machine it never addressed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct NodeDescribeParams {
    pub name: String,
}

/// `node.describe` result: the node's own name and the whole operator-written
/// description. A listing (`NodeMeta`) only carries
/// [`crate::MAX_DESCRIPTION_SUMMARY_BYTES`] of it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct NodeDescribeResult {
    /// The name this node declares. It is the answer's own truth, not an echo of
    /// the request, so a mismatch is visible to the caller.
    pub name: String,
    /// The `hello.description` prose, verbatim; empty when the node has none.
    pub description: String,
}

/// `fs.stat` parameters. `path` is a target-native absolute path unless
/// `workspace` names a workspace, in which case it is workspace-relative.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsStatParams {
    pub path: String,
    /// Workspace `path` is relative to; absent keeps `path` absolute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
}

/// `fs.stat` result. `version` is an opaque string the caller echoes back as a
/// precondition; it is never compared or parsed by sigil.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsStatResult {
    /// Canonical target-native absolute path, as weaved resolved it.
    pub path: String,
    pub kind: EntryKind,
    /// Size in bytes. `0` for directories.
    pub size: u64,
    /// Opaque observation token for preconditions; not a timestamp.
    pub version: String,
    /// Modification time in milliseconds since the Unix epoch, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mtime_ms: Option<i64>,
    /// Workspace the node associated with this path, when any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
}

/// What one `fs.list` entry is.
///
/// Deliberately narrower than [`EntryKind`]: a listing tells a caller whether it
/// may descend (`dir`), read (`file`), or is looking at a link it must decide
/// about, and nothing here follows that link.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ListEntryKind {
    File,
    Dir,
    Link,
}

impl ListEntryKind {
    /// Every kind, in emitted order.
    pub const ALL: [Self; 3] = [Self::File, Self::Dir, Self::Link];

    /// The wire spelling, which is also the generated TypeScript literal.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::File => "file",
            Self::Dir => "dir",
            Self::Link => "link",
        }
    }
}

/// `fs.list` parameters: one directory, with the same `workspace`/`path` rules
/// `fs.stat` uses.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsListParams {
    pub path: String,
    /// Workspace `path` is relative to; absent keeps `path` absolute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
}

/// One immediate entry of a listed directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsListEntry {
    /// Entry name, never a path: the caller already knows the directory.
    pub name: String,
    pub kind: ListEntryKind,
    /// Size in bytes for a regular file. Absent for a directory and for a link,
    /// whose own length is not content the caller asked about.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub size: Option<u64>,
}

/// `fs.list` result.
///
/// `entries` is sorted by `name` and carries at most [`MAX_LIST_ENTRIES`] of
/// them; `total` counts every entry in the directory, so `truncated` is exactly
/// `total > entries.len()`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsListResult {
    /// Canonical target-native absolute path of the listed directory.
    pub path: String,
    pub entries: Vec<FsListEntry>,
    /// Number of entries in the directory, not the number returned.
    pub total: u32,
    pub truncated: bool,
}

/// `fs.read` parameters.
///
/// `selector` is the shared line-selector token list — `"100-200"`, `"100-"`,
/// `"-100"`, `"100+20"` and the `"raw"` modifier — and an absent or empty list is
/// the default page. `max_bytes` is the byte budget of that page; zero and absent
/// both mean the node's default.
///
/// `selector_fallback` carries only the raw `:...` suffix of a path the model
/// wrote; weaved tries the literal path first and falls back to the suffix only
/// when the literal path does not exist.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsReadParams {
    pub path: String,
    /// Raw `:...` selector suffix, when the caller split one off.
    #[serde(
        rename = "selectorFallback",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional)]
    pub selector_fallback: Option<String>,
    /// Line ranges, plus `"raw"` to suppress line numbers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub selector: Option<Vec<String>>,
    /// Byte budget for the page; `0` and absent both mean the default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_bytes: Option<u64>,
    /// Workspace `path` is relative to; absent keeps `path` absolute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
}

/// How a read resolved the path it was given.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ReadResolution {
    /// The path was a real file; no selector was applied.
    Literal,
    /// The literal path did not exist and the selector suffix resolved.
    Lines,
}

impl ReadResolution {
    /// Every resolution, in emitted order.
    pub const ALL: [Self; 2] = [Self::Literal, Self::Lines];

    /// The wire spelling, which is also the generated TypeScript literal.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Literal => "literal",
            Self::Lines => "lines",
        }
    }
}

/// `fs.read` result: one page of a file, rendered the way a stored result is.
///
/// `text` is the page: `N:` before each real line unless the selector carried
/// `raw`, every folded continuation of a line on its own line behind `↳`, and a
/// cut only at a whole real line. `last_line` is the last line this page
/// returned, `0` when it returned none; `first_line` is the first line the file
/// holds, which a real file never drops. `next_selector` is present only when
/// the page stopped at its byte budget and whole lines remain unread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsReadResult {
    pub path: String,
    /// The rendered page.
    pub text: String,
    /// First line the file holds.
    pub first_line: u64,
    /// Last line this page returned, or `0` when it returned none.
    pub last_line: u64,
    /// Number of lines in the file, not the number returned.
    pub total_lines: u64,
    /// What to read next, when whole lines remain unread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_selector: Option<Vec<String>>,
    /// The page stopped at its byte budget.
    pub truncated: bool,
    /// Opaque observation token for preconditions.
    pub version: String,
    pub resolved_as: ReadResolution,
    /// Workspace the node associated with this path, when any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
}

/// A condition a write or edit must satisfy before it is applied.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Precondition {
    /// The path must not exist yet.
    Absent,
    /// The path must still be at exactly this version.
    Version { version: String },
    /// The path must still be at the version this connection last read it at.
    ///
    /// The node keeps what each `fs.read` and `fs.image` returned for a bounded
    /// window (ten minutes), keyed by canonical path and scoped to the connection.
    /// `Observed` says "compare against that": the read is the caller's own, so a
    /// write cannot be authorised by a version the caller obtained elsewhere. A
    /// connection that never read an **existing** file answers
    /// `precondition_failed` with `data.reason: "not_observed"`, and one whose last
    /// read is older than the window answers `"watch_expired"`; both mean "read it
    /// again". A path that does not exist yet needs no observation: `Observed` then
    /// creates the file, and fails as `already_exists` if something appears first.
    Observed,
}

/// `fs.write` parameters. The whole file is replaced.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsWriteParams {
    pub path: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub precondition: Option<Precondition>,
    /// Workspace `path` is relative to; absent keeps `path` absolute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
    /// Ask the workspace's language servers to format the new bytes.
    ///
    /// Absent, `null` and `false` all mean the write lands exactly as sent. `true`
    /// adds one `textDocument/formatting` round trip inside the same mutation: the
    /// node writes the given bytes, syncs them, formats them, writes the
    /// formatter's result and syncs that. A formatter that is unsupported, slow or
    /// broken never fails the write and never loses it — the given bytes stay on
    /// disk.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub format: Option<bool>,
}

/// What a write did to the path.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WriteOperation {
    Created,
    Updated,
}

impl WriteOperation {
    /// Every operation, in emitted order.
    pub const ALL: [Self; 2] = [Self::Created, Self::Updated];

    /// The wire spelling, which is also the generated TypeScript literal.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Created => "created",
            Self::Updated => "updated",
        }
    }
}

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

/// `fs.write` result. `before` is `null` when the file did not exist.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct FsWriteResult {
    pub path: String,
    pub operation: WriteOperation,
    /// Version of the file after the write, for the next precondition.
    pub version: String,
    /// Previous contents; `null` when the write created the file.
    pub before: Option<String>,
    /// Final contents: what was written, or the formatter's result on top of it.
    pub after: String,
    /// Workspace the node associated with this path, when any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
    /// Receipts for the language servers this new version is queued for.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub lsp: Vec<LspSync>,
    /// The formatting pass this write asked for, when a server could perform one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub format: Option<LspFormat>,
}

/// `fs.edit` parameters. The whole file is read, edited and written back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsEditParams {
    pub path: String,
    pub old_string: String,
    pub new_string: String,
    pub replace_all: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub precondition: Option<Precondition>,
    /// Workspace `path` is relative to; absent keeps `path` absolute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
    /// Ask the workspace's language servers to format the edited file.
    ///
    /// The same contract as [`FsWriteParams::format`]: the edit lands first, the
    /// formatter's result is written afterwards when it differs, and no formatting
    /// outcome can turn a successful edit into a failed one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub format: Option<bool>,
}

/// `fs.edit` result. `before` and `after` are the whole file, not the delta.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct FsEditResult {
    pub path: String,
    /// Version of the file after the edit, for the next precondition.
    pub version: String,
    /// How many occurrences were replaced.
    pub replacements: u64,
    pub before: String,
    /// Final contents: the edited file, or the formatter's result on top of it.
    pub after: String,
    /// Workspace the node associated with this path, when any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
    /// Receipts for the language servers this new version is queued for.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub lsp: Vec<LspSync>,
    /// The formatting pass this edit asked for, when a server could perform one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub format: Option<LspFormat>,
}

/// What one removed entry was.
///
/// A symlink is reported as [`DeletedKind::Link`] and was itself removed: the
/// link is the entry, so deleting one never resolves, follows or touches what it
/// names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DeletedKind {
    File,
    Dir,
    Link,
}

impl DeletedKind {
    /// Every kind, in emitted order.
    pub const ALL: [Self; 3] = [Self::File, Self::Dir, Self::Link];

    /// The wire spelling, which is also the generated TypeScript literal.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::File => "file",
            Self::Dir => "dir",
            Self::Link => "link",
        }
    }
}

/// `fs.delete` parameters. The path names one entry; `recursive` widens it to the
/// whole tree below a directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsDeleteParams {
    pub path: String,
    /// Remove a directory and everything below it.
    ///
    /// Absent, `null` and `false` all mean "one entry": a file, a symlink, or a
    /// directory that is already empty. A non-empty directory without this flag is
    /// refused as `path_invalid` with `data.reason: "not_empty"`, and nothing is
    /// removed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub recursive: Option<bool>,
    /// Workspace `path` is relative to; absent keeps `path` absolute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
}

/// One entry the node removed, as it saw it before removal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct DeletedEntry {
    /// Canonical target-native absolute path of the removed entry.
    pub path: String,
    pub kind: DeletedKind,
    /// Size in bytes for a regular file; absent for a directory or a symlink,
    /// whose own bytes are not content the caller asked about.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub bytes: Option<u64>,
}

/// One entry the node did not remove, and why.
///
/// A failure is reported next to the entries that were removed rather than
/// aborting the call: a tree that is partly gone is described as it is, and the
/// caller can retry exactly the paths named here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct DeleteFailure {
    /// Canonical target-native absolute path that stayed in place.
    pub path: String,
    /// Why it was not removed, in the node's own words.
    pub reason: String,
}

/// `fs.delete` result.
///
/// `deleted` lists every entry that is gone, deepest first, and `count` is its
/// length: a directory appears once it is empty, after the entries that were
/// inside it. `failed` lists what was left behind. A refused call — a missing
/// path, a non-empty directory without `recursive`, or a tree over
/// [`MAX_DELETE_ENTRIES`] — removes nothing and fails as a whole instead of
/// answering here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsDeleteResult {
    /// Canonical target-native absolute path of the requested entry.
    pub path: String,
    pub deleted: Vec<DeletedEntry>,
    /// Number of entries removed, equal to `deleted.len()`.
    pub count: u32,
    pub failed: Vec<DeleteFailure>,
    /// Workspace the node associated with this path, when any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
}

/// Which shell runs a command. The node must advertise it in `hello.shells`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ShellKind {
    Bash,
    Sh,
    Zsh,
    Fish,
    Pwsh,
    Cmd,
}

impl ShellKind {
    /// Every shell, in emitted order.
    pub const ALL: [Self; 6] = [
        Self::Bash,
        Self::Sh,
        Self::Zsh,
        Self::Fish,
        Self::Pwsh,
        Self::Cmd,
    ];

    /// The wire spelling, which is also the generated TypeScript literal.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Bash => "bash",
            Self::Sh => "sh",
            Self::Zsh => "zsh",
            Self::Fish => "fish",
            Self::Pwsh => "pwsh",
            Self::Cmd => "cmd",
        }
    }

    /// Parse a configured family name.
    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|shell| shell.as_str() == name)
    }
}

/// Why a result is not the whole of what its producer wrote.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum IncompleteReason {
    /// The output crossed the node's stop threshold and the command was cancelled.
    Ceiling,
    /// The link or the node lost the command.
    Disconnect,
    /// Bytes were not decodable as UTF-8, so the text is not a faithful copy.
    Decode,
    /// The node stopped while the result was still open.
    NodeShutdown,
}

impl IncompleteReason {
    /// Every reason, in emitted order.
    pub const ALL: [Self; 4] = [
        Self::Ceiling,
        Self::Disconnect,
        Self::Decode,
        Self::NodeShutdown,
    ];

    /// The wire spelling, which is also the generated TypeScript literal.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ceiling => "ceiling",
            Self::Disconnect => "disconnect",
            Self::Decode => "decode",
            Self::NodeShutdown => "node-shutdown",
        }
    }
}

/// What one part of a result was.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum FactPartKind {
    Text,
    Structured,
    Image,
    Audio,
    Resource,
}

impl FactPartKind {
    /// Every kind, in emitted order.
    pub const ALL: [Self; 5] = [
        Self::Text,
        Self::Structured,
        Self::Image,
        Self::Audio,
        Self::Resource,
    ];

    /// The wire spelling, which is also the generated TypeScript literal.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Structured => "structured",
            Self::Image => "image",
            Self::Audio => "audio",
            Self::Resource => "resource",
        }
    }
}

/// One part of a result that was not plain text.
///
/// `stored` says whether the part's bytes are in the result file. A binary part is
/// never stored there: it is named here and travels as an attachment, so a reader
/// knows it existed and how big it was.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FactPart {
    /// Position in the response, from 0.
    pub index: u64,
    pub kind: FactPartKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mime: Option<String>,
    pub bytes: u64,
    pub stored: bool,
}

/// What actually happened to one result.
///
/// The facts are the honest half of an answer: the tail is only the suffix the node
/// could afford to hand over, and these numbers say how much it is not showing.
/// They appear identically in the value and in the text a caller renders, so a
/// model reading either one knows whether it saw everything.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Facts {
    /// Folded bytes the producer wrote, whether or not they are still stored.
    ///
    /// A page read from storage reports what the file holds here, because the
    /// number of bytes a compaction dropped is not a fact the file kept;
    /// `head_dropped` and `partial_first_line` are what say the text is not the
    /// whole of it.
    pub bytes_seen: u64,
    /// Bytes the result still holds.
    pub bytes_kept: u64,
    /// Highest line number the result holds, dropped lines included.
    pub total_lines: u64,
    /// Whole lines were dropped from the head to stay within the retention budget.
    pub head_dropped: bool,
    /// The first line the result holds is only the tail of a larger line.
    pub partial_first_line: bool,
    /// The producer reached its own end.
    ///
    /// `head_dropped` and `partial_first_line` say whether lines were given up to
    /// stay within the retention budget: a result can be complete as a *producer*
    /// and still be missing its first line.
    pub source_complete: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub incomplete_reason: Option<IncompleteReason>,
    /// The process exit code, when it ended with one and a caller asked for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub exit_code: Option<i32>,
    /// The signal that ended the process, when one did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub signal: Option<String>,
    /// Wall-clock milliseconds the command ran.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub duration_ms: Option<u64>,
    /// Every non-text part of the result, in response order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<FactPart>,
}

/// `shell.run` parameters. `workdir` is required and is a target-native path
/// unless `workspace` names a workspace, in which case it is relative to it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellRunParams {
    /// Shell family to run. Absent lets the node pick its own OS default
    /// (`pwsh` on Windows, `bash` everywhere else), and the result names the
    /// family it actually used in `resolved_as`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub shell: Option<ShellKind>,
    pub command: String,
    pub workdir: String,
    /// Relative budget for the command itself, in milliseconds.
    pub timeout_ms: u64,
    /// Workspace `workdir` is relative to; absent keeps `workdir` absolute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
    /// Inline budget of the whole result (`X`). Absent means
    /// [`DEFAULT_RESULT_BYTES`]. A result that crosses it is also stored, under
    /// the `id` the answer carries.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_bytes: Option<u64>,
}

/// `shell.run` result.
///
/// The two channels come back as the tail of each one — the suffix of what the
/// node kept, folded the way a read shows it — plus the facts a caller needs to
/// describe the result honestly. `id` is present only when the result crossed its
/// inline budget: a small result is answered whole and has nothing to read later.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellRunResult {
    /// The shell family that actually ran the command.
    pub resolved_as: ShellKind,
    /// The suffix of each channel, folded and terminated by a newline per line.
    pub tail: ShellTail,
    /// The stored result, present only when the output crossed `max_bytes`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub id: Option<String>,
    pub facts: Facts,
}

/// The tail of one shell result: one folded suffix per channel.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellTail {
    pub stdout: String,
    pub stderr: String,
}

/// `shell.start` parameters.
///
/// The spawn half of `shell.run` without a command budget: a background job runs
/// until it ends by itself or a `job.kill` stops its process group. `workdir` is a
/// target-native path unless `workspace` names a workspace, in which case it is
/// relative to that registered root, exactly as for `shell.run`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellStartParams {
    /// Shell family to run. Absent lets the node pick its own OS default
    /// (`pwsh` on Windows, `bash` everywhere else), and the result names the
    /// family it actually used in `resolved_as`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub shell: Option<ShellKind>,
    pub command: String,
    pub workdir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
    /// Inline budget of the whole result (`X`). A background result always has a
    /// file, so this only bounds the part a reader is handed inline.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_bytes: Option<u64>,
}

/// `shell.start` result: the job that now owns the command, and where it runs.
///
/// `id` is the result the job writes — the same name `result.read` and
/// `job_finished` use. It exists before the first byte does, so a job can be read
/// while it runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellStartResult {
    /// The shell family the job actually runs.
    pub resolved_as: ShellKind,
    /// The stored result the job appends to.
    pub id: String,
    /// Canonical target-native absolute working directory of the job.
    pub workdir: String,
}

/// Lifecycle state of one background job.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum JobStatus {
    /// The process group is alive.
    Running,
    /// A kill was requested; the group is being stopped or its pipes drained.
    Stopping,
    /// The command exited with status 0 on its own.
    Completed,
    /// The command ended because it was killed.
    Killed,
    /// The command exited non-zero, ended on a signal, or could not be spawned.
    Failed,
}

impl JobStatus {
    /// Every status, in emitted order.
    pub const ALL: [Self; 5] = [
        Self::Running,
        Self::Stopping,
        Self::Completed,
        Self::Killed,
        Self::Failed,
    ];

    /// The wire spelling, which is also the generated TypeScript literal.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Stopping => "stopping",
            Self::Completed => "completed",
            Self::Killed => "killed",
            Self::Failed => "failed",
        }
    }

    /// True once the job can no longer run: it has output but will produce no more.
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Killed | Self::Failed)
    }
}

/// One job as the node reports it.
///
/// `id` is the job's result: the same name `shell.start` answered with, the same
/// name `result.read` pages, and the same name `job_finished` carries. `kind` is
/// the shell that runs the command and `label` is the command text as the caller
/// gave it: the node does not rewrite either. `started_at` and `finished_at` are
/// Unix epoch milliseconds. `detail` is human-readable text that describes how a
/// failed or killed job ended, and is never machine-parsed. `bytes` and `lines`
/// are the stored result's size and last line number, so a caller can decide to
/// read without a second call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct JobInfo {
    pub id: String,
    pub kind: ShellKind,
    pub label: String,
    pub status: JobStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub detail: Option<String>,
    pub started_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub finished_at: Option<i64>,
    /// Bytes the stored result holds.
    pub bytes: u64,
    /// Highest line number the stored result holds.
    pub lines: u64,
    /// The exit code, once the command ended with one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub exit_code: Option<i32>,
}

/// `job.list` result, oldest admission first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct JobListResult {
    pub jobs: Vec<JobInfo>,
}

/// Parameters of `job.get`: the job's result id alone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct JobGetParams {
    pub id: String,
}

/// `job.kill` parameters. `reason` is audit text; the node stops the group either way.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct JobKillParams {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<String>,
}

/// What a kill request did to one job.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum JobKillOutcome {
    /// The group was asked to stop; the job will settle as `killed`.
    CancellationRequested,
    /// The job had already settled; nothing was signalled.
    AlreadyFinished,
}

impl JobKillOutcome {
    /// Every outcome, in emitted order.
    pub const ALL: [Self; 2] = [Self::CancellationRequested, Self::AlreadyFinished];

    /// The wire spelling, which is also the generated TypeScript literal.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::CancellationRequested => "cancellation-requested",
            Self::AlreadyFinished => "already-finished",
        }
    }
}

/// `job.kill` result: what this call did, and the job's state afterwards.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct JobKillResult {
    pub outcome: JobKillOutcome,
    pub job: JobInfo,
}

/// `result.read` parameters.
///
/// `id` is the name `shell` or `shell.start` answered with. `selector` is the same
/// token list a file read takes; absent means `["1-300"]`. `max_bytes` bounds this
/// page, and a page never cuts inside a real line unless the line alone is larger
/// than the whole budget.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ResultReadParams {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub selector: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_bytes: Option<u64>,
}

/// `result.read` result: one page of a stored result.
///
/// `next_selector` is the selector for what this page did not return; it is absent
/// when everything selected was returned. `truncated` says the page stopped at
/// `max_bytes`, and a page that stopped inside its very first line has no selector
/// for the rest of that line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ResultReadResult {
    pub text: String,
    /// `l` of the first line the result still holds.
    pub first_line: u64,
    /// `l` of the last line this page returned, or 0 when it returned none.
    pub last_line: u64,
    /// Highest `l` the result ever held, dropped lines included.
    pub total_lines: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_selector: Option<Vec<String>>,
    pub truncated: bool,
    /// The result has an `end` record: no producer can append to it any more.
    pub closed: bool,
    pub facts: Facts,
}

/// One stored result, as a listing reports it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ResultInfo {
    pub id: String,
    pub bytes: u64,
    pub lines: u64,
    /// Unix epoch seconds, from the result's `meta` record.
    pub created_s: i64,
    /// Unix epoch seconds of the last read, from the file's mtime.
    pub last_read_s: i64,
    /// The result is closed: no producer can append to it any more.
    pub closed: bool,
}

/// `result.list` result, oldest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ResultListResult {
    pub results: Vec<ResultInfo>,
}

/// `result.release` parameters: the result to delete.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ResultReleaseParams {
    pub id: String,
}

/// `result.release` result. Releasing an already released result is not an error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ResultReleaseResult {
    /// Whether this call removed the file.
    pub released: bool,
}

/// `fs.image` parameters. `path` follows the `fs.*` rule: a target-native absolute
/// path when `workspace` is absent, and a path relative to that workspace otherwise.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsImageParams {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
}

/// The four image types `fs.image` serves, as media-type strings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum ImageMediaType {
    #[serde(rename = "image/png")]
    Png,
    #[serde(rename = "image/jpeg")]
    Jpeg,
    #[serde(rename = "image/webp")]
    Webp,
    #[serde(rename = "image/gif")]
    Gif,
}

impl ImageMediaType {
    /// Every media type, in emitted order.
    pub const ALL: [Self; 4] = [Self::Png, Self::Jpeg, Self::Webp, Self::Gif];

    /// The wire spelling, which is also the generated TypeScript literal.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Webp => "image/webp",
            Self::Gif => "image/gif",
        }
    }
}

/// `fs.image` result, sent after exactly `chunks` `image` events.
///
/// `bytes` is the file's size and `chunks` its length divided by
/// [`IMAGE_CHUNK_BYTES`], rounded up, so a caller can tell that it reassembled the
/// whole file. `version` is the opaque observation token of the bytes that were
/// streamed: a file that changed between the two reads of it is refused instead.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FsImageResult {
    pub path: String,
    pub media_type: ImageMediaType,
    pub bytes: u64,
    pub chunks: u64,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
}

/// Lifecycle state of one workspace on the node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceStatus {
    /// Known but not running; no process is held for it.
    Stopped,
    /// Running with every configured service up.
    Running,
    /// Running, but at least one service failed to start or died.
    Degraded,
}

impl WorkspaceStatus {
    /// Every status, in emitted order.
    pub const ALL: [Self; 3] = [Self::Stopped, Self::Running, Self::Degraded];

    /// The wire spelling, which is also the generated TypeScript literal.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stopped => "stopped",
            Self::Running => "running",
            Self::Degraded => "degraded",
        }
    }
}

/// One LSP or MCP server a workspace manages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceService {
    /// Server name as the workspace configuration spells it.
    pub server: String,
    pub status: WorkspaceStatus,
}

/// Whether a workspace's execution environment was resolved or deliberately
/// skipped for this registration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum EnvironmentStatus {
    /// `direnv export json` succeeded and its environment is available to
    /// child processes of this workspace.
    Resolved,
    /// No environment resolution ran: direnv is disabled, the workspace opted
    /// out, or the open explicitly skipped it.
    Skipped,
}

impl EnvironmentStatus {
    pub const ALL: [Self; 2] = [Self::Resolved, Self::Skipped];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Resolved => "resolved",
            Self::Skipped => "skipped",
        }
    }
}

/// The environment result carried by a workspace registration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceEnvironment {
    /// Whether direnv is active for this workspace.
    pub direnv: bool,
    pub status: EnvironmentStatus,
}

/// One workspace as the node reports it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceInfo {
    /// Unique workspace name; the selector `fs.*` and `shell.run` accept.
    pub name: String,
    /// Canonical target-native root directory of the workspace.
    pub path: String,
    pub status: WorkspaceStatus,
    /// Language servers configured for the workspace.
    pub lsp: Vec<WorkspaceService>,
    /// MCP servers configured for the workspace.
    pub mcp: Vec<WorkspaceService>,
    /// Environment resolution for this registration, when one was considered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub environment: Option<WorkspaceEnvironment>,
}

/// `workspace.open` parameters. Reusing a registered name or canonical root is
/// rejected as `ws_name_taken` or `ws_path_taken`; open is not idempotent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceOpenParams {
    /// Target-native root directory of the workspace.
    pub path: String,
    /// Explicit name; absent lets the node derive one from `path`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub name: Option<String>,
    /// Whether to resolve direnv for this open. Absent means `true`; `false`
    /// registers the workspace with the base environment, for repair.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub direnv: Option<bool>,
    /// Requested direnv budget in milliseconds. The node caps it at its own
    /// configured limit; it never exceeds 300000.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub timeout_ms: Option<u64>,
}

/// Parameters of `workspace.close`, `workspace.reload` and
/// `workspace.status`: the workspace `name` alone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceNameParams {
    pub name: String,
}

/// `workspace.list` result. `open`, `close`, `reload` and `status` all answer
/// with a single [`WorkspaceInfo`] instead.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceListResult {
    pub workspaces: Vec<WorkspaceInfo>,
}

/// `search.glob` parameters.
///
/// `path` is the root the walk starts at: a target-native absolute directory, or
/// a directory relative to `workspace` when that is set. `pattern` is a glob over
/// the root-relative path, spelled with `/` separators, so `src/**/*.ts` means
/// the same thing on every target; a pattern with no `/` at all matches the
/// basename at any depth, so `*.rs` means the same as `**/*.rs`. A pattern that is
/// absolute, carries a NUL byte or any `..` segment is a broken request: each of
/// those is a way to mean something other than "below this root".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SearchGlobParams {
    pub path: String,
    pub pattern: String,
    /// Workspace `path` is relative to; absent keeps `path` absolute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
    /// Maximum matches to return; must be in `1..=`[`MAX_SEARCH_RESULTS`].
    pub max_results: u64,
}

/// One entry `search.glob` matched. `path` is the target-native absolute path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SearchPathMatch {
    pub path: String,
    pub kind: EntryKind,
}

/// `search.glob` result. `path` is the canonical root the walk started at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SearchGlobResult {
    pub path: String,
    /// Matches ordered by `path`.
    pub matches: Vec<SearchPathMatch>,
    /// The walk stopped at `max_results`; more entries may match.
    pub truncated: bool,
    /// Workspace the node associated with `path`, when any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
}

/// `search.grep` parameters.
///
/// `path` is a target-native absolute file or directory, or one relative to
/// `workspace` when that is set. `pattern` is a Rust regular expression matched
/// against one line at a time; an empty pattern or one that does not compile is a
/// broken request. A file whose bytes are not UTF-8 text, or that contains a NUL
/// byte, is skipped as binary rather than reported line by line.
///
/// `include` narrows which files are read, using the same root-relative glob
/// rules as [`SearchGlobParams::pattern`]: a positive pattern only, so `*.rs`
/// means every Rust file at any depth and `crates/*/src` means that shape below
/// the root. It is a filter, never an escape: it cannot reach outside the root.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SearchGrepParams {
    pub path: String,
    pub pattern: String,
    /// Root-relative glob selecting the files to read; absent reads every file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub include: Option<String>,
    /// Workspace `path` is relative to; absent keeps `path` absolute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
    /// Maximum line matches to return; must be in `1..=`[`MAX_SEARCH_RESULTS`].
    pub max_results: u64,
    /// Match using Unicode simple case folding; absent means case-sensitive.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ignore_case: Option<bool>,
}

/// One matching line of one file. `path` is the target-native absolute path,
/// `line` is 1-based, and `text` is the line without either terminator, so a
/// CRLF file's `\r` is not part of it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SearchLineMatch {
    pub path: String,
    pub line: u64,
    pub text: String,
}

/// `search.grep` result. `path` is the canonical root the walk started at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SearchGrepResult {
    pub path: String,
    /// Matches ordered by `path`, then by `line`.
    pub matches: Vec<SearchLineMatch>,
    /// The search stopped at `max_results`; more lines may match.
    pub truncated: bool,
    /// Workspace the node associated with `path`, when any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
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
}

/// Parameters of `mcp.start`, `mcp.stop`, `mcp.restart` and `mcp.list`: one
/// workspace and which of its configured MCP servers are selected.
///
/// `servers` absent means every server the workspace configures; an empty array
/// means none, which is a successful call that changes nothing. The two are
/// different requests, so the field distinguishes "all" from "none" instead of
/// collapsing both into an empty list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct McpServersParams {
    /// Workspace whose MCP servers are selected.
    pub workspace: String,
    /// Servers to act on, by their configured names; absent selects every one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub servers: Option<Vec<String>>,
}

/// One MCP server's state after `mcp.start`, `mcp.stop` or `mcp.restart`.
///
/// `status` is the same [`WorkspaceStatus`] a workspace reports for its MCP
/// servers. `error` is per server, so one server that failed to start or stop is
/// reported next to the servers whose calls succeeded, and the others' results
/// stay intact.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpServerState {
    pub server: String,
    pub status: WorkspaceStatus,
    /// Why this server did not reach the requested state; absent on success.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<ProtocolError>,
}

/// `mcp.start`, `mcp.stop` and `mcp.restart` result: one state per selected
/// server, in the order the workspace configures them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpLifecycleResult {
    pub workspace: String,
    pub servers: Vec<McpServerState>,
}

/// One running MCP server's enumerated tool catalog.
///
/// `tools` holds that server's own `tools/list` `Tool` objects unchanged, so
/// `name`, `description`, `inputSchema` and every field this crate has never
/// heard of reach the caller verbatim. There is no second, hand-maintained MCP
/// schema here: the catalog is the upstream's JSON.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpServerTools {
    pub server: String,
    // The server's own `tools/list` objects, passed through untyped.
    #[ts(type = "Array<unknown>")]
    pub tools: Vec<serde_json::Value>,
}

/// `mcp.list` result: one catalog per selected server that is running.
///
/// A server that enumerated zero tools is a valid empty catalog, distinct from a
/// server that was never enumerated; `mcp.list` never starts a stopped server,
/// so naming one is `mcp_unavailable` rather than an implicit start.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpListResult {
    pub workspace: String,
    pub servers: Vec<McpServerTools>,
}

/// Parameters of `mcp.describe`: the one tool whose full description is wanted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct McpToolParams {
    /// Workspace whose MCP server holds the tool.
    pub workspace: String,
    /// Configured server name.
    pub server: String,
    /// Tool name as the server's catalog spells it.
    pub tool: String,
}

/// Parameters of `mcp.call`: the tool to run and the arguments to run it with.
///
/// `arguments` is the JSON object the tool's `inputSchema` describes, passed
/// through as given; absent means `{}`, so a tool that takes no arguments needs
/// no empty object on the wire. A tool-level `isError` result is still a
/// successful call — it is the upstream's answer, not a transport failure.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpCallParams {
    /// Workspace whose MCP server holds the tool.
    pub workspace: String,
    /// Configured server name.
    pub server: String,
    /// Tool name as the server's catalog spells it.
    pub tool: String,
    /// The tool's own argument object; read as `{}` when absent.
    #[serde(default)]
    #[ts(type = "Record<string, unknown>", optional = nullable)]
    pub arguments: serde_json::Map<String, serde_json::Value>,
    /// Inline budget of the whole answer (`X`). Absent means
    /// [`DEFAULT_RESULT_BYTES`]. An answer that crosses it is stored on the node,
    /// under the `id` the result carries, and `value` becomes its summary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_bytes: Option<u64>,
}

/// Parameters of `mcp.resources`: one workspace, which of its servers, and where
/// in the upstream's own pagination to continue.
///
/// `cursor` is the `next_cursor` a previous answer carried, passed back verbatim;
/// absent starts at the first page. Templates are listed only on that first page,
/// because they are a description of the server's URI space rather than a list to
/// page through.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct McpResourcesParams {
    /// Workspace whose MCP servers are asked.
    pub workspace: String,
    /// Servers to ask, by their configured names; absent selects every one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub servers: Option<Vec<String>>,
    /// Upstream cursor from a previous `next_cursor`; absent asks the first page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cursor: Option<String>,
}

/// One server's resource page.
///
/// `resources` and `templates` are the server's own `resources/list` and
/// `resources/templates/list` objects, unchanged. A template is listed, never
/// expanded: the caller decides which URI to build and read. `next_cursor` is the
/// upstream's own cursor for the next page and absent on the last page.
///
/// `error` is per server. A server that did not declare the `resources`
/// capability answers `mcp_unsupported` here instead of an empty list, so "this
/// server has no resources" and "this server cannot list resources" stay
/// distinguishable.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpServerResources {
    pub server: String,
    // The server's own `resources/list` objects, passed through untyped.
    #[ts(type = "Array<unknown>")]
    pub resources: Vec<serde_json::Value>,
    // The server's own `resources/templates/list` objects, passed through untyped.
    #[ts(type = "Array<unknown>")]
    pub templates: Vec<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<ProtocolError>,
}

/// `mcp.resources` result: one page per selected server that is running.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpResourcesResult {
    pub workspace: String,
    pub servers: Vec<McpServerResources>,
}

/// Parameters of `mcp.resource`: one resource URI of one server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct McpResourceParams {
    /// Workspace whose MCP server holds the resource.
    pub workspace: String,
    /// Configured server name.
    pub server: String,
    /// The resource URI exactly as the server listed it, or as a template expands it.
    pub uri: String,
    /// Inline budget of the whole answer (`X`). Absent means
    /// [`DEFAULT_RESULT_BYTES`]. An answer that crosses it is stored on the node,
    /// under the `id` the result carries, and `value` becomes its summary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub max_bytes: Option<u64>,
}

/// One part of a resource's contents.
///
/// Text is passed through as the server sent it. A binary part is never returned
/// as base64: `text` carries one placeholder line,
/// `[Binary content: <mime>, <n> base64 chars]`, so a caller can
/// tell what it did not get and how large it was without decoding a payload this
/// protocol does not carry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct McpResourceContents {
    pub uri: String,
    /// The MCP spelling, kept in camelCase like the rest of the upstream's own
    /// field names (`selectorFallback` is the other one).
    #[serde(rename = "mimeType", default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub text: Option<String>,
}

/// `mcp.resource` result: one server's contents for one URI.
///
/// This is the `value` shape of a [`McpResult`]: the node builds it, and a fitting
/// answer returns it unchanged.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpResourceResult {
    pub server: String,
    pub contents: Vec<McpResourceContents>,
}

/// What one `mcp.call` or `mcp.resource` answers.
///
/// `value` is the upstream's own answer, unchanged, when it fit the caller's inline
/// budget: the recorded `CallToolResult` for a call, and a [`McpResourceResult`] for
/// a resource. An answer that crossed that budget is stored on the node instead:
/// `id` addresses it, `facts.parts` says which blocks it holds, and `value` becomes
/// the [`McpSummary`] because the upstream object itself is no longer inline.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct McpResult {
    /// The upstream's own answer, or its [`McpSummary`] once it was stored.
    #[ts(type = "unknown")]
    pub value: serde_json::Value,
    /// The stored result, present only when the answer crossed `max_bytes`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub id: Option<String>,
    /// What the answer held, including one entry per content block.
    pub facts: Facts,
}

/// What a stored MCP answer puts in `value` in place of the upstream result.
///
/// The upstream object is not inlined any more, so this is the honest half: the
/// text tail the node kept, how much the upstream sent, whether the whole of it is
/// readable through `result`, and every content block in response order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct McpSummary {
    /// The text tail the node kept inline; the rest is readable through `result`.
    pub result: String,
    /// Payload bytes the upstream's answer carried, across every block. A binary
    /// block counts its decoded bytes, not its base64 spelling.
    pub bytes: u64,
    /// The stored result holds every byte of text the answer carried.
    pub complete: bool,
    /// Every content block, in response order.
    pub parts: Vec<FactPart>,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::error::{ErrorCode, ProtocolError};

    fn to_json<T: Serialize>(value: T) -> serde_json::Value {
        serde_json::to_value(value).expect("sample serialises")
    }

    #[test]
    fn method_names_are_the_frozen_rpc_surface() {
        assert_eq!(METHOD_NODE_PING, "node.ping");
        assert_eq!(METHOD_FS_STAT, "fs.stat");
        assert_eq!(METHOD_FS_READ, "fs.read");
        assert_eq!(METHOD_FS_WRITE, "fs.write");
        assert_eq!(METHOD_FS_EDIT, "fs.edit");
        assert_eq!(METHOD_FS_DELETE, "fs.delete");
        assert_eq!(METHOD_SHELL_RUN, "shell.run");
        assert_eq!(METHOD_WORKSPACE_OPEN, "workspace.open");
        assert_eq!(METHOD_WORKSPACE_CLOSE, "workspace.close");
        assert_eq!(METHOD_WORKSPACE_RELOAD, "workspace.reload");
        assert_eq!(METHOD_WORKSPACE_STATUS, "workspace.status");
        assert_eq!(METHOD_WORKSPACE_LIST, "workspace.list");
        assert_eq!(METHOD_SEARCH_GLOB, "search.glob");
        assert_eq!(METHOD_SEARCH_GREP, "search.grep");
        assert_eq!(METHOD_LSP_DIAGNOSTICS, "lsp.diagnostics");
        assert_eq!(METHOD_MCP_START, "mcp.start");
        assert_eq!(METHOD_MCP_STOP, "mcp.stop");
        assert_eq!(METHOD_MCP_RESTART, "mcp.restart");
        assert_eq!(METHOD_MCP_LIST, "mcp.list");
        assert_eq!(METHOD_MCP_DESCRIBE, "mcp.describe");
        assert_eq!(METHOD_MCP_CALL, "mcp.call");
        assert_eq!(MAX_SEARCH_RESULTS, 1_000);
    }

    #[test]
    fn stat_shapes_use_snake_case_and_omit_an_unknown_mtime() {
        assert_eq!(
            to_json(FsStatParams {
                path: "/home/dev/proj/src/a.ts".to_string(),
                workspace: None,
            }),
            json!({ "path": "/home/dev/proj/src/a.ts" })
        );
        assert_eq!(
            to_json(FsStatResult {
                path: "/home/dev/proj/src/a.ts".to_string(),
                kind: EntryKind::File,
                size: 42,
                version: "v1".to_string(),
                mtime_ms: None,
                workspace: None,
            }),
            json!({
                "path": "/home/dev/proj/src/a.ts",
                "kind": "file",
                "size": 42,
                "version": "v1",
            })
        );
        assert_eq!(
            to_json(FsStatResult {
                path: "/home/dev/proj".to_string(),
                kind: EntryKind::Directory,
                size: 0,
                version: "v2".to_string(),
                mtime_ms: Some(1_761_800_000_000),
                workspace: None,
            }),
            json!({
                "path": "/home/dev/proj",
                "kind": "directory",
                "size": 0,
                "version": "v2",
                "mtime_ms": 1_761_800_000_000i64,
            })
        );
        assert_eq!(to_json(EntryKind::Other), json!("other"));
    }

    #[test]
    fn list_shapes_carry_names_kinds_and_sizes() {
        // A listing is one directory plus its immediate entries, so the params
        // are the same `workspace`/`path` pair `fs.stat` takes.
        assert_eq!(
            to_json(FsListParams {
                path: "/home/dev/proj/src".to_string(),
                workspace: None,
            }),
            json!({ "path": "/home/dev/proj/src" })
        );
        assert_eq!(
            to_json(FsListParams {
                path: "src".to_string(),
                workspace: Some("proj".to_string()),
            }),
            json!({ "path": "src", "workspace": "proj" })
        );

        // `size` is a regular file's own bytes; a directory and a link have none.
        assert_eq!(
            to_json(FsListEntry {
                name: "a.ts".to_string(),
                kind: ListEntryKind::File,
                size: Some(42),
            }),
            json!({ "name": "a.ts", "kind": "file", "size": 42 })
        );
        assert_eq!(
            to_json(FsListEntry {
                name: "src".to_string(),
                kind: ListEntryKind::Dir,
                size: None,
            }),
            json!({ "name": "src", "kind": "dir" })
        );
        // The kind is the link itself, never what it names.
        assert_eq!(to_json(ListEntryKind::Link), json!("link"));
        for kind in ListEntryKind::ALL {
            assert_eq!(to_json(kind), json!(kind.as_str()));
        }

        assert_eq!(
            to_json(FsListResult {
                path: "/home/dev/proj/src".to_string(),
                entries: vec![FsListEntry {
                    name: "a.ts".to_string(),
                    kind: ListEntryKind::File,
                    size: Some(42),
                }],
                total: 9,
                truncated: true,
            }),
            json!({
                "path": "/home/dev/proj/src",
                "entries": [{ "name": "a.ts", "kind": "file", "size": 42 }],
                "total": 9,
                "truncated": true,
            })
        );
        assert_eq!(MAX_LIST_ENTRIES, 2000);
    }

    #[test]
    fn describe_shapes_carry_the_name_and_the_full_description() {
        assert_eq!(
            to_json(NodeDescribeParams {
                name: "win-box".to_string(),
            }),
            json!({ "name": "win-box" })
        );
        assert_eq!(
            to_json(NodeDescribeResult {
                name: "win-box".to_string(),
                description: "Two lines.\nSecond line.".to_string(),
            }),
            json!({
                "name": "win-box",
                "description": "Two lines.\nSecond line.",
            })
        );
        // An empty description is still the field: the caller distinguishes
        // "no prose" from "no answer".
        assert_eq!(
            to_json(NodeDescribeResult {
                name: "win-box".to_string(),
                description: String::new(),
            })["description"],
            json!("")
        );
    }

    #[test]
    fn navigation_shapes_are_field_triples_with_no_address() {
        assert_eq!(
            to_json(LspPositionParams {
                workspace: "proj".to_string(),
                path: "src/a.rs".to_string(),
                line: 3,
                column: 5,
                include_declaration: None,
            }),
            json!({ "workspace": "proj", "path": "src/a.rs", "line": 3, "column": 5 })
        );
        assert_eq!(
            to_json(LspPositionParams {
                workspace: "proj".to_string(),
                path: "src/a.rs".to_string(),
                line: 3,
                column: 5,
                include_declaration: Some(false),
            })["include_declaration"],
            json!(false)
        );
        assert_eq!(
            to_json(LspLocation {
                path: "/home/dev/proj/src/lib.rs".to_string(),
                line: 3,
                column: 1,
            }),
            json!({ "path": "/home/dev/proj/src/lib.rs", "line": 3, "column": 1 })
        );
        let locations = to_json(LspLocationsResult {
            workspace: "proj".to_string(),
            path: "/home/dev/proj/src/a.rs".to_string(),
            servers: vec![
                LspLocationsServer {
                    server: "rust-analyzer".to_string(),
                    locations: Vec::new(),
                    error: None,
                },
                LspLocationsServer {
                    server: "eslint".to_string(),
                    locations: Vec::new(),
                    error: Some(ProtocolError::new(ErrorCode::LspUnavailable, "exited")),
                },
            ],
        });
        // An empty answer and a failed server are different rows, never collapsed.
        assert_eq!(locations["servers"][0]["locations"], json!([]));
        assert!(locations["servers"][0].get("error").is_none());
        assert_eq!(
            locations["servers"][1]["error"]["code"],
            json!("lsp_unavailable")
        );
        assert!(!locations.to_string().contains("res://"));

        assert_eq!(
            to_json(LspHoverResult {
                workspace: "proj".to_string(),
                path: "/home/dev/proj/src/a.rs".to_string(),
                servers: vec![LspHoverServer {
                    server: "rust-analyzer".to_string(),
                    contents: "fn main()".to_string(),
                    range: Some(LspRange {
                        start: LspPoint { line: 3, column: 1 },
                        end: LspPoint { line: 3, column: 9 },
                    }),
                    error: None,
                }],
            })["servers"][0],
            json!({
                "server": "rust-analyzer",
                "contents": "fn main()",
                "range": {
                    "start": { "line": 3, "column": 1 },
                    "end": { "line": 3, "column": 9 },
                },
            })
        );
    }

    #[test]
    fn resource_shapes_carry_pages_templates_and_text_only() {
        assert_eq!(
            to_json(McpResourcesParams {
                workspace: "proj".to_string(),
                servers: None,
                cursor: None,
            }),
            json!({ "workspace": "proj" })
        );
        assert_eq!(
            to_json(McpResourcesParams {
                workspace: "proj".to_string(),
                servers: Some(vec!["docs".to_string()]),
                cursor: Some("page-2".to_string()),
            }),
            json!({ "workspace": "proj", "servers": ["docs"], "cursor": "page-2" })
        );
        assert_eq!(
            to_json(McpServerResources {
                server: "docs".to_string(),
                resources: vec![json!({ "uri": "file:///a", "name": "a" })],
                templates: vec![json!({ "uriTemplate": "file:///{p}", "name": "t" })],
                next_cursor: Some("page-3".to_string()),
                error: None,
            }),
            json!({
                "server": "docs",
                "resources": [{ "uri": "file:///a", "name": "a" }],
                "templates": [{ "uriTemplate": "file:///{p}", "name": "t" }],
                "next_cursor": "page-3",
            })
        );
        assert_eq!(
            to_json(McpResourceParams {
                workspace: "proj".to_string(),
                server: "docs".to_string(),
                uri: "file:///a".to_string(),
                max_bytes: None,
            }),
            json!({ "workspace": "proj", "server": "docs", "uri": "file:///a" })
        );
        // A text part carries its text; a binary part carries the placeholder and
        // never the bytes, because `text` is the only content field there is.
        assert_eq!(
            to_json(McpResourceContents {
                uri: "file:///a.png".to_string(),
                mime_type: Some("image/png".to_string()),
                text: Some("[Binary content: image/png, 24 base64 chars]".to_string()),
            }),
            json!({
                "uri": "file:///a.png",
                "mimeType": "image/png",
                "text": "[Binary content: image/png, 24 base64 chars]",
            })
        );
        assert_eq!(
            to_json(McpResourceResult {
                server: "docs".to_string(),
                contents: vec![McpResourceContents {
                    uri: "file:///a".to_string(),
                    mime_type: None,
                    text: Some("hi".to_string()),
                }],
            }),
            json!({
                "server": "docs",
                "contents": [{ "uri": "file:///a", "text": "hi" }],
            })
        );
    }

    #[test]
    fn read_shapes_carry_the_shared_selector_and_the_page_fields() {
        assert_eq!(
            to_json(FsReadParams {
                path: "/home/dev/proj/src/a.ts".to_string(),
                selector_fallback: None,
                selector: None,
                max_bytes: None,
                workspace: None,
            }),
            json!({ "path": "/home/dev/proj/src/a.ts" })
        );
        assert_eq!(
            to_json(FsReadParams {
                path: "/home/dev/proj/src/a.ts".to_string(),
                selector_fallback: Some(":10-20".to_string()),
                selector: Some(vec!["1-5".to_string(), "raw".to_string()]),
                max_bytes: Some(4096),
                workspace: None,
            }),
            json!({
                "path": "/home/dev/proj/src/a.ts",
                "selectorFallback": ":10-20",
                "selector": ["1-5", "raw"],
                "max_bytes": 4096,
            })
        );
        assert_eq!(
            to_json(FsReadResult {
                path: "/home/dev/proj/src/a.ts".to_string(),
                text: "7:const answer = 42".to_string(),
                first_line: 1,
                last_line: 7,
                total_lines: 120,
                next_selector: Some(vec!["8-300".to_string()]),
                truncated: true,
                version: "v1".to_string(),
                resolved_as: ReadResolution::Literal,
                workspace: None,
            }),
            json!({
                "path": "/home/dev/proj/src/a.ts",
                "text": "7:const answer = 42",
                "first_line": 1,
                "last_line": 7,
                "total_lines": 120,
                "next_selector": ["8-300"],
                "truncated": true,
                "version": "v1",
                "resolved_as": "literal",
            })
        );
        assert_eq!(to_json(ReadResolution::Lines), json!("lines"));
    }

    #[test]
    fn preconditions_are_tagged_and_optional() {
        assert_eq!(to_json(Precondition::Absent), json!({ "kind": "absent" }));
        assert_eq!(
            to_json(Precondition::Version {
                version: "v1".to_string(),
            }),
            json!({ "kind": "version", "version": "v1" })
        );
        assert_eq!(
            to_json(FsWriteParams {
                path: "/tmp/new.txt".to_string(),
                content: "hello\n".to_string(),
                precondition: None,
                workspace: None,
                format: None,
            }),
            json!({ "path": "/tmp/new.txt", "content": "hello\n" })
        );
    }

    #[test]
    fn write_results_report_a_null_before_when_the_file_was_created() {
        assert_eq!(
            to_json(FsWriteResult {
                path: "/tmp/new.txt".to_string(),
                operation: WriteOperation::Created,
                version: "v1".to_string(),
                before: None,
                after: "hello\n".to_string(),
                workspace: None,
                lsp: Vec::new(),
                format: None,
            }),
            json!({
                "path": "/tmp/new.txt",
                "operation": "created",
                "version": "v1",
                "before": null,
                "after": "hello\n",
            })
        );
        assert_eq!(
            to_json(FsWriteResult {
                path: "/tmp/new.txt".to_string(),
                operation: WriteOperation::Updated,
                version: "v2".to_string(),
                before: Some("hi\n".to_string()),
                after: "hello\n".to_string(),
                workspace: None,
                lsp: Vec::new(),
                format: None,
            })["before"],
            json!("hi\n")
        );
    }

    #[test]
    fn edit_shapes_carry_whole_file_before_and_after() {
        assert_eq!(
            to_json(FsEditParams {
                path: "/home/dev/proj/src/a.ts".to_string(),
                old_string: "42".to_string(),
                new_string: "43".to_string(),
                replace_all: false,
                precondition: Some(Precondition::Version {
                    version: "v1".to_string(),
                }),
                workspace: None,
                format: None,
            }),
            json!({
                "path": "/home/dev/proj/src/a.ts",
                "old_string": "42",
                "new_string": "43",
                "replace_all": false,
                "precondition": { "kind": "version", "version": "v1" },
            })
        );
        assert_eq!(
            to_json(FsEditResult {
                path: "/home/dev/proj/src/a.ts".to_string(),
                version: "v2".to_string(),
                replacements: 1,
                before: "42".to_string(),
                after: "43".to_string(),
                workspace: None,
                lsp: Vec::new(),
                format: None,
            }),
            json!({
                "path": "/home/dev/proj/src/a.ts",
                "version": "v2",
                "replacements": 1,
                "before": "42",
                "after": "43",
            })
        );
    }

    #[test]
    fn delete_shapes_report_what_left_and_what_stayed() {
        assert_eq!(MAX_DELETE_ENTRIES, 10_000);
        assert_eq!(
            to_json(FsDeleteParams {
                path: "/home/dev/proj/tmp".to_string(),
                recursive: None,
                workspace: None,
            }),
            json!({ "path": "/home/dev/proj/tmp" })
        );
        assert_eq!(
            to_json(FsDeleteParams {
                path: "tmp".to_string(),
                recursive: Some(true),
                workspace: Some("proj".to_string()),
            }),
            json!({
                "path": "tmp",
                "recursive": true,
                "workspace": "proj",
            })
        );
        assert_eq!(
            to_json(FsDeleteResult {
                path: "/home/dev/proj/tmp".to_string(),
                deleted: vec![
                    DeletedEntry {
                        path: "/home/dev/proj/tmp/a.txt".to_string(),
                        kind: DeletedKind::File,
                        bytes: Some(12),
                    },
                    DeletedEntry {
                        path: "/home/dev/proj/tmp/link".to_string(),
                        kind: DeletedKind::Link,
                        bytes: None,
                    },
                    DeletedEntry {
                        path: "/home/dev/proj/tmp".to_string(),
                        kind: DeletedKind::Dir,
                        bytes: None,
                    },
                ],
                count: 3,
                failed: vec![DeleteFailure {
                    path: "/home/dev/proj/tmp/locked".to_string(),
                    reason: "permission denied".to_string(),
                }],
                workspace: None,
            }),
            json!({
                "path": "/home/dev/proj/tmp",
                "deleted": [
                    { "path": "/home/dev/proj/tmp/a.txt", "kind": "file", "bytes": 12 },
                    { "path": "/home/dev/proj/tmp/link", "kind": "link" },
                    { "path": "/home/dev/proj/tmp", "kind": "dir" },
                ],
                "count": 3,
                "failed": [
                    {
                        "path": "/home/dev/proj/tmp/locked",
                        "reason": "permission denied",
                    },
                ],
            })
        );
    }

    #[test]
    fn delete_shapes_round_trip_through_the_wire() {
        let params = FsDeleteParams {
            path: "tmp".to_string(),
            recursive: Some(false),
            workspace: Some("proj".to_string()),
        };
        let text = serde_json::to_string(&params).expect("serialises");
        assert_eq!(
            serde_json::from_str::<FsDeleteParams>(&text).expect("parses"),
            params
        );
        // A bare request parses with every optional field absent.
        assert_eq!(
            serde_json::from_str::<FsDeleteParams>(r#"{"path":"/tmp/x"}"#).expect("parses"),
            FsDeleteParams {
                path: "/tmp/x".to_string(),
                recursive: None,
                workspace: None,
            }
        );

        let result = FsDeleteResult {
            path: "/home/dev/proj/tmp".to_string(),
            deleted: vec![DeletedEntry {
                path: "/home/dev/proj/tmp/a.txt".to_string(),
                kind: DeletedKind::File,
                bytes: Some(0),
            }],
            count: 1,
            failed: Vec::new(),
            workspace: Some("proj".to_string()),
        };
        let text = serde_json::to_string(&result).expect("serialises");
        assert_eq!(
            serde_json::from_str::<FsDeleteResult>(&text).expect("parses"),
            result
        );
    }

    #[test]
    fn write_and_edit_carry_no_consent_field() {
        // A mutation is an ordinary write: nothing but the bytes and an optional
        // precondition travels, so an older caller's body is still exactly this.
        assert_eq!(
            to_json(FsWriteParams {
                path: "a.ts".to_string(),
                content: "x\n".to_string(),
                precondition: None,
                workspace: None,
                format: None,
            }),
            json!({ "path": "a.ts", "content": "x\n" })
        );
        assert_eq!(
            to_json(FsEditParams {
                path: "a.ts".to_string(),
                old_string: "x".to_string(),
                new_string: "y".to_string(),
                replace_all: false,
                precondition: None,
                workspace: None,
                format: None,
            }),
            json!({
                "path": "a.ts",
                "old_string": "x",
                "new_string": "y",
                "replace_all": false,
            })
        );

        // The exact key set, so a re-introduced consent field fails here.
        let written = to_json(FsWriteParams {
            path: "a.ts".to_string(),
            content: "x\n".to_string(),
            precondition: None,
            workspace: None,
            format: None,
        });
        assert_eq!(
            written.as_object().map(|map| map.len()),
            Some(2),
            "a write carries a path and its bytes only: {written}"
        );
        let result = to_json(FsWriteResult {
            path: "a.ts".to_string(),
            operation: WriteOperation::Created,
            version: "v1".to_string(),
            before: None,
            after: "x\n".to_string(),
            workspace: None,
            lsp: Vec::new(),
            format: None,
        });
        assert_eq!(
            result.as_object().map(|map| map.len()),
            Some(5),
            "a write result reports the path, the operation, both byte strings and the version"
        );
    }

    #[test]
    fn shell_shapes_carry_a_tail_facts_and_an_optional_id() {
        assert_eq!(
            to_json(ShellRunParams {
                shell: Some(ShellKind::Bash),
                command: "pnpm build".to_string(),
                workdir: "/home/dev/proj".to_string(),
                timeout_ms: 120_000,
                workspace: None,
                max_bytes: None,
            }),
            json!({
                "shell": "bash",
                "command": "pnpm build",
                "workdir": "/home/dev/proj",
                "timeout_ms": 120_000,
            })
        );
        assert_eq!(to_json(ShellKind::Pwsh), json!("pwsh"));
        // A small result: two tails, the facts, and no id — there is nothing left
        // to read, so no name is handed out.
        let small = to_json(ShellRunResult {
            resolved_as: ShellKind::Bash,
            tail: ShellTail {
                stdout: "done\n".to_string(),
                stderr: String::new(),
            },
            id: None,
            facts: Facts {
                bytes_seen: 5,
                bytes_kept: 5,
                total_lines: 1,
                source_complete: true,
                exit_code: Some(0),
                ..Facts::default()
            },
        });
        assert_eq!(small["resolved_as"], json!("bash"));
        assert_eq!(small["tail"], json!({ "stdout": "done\n", "stderr": "" }));
        assert_eq!(small["facts"]["exit_code"], json!(0));
        assert_eq!(small["facts"]["source_complete"], json!(true));
        assert!(
            small.get("id").is_none(),
            "a small result carries no id: {small}"
        );
        assert!(
            small.get("stdout").is_none(),
            "the tails live under `tail`, not beside it"
        );

        // A large result: the id names the file, and the facts say what was given
        // up. `exit_code` stays absent for a signal.
        let large = to_json(ShellRunResult {
            resolved_as: ShellKind::Pwsh,
            tail: ShellTail {
                stdout: String::new(),
                stderr: String::new(),
            },
            id: Some("3-1k".to_string()),
            facts: Facts {
                bytes_seen: 70_000_000,
                bytes_kept: 16_777_216,
                total_lines: 24_188,
                head_dropped: true,
                source_complete: false,
                incomplete_reason: Some(IncompleteReason::Ceiling),
                signal: Some("SIGTERM".to_string()),
                duration_ms: Some(900),
                ..Facts::default()
            },
        });
        assert_eq!(large["id"], json!("3-1k"));
        assert_eq!(large["facts"]["incomplete_reason"], json!("ceiling"));
        assert_eq!(large["facts"]["head_dropped"], json!(true));
        assert_eq!(large["facts"]["signal"], json!("SIGTERM"));
        assert!(large["facts"].get("exit_code").is_none());
    }

    #[test]
    fn an_omitted_shell_is_absent_from_the_wire_and_decodes_as_none() {
        let omitted = ShellRunParams {
            shell: None,
            command: "pnpm build".to_string(),
            workdir: "/home/dev/proj".to_string(),
            timeout_ms: 120_000,
            workspace: None,
            max_bytes: None,
        };
        assert_eq!(
            to_json(omitted.clone()),
            json!({
                "command": "pnpm build",
                "workdir": "/home/dev/proj",
                "timeout_ms": 120_000,
            }),
            "no default is invented on this side of the link"
        );
        let decoded: ShellRunParams = serde_json::from_value(json!({
            "command": "pnpm build",
            "workdir": "/home/dev/proj",
            "timeout_ms": 120_000,
        }))
        .expect("a request without a shell decodes");
        assert_eq!(decoded, omitted);

        let omitted = ShellStartParams {
            shell: None,
            command: "pnpm dev".to_string(),
            workdir: "/home/dev/proj".to_string(),
            workspace: None,
            max_bytes: None,
        };
        assert_eq!(
            to_json(omitted.clone()),
            json!({ "command": "pnpm dev", "workdir": "/home/dev/proj" })
        );
        let decoded: ShellStartParams = serde_json::from_value(json!({
            "command": "pnpm dev",
            "workdir": "/home/dev/proj",
        }))
        .expect("a start without a shell decodes");
        assert_eq!(decoded, omitted);
    }

    #[test]
    fn enum_tables_match_their_wire_spelling() {
        for kind in EntryKind::ALL {
            assert_eq!(to_json(kind), json!(kind.as_str()));
        }
        for resolution in ReadResolution::ALL {
            assert_eq!(to_json(resolution), json!(resolution.as_str()));
        }
        for operation in WriteOperation::ALL {
            assert_eq!(to_json(operation), json!(operation.as_str()));
        }
        for shell in ShellKind::ALL {
            assert_eq!(to_json(shell), json!(shell.as_str()));
        }
        for status in WorkspaceStatus::ALL {
            assert_eq!(to_json(status), json!(status.as_str()));
        }
    }

    #[test]
    fn payloads_round_trip_through_json() {
        let params = FsReadParams {
            path: "/tmp/a.txt".to_string(),
            selector_fallback: Some(":2-3".to_string()),
            selector: Some(vec!["2-3".to_string()]),
            max_bytes: Some(1024),
            workspace: Some("proj".to_string()),
        };
        let text = serde_json::to_string(&params).expect("serialises");
        assert_eq!(
            serde_json::from_str::<FsReadParams>(&text).expect("parses"),
            params
        );
        let precondition = Precondition::Version {
            version: "v9".to_string(),
        };
        let text = serde_json::to_string(&precondition).expect("serialises");
        assert_eq!(
            serde_json::from_str::<Precondition>(&text).expect("parses"),
            precondition
        );
        // The tag is the only discriminator: an unknown kind is not a precondition.
        assert!(serde_json::from_str::<Precondition>(r#"{"kind":"stale"}"#).is_err());
    }

    #[test]
    fn workspace_payloads_report_services_and_states() {
        assert_eq!(
            to_json(WorkspaceService {
                server: "rust-analyzer".to_string(),
                status: WorkspaceStatus::Running,
            }),
            json!({ "server": "rust-analyzer", "status": "running" })
        );
        assert_eq!(
            to_json(WorkspaceOpenParams {
                path: "/home/dev/proj".to_string(),
                name: None,
                direnv: None,
                timeout_ms: None,
            }),
            json!({ "path": "/home/dev/proj" })
        );
        assert_eq!(
            to_json(WorkspaceOpenParams {
                path: "/home/dev/proj".to_string(),
                name: Some("proj".to_string()),
                direnv: Some(false),
                timeout_ms: Some(5_000),
            }),
            json!({
                "path": "/home/dev/proj",
                "name": "proj",
                "direnv": false,
                "timeout_ms": 5000
            })
        );
        assert_eq!(
            to_json(WorkspaceNameParams {
                name: "proj".to_string(),
            }),
            json!({ "name": "proj" })
        );
        let info = WorkspaceInfo {
            name: "proj".to_string(),
            path: "/home/dev/proj".to_string(),
            status: WorkspaceStatus::Degraded,
            lsp: vec![WorkspaceService {
                server: "rust-analyzer".to_string(),
                status: WorkspaceStatus::Running,
            }],
            mcp: vec![WorkspaceService {
                server: "codegraph".to_string(),
                status: WorkspaceStatus::Stopped,
            }],
            environment: Some(WorkspaceEnvironment {
                direnv: false,
                status: EnvironmentStatus::Skipped,
            }),
        };
        assert_eq!(
            to_json(info.clone()),
            json!({
                "name": "proj",
                "path": "/home/dev/proj",
                "status": "degraded",
                "lsp": [{ "server": "rust-analyzer", "status": "running" }],
                "mcp": [{ "server": "codegraph", "status": "stopped" }],
                "environment": { "direnv": false, "status": "skipped" },
            })
        );
        assert_eq!(
            to_json(WorkspaceListResult {
                workspaces: vec![info],
            }),
            json!({
                "workspaces": [{
                    "name": "proj",
                    "path": "/home/dev/proj",
                    "status": "degraded",
                    "lsp": [{ "server": "rust-analyzer", "status": "running" }],
                    "mcp": [{ "server": "codegraph", "status": "stopped" }],
                    "environment": { "direnv": false, "status": "skipped" },
                }],
            })
        );
    }

    #[test]
    fn absent_workspace_keeps_the_m1_json_byte_for_byte() {
        assert_eq!(
            serde_json::to_string(&FsStatParams {
                path: "/home/dev/proj/src/a.ts".to_string(),
                workspace: None,
            })
            .expect("serialises"),
            r#"{"path":"/home/dev/proj/src/a.ts"}"#
        );
        assert_eq!(
            serde_json::to_string(&ShellRunParams {
                shell: Some(ShellKind::Bash),
                command: "ls".to_string(),
                workdir: "/w".to_string(),
                timeout_ms: 1,
                workspace: None,
                max_bytes: None,
            })
            .expect("serialises"),
            r#"{"shell":"bash","command":"ls","workdir":"/w","timeout_ms":1}"#
        );
        assert_eq!(
            serde_json::to_string(&FsEditParams {
                path: "a.ts".to_string(),
                old_string: "42".to_string(),
                new_string: "43".to_string(),
                replace_all: false,
                precondition: None,
                workspace: None,
                format: None,
            })
            .expect("serialises"),
            r#"{"path":"a.ts","old_string":"42","new_string":"43","replace_all":false}"#
        );
    }

    #[test]
    fn a_named_workspace_makes_paths_and_workdir_relative() {
        assert_eq!(
            to_json(ShellRunParams {
                shell: Some(ShellKind::Bash),
                command: "pnpm build".to_string(),
                workdir: "src".to_string(),
                timeout_ms: 120_000,
                workspace: Some("proj".to_string()),
                max_bytes: Some(65_536),
            }),
            json!({
                "shell": "bash",
                "command": "pnpm build",
                "workdir": "src",
                "timeout_ms": 120_000,
                "workspace": "proj",
                "max_bytes": 65_536,
            })
        );
        assert_eq!(
            to_json(FsWriteParams {
                path: "src/a.ts".to_string(),
                content: "hello\n".to_string(),
                precondition: None,
                workspace: Some("proj".to_string()),
                format: None,
            }),
            json!({
                "path": "src/a.ts",
                "content": "hello\n",
                "workspace": "proj",
            })
        );
    }

    #[test]
    fn results_report_the_workspace_the_node_resolved() {
        assert_eq!(
            to_json(FsStatResult {
                path: "src/a.ts".to_string(),
                kind: EntryKind::File,
                size: 42,
                version: "v1".to_string(),
                mtime_ms: None,
                workspace: Some("proj".to_string()),
            }),
            json!({
                "path": "src/a.ts",
                "kind": "file",
                "size": 42,
                "version": "v1",
                "workspace": "proj",
            })
        );
        assert_eq!(
            to_json(FsReadResult {
                path: "src/a.ts".to_string(),
                text: String::new(),
                first_line: 1,
                last_line: 0,
                total_lines: 0,
                next_selector: None,
                truncated: false,
                version: "v1".to_string(),
                resolved_as: ReadResolution::Literal,
                workspace: Some("proj".to_string()),
            }),
            json!({
                "path": "src/a.ts",
                "text": "",
                "first_line": 1,
                "last_line": 0,
                "total_lines": 0,
                "truncated": false,
                "version": "v1",
                "resolved_as": "literal",
                "workspace": "proj",
            })
        );
        assert_eq!(
            to_json(FsEditResult {
                path: "src/a.ts".to_string(),
                version: "v2".to_string(),
                replacements: 1,
                before: "42".to_string(),
                after: "43".to_string(),
                workspace: Some("proj".to_string()),
                lsp: Vec::new(),
                format: None,
            }),
            json!({
                "path": "src/a.ts",
                "version": "v2",
                "replacements": 1,
                "before": "42",
                "after": "43",
                "workspace": "proj",
            })
        );
        // No associated workspace means no `workspace` key at all.
        assert!(
            to_json(FsWriteResult {
                path: "/tmp/new.txt".to_string(),
                operation: WriteOperation::Created,
                version: "v1".to_string(),
                before: None,
                after: "hello\n".to_string(),
                workspace: None,
                lsp: Vec::new(),
                format: None,
            })
            .get("workspace")
            .is_none()
        );
    }

    #[test]
    fn workspace_is_optional_when_parsing() {
        let params: FsStatParams =
            serde_json::from_str(r#"{"path":"/tmp/a.txt"}"#).expect("parses");
        assert_eq!(params.workspace, None);
        let params: FsStatParams =
            serde_json::from_str(r#"{"path":"a.txt","workspace":"proj"}"#).expect("parses");
        assert_eq!(params.workspace.as_deref(), Some("proj"));
        let list: WorkspaceListResult =
            serde_json::from_str(r#"{"workspaces":[]}"#).expect("parses");
        assert!(list.workspaces.is_empty());
    }

    #[test]
    fn search_params_carry_the_workspace_budget_and_case_switch() {
        assert_eq!(
            to_json(SearchGlobParams {
                path: "/home/dev/proj".to_string(),
                pattern: "src/**/*.ts".to_string(),
                workspace: None,
                max_results: 200,
            }),
            json!({
                "path": "/home/dev/proj",
                "pattern": "src/**/*.ts",
                "max_results": 200,
            })
        );
        assert_eq!(
            to_json(SearchGrepParams {
                path: "src".to_string(),
                pattern: "TODO|FIXME".to_string(),
                include: Some("*.rs".to_string()),
                workspace: Some("proj".to_string()),
                max_results: 50,
                ignore_case: Some(true),
            }),
            json!({
                "path": "src",
                "pattern": "TODO|FIXME",
                "include": "*.rs",
                "workspace": "proj",
                "max_results": 50,
                "ignore_case": true,
            })
        );
        // Absent `ignore_case` means case-sensitive, and an omitted field keeps
        // the caller's JSON free of a key it never asked for.
        assert_eq!(
            to_json(SearchGrepParams {
                path: "src".to_string(),
                pattern: "todo".to_string(),
                include: None,
                workspace: None,
                max_results: 50,
                ignore_case: None,
            }),
            json!({ "path": "src", "pattern": "todo", "max_results": 50 })
        );
    }

    #[test]
    fn search_results_are_path_matches_and_line_matches() {
        assert_eq!(
            to_json(SearchGlobResult {
                path: "/home/dev/proj".to_string(),
                matches: vec![SearchPathMatch {
                    path: "/home/dev/proj/src/a.ts".to_string(),
                    kind: EntryKind::File,
                }],
                truncated: true,
                workspace: Some("proj".to_string()),
            }),
            json!({
                "path": "/home/dev/proj",
                "matches": [{ "path": "/home/dev/proj/src/a.ts", "kind": "file" }],
                "truncated": true,
                "workspace": "proj",
            })
        );
        assert_eq!(
            to_json(SearchGrepResult {
                path: "/home/dev/proj".to_string(),
                matches: vec![SearchLineMatch {
                    path: "/home/dev/proj/src/a.ts".to_string(),
                    line: 7,
                    text: "  // TODO: drop this".to_string(),
                }],
                truncated: false,
                workspace: None,
            }),
            json!({
                "path": "/home/dev/proj",
                "matches": [{
                    "path": "/home/dev/proj/src/a.ts",
                    "line": 7,
                    "text": "  // TODO: drop this",
                }],
                "truncated": false,
            })
        );
        // `text` is the line itself: a CRLF file's `\r` is stripped by the node and
        // never reaches the wire.
        let line: SearchLineMatch =
            serde_json::from_str(r#"{"path":"/work/crlf.txt","line":2,"text":"two"}"#)
                .expect("parses");
        assert_eq!(line.text, "two");
        assert_eq!(
            to_json(line),
            json!({ "path": "/work/crlf.txt", "line": 2, "text": "two" })
        );
    }

    #[test]
    fn search_params_parse_without_the_optional_keys() {
        let glob: SearchGlobParams =
            serde_json::from_str(r#"{"path":"/tmp","pattern":"*.rs","max_results":10}"#)
                .expect("parses");
        assert_eq!(glob.workspace, None);
        assert_eq!(glob.max_results, 10);
        let grep: SearchGrepParams =
            serde_json::from_str(r#"{"path":"/tmp","pattern":"x","max_results":10}"#)
                .expect("parses");
        assert_eq!(grep.ignore_case, None);
        assert_eq!(grep.include, None);
        assert_eq!(grep.workspace, None);
    }

    #[test]
    fn write_and_edit_receipts_list_every_server_that_took_the_version() {
        // An M1 result is unchanged on the wire: no receipt, no key at all.
        assert_eq!(
            to_json(FsWriteResult {
                path: "src/a.ts".to_string(),
                operation: WriteOperation::Updated,
                version: "v2".to_string(),
                before: Some("hi\n".to_string()),
                after: "hello\n".to_string(),
                workspace: Some("proj".to_string()),
                lsp: Vec::new(),
                format: None,
            }),
            json!({
                "path": "src/a.ts",
                "operation": "updated",
                "version": "v2",
                "before": "hi\n",
                "after": "hello\n",
                "workspace": "proj",
            })
        );
        // Two servers accepted the edit, so both are named and both receipts
        // carry the one document version the write produced.
        assert_eq!(
            to_json(FsEditResult {
                path: "src/a.ts".to_string(),
                version: "v2".to_string(),
                replacements: 1,
                before: "42".to_string(),
                after: "43".to_string(),
                workspace: Some("proj".to_string()),
                lsp: vec![
                    LspSync {
                        server: "rust-analyzer".to_string(),
                        version: 3,
                    },
                    LspSync {
                        server: "typescript-language-server".to_string(),
                        version: 3,
                    },
                ],
                format: None,
            }),
            json!({
                "path": "src/a.ts",
                "version": "v2",
                "replacements": 1,
                "before": "42",
                "after": "43",
                "workspace": "proj",
                "lsp": [
                    { "server": "rust-analyzer", "version": 3 },
                    { "server": "typescript-language-server", "version": 3 },
                ],
            })
        );
        // A result without receipts and one with an explicit empty list both
        // parse into the current type, so an older node or an older caller is
        // never the reason a receipt is missing.
        let legacy: FsWriteResult = serde_json::from_str(
            r#"{"path":"a.ts","operation":"created","version":"v1",
                "before":null,"after":"x\n"}"#,
        )
        .expect("parses");
        assert!(legacy.lsp.is_empty());
        let explicit: FsWriteResult = serde_json::from_str(
            r#"{"path":"a.ts","operation":"created","version":"v1",
                "before":null,"after":"x\n","lsp":[]}"#,
        )
        .expect("parses");
        assert!(explicit.lsp.is_empty());
        let tagged: FsWriteResult = serde_json::from_str(
            r#"{"path":"a.ts","operation":"updated","version":"v2",
                "before":"x\n","after":"y\n",
                "lsp":[{"server":"rust-analyzer","version":7},
                        {"server":"typescript-language-server","version":7}]}"#,
        )
        .expect("parses");
        assert_eq!(
            tagged.lsp,
            vec![
                LspSync {
                    server: "rust-analyzer".to_string(),
                    version: 7,
                },
                LspSync {
                    server: "typescript-language-server".to_string(),
                    version: 7,
                },
            ]
        );
    }

    #[test]
    fn formatting_is_an_optional_request_and_an_optional_report() {
        // Asking for formatting is one extra key; not asking keeps the old body.
        assert_eq!(
            to_json(FsWriteParams {
                path: "a.ts".to_string(),
                content: "let x=1\n".to_string(),
                precondition: None,
                workspace: None,
                format: Some(true),
            }),
            json!({ "path": "a.ts", "content": "let x=1\n", "format": true })
        );
        assert_eq!(
            to_json(FsEditParams {
                path: "a.ts".to_string(),
                old_string: "1".to_string(),
                new_string: "2".to_string(),
                replace_all: false,
                precondition: None,
                workspace: None,
                format: None,
            }),
            json!({
                "path": "a.ts",
                "old_string": "1",
                "new_string": "2",
                "replace_all": false,
            })
        );

        // A pass that changed the bytes names its server and its status.
        assert_eq!(
            to_json(FsWriteResult {
                path: "a.ts".to_string(),
                operation: WriteOperation::Updated,
                version: "v2".to_string(),
                before: Some("let x=1\n".to_string()),
                after: "let x = 1\n".to_string(),
                workspace: Some("proj".to_string()),
                lsp: Vec::new(),
                format: Some(LspFormat {
                    server: "typescript-language-server".to_string(),
                    status: FormatStatus::Formatted,
                    error: None,
                }),
            })["format"],
            json!({ "server": "typescript-language-server", "status": "formatted" })
        );

        // A failed pass keeps the server that failed and carries its error.
        let failed = to_json(FsEditResult {
            path: "a.rs".to_string(),
            version: "v3".to_string(),
            replacements: 1,
            before: "fn  main() {}\n".to_string(),
            after: "fn main() {}\n".to_string(),
            workspace: Some("proj".to_string()),
            lsp: vec![LspSync {
                server: "rust-analyzer".to_string(),
                version: 4,
            }],
            format: Some(LspFormat {
                server: "rust-analyzer".to_string(),
                status: FormatStatus::Failed,
                error: Some(ProtocolError::upstream(
                    "lsp_format_failed",
                    "the formatter answered an error",
                )),
            }),
        });
        assert_eq!(failed["format"]["status"], json!("failed"));
        assert_eq!(failed["format"]["server"], json!("rust-analyzer"));
        assert_eq!(
            failed["format"]["error"]["code"],
            json!("upstream_error"),
            "a formatting failure is the node's own report, not a second write outcome"
        );
        assert_eq!(failed["after"], json!("fn main() {}\n"));

        // Both statuses are exhaustive, and each has one wire spelling.
        for status in FormatStatus::ALL {
            assert_eq!(to_json(status), json!(status.as_str()));
            assert!(
                matches!(
                    status,
                    FormatStatus::Formatted | FormatStatus::Unchanged | FormatStatus::Failed
                ),
                "every status is covered"
            );
        }

        // An older node's result parses into this type with no formatting report,
        // and an older caller's params parse with no request.
        let unformatted: FsWriteResult = serde_json::from_str(
            r#"{"path":"a.ts","operation":"created","version":"v1",
                "before":null,"after":"x\n"}"#,
        )
        .expect("parses");
        assert_eq!(unformatted.format, None);
        let plain: FsEditParams = serde_json::from_str(
            r#"{"path":"a.ts","old_string":"1","new_string":"2","replace_all":false}"#,
        )
        .expect("parses");
        assert_eq!(plain.format, None);
        let asked: FsEditParams = serde_json::from_str(
            r#"{"path":"a.ts","old_string":"1","new_string":"2","replace_all":false,"format":true}"#,
        )
        .expect("parses");
        assert_eq!(asked.format, Some(true));
    }

    #[test]
    fn diagnostics_params_bind_a_workspace_or_an_absolute_path() {
        // No workspace: `path` is the target-native absolute path, exactly as in
        // `fs.write`, and every optional key stays off the wire.
        assert_eq!(
            to_json(LspDiagnosticsParams {
                path: "/home/dev/proj/src/a.rs".to_string(),
                workspace: None,
                server: None,
                version: None,
                wait_ms: None,
            }),
            json!({ "path": "/home/dev/proj/src/a.rs" })
        );
        assert_eq!(
            to_json(LspDiagnosticsParams {
                path: "src/a.rs".to_string(),
                workspace: Some("proj".to_string()),
                server: Some("rust-analyzer".to_string()),
                version: Some(3),
                wait_ms: Some(2_000),
            }),
            json!({
                "path": "src/a.rs",
                "workspace": "proj",
                "server": "rust-analyzer",
                "version": 3,
                "wait_ms": 2_000,
            })
        );
        // Naming a server and a version narrows the wait to that pair; either may
        // stand alone, and the wait is a budget on the publish, not the call
        // deadline. Absent `server` asks every server tracking this document.
        assert_eq!(
            to_json(LspDiagnosticsParams {
                path: "/home/dev/proj/src/a.rs".to_string(),
                workspace: None,
                server: None,
                version: Some(3),
                wait_ms: None,
            }),
            json!({ "path": "/home/dev/proj/src/a.rs", "version": 3 })
        );
        let params: LspDiagnosticsParams =
            serde_json::from_str(r#"{"path":"/home/dev/proj/src/a.rs"}"#).expect("parses");
        assert_eq!(params.workspace, None);
        assert_eq!(params.server, None);
        assert_eq!(params.version, None);
        assert_eq!(params.wait_ms, None);
    }

    #[test]
    fn diagnostics_result_answers_per_server_and_keeps_partial_success() {
        let published = json!({
            "range": {
                "start": { "line": 4, "character": 8 },
                "end": { "line": 4, "character": 12 },
            },
            "severity": 1,
            "code": "E0308",
            "source": "rust-analyzer",
            "message": "mismatched types",
            "data": { "rendered": "expected `u32`, found `&str`" },
        });
        // One server published for the version; the other had nothing to say and
        // failed on its own. The call still succeeds and both answers are visible.
        let result = LspDiagnosticsResult {
            workspace: "proj".to_string(),
            path: "/home/dev/proj/src/a.rs".to_string(),
            version: 3,
            servers: vec![
                LspServerDiagnostics {
                    server: "rust-analyzer".to_string(),
                    diagnostics: vec![published.clone()],
                    error: None,
                },
                LspServerDiagnostics {
                    server: "typescript-language-server".to_string(),
                    diagnostics: Vec::new(),
                    error: Some(ProtocolError::new(
                        ErrorCode::LspUnavailable,
                        "server exited",
                    )),
                },
            ],
        };
        assert_eq!(
            to_json(result.clone()),
            json!({
                "workspace": "proj",
                "path": "/home/dev/proj/src/a.rs",
                "version": 3,
                "servers": [
                    {
                        "server": "rust-analyzer",
                        "diagnostics": [published],
                    },
                    {
                        "server": "typescript-language-server",
                        "diagnostics": [],
                        "error": { "code": "lsp_unavailable", "message": "server exited" },
                    },
                ],
            })
        );
        // The document version every entry describes travels with the result, so a
        // caller that waited on receipts can tell whether the wait was satisfied.
        let text = serde_json::to_string(&result).expect("serialises");
        assert_eq!(
            serde_json::from_str::<LspDiagnosticsResult>(&text).expect("parses"),
            result
        );
        // An empty answer with no matching server is valid, and a diagnostic field
        // this crate does not know survives the round trip unchanged.
        let none: LspDiagnosticsResult = serde_json::from_str(
            r#"{"workspace":"proj","path":"/w/a.rs","version":1,"servers":[]}"#,
        )
        .expect("parses");
        assert!(none.servers.is_empty());
        let unknown_field: LspDiagnosticsResult = serde_json::from_str(
            r#"{"workspace":"proj","path":"/w/a.rs","version":1,
                "servers":[{"server":"rust-analyzer",
                            "diagnostics":[{"futureField":{"kept":true}}]}]}"#,
        )
        .expect("parses");
        assert_eq!(
            unknown_field.servers[0].diagnostics[0],
            json!({ "futureField": { "kept": true } })
        );
        assert_eq!(unknown_field.servers[0].error, None);
    }

    #[test]
    fn job_result_and_image_methods_and_limits_are_frozen() {
        assert_eq!(METHOD_SHELL_START, "shell.start");
        assert_eq!(METHOD_JOB_LIST, "job.list");
        assert_eq!(METHOD_JOB_GET, "job.get");
        assert_eq!(METHOD_JOB_KILL, "job.kill");
        assert_eq!(METHOD_RESULT_READ, "result.read");
        assert_eq!(METHOD_RESULT_LIST, "result.list");
        assert_eq!(METHOD_RESULT_RELEASE, "result.release");
        assert_eq!(METHOD_FS_IMAGE, "fs.image");
        assert_eq!(MAX_RETAINED_JOBS, 64);
        assert_eq!(MAX_IMAGE_BYTES, 8_388_608);
        assert_eq!(IMAGE_CHUNK_BYTES, 262_144);
        // One result's inline budget and one page's budget are separate numbers:
        // the first decides whether a result is stored at all, the second how much
        // of a stored result one read shows.
        assert_eq!(DEFAULT_RESULT_BYTES, 50 * 1024);
        assert_eq!(RESULT_PAGE_BYTES, 256 * 1024);
    }

    #[test]
    fn shell_start_has_no_command_budget_and_answers_with_the_job() {
        assert_eq!(
            to_json(ShellStartParams {
                shell: Some(ShellKind::Bash),
                command: "pnpm dev".to_string(),
                workdir: "/home/dev/proj".to_string(),
                workspace: None,
                max_bytes: None,
            }),
            json!({
                "shell": "bash",
                "command": "pnpm dev",
                "workdir": "/home/dev/proj",
            })
        );
        assert_eq!(
            to_json(ShellStartParams {
                shell: Some(ShellKind::Pwsh),
                command: "Get-ChildItem".to_string(),
                workdir: "src".to_string(),
                workspace: Some("proj".to_string()),
                max_bytes: None,
            }),
            json!({
                "shell": "pwsh",
                "command": "Get-ChildItem",
                "workdir": "src",
                "workspace": "proj",
            })
        );
        assert_eq!(
            to_json(ShellStartResult {
                resolved_as: ShellKind::Bash,
                id: "3-1k".to_string(),
                workdir: "/home/dev/proj".to_string(),
            }),
            json!({
                "resolved_as": "bash",
                "id": "3-1k",
                "workdir": "/home/dev/proj",
            })
        );
    }

    #[test]
    fn job_statuses_and_outcomes_use_the_frozen_spellings() {
        assert_eq!(
            JobStatus::ALL
                .iter()
                .map(|status| status.as_str())
                .collect::<Vec<_>>(),
            ["running", "stopping", "completed", "killed", "failed"]
        );
        assert_eq!(to_json(JobStatus::Stopping), json!("stopping"));
        assert!(!JobStatus::Running.is_terminal());
        assert!(
            !JobStatus::Stopping.is_terminal(),
            "stopping still drains output"
        );
        for status in [JobStatus::Completed, JobStatus::Killed, JobStatus::Failed] {
            assert!(status.is_terminal(), "{status:?} holds no live process");
        }
        assert_eq!(
            JobKillOutcome::ALL
                .iter()
                .map(|outcome| outcome.as_str())
                .collect::<Vec<_>>(),
            ["cancellation-requested", "already-finished"]
        );
        assert_eq!(
            to_json(JobKillOutcome::CancellationRequested),
            json!("cancellation-requested")
        );
        assert_eq!(
            to_json(JobKillOutcome::AlreadyFinished),
            json!("already-finished")
        );
    }

    #[test]
    fn job_info_omits_what_a_live_job_does_not_have() {
        let live = JobInfo {
            id: "3-1k".to_string(),
            kind: ShellKind::Bash,
            label: "pnpm dev".to_string(),
            status: JobStatus::Running,
            detail: None,
            started_at: 1_761_800_000_000,
            finished_at: None,
            bytes: 0,
            lines: 0,
            exit_code: None,
        };
        assert_eq!(
            to_json(live.clone()),
            json!({
                "id": "3-1k",
                "kind": "bash",
                "label": "pnpm dev",
                "status": "running",
                "started_at": 1_761_800_000_000i64,
                "bytes": 0,
                "lines": 0,
            })
        );
        let settled = JobInfo {
            status: JobStatus::Failed,
            detail: Some("exit code 1".to_string()),
            finished_at: Some(1_761_800_012_345),
            bytes: 4096,
            lines: 42,
            exit_code: Some(1),
            ..live
        };
        assert_eq!(
            to_json(settled.clone()),
            json!({
                "id": "3-1k",
                "kind": "bash",
                "label": "pnpm dev",
                "status": "failed",
                "detail": "exit code 1",
                "started_at": 1_761_800_000_000i64,
                "finished_at": 1_761_800_012_345i64,
                "bytes": 4096,
                "lines": 42,
                "exit_code": 1,
            })
        );
        assert_eq!(
            to_json(JobListResult {
                jobs: vec![settled],
            }),
            json!({
                "jobs": [{
                    "id": "3-1k",
                    "kind": "bash",
                    "label": "pnpm dev",
                    "status": "failed",
                    "detail": "exit code 1",
                    "started_at": 1_761_800_000_000i64,
                    "finished_at": 1_761_800_012_345i64,
                    "bytes": 4096,
                    "lines": 42,
                    "exit_code": 1,
                }],
            })
        );
        assert_eq!(
            to_json(JobGetParams {
                id: "3-1k".to_string()
            }),
            json!({ "id": "3-1k" })
        );
    }

    #[test]
    fn result_shapes_carry_a_page_its_facts_and_a_continuation() {
        // A page with no selector and no budget: both are the node's defaults.
        assert_eq!(
            serde_json::from_str::<ResultReadParams>(r#"{"id":"3-1k"}"#).expect("parses"),
            ResultReadParams {
                id: "3-1k".to_string(),
                selector: None,
                max_bytes: None,
            }
        );
        let full = ResultReadParams {
            id: "3-1k".to_string(),
            selector: Some(vec!["100-200".to_string(), "raw".to_string()]),
            max_bytes: Some(65_536),
        };
        let text = serde_json::to_string(&full).expect("serialises");
        assert_eq!(
            serde_json::from_str::<ResultReadParams>(&text).expect("parses"),
            full
        );

        let page = to_json(ResultReadResult {
            text: "12:ready".to_string(),
            first_line: 1,
            last_line: 12,
            total_lines: 24_188,
            next_selector: Some(vec!["13-300".to_string()]),
            truncated: true,
            closed: true,
            facts: Facts {
                bytes_seen: 70_000_000,
                bytes_kept: 16_777_216,
                total_lines: 24_188,
                head_dropped: true,
                source_complete: true,
                ..Facts::default()
            },
        });
        assert_eq!(page["text"], json!("12:ready"));
        assert_eq!(page["first_line"], json!(1));
        assert_eq!(page["last_line"], json!(12));
        assert_eq!(page["next_selector"], json!(["13-300"]));
        assert_eq!(page["truncated"], json!(true));
        assert_eq!(page["facts"]["head_dropped"], json!(true));

        // The listing names what can be read without reading the file.
        let listing = to_json(ResultListResult {
            results: vec![ResultInfo {
                id: "3-1k".to_string(),
                bytes: 4096,
                lines: 42,
                created_s: 1_762_761_600,
                last_read_s: 1_762_761_660,
                closed: true,
            }],
        });
        assert_eq!(
            listing,
            json!({
                "results": [{
                    "id": "3-1k",
                    "bytes": 4096,
                    "lines": 42,
                    "created_s": 1_762_761_600i64,
                    "last_read_s": 1_762_761_660i64,
                    "closed": true,
                }],
            })
        );
        assert_eq!(
            to_json(ResultReleaseParams {
                id: "3-1k".to_string(),
            }),
            json!({ "id": "3-1k" })
        );
        assert_eq!(
            to_json(ResultReleaseResult { released: false }),
            json!({ "released": false })
        );

        assert_eq!(
            to_json(JobKillParams {
                id: "3-1k".to_string(),
                reason: Some("user asked".to_string()),
            }),
            json!({ "id": "3-1k", "reason": "user asked" })
        );
        let kill: JobKillParams = serde_json::from_str(r#"{"id":"3-1k"}"#).expect("parses");
        assert_eq!(kill.reason, None);
    }

    #[test]
    fn facts_name_every_reason_a_result_can_be_incomplete() {
        assert_eq!(
            IncompleteReason::ALL
                .iter()
                .map(|reason| reason.as_str())
                .collect::<Vec<_>>(),
            ["ceiling", "disconnect", "decode", "node-shutdown"]
        );
        for reason in IncompleteReason::ALL {
            assert_eq!(to_json(reason), json!(reason.as_str()));
        }
        assert_eq!(
            FactPartKind::ALL
                .iter()
                .map(|kind| kind.as_str())
                .collect::<Vec<_>>(),
            ["text", "structured", "image", "audio", "resource"]
        );
        // Absent parts and an absent reason stay off the wire, so a plain small
        // result is a few small numbers rather than a wall of nulls.
        let plain = to_json(Facts::default());
        assert_eq!(plain["bytes_seen"], json!(0));
        assert!(plain.get("parts").is_none(), "{plain}");
        assert!(plain.get("incomplete_reason").is_none(), "{plain}");
        let with_parts = to_json(Facts {
            parts: vec![FactPart {
                index: 0,
                kind: FactPartKind::Image,
                mime: Some("image/png".to_string()),
                bytes: 4096,
                stored: false,
            }],
            ..Facts::default()
        });
        assert_eq!(
            with_parts["parts"],
            json!([{
                "index": 0,
                "kind": "image",
                "mime": "image/png",
                "bytes": 4096,
                "stored": false,
            }])
        );
    }

    #[test]
    fn fs_image_names_its_four_media_types() {
        assert_eq!(
            ImageMediaType::ALL
                .iter()
                .map(|media_type| media_type.as_str())
                .collect::<Vec<_>>(),
            ["image/png", "image/jpeg", "image/webp", "image/gif"]
        );
        for media_type in ImageMediaType::ALL {
            assert_eq!(
                to_json(media_type),
                json!(media_type.as_str()),
                "{media_type:?} must use its media type as the wire value"
            );
        }
        assert_eq!(
            to_json(FsImageParams {
                path: "/home/dev/proj/logo.png".to_string(),
                workspace: None,
            }),
            json!({ "path": "/home/dev/proj/logo.png" })
        );
        assert_eq!(
            to_json(FsImageParams {
                path: "assets/logo.png".to_string(),
                workspace: Some("proj".to_string()),
            }),
            json!({ "path": "assets/logo.png", "workspace": "proj" })
        );
        let result = FsImageResult {
            path: "/home/dev/proj/logo.png".to_string(),
            media_type: ImageMediaType::Webp,
            bytes: 5_242_880,
            chunks: 20,
            version: "v1".to_string(),
            workspace: Some("proj".to_string()),
        };
        assert_eq!(
            to_json(result.clone()),
            json!({
                "path": "/home/dev/proj/logo.png",
                "media_type": "image/webp",
                "bytes": 5_242_880u64,
                "chunks": 20,
                "version": "v1",
                "workspace": "proj",
            })
        );
        let text = serde_json::to_string(&result).expect("serialises");
        assert_eq!(
            serde_json::from_str::<FsImageResult>(&text).expect("parses"),
            result
        );
    }

    #[test]
    fn mcp_selection_distinguishes_every_server_from_none() {
        assert_eq!(
            to_json(McpServersParams {
                workspace: "proj".to_string(),
                servers: None,
            }),
            json!({ "workspace": "proj" })
        );
        assert_eq!(
            to_json(McpServersParams {
                workspace: "proj".to_string(),
                servers: Some(Vec::new()),
            }),
            json!({ "workspace": "proj", "servers": [] })
        );
        assert_eq!(
            to_json(McpServersParams {
                workspace: "proj".to_string(),
                servers: Some(vec!["git".to_string(), "codegraph".to_string()]),
            }),
            json!({ "workspace": "proj", "servers": ["git", "codegraph"] })
        );
        let absent: McpServersParams =
            serde_json::from_str(r#"{"workspace":"proj"}"#).expect("servers is optional");
        assert_eq!(absent.servers, None);
        let none: McpServersParams = serde_json::from_str(r#"{"workspace":"proj","servers":[]}"#)
            .expect("an empty selection is a selection");
        assert_eq!(none.servers, Some(Vec::new()));
    }

    #[test]
    fn mcp_lifecycle_reports_each_server_state_and_keeps_partial_success() {
        assert_eq!(
            to_json(McpLifecycleResult {
                workspace: "proj".to_string(),
                servers: vec![
                    McpServerState {
                        server: "git".to_string(),
                        status: WorkspaceStatus::Running,
                        error: None,
                    },
                    McpServerState {
                        server: "codegraph".to_string(),
                        status: WorkspaceStatus::Stopped,
                        error: Some(ProtocolError::new(ErrorCode::UpstreamError, "spawn failed")),
                    },
                ],
            }),
            json!({
                "workspace": "proj",
                "servers": [
                    { "server": "git", "status": "running" },
                    {
                        "server": "codegraph",
                        "status": "stopped",
                        "error": { "code": "upstream_error", "message": "spawn failed" },
                    },
                ],
            })
        );
        // A stop that leaves nothing running is a successful result, not an error.
        assert_eq!(
            to_json(McpLifecycleResult {
                workspace: "proj".to_string(),
                servers: Vec::new(),
            }),
            json!({ "workspace": "proj", "servers": [] })
        );
    }

    #[test]
    fn mcp_catalog_passes_native_tool_objects_through() {
        let tool = json!({
            "name": "status",
            "description": "Show the working tree status",
            "inputSchema": {
                "type": "object",
                "properties": { "short": { "type": "boolean" } },
            },
            "outputSchema": { "type": "object" },
            "annotations": { "readOnlyHint": true },
            "futureField": { "kept": true },
        });
        assert_eq!(
            to_json(McpServerTools {
                server: "git".to_string(),
                tools: vec![tool.clone()],
            }),
            json!({ "server": "git", "tools": [tool] })
        );
        // An empty successful enumeration is a valid catalog.
        assert_eq!(
            to_json(McpListResult {
                workspace: "proj".to_string(),
                servers: vec![McpServerTools {
                    server: "git".to_string(),
                    tools: Vec::new(),
                }],
            }),
            json!({
                "workspace": "proj",
                "servers": [{ "server": "git", "tools": [] }],
            })
        );
    }

    #[test]
    fn mcp_describe_and_call_name_one_tool_and_default_to_no_arguments() {
        assert_eq!(
            to_json(McpToolParams {
                workspace: "proj".to_string(),
                server: "git".to_string(),
                tool: "status".to_string(),
            }),
            json!({ "workspace": "proj", "server": "git", "tool": "status" })
        );
        let omitted: McpCallParams =
            serde_json::from_str(r#"{"workspace":"proj","server":"git","tool":"status"}"#)
                .expect("arguments defaults to an empty object");
        assert!(omitted.arguments.is_empty());
        assert_eq!(
            to_json(omitted),
            json!({
                "workspace": "proj",
                "server": "git",
                "tool": "status",
                "arguments": {},
            })
        );
        let mut arguments = serde_json::Map::new();
        arguments.insert("path".to_string(), json!("src"));
        arguments.insert("short".to_string(), json!(true));
        let supplied = McpCallParams {
            workspace: "proj".to_string(),
            server: "git".to_string(),
            tool: "status".to_string(),
            arguments,
            max_bytes: Some(4096),
        };
        assert_eq!(
            to_json(supplied.clone()),
            json!({
                "workspace": "proj",
                "server": "git",
                "tool": "status",
                "arguments": { "path": "src", "short": true },
                "max_bytes": 4096,
            })
        );
        let text = serde_json::to_string(&supplied).expect("serialises");
        assert_eq!(
            serde_json::from_str::<McpCallParams>(&text).expect("parses"),
            supplied
        );
    }

    #[test]
    fn mcp_answers_keep_the_upstream_value_or_its_summary() {
        // An answer that fit: the upstream object is the value, unchanged.
        let fitting = McpResult {
            value: json!({ "content": [{ "type": "text", "text": "ok" }] }),
            id: None,
            facts: Facts::default(),
        };
        assert_eq!(
            to_json(fitting),
            json!({
                "value": { "content": [{ "type": "text", "text": "ok" }] },
                "facts": Facts::default(),
            })
        );

        // A stored answer: the id addresses it, and the value is the summary.
        let stored = McpResult {
            value: to_json(McpSummary {
                result: "ok\n".to_string(),
                bytes: 2,
                complete: true,
                parts: vec![FactPart {
                    index: 0,
                    kind: FactPartKind::Text,
                    mime: None,
                    bytes: 2,
                    stored: true,
                }],
            }),
            id: Some("3-1k".to_string()),
            facts: Facts {
                bytes_seen: 3,
                bytes_kept: 3,
                total_lines: 1,
                source_complete: true,
                ..Facts::default()
            },
        };
        assert_eq!(
            to_json(stored),
            json!({
                "value": {
                    "result": "ok\n",
                    "bytes": 2,
                    "complete": true,
                    "parts": [{
                        "index": 0,
                        "kind": "text",
                        "bytes": 2,
                        "stored": true,
                    }],
                },
                "id": "3-1k",
                "facts": {
                    "bytes_seen": 3,
                    "bytes_kept": 3,
                    "total_lines": 1,
                    "head_dropped": false,
                    "partial_first_line": false,
                    "source_complete": true,
                },
            })
        );
    }

    #[test]
    fn mcp_budgets_default_to_absent_and_cross_as_one_number() {
        let omitted: McpCallParams =
            serde_json::from_str(r#"{"workspace":"proj","server":"git","tool":"status"}"#)
                .expect("max_bytes is optional");
        assert_eq!(omitted.max_bytes, None);
        assert!(
            !serde_json::to_string(&omitted)
                .expect("serialises")
                .contains("max_bytes")
        );

        assert_eq!(
            to_json(McpResourceParams {
                workspace: "proj".to_string(),
                server: "docs".to_string(),
                uri: "file:///srv/a.md".to_string(),
                max_bytes: Some(1024),
            }),
            json!({
                "workspace": "proj",
                "server": "docs",
                "uri": "file:///srv/a.md",
                "max_bytes": 1024,
            })
        );
        let omitted: McpResourceParams = serde_json::from_str(
            r#"{"workspace":"proj","server":"docs","uri":"file:///srv/a.md"}"#,
        )
        .expect("max_bytes is optional");
        assert_eq!(omitted.max_bytes, None);
    }
}
