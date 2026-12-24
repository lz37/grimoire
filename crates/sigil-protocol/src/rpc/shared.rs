use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

/// Hard ceiling per opted-in consumer, independent of the display window.
pub const MAX_PROGRAM_BYTES: u64 = 1_048_576;

/// How long a complete file observation may authorize a guarded mutation.
pub const FS_WATCH_TTL_MS: u64 = 10 * 60 * 1_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ProgramStatus {
  Complete,
  Partial,
  Limit,
}

/// Produced from the original answer, never reconstructed from a display page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ProgramData {
  pub status: ProgramStatus,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(type = "unknown", optional)]
  pub value: Option<Value>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub reason: Option<String>,
}

impl ProgramData {
  pub fn complete(value: Value) -> Self {
    Self {
      status: ProgramStatus::Complete,
      value: Some(value),
      reason: None,
    }
  }

  pub fn partial(value: Value, reason: &str) -> Self {
    Self {
      status: ProgramStatus::Partial,
      value: Some(value),
      reason: Some(reason.into()),
    }
  }

  pub fn limit() -> Self {
    Self {
      status: ProgramStatus::Limit,
      value: None,
      reason: Some("program_bytes".into()),
    }
  }

  pub fn bounded(value: Value, max_bytes: u64) -> Self {
    if Self::fits(&value, max_bytes) {
      Self::complete(value)
    } else {
      Self::limit()
    }
  }

  /// Measure the borrowed answer before duplicating any content for a second projection.
  pub fn fits(value: &Value, max_bytes: u64) -> bool {
    let limit = max_bytes.min(MAX_PROGRAM_BYTES);
    limit > 0
      && match value {
        Value::String(text) => text.len() as u64 <= limit,
        _ => encoded_size(value, limit).is_some(),
      }
  }

  pub fn incomplete(mut self, reason: &str) -> Self {
    if self.status == ProgramStatus::Complete {
      self.status = ProgramStatus::Partial;
      self.reason = Some(reason.into());
    }
    self
  }
}

/// Count JSON bytes, stopping as soon as the value exceeds its remaining budget.
pub fn encoded_size(value: &(impl Serialize + ?Sized), limit: u64) -> Option<u64> {
  let mut writer = ByteBudget(limit);
  serde_json::to_writer(&mut writer, value).ok()?;
  Some(limit - writer.0)
}
struct ByteBudget(u64);

impl std::io::Write for ByteBudget {
  fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
    self.0 = self
      .0
      .checked_sub(bytes.len() as u64)
      .ok_or(std::io::ErrorKind::WriteZero)?;
    Ok(bytes.len())
  }

  fn flush(&mut self) -> std::io::Result<()> {
    Ok(())
  }
}

/// A page of an already-laid-out reading document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ReadPage {
  pub text: String,
  pub first_line: u64,
  pub last_line: u64,
  pub total_lines: u64,
  pub truncated: bool,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub next_selector: Option<Vec<String>>,
}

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
/// `data.detail` for an image larger than [`MAX_IMAGE_BYTES`], one whose decoded
/// size or pixel count exceeds the node's decode ceilings, or a transformed
/// image that would exceed the output pixel or encoded-byte ceilings.
pub const DETAIL_IMAGE_TOO_LARGE: &str = "image_too_large";
/// `data.detail` for a transform the image cannot satisfy: a rect outside the
/// displayed pixels, a zero-sized rect, or a scale that is not a finite number
/// greater than zero.
pub const DETAIL_IMAGE_TRANSFORM_INVALID: &str = "image_transform_invalid";
/// `data.detail` for an image that has no single still frame to transform: GIF,
/// APNG, or an animated WebP.
pub const DETAIL_IMAGE_TRANSFORM_UNSUPPORTED: &str = "image_transform_unsupported";
/// `data.detail` for bytes that are not the image their media type claims, or
/// are too corrupt for the decoder to reconstruct.
pub const DETAIL_IMAGE_DECODE_FAILED: &str = "image_decode_failed";
/// `data.reason` for a file that changed between the two reads of it.
pub const REASON_FILE_CHANGED: &str = "file_changed";
/// `data.reason` for a job id the node does not hold, including one from before a
/// weaved restart.
pub const REASON_JOB_UNKNOWN: &str = "job_unknown";
/// `data.reason` for refusing to admit a job while every retained job is live.
pub const REASON_JOB_CAPACITY: &str = "job_capacity";
/// `data.reason` for a request whose parameters do not fit the method.
pub const REASON_INVALID_PARAMS: &str = "invalid_params";
/// `data.reason` for a line or range selector outside the shared grammar.
pub const REASON_INVALID_SELECTOR: &str = "invalid_selector";
/// `data.reason` for a selector feature an action does not support.
pub const REASON_SELECTOR_UNSUPPORTED: &str = "selector_unsupported";
/// `data.reason` for a background task that ended without an answer.
pub const REASON_TASK_FAILED: &str = "task_failed";
/// `data.reason` for a path the OS refused to use for another reason.
pub const REASON_IO_ERROR: &str = "io_error";
