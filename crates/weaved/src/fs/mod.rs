//! Target-native filesystem operations behind `fs.stat`, `fs.list`, `fs.read`,
//! `fs.write`, `fs.edit` and `fs.delete`.
//!
//! Three rules shape this module:
//!
//! * **Literal first.** A path may carry a line-selector suffix (`:120-180`).
//!   The literal path — suffix included — is tried first, and only a genuine
//!   `ENOENT` lets the selector apply to the base path. A real file whose name
//!   ends in a selector-like suffix therefore wins over the range.
//! * **Resolve before I/O.** Every path is syntax-checked and canonicalized
//!   (which follows symlinks) before any file is opened, so every result and
//!   every refusal names the path the node actually touched.
//! * **Bounded work.** A read scans the file for its exact line count but
//!   returns only the selected page; the selector is the whole budget and no
//!   real line is ever cut.
//!
//! Mutations add a fourth rule, which [`mutate`] owns: a `fs.write`/`fs.edit`
//! only ever lands through an atomic rename of a fully written temp file, so a
//! reader sees the old file or the new one and never a partial one.
//!
//! [`delete`] applies the same resolution before it removes anything and adds the one
//! rule a removal needs: the entry is what is deleted, never what a symlink at it
//! names, and a tree is enumerated and refused as a whole before the first
//! unlink.
//!
//! [`list`] answers one directory level at a time: the immediate entries, sorted
//! by name, with the entry's own kind and never a followed link.
//!
//! [`image`] is the one byte stream: it applies the same path rules, refuses a
//! file over its own size bound, and streams the bytes as base64 frames whose
//! count and version describe exactly what was sent.
//!
//! Parameter problems use `bad_frame`: the frozen error table has no
//! `invalid_argument`, and a malformed selector is a broken request rather than a
//! filesystem outcome.
//!
//! `read` renders one page through the selector grammar it shares with `result`:
//! the request's token list, or the `:...` suffix of a path whose literal
//! spelling did not exist.

pub mod delete;
pub mod image;
pub mod list;
pub mod mutate;
pub(crate) mod patch;
pub mod path;
pub(crate) mod program;
pub mod read;
pub mod selector;

use std::path::PathBuf;

use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::fs::{
  EntryKind, FsReadParams, FsReadResult, FsStatParams, FsStatResult, ReadResolution,
};
#[cfg(test)]
use sigil_protocol::rpc::shared::ProgramStatus;
use sigil_protocol::rpc::shared::{
  DETAIL_NOT_A_REGULAR_FILE, DETAIL_NOT_UTF8, REASON_INVALID_PARAMS, REASON_INVALID_SELECTOR,
};

use self::selector::Suffix;
use crate::observe::ObservationProof;
#[cfg(test)]
use crate::observe::Watch;

/// `fs.stat`: canonical path, entry kind, size, opaque version and mtime.
pub fn stat(params: &FsStatParams) -> Result<FsStatResult, ProtocolError> {
  path::validate(&params.path)?;
  let canonical = std::fs::canonicalize(&params.path)
    .map_err(|error| path::from_io(&params.path, "resolve", &error))?;
  let metadata = std::fs::metadata(&canonical)
    .map_err(|error| path::from_io(&path::display(&canonical), "stat", &error))?;

  let kind = if metadata.is_file() {
    EntryKind::File
  } else if metadata.is_dir() {
    EntryKind::Directory
  } else {
    EntryKind::Other
  };
  let size = if kind == EntryKind::Directory {
    0
  } else {
    metadata.len()
  };
  Ok(FsStatResult {
    path: path::display(&canonical),
    kind,
    size,
    version: path::version(&metadata),
    mtime_ms: path::mtime_ms(&metadata),
    // Association is decided by the caller that knows the registry; the
    // filesystem layer reports only what it saw.
    workspace: None,
  })
}

/// A file read whose observation is not published until its answer is known to
/// be deliverable.
pub(crate) struct PendingRead {
  pub(crate) result: FsReadResult,
  pub(crate) proof: ObservationProof,
}

/// `fs.read`: a literal-file read, or the selector over its base path.
///
/// The connection's watch is published only by a successful ordinary read. A
/// program read never becomes ordinary `Observed` evidence: a complete program
/// answer publishes program-only proof for an explicit version instead, and a
/// limited or failed program answer publishes nothing.
#[cfg(test)]
pub fn read(params: &FsReadParams, watch: &Watch) -> Result<FsReadResult, ProtocolError> {
  let PendingRead { result, proof } = read_pending(params)?;
  match result.program.as_ref() {
    None => proof.publish(watch),
    Some(program) if program.status == ProgramStatus::Complete => proof.publish_program(watch),
    Some(_) => {}
  }
  Ok(result)
}

/// Read one file and return its observation proof without publishing it.
///
/// The dispatch layer publishes the proof only after the answer has been fitted
/// to one frame, so a refused answer can never authorize a later write.
pub(crate) fn read_pending(params: &FsReadParams) -> Result<PendingRead, ProtocolError> {
  let selector = params.selector.clone().unwrap_or_default();
  let attempt = attempts(&params.path, params.selector_fallback.as_deref())?;

  // A colon on Windows would open an alternate data stream, not a literal filename.
  let probe_literal = !cfg!(windows) || attempt.fallback.is_none();

  if probe_literal {
    path::validate(&attempt.literal)?;
  }
  path::validate(&attempt.base)?;

  // Literal first: the full path, selector-like suffix included, may be a real
  // file. Only `NotFound` may fall through to the selector.
  if probe_literal {
    match std::fs::canonicalize(&attempt.literal) {
      Ok(canonical) => {
        // A literal path keeps the request's selector: its own suffix-shaped
        // tail is part of the file's name, not a selection.
        let outcome = read::read_file_with_program(&canonical, &selector, params.program_bytes)?;
        let proof = ObservationProof::new(&canonical, &outcome.version);
        return Ok(PendingRead {
          result: result(canonical, outcome, ReadResolution::Literal),
          proof,
        });
      }
      Err(error) if path::is_missing(&error) && attempt.fallback.is_some() => {}
      Err(error) if path::is_missing(&error) => {
        return Err(path::not_found(&attempt.tried()));
      }
      Err(error) => return Err(path::from_io(&attempt.literal, "resolve", &error)),
    }
  }

  let Some(suffix) = attempt.fallback.as_deref() else {
    return Err(path::not_found(&attempt.tried()));
  };
  let suffix = Suffix::parse(suffix).ok_or_else(|| invalid_selector(suffix))?;
  let selector = suffix.apply(&selector);
  let canonical = match std::fs::canonicalize(&attempt.base) {
    Ok(canonical) => canonical,
    Err(error) if path::is_missing(&error) => {
      return Err(path::not_found(&attempt.tried()));
    }
    Err(error) => return Err(path::from_io(&attempt.base, "resolve", &error)),
  };
  let outcome = read::read_file_with_program(&canonical, &selector, params.program_bytes)?;
  let proof = ObservationProof::new(&canonical, &outcome.version);
  Ok(PendingRead {
    result: result(canonical, outcome, ReadResolution::Lines),
    proof,
  })
}

/// The two paths a selector-bearing read may name.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Attempt {
  /// The path with the selector-like suffix, as a real file could be named.
  literal: String,
  /// The path the selector applies to.
  base: String,
  fallback: Option<String>,
}

impl Attempt {
  fn tried(&self) -> Vec<String> {
    if self.literal == self.base {
      vec![self.base.clone()]
    } else {
      vec![self.literal.clone(), self.base.clone()]
    }
  }
}

/// A Windows workspace validates the path before dispatch. Keep a separately
/// supplied selector out of that path, but never strip an unclaimed colon.
pub(crate) fn read_path(params: &FsReadParams) -> &str {
  #[cfg(windows)]
  if params.workspace.is_some()
    && let Some(suffix) = params.selector_fallback.as_deref()
    && let Some(base) = params.path.strip_suffix(suffix)
  {
    return base;
  }
  &params.path
}

/// Accept both conventions the caller may use: `path` already carrying the
/// suffix, or `path` stripped with the suffix beside it. Both describe the same
/// literal candidate and the same base, so one normalization serves both.
fn attempts(path: &str, fallback: Option<&str>) -> Result<Attempt, ProtocolError> {
  let Some(suffix) = fallback else {
    return Ok(Attempt {
      literal: path.to_string(),
      base: path.to_string(),
      fallback: None,
    });
  };
  if !suffix.starts_with(':') {
    return Err(invalid_selector(suffix));
  }
  let (literal, base) = match path.strip_suffix(suffix) {
    Some(base) if !base.is_empty() => (path.to_string(), base.to_string()),
    Some(_) => return Err(invalid_selector(suffix)),
    None => (format!("{path}{suffix}"), path.to_string()),
  };
  Ok(Attempt {
    literal,
    base,
    fallback: Some(suffix.to_string()),
  })
}

fn result(canonical: PathBuf, outcome: read::Outcome, resolved_as: ReadResolution) -> FsReadResult {
  FsReadResult {
    path: path::display(&canonical),
    text: outcome.text,
    first_line: outcome.first_line,
    last_line: outcome.last_line,
    total_lines: outcome.total_lines,
    next_selector: outcome.next_selector,
    truncated: outcome.truncated,
    version: outcome.version,
    resolved_as,
    workspace: None,
    program: outcome.program,
  }
}

/// A `bad_frame` failure for one broken parameter. The method names itself, so
/// every operation reports a malformed request the same way.
pub(crate) fn invalid_param(method: &str, field: &str, detail: &str) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::BadFrame,
    format!("invalid {method} parameter `{field}`: {detail}"),
  )
  .with_data(json!({ "reason": REASON_INVALID_PARAMS, "field": field }))
}

/// `path_invalid` for a target that exists but is not a regular file.
fn not_a_file(display: &str, kind: &str) -> ProtocolError {
  path::invalid(
    format!("{display} is not a regular file"),
    json!({
        "reason": path::REASON_ILLEGAL_ON_TARGET,
        "detail": DETAIL_NOT_A_REGULAR_FILE,
        "kind": kind,
        "path": display,
    }),
  )
}

/// `path_invalid` for a file whose bytes are not UTF-8 text.
fn not_utf8(display: &str, byte_offset: u64, line_number: u64) -> ProtocolError {
  path::invalid(
    format!("{display} is not UTF-8 text"),
    json!({
        "reason": path::REASON_ILLEGAL_ON_TARGET,
        "detail": DETAIL_NOT_UTF8,
        "path": display,
        "byte_offset": byte_offset,
        "line": line_number,
    }),
  )
}

fn invalid_selector(suffix: &str) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::BadFrame,
    format!("invalid line selector `{suffix}`"),
  )
  .with_data(json!({ "reason": REASON_INVALID_SELECTOR, "selector": suffix }))
}

#[cfg(test)]
mod tests;
