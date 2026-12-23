//! One LSP answer as the protocol's page envelope.
//!
//! Rendering lives in [`vfs_render::lsp`]: one Markdown document per call, laid
//! out before anything is selected. This module is the boundary — it carries the
//! shared line core's page into [`ReadPage`] and projects a selector failure onto
//! the action the caller named — so an LSP page cannot disagree with `read` about
//! folding, numbering or the continuation.
//!
//! A reply produced by one execution is the one document that cannot be re-read
//! from its source, so it is written to the caller's result store before it is
//! paged: the preview reads the same lines, and every later page reads the sealed
//! copy instead of running the method again.

use std::sync::Arc;

use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::shared::{DEFAULT_RESULT_BYTES, ReadPage};
use vfs_core::{LSP_REQUEST, LineError, LinePage, read_captured_text_page};

use crate::exec::REASON_RESULT_UNAVAILABLE;
use crate::stream::{Channel, EndReason, GROUP_BYTES, Stream, StreamStore, Verdict};

/// `data.reason` for a reply the result store cannot hold whole.
pub(crate) const REASON_RESULT_TOO_LARGE: &str = "result_too_large";

const MAX_REPLY_BYTES: u64 = 16 * 1024 * 1024;

/// Carry one rendered page across the protocol boundary.
///
/// `action` names the method in the selector error, which is the same name the
/// capability declared.
///
/// # Errors
///
/// Returns the selector error, or the source error when the document could not be
/// rendered, projected as the protocol reports it.
pub(crate) fn read(
  page: Result<LinePage, LineError>,
  action: &str,
) -> Result<ReadPage, ProtocolError> {
  page
    .map(ReadPage::from)
    .map_err(|error| error.protocol(action))
}

/// Seal one reply's document in the caller's result store and page it.
///
/// The document is written once, exactly as it was laid out, under the caller's
/// agent; the writer's own inline budget decides whether anything is stored, so a
/// short reply stays in memory and has no id. A reply that fits is served whole
/// (its page cannot name a continuation that has nowhere to go), while a stored
/// reply opens on the default folded window whose `next_selector` is a
/// `result.read` selector for that same document.
///
/// # Errors
///
/// Returns `overloaded` with [`REASON_RESULT_TOO_LARGE`] when the document cannot
/// be held whole, rather than sealing a head-dropped or partial copy and calling
/// it a success.
pub(super) fn sealed(
  streams: &Arc<StreamStore>,
  owner: crate::stream::ResultOwner,
  document: &str,
) -> Result<(ReadPage, PendingResult), ProtocolError> {
  if document.len() as u64 > MAX_REPLY_BYTES {
    return Err(too_large(MAX_REPLY_BYTES, "raw output"));
  }
  let limits = streams.limits();
  // A ceiling or failed seal can already have spilled. Arm cleanup before the first write.
  let mut pending = PendingResult {
    stream: Stream::foreground(Arc::clone(streams), Some(owner.key()), DEFAULT_RESULT_BYTES),
    published: false,
    bytes_kept: 0,
    total_lines: 0,
  };
  let stream = &pending.stream;
  let mut rest = document.as_bytes();
  while !rest.is_empty() {
    let take = rest.len().min(GROUP_BYTES);
    if stream.write(Channel::Body, &rest[..take]) == Verdict::Ceiling {
      return Err(too_large(limits.discard, "result write"));
    }
    rest = &rest[take..];
  }
  let facts = stream.finish(EndReason::SourceEnd);
  if !facts.source_complete {
    return Err(unavailable("could not seal the language server's reply"));
  }
  if facts.bytes_seen > limits.retain || facts.head_dropped || facts.partial_first_line {
    return Err(too_large(limits.retain, "result retention"));
  }
  pending.bytes_kept = facts.bytes_kept;
  pending.total_lines = facts.total_lines;

  if let Some(key) = pending.stream.key() {
    // Preview the capture with the same reader as result_read, including its
    // original segment boundaries and any bare carriage return at EOF.
    let page = streams.page(&key, &[]).map_err(|error| {
      unavailable(format!(
        "could not read the sealed language server reply: {error}"
      ))
    })?;
    return Ok((
      ReadPage {
        text: page.text,
        first_line: page.first_line,
        last_line: page.last_line,
        total_lines: page.total_lines,
        next_selector: page.next_selector,
        truncated: page.truncated,
      },
      pending,
    ));
  }

  let page = read_captured_text_page(document, &["folded:1-".into()], LSP_REQUEST)
    .map(ReadPage::from)
    .map_err(|error| error.protocol(LSP_REQUEST.action.as_ref()))?;
  Ok((page, pending))
}

/// Keep ownership of a new capture until its request has an answer to return.
pub(super) struct PendingResult {
  stream: Arc<Stream>,
  published: bool,
  bytes_kept: u64,
  total_lines: u64,
}

impl PendingResult {
  pub(super) fn id(&self) -> Option<String> {
    self.stream.id()
  }

  pub(super) fn created_s(&self) -> Option<i64> {
    self.stream.created_s()
  }

  /// Bytes retained by the sealed stream, matching the provider's facts.
  pub(super) fn bytes_kept(&self) -> u64 {
    self.bytes_kept
  }

  /// Logical lines numbered in the sealed stream.
  pub(super) fn total_lines(&self) -> u64 {
    self.total_lines
  }

  pub(super) fn publish(mut self) {
    self.published = true;
  }
}

impl Drop for PendingResult {
  fn drop(&mut self) {
    if !self.published
      && let Some(key) = self.stream.key()
    {
      let _ = self.stream.store().remove(&key);
    }
  }
}

fn unavailable(message: impl Into<String>) -> ProtocolError {
  ProtocolError::new(ErrorCode::UpstreamError, message)
    .with_data(json!({"reason": REASON_RESULT_UNAVAILABLE}))
}

fn too_large(limit: u64, budget: &str) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::Overloaded,
    format!("the reply cannot be stored whole: it exceeds the {limit}-byte {budget} limit"),
  )
  .with_data(json!({
      "reason": REASON_RESULT_TOO_LARGE,
      "max_bytes": limit,
  }))
}
