use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::fs::EntryKind;

#[expect(unused_imports, reason = "named by the doc links below")]
use super::MAX_SEARCH_RESULTS;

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
    /// Match ranges; absent names the default window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub selector: Option<Vec<String>>,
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
    /// Number of matches in this bounded source, not the number returned.
    #[serde(default)]
    pub total: u32,
    /// The walk hit `max_results`, or the selector left matches unread.
    #[serde(default)]
    pub truncated: bool,
    /// The selector for matches this page did not return.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_selector: Option<Vec<String>>,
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
    /// Match ranges; absent names the default window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub selector: Option<Vec<String>>,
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
    /// Number of matches in this bounded source, not the number returned.
    #[serde(default)]
    pub total: u32,
    /// The search hit `max_results`, or the selector left matches unread.
    #[serde(default)]
    pub truncated: bool,
    /// The selector for matches this page did not return.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_selector: Option<Vec<String>>,
    /// Workspace the node associated with `path`, when any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace: Option<String>,
}
