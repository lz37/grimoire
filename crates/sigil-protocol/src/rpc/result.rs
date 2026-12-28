use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Maximum number of foreground submissions requested in one metadata lookup.
pub const MAX_RESULT_SUBMISSIONS: usize = 64;

/// Submission IDs are host-generated, hyphenless UUIDs, never result addresses.
pub fn valid_result_submission(id: &str) -> bool {
  id.len() == 32
    && id
      .bytes()
      .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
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
  /// Timestamp from the stored stream's meta record, not the command exit time.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub created_s: Option<i64>,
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

/// `result.read` parameters.
///
/// `id` is the name `shell` or `shell.start` answered with. `selector` is the same
/// token list a file read takes: logical ranges, folded ranges, or `raw`; absent
/// opens the folded default page. A page never cuts inside a stored segment, so a
/// folded page may start or end inside one long logical line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ResultReadParams {
  /// Target that produced the result; absent means the node itself.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  pub id: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
}

/// `result.read` result: one page of a stored result.
///
/// `next_selector` is the selector for what this page did not return; it is absent
/// when everything selected was returned. `truncated` says the selector left lines
/// unread.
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

/// `result.list` parameters: the page of the result catalogue to read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ResultListParams {
  /// Only this target's catalogue; absent means the node itself.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Logical or folded document ranges; absent opens the default folded page.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
  /// Exact, caller-owned foreground submissions to reconcile alongside the page.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub submissions: Option<Vec<String>>,
}

/// `result.list` result, in result identity order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ResultListResult {
  pub results: Vec<ResultInfo>,
  /// Number of results this agent holds, not the number returned.
  #[serde(default)]
  pub total: u32,
  pub page: super::shared::ReadPage,
  /// Matches for requested submissions only, independent of the page selection.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub submissions: Option<BTreeMap<String, ResultInfo>>,
}

/// `result.release` parameters: the result to delete.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ResultReleaseParams {
  /// Target that produced the result; absent means the node itself.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  pub id: String,
}

/// `result.release` result. Releasing an already released result is not an error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ResultReleaseResult {
  /// Whether this call removed the file.
  pub released: bool,
}
