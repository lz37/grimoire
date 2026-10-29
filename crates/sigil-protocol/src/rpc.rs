//! Method names and the frozen payload shapes of the M1 and M2a RPC surface.
//!
//! A `request` carries `params` as opaque JSON on the wire; these types are the
//! one place a method's parameters and result are written down. The TypeScript
//! declarations are generated from them ([`crate::export`]), so a field renamed
//! here can only reach the plugin by being regenerated there.
//!
//! Field spelling is deliberately mixed: the wire keeps snake_case for
//! everything this protocol names, and the two native-read-compatible fields
//! (`selectorFallback`, `totalLines`) keep the camelCase that the dsh `read`
//! tool already uses. Renames are declared next to the field they apply to so
//! the exception is visible where it is read.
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
//! These are contract shapes only: this module declares and validates them.
//! Weaved answers every method above; whether a given node can is advertised in
//! `hello.capabilities`, so a payload type existing here is never proof that a
//! particular node answers it.

use serde::{Deserialize, Serialize};

/// The baseline RPC method. Protocol behavior, not a node capability.
pub const METHOD_NODE_PING: &str = "node.ping";
/// Stat one path on the node.
pub const METHOD_FS_STAT: &str = "fs.stat";
/// Read a line range from one file.
pub const METHOD_FS_READ: &str = "fs.read";
/// Create or replace one file under a version precondition.
pub const METHOD_FS_WRITE: &str = "fs.write";
/// Replace text inside one file under a version precondition.
pub const METHOD_FS_EDIT: &str = "fs.edit";
/// Run one command in a fresh shell.
pub const METHOD_SHELL_RUN: &str = "shell.run";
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

/// Most results one `search.*` call may return.
///
/// A larger `max_results` is a broken request (`bad_frame`), not a clamp: the
/// caller asked for more than the protocol allows, and silently returning less
/// would hide that. A search that reaches this many results stops and reports
/// `truncated`, so `truncated` means "at least `max_results`", not "more".
pub const MAX_SEARCH_RESULTS: u64 = 1000;

/// What kind of entry a path names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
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

/// `fs.stat` parameters. `path` is a target-native absolute path unless
/// `workspace` names a workspace, in which case it is workspace-relative.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsStatParams {
    pub path: String,
    /// Workspace `path` is relative to; absent keeps `path` absolute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
}

/// `fs.stat` result. `version` is an opaque string the caller echoes back as a
/// precondition; it is never compared or parsed by sigil.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
    pub mtime_ms: Option<i64>,
    /// Workspace the node associated with this path, when any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
}

/// `fs.read` parameters. `offset` is 1-based and `limit` is a positive count.
///
/// `selector_fallback` carries only the raw `:...` suffix of a path the model
/// wrote; weaved tries the literal path first and falls back to the suffix only
/// when the literal path does not exist.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsReadParams {
    pub path: String,
    /// Raw `:...` selector suffix, when the caller split one off.
    #[serde(
        rename = "selectorFallback",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub selector_fallback: Option<String>,
    /// 1-based first line to return.
    pub offset: u64,
    /// Maximum number of lines to return; must be positive.
    pub limit: u64,
    /// Workspace `path` is relative to; absent keeps `path` absolute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
}

/// One numbered line of a file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsReadLine {
    /// 1-based line number in the file.
    pub number: u64,
    /// Line text without its terminator.
    pub text: String,
}

/// How a read resolved the path it was given.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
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

/// `fs.read` result. `totalLines` keeps the native read field spelling.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsReadResult {
    pub path: String,
    /// 1-based number of the first returned line.
    pub offset: u64,
    pub lines: Vec<FsReadLine>,
    /// Number of lines in the file, not the number returned.
    #[serde(rename = "totalLines")]
    pub total_lines: u64,
    /// Opaque observation token for preconditions.
    pub version: String,
    pub resolved_as: ReadResolution,
    /// Workspace the node associated with this path, when any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
}

/// A condition a write or edit must satisfy before it is applied.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Precondition {
    /// The path must not exist yet.
    Absent,
    /// The path must still be at exactly this version.
    Version { version: String },
}

/// `fs.write` parameters. The whole file is replaced.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsWriteParams {
    pub path: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub precondition: Option<Precondition>,
    /// Workspace `path` is relative to; absent keeps `path` absolute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
}

/// What a write did to the path.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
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

/// `fs.write` result. `before` is `null` when the file did not exist.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsWriteResult {
    pub path: String,
    pub operation: WriteOperation,
    /// Version of the file after the write, for the next precondition.
    pub version: String,
    /// Previous contents; `null` when the write created the file.
    pub before: Option<String>,
    pub after: String,
    /// Workspace the node associated with this path, when any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
}

/// `fs.edit` parameters. The whole file is read, edited and written back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsEditParams {
    pub path: String,
    pub old_string: String,
    pub new_string: String,
    pub replace_all: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub precondition: Option<Precondition>,
    /// Workspace `path` is relative to; absent keeps `path` absolute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
}

/// `fs.edit` result. `before` and `after` are the whole file, not the delta.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsEditResult {
    pub path: String,
    /// Version of the file after the edit, for the next precondition.
    pub version: String,
    /// How many occurrences were replaced.
    pub replacements: u64,
    pub before: String,
    pub after: String,
    /// Workspace the node associated with this path, when any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
}

/// Which shell runs a command. The node must advertise it in `hello.shells`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ShellKind {
    Bash,
    Pwsh,
}

impl ShellKind {
    /// Every shell, in emitted order.
    pub const ALL: [Self; 2] = [Self::Bash, Self::Pwsh];

    /// The wire spelling, which is also the generated TypeScript literal.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Bash => "bash",
            Self::Pwsh => "pwsh",
        }
    }
}

/// `shell.run` parameters. `workdir` is required and is a target-native path
/// unless `workspace` names a workspace, in which case it is relative to it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShellRunParams {
    pub shell: ShellKind,
    pub command: String,
    pub workdir: String,
    /// Relative budget for the command itself, in milliseconds.
    pub timeout_ms: u64,
    /// Workspace `workdir` is relative to; absent keeps `workdir` absolute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
}

/// `shell.run` result. `exit_code` is `null` when a signal ended the process,
/// and `signal` then names it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShellRunResult {
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signal: Option<String>,
    pub stdout: String,
    pub stderr: String,
    /// Set when stream output beyond the node's buffer was dropped.
    pub stdout_lost: bool,
    pub stderr_lost: bool,
}

/// Lifecycle state of one workspace on the node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceService {
    /// Server name as the workspace configuration spells it.
    pub server: String,
    pub status: WorkspaceStatus,
}

/// One workspace as the node reports it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
}

/// `workspace.open` parameters. Reusing a registered name or canonical root is
/// rejected as `ws_name_taken` or `ws_path_taken`; open is not idempotent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceOpenParams {
    /// Target-native root directory of the workspace.
    pub path: String,
    /// Explicit name; absent lets the node derive one from `path`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// Parameters of `workspace.close`, `workspace.reload` and
/// `workspace.status`: the workspace `name` alone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceNameParams {
    pub name: String,
}

/// `workspace.list` result. `open`, `close`, `reload` and `status` all answer
/// with a single [`WorkspaceInfo`] instead.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchGlobParams {
    pub path: String,
    pub pattern: String,
    /// Workspace `path` is relative to; absent keeps `path` absolute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    /// Maximum matches to return; must be in `1..=`[`MAX_SEARCH_RESULTS`].
    pub max_results: u64,
}

/// One entry `search.glob` matched. `path` is the target-native absolute path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchPathMatch {
    pub path: String,
    pub kind: EntryKind,
}

/// `search.glob` result. `path` is the canonical root the walk started at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchGlobResult {
    pub path: String,
    /// Matches ordered by `path`.
    pub matches: Vec<SearchPathMatch>,
    /// The walk stopped at `max_results`; more entries may match.
    pub truncated: bool,
    /// Workspace the node associated with `path`, when any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchGrepParams {
    pub path: String,
    pub pattern: String,
    /// Root-relative glob selecting the files to read; absent reads every file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include: Option<String>,
    /// Workspace `path` is relative to; absent keeps `path` absolute.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    /// Maximum line matches to return; must be in `1..=`[`MAX_SEARCH_RESULTS`].
    pub max_results: u64,
    /// Match using Unicode simple case folding; absent means case-sensitive.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ignore_case: Option<bool>,
}

/// One matching line of one file. `path` is the target-native absolute path,
/// `line` is 1-based, and `text` is the line without either terminator, so a
/// CRLF file's `\r` is not part of it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchLineMatch {
    pub path: String,
    pub line: u64,
    pub text: String,
}

/// `search.grep` result. `path` is the canonical root the walk started at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchGrepResult {
    pub path: String,
    /// Matches ordered by `path`, then by `line`.
    pub matches: Vec<SearchLineMatch>,
    /// The search stopped at `max_results`; more lines may match.
    pub truncated: bool,
    /// Workspace the node associated with `path`, when any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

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
        assert_eq!(METHOD_SHELL_RUN, "shell.run");
        assert_eq!(METHOD_WORKSPACE_OPEN, "workspace.open");
        assert_eq!(METHOD_WORKSPACE_CLOSE, "workspace.close");
        assert_eq!(METHOD_WORKSPACE_RELOAD, "workspace.reload");
        assert_eq!(METHOD_WORKSPACE_STATUS, "workspace.status");
        assert_eq!(METHOD_WORKSPACE_LIST, "workspace.list");
        assert_eq!(METHOD_SEARCH_GLOB, "search.glob");
        assert_eq!(METHOD_SEARCH_GREP, "search.grep");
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
    fn read_shapes_keep_the_native_selector_and_total_fields() {
        assert_eq!(
            to_json(FsReadParams {
                path: "/home/dev/proj/src/a.ts".to_string(),
                selector_fallback: None,
                offset: 1,
                limit: 20,
                workspace: None,
            }),
            json!({ "path": "/home/dev/proj/src/a.ts", "offset": 1, "limit": 20 })
        );
        assert_eq!(
            to_json(FsReadParams {
                path: "/home/dev/proj/src/a.ts".to_string(),
                selector_fallback: Some(":10-20".to_string()),
                offset: 10,
                limit: 11,
                workspace: None,
            }),
            json!({
                "path": "/home/dev/proj/src/a.ts",
                "selectorFallback": ":10-20",
                "offset": 10,
                "limit": 11,
            })
        );
        assert_eq!(
            to_json(FsReadLine {
                number: 7,
                text: "const answer = 42".to_string(),
            }),
            json!({ "number": 7, "text": "const answer = 42" })
        );
        assert_eq!(
            to_json(FsReadResult {
                path: "/home/dev/proj/src/a.ts".to_string(),
                offset: 7,
                lines: vec![FsReadLine {
                    number: 7,
                    text: "const answer = 42".to_string(),
                }],
                total_lines: 120,
                version: "v1".to_string(),
                resolved_as: ReadResolution::Literal,
                workspace: None,
            }),
            json!({
                "path": "/home/dev/proj/src/a.ts",
                "offset": 7,
                "lines": [{ "number": 7, "text": "const answer = 42" }],
                "totalLines": 120,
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
    fn shell_shapes_report_exit_code_or_signal() {
        assert_eq!(
            to_json(ShellRunParams {
                shell: ShellKind::Bash,
                command: "pnpm build".to_string(),
                workdir: "/home/dev/proj".to_string(),
                timeout_ms: 120_000,
                workspace: None,
            }),
            json!({
                "shell": "bash",
                "command": "pnpm build",
                "workdir": "/home/dev/proj",
                "timeout_ms": 120_000,
            })
        );
        assert_eq!(to_json(ShellKind::Pwsh), json!("pwsh"));
        assert_eq!(
            to_json(ShellRunResult {
                exit_code: Some(0),
                signal: None,
                stdout: "done\n".to_string(),
                stderr: String::new(),
                stdout_lost: false,
                stderr_lost: false,
            }),
            json!({
                "exit_code": 0,
                "stdout": "done\n",
                "stderr": "",
                "stdout_lost": false,
                "stderr_lost": false,
            })
        );
        assert_eq!(
            to_json(ShellRunResult {
                exit_code: None,
                signal: Some("SIGTERM".to_string()),
                stdout: String::new(),
                stderr: String::new(),
                stdout_lost: true,
                stderr_lost: false,
            }),
            json!({
                "exit_code": null,
                "signal": "SIGTERM",
                "stdout": "",
                "stderr": "",
                "stdout_lost": true,
                "stderr_lost": false,
            })
        );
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
            offset: 2,
            limit: 2,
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
            }),
            json!({ "path": "/home/dev/proj" })
        );
        assert_eq!(
            to_json(WorkspaceOpenParams {
                path: "/home/dev/proj".to_string(),
                name: Some("proj".to_string()),
            }),
            json!({ "path": "/home/dev/proj", "name": "proj" })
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
        };
        assert_eq!(
            to_json(info.clone()),
            json!({
                "name": "proj",
                "path": "/home/dev/proj",
                "status": "degraded",
                "lsp": [{ "server": "rust-analyzer", "status": "running" }],
                "mcp": [{ "server": "codegraph", "status": "stopped" }],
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
                shell: ShellKind::Bash,
                command: "ls".to_string(),
                workdir: "/w".to_string(),
                timeout_ms: 1,
                workspace: None,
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
            })
            .expect("serialises"),
            r#"{"path":"a.ts","old_string":"42","new_string":"43","replace_all":false}"#
        );
    }

    #[test]
    fn a_named_workspace_makes_paths_and_workdir_relative() {
        assert_eq!(
            to_json(ShellRunParams {
                shell: ShellKind::Bash,
                command: "pnpm build".to_string(),
                workdir: "src".to_string(),
                timeout_ms: 120_000,
                workspace: Some("proj".to_string()),
            }),
            json!({
                "shell": "bash",
                "command": "pnpm build",
                "workdir": "src",
                "timeout_ms": 120_000,
                "workspace": "proj",
            })
        );
        assert_eq!(
            to_json(FsWriteParams {
                path: "src/a.ts".to_string(),
                content: "hello\n".to_string(),
                precondition: None,
                workspace: Some("proj".to_string()),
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
                offset: 1,
                lines: Vec::new(),
                total_lines: 0,
                version: "v1".to_string(),
                resolved_as: ReadResolution::Literal,
                workspace: Some("proj".to_string()),
            }),
            json!({
                "path": "src/a.ts",
                "offset": 1,
                "lines": [],
                "totalLines": 0,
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
}
