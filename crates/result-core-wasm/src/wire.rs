//! What the bridge answers with: small JSON metadata, byte bodies, and failures.
//!
//! A store handle, a listing, a fact set or a failure is a few hundred bytes, so
//! it travels as JSON. A page's text and a channel tail can be hundreds of
//! kilobytes, so they travel as an untouched byte body next to a JSON header:
//! `[u32 LE header length][header JSON][body]`. Nothing here re-encodes, escapes
//! or parses a body, and nothing on the host side has to hold a second copy of the
//! result rules to read one.
//!
//! The module is public because it is the bridge's transport contract: the WASM
//! exports, the Node loader and the shared conformance runner all speak it, and a
//! native host that wants the same bytes calls the same functions.
//!
//! Failures are the native protocol projection — `{ code, message, data? }` — so
//! the host raises the same `CoreError` the node would have produced. A failure the
//! host itself reported keeps its message and payload, and its own code only selects
//! the `io::ErrorKind` the protocol code is derived from: a host cannot hand a
//! consumer a code no `CoreError` knows.

use result_core::{EndReason, FileInfo, Limits, Page, SweepReport, Tail, Verdict};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::bridge::HostFailure;

/// The `open_store` body: the limits this host's namespace obeys.
///
/// Every field is optional; an absent one keeps the core's default.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpenConfig {
  #[serde(default)]
  pub limits: LimitOverrides,
}

/// The limits a host may override, named as the core names them.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LimitOverrides {
  retain: Option<u64>,
  compact_at: Option<u64>,
  discard: Option<u64>,
  idle_ttl_ms: Option<u64>,
  max_lifetime_ms: Option<u64>,
  quota: Option<u64>,
  sweep_interval_ms: Option<u64>,
}

impl LimitOverrides {
  /// Apply the overrides the host named, leaving the rest at the core's default.
  pub fn apply(self, limits: &mut Limits) {
    if let Some(value) = self.retain {
      limits.retain = value;
    }
    if let Some(value) = self.compact_at {
      limits.compact_at = value;
    }
    if let Some(value) = self.discard {
      limits.discard = value;
    }
    if let Some(value) = self.idle_ttl_ms {
      limits.idle_ttl_ms = value;
    }
    if let Some(value) = self.max_lifetime_ms {
      limits.max_lifetime_ms = value;
    }
    if let Some(value) = self.quota {
      limits.quota = value;
    }
    if let Some(value) = self.sweep_interval_ms {
      limits.sweep_interval_ms = value;
    }
  }
}

/// The limits one store enforces, in the host's spelling.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LimitsView {
  pub retain: u64,
  pub compact_at: u64,
  pub discard: u64,
  pub idle_ttl_ms: u64,
  pub max_lifetime_ms: u64,
  pub quota: u64,
  pub sweep_interval_ms: u64,
}

impl From<&Limits> for LimitsView {
  fn from(limits: &Limits) -> Self {
    Self {
      retain: limits.retain,
      compact_at: limits.compact_at,
      discard: limits.discard,
      idle_ttl_ms: limits.idle_ttl_ms,
      max_lifetime_ms: limits.max_lifetime_ms,
      quota: limits.quota,
      sweep_interval_ms: limits.sweep_interval_ms,
    }
  }
}

/// What `open_store` and `store_epoch` report: the epoch a reader must see.
///
/// The epoch is a decimal string so a full 64-bit value never loses precision
/// crossing into JavaScript.
#[derive(Debug, Serialize)]
pub struct EpochView {
  pub epoch: String,
  pub limits: LimitsView,
}

/// What one sweep did.
#[derive(Debug, Serialize)]
pub struct SweepView {
  pub freed: u64,
  pub removed: u32,
  pub failed: u32,
}

impl From<SweepReport> for SweepView {
  fn from(report: SweepReport) -> Self {
    Self {
      freed: report.freed,
      removed: report.removed,
      failed: report.failed,
    }
  }
}

/// The key one model-visible id resolved to.
#[derive(Debug, Serialize)]
pub struct ResolveView {
  pub key: String,
}

/// One stored result, as a listing reports it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileView {
  pub key: String,
  pub id: String,
  pub created_s: i64,
  pub modified_ms: i64,
  pub bytes: u64,
  pub closed: bool,
  pub lines: u64,
}

impl FileView {
  pub fn all(files: Vec<FileInfo>) -> Vec<Self> {
    files
      .into_iter()
      .map(|file| Self {
        key: file.key.as_str().to_string(),
        id: file.id,
        created_s: file.created_s,
        modified_ms: file.modified_ms,
        bytes: file.bytes,
        closed: file.closed,
        lines: file.lines,
      })
      .collect()
  }
}

/// The results one listing holds.
#[derive(Debug, Serialize)]
pub struct ListView {
  pub results: Vec<FileView>,
}

/// The identity of one stream, once it has a file.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamIdView {
  pub id: Option<String>,
  pub key: Option<String>,
}

impl StreamIdView {
  pub fn new(id: Option<String>, key: Option<String>) -> Self {
    Self { id, key }
  }
}

/// What a stream is right now, without closing it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamStateView {
  pub id: Option<String>,
  pub key: Option<String>,
  pub closed: bool,
  pub bytes: u64,
  pub lines: u64,
}

impl StreamStateView {
  pub fn new(
    id: Option<String>,
    key: Option<String>,
    closed: bool,
    bytes: u64,
    lines: u64,
  ) -> Self {
    Self {
      id,
      key,
      closed,
      bytes,
      lines,
    }
  }
}

/// What one write decided.
#[derive(Debug, Serialize)]
pub struct VerdictView {
  pub verdict: &'static str,
}

impl VerdictView {
  pub fn new(verdict: Verdict) -> Self {
    Self {
      verdict: verdict_name(verdict),
    }
  }
}

/// The host spelling of one write verdict.
pub fn verdict_name(verdict: Verdict) -> &'static str {
  match verdict {
    Verdict::Continue => "continue",
    Verdict::Ceiling => "ceiling",
  }
}

/// One page of real lines, as the shared reader planned it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PageHeader {
  text_bytes: usize,
  first_line: u64,
  last_line: u64,
  total_lines: u64,
  bytes: u64,
  next_selector: Option<Vec<String>>,
  truncated: bool,
  head_dropped: bool,
  partial_first_line: bool,
  closed: bool,
  end_reason: Option<EndReason>,
  facts: sigil_protocol::rpc::result::Facts,
}

/// One page and its text body.
///
/// The header is the page without its text; `textBytes` says how many bytes of the
/// body belong to it, so the host slices the text without parsing anything.
pub fn page_frame(page: &Page) -> Result<Vec<u8>, serde_json::Error> {
  let header = PageHeader {
    text_bytes: page.text.len(),
    first_line: page.first_line,
    last_line: page.last_line,
    total_lines: page.total_lines,
    bytes: page.bytes,
    next_selector: page.next_selector.clone(),
    truncated: page.truncated,
    head_dropped: page.head_dropped,
    partial_first_line: page.partial_first_line,
    closed: page.closed,
    end_reason: page.end_reason,
    facts: page.facts(),
  };
  framed(&header, page.text.as_bytes())
}

/// One byte range inside a tail body.
#[derive(Debug, Serialize)]
struct TailRange {
  offset: usize,
  bytes: usize,
}

/// Where each channel's text starts in the tail body.
#[derive(Debug, Serialize)]
struct TailHeader {
  stdout: TailRange,
  stderr: TailRange,
  body: TailRange,
}

/// Every channel's rendered tail and one body holding all three.
pub fn tail_frame(tail: &Tail) -> Result<Vec<u8>, serde_json::Error> {
  let stdout = tail.stdout.len();
  let stderr = tail.stderr.len();
  let mut body = Vec::with_capacity(stdout + stderr + tail.body.len());
  body.extend_from_slice(tail.stdout.as_bytes());
  body.extend_from_slice(tail.stderr.as_bytes());
  body.extend_from_slice(tail.body.as_bytes());
  let header = TailHeader {
    stdout: TailRange {
      offset: 0,
      bytes: stdout,
    },
    stderr: TailRange {
      offset: stdout,
      bytes: stderr,
    },
    body: TailRange {
      offset: stdout + stderr,
      bytes: tail.body.len(),
    },
  };
  framed(&header, &body)
}

/// `[u32 LE header length][header JSON][body]`.
fn framed<T: Serialize>(header: &T, body: &[u8]) -> Result<Vec<u8>, serde_json::Error> {
  let header = serde_json::to_vec(header)?;
  let mut frame = Vec::with_capacity(4 + header.len() + body.len());
  let length = u32::try_from(header.len()).unwrap_or(u32::MAX);
  frame.extend_from_slice(&length.to_le_bytes());
  frame.extend_from_slice(&header);
  frame.extend_from_slice(body);
  Ok(frame)
}

/// The header and the body of one frame, or `None` for bytes that are not a frame.
pub fn split_frame(frame: &[u8]) -> Option<(Value, &[u8])> {
  let length = frame.get(..4)?;
  let length = u32::from_le_bytes(length.try_into().ok()?) as usize;
  let header = serde_json::from_slice(frame.get(4..4 + length)?).ok()?;
  Some((header, frame.get(4 + length..)?))
}

/// Render one failure body: `{ code, message, data? }`.
pub fn failure(code: &str, message: impl Into<String>) -> String {
  json!({ "code": code, "message": message.into() }).to_string()
}

/// Render the failure the host would have raised, or the core's own projection.
pub fn io_failure(error: &std::io::Error) -> String {
  let host = error
    .get_ref()
    .and_then(|inner| inner.downcast_ref::<HostFailure>());
  // The code is the protocol's, derived from the io kind the host's own code asked
  // for: the node flattens a storage failure the same way, so a host cannot invent a
  // code no consumer knows. What survives whole is the host's message and payload.
  let mut body = match error.kind() {
    std::io::ErrorKind::NotFound => json!({ "code": "gone" }),
    std::io::ErrorKind::InvalidInput => json!({ "code": "bad_frame" }),
    std::io::ErrorKind::AlreadyExists => json!({
      "code": "precondition_failed",
      "data": { "reason": sigil_protocol::error::REASON_ALREADY_EXISTS },
    }),
    _ => json!({ "code": "upstream_error" }),
  };
  let message = match host {
    Some(host) => host.message.clone(),
    None => error.to_string(),
  };
  if let Some(object) = body.as_object_mut() {
    object.insert("message".to_string(), Value::from(message));
    // A refusal that is not one of the protocol's own shapes keeps the host's detail.
    if error.kind() != std::io::ErrorKind::AlreadyExists
      && let Some(data) = host.and_then(|host| host.data.clone())
    {
      object.insert("data".to_string(), data);
    }
  }
  body.to_string()
}

/// Decode one wire spelling — a channel or an end reason — through its own serde
/// spelling, so the vocabulary has one definition.
pub fn from_wire<T: DeserializeOwned>(what: &str, name: &str) -> Result<T, String> {
  serde_json::from_value::<T>(Value::String(name.to_string()))
    .map_err(|_| failure("bad_frame", format!("unknown {what}: {name}")))
}
