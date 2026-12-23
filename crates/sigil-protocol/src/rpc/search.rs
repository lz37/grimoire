use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::fs::EntryKind;
#[expect(unused_imports, reason = "named by the doc links below")]
use super::shared::MAX_SEARCH_RESULTS;
use super::shared::{ProgramData, ReadPage};

/// Decode a present string parameter as `Some`, so only a genuinely missing
/// field reaches `#[serde(default)]`; an explicit JSON `null` is rejected.
fn deserialize_present_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
  D: serde::Deserializer<'de>,
{
  String::deserialize(deserializer).map(Some)
}

/// `search.glob` parameters.
///
/// `path` is the root the walk starts at: a target-native absolute directory, or
/// a directory relative to `workspace` when that is set. Absent makes the
/// executing node resolve its safe default: `.` in a workspace, or the node's
/// own default directory outside one. `pattern` is a glob over
/// the root-relative path, spelled with `/` separators, so `src/**/*.ts` means
/// the same thing on every target; a pattern with no `/` at all matches the
/// basename at any depth, so `*.rs` means the same as `**/*.rs`. A pattern that is
/// absolute, carries a NUL byte or any `..` segment is a broken request: each of
/// those is a way to mean something other than "below this root".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SearchGlobParams {
  /// Root directory to walk. Absent asks the executing node for its safe
  /// default for this target.
  #[serde(
    default,
    deserialize_with = "deserialize_present_string",
    skip_serializing_if = "Option::is_none"
  )]
  #[ts(optional)]
  pub path: Option<String>,
  pub pattern: String,
  /// Workspace `path` is relative to; absent keeps `path` absolute.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Most matches the walk keeps, in `1..=`[`MAX_SEARCH_RESULTS`]; absent keeps
  /// every match.
  ///
  /// This is a scan bound for a caller that needs a bounded fact set of its own —
  /// a hint probe, a context gatherer — not a page: a reading surface omits it,
  /// so the document holds every match and the selector alone decides the page.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub max_results: Option<u64>,
  /// Match ranges; absent names the default window.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
  /// Opt-in raw program-data budget. Absent keeps the ordinary display answer.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program_bytes: Option<u64>,
}

/// One entry `search.glob` matched.
///
/// `path` is the model path: target-native absolute, or relative to the workspace
/// root when the call named a workspace. It is the value a caller copies into
/// `read` or `edit`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SearchPathMatch {
  pub path: String,
  pub kind: EntryKind,
}

/// `search.glob` result.
///
/// `page` is the rendered document: a Markdown table of every matched path in
/// code-point order. `matches` are the rows that page served, in that order;
/// `total` counts the matches the walk kept, so a page shorter than `total` is
/// the selector's doing, never a hidden cap.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SearchGlobResult {
  /// The root the walk started at, as a model path.
  pub path: String,
  /// Served matches, ordered by path.
  pub matches: Vec<SearchPathMatch>,
  /// Number of matches in the walked tree, not the number of rows served.
  pub total: u32,
  /// The rendered page.
  pub page: ReadPage,
  /// Workspace the node associated with `path`, when any.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Exact program data, present only when the request asked for it with
  /// `program_bytes`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program: Option<ProgramData>,
}

/// Which document `search.grep` renders.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum GrepMode {
  /// One row per matching line.
  #[default]
  Content,
  /// One row per file, counting its matching lines.
  Count,
}

impl GrepMode {
  /// Every mode, in emitted order.
  pub const ALL: [Self; 2] = [Self::Content, Self::Count];

  /// The wire spelling, which is also the generated TypeScript literal.
  pub fn as_str(self) -> &'static str {
    match self {
      Self::Content => "content",
      Self::Count => "count",
    }
  }
}

/// `search.grep` parameters.
///
/// `path` is a target-native absolute file or directory, or one relative to
/// `workspace` when that is set. Absent makes the executing node resolve its
/// safe default: `.` in a workspace, or the node's own default directory outside
/// one. `pattern` is a Rust regular expression matched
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
  /// File or directory to search. Absent asks the executing node for its safe
  /// default for this target.
  #[serde(
    default,
    deserialize_with = "deserialize_present_string",
    skip_serializing_if = "Option::is_none"
  )]
  #[ts(optional)]
  pub path: Option<String>,
  pub pattern: String,
  /// Root-relative glob selecting the files to read; absent reads every file.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub include: Option<String>,
  /// Workspace `path` is relative to; absent keeps `path` absolute.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Which document to render; absent is `content`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub mode: Option<GrepMode>,
  /// Match using Unicode simple case folding; absent means case-sensitive.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub ignore_case: Option<bool>,
  /// Match ranges; absent names the default window.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
  /// Opt-in raw program-data budget. Absent keeps the ordinary display answer.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program_bytes: Option<u64>,
}

/// One matching line of one file.
///
/// `path` is the model path — target-native absolute, or relative to the
/// workspace root when the call named a workspace — `line` is 1-based, and `text`
/// is the line without either terminator, so a CRLF file's `\r` is not part of it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SearchLineMatch {
  pub path: String,
  pub line: u64,
  pub text: String,
}

/// One file's matching-line count, for `mode: "count"`.
///
/// `path` is the model path, and `count` is the number of matching lines in that
/// file — every one of them, even for a file whose count fills a page of its own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SearchFileCount {
  pub path: String,
  pub count: u32,
}

/// The rows one `search.grep` answer carries, by mode.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum SearchGrepRows {
  /// Served matching lines, ordered by path then line.
  Content { matches: Vec<SearchLineMatch> },
  /// Served per-file counts, ordered by path.
  Count { counts: Vec<SearchFileCount> },
}

/// `search.grep` result.
///
/// `page` is the rendered document of the requested mode, `rows` are the rows
/// that page served in document order, and `total` counts every row of the
/// complete document — every matching line in `content`, every file with at least
/// one match in `count` — so no fixed cap hides matches past a budget.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SearchGrepResult {
  /// The root the search started at, as a model path.
  pub path: String,
  /// Served rows, in document order.
  pub rows: SearchGrepRows,
  /// Number of rows in the complete document, not the number served.
  pub total: u32,
  /// The rendered page.
  pub page: ReadPage,
  /// Workspace the node associated with `path`, when any.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Exact program data, present only when the request asked for it with
  /// `program_bytes`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program: Option<ProgramData>,
}
