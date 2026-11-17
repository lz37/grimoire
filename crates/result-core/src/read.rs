//! The read half of a result: one page of a virtual file, by line range.
//!
//! A read never trusts an index and never keeps one on disk. The first read of a
//! file scans it and remembers a checkpoint every [`CHECKPOINT_LINES`] real lines;
//! a later read seeks to the checkpoint at or before the first requested line and
//! scans from there. The checkpoints live in memory, carry the generation of the
//! file they describe, and are dropped the moment a compaction moves the bytes
//! ([`Store::bump_generation`]): an offset that survived a rewrite would page a
//! reader into the middle of another line.
//!
//! A page is rendered the way the model reads it: the line number and a colon,
//! then the folded segments of that real line, every continuation after the first
//! on its own line behind [`CONTINUATION`]. `raw` suppresses only the number; the
//! marker stays, because without it two folded parts of one line would be
//! indistinguishable from two lines.
//!
//! The one cut allowed inside a real line is the first line of the page being
//! larger than the whole byte budget. That page returns the line's prefix and says
//! `truncated`; it does **not** offer a selector for the rest of that line,
//! because the unit of continuation is a whole real line.

use std::io::{self, BufRead, Seek, SeekFrom};

use vfs_core::{LineError, RESULT_READ, Span, read_lines};

use crate::key::Key;
use crate::limits::CHECKPOINT_LINES;
use crate::port::{Source, Storage};
use crate::record::{EndReason, Record, parse_record};
use crate::store::{Checkpoints, Store};

/// Bytes one page returns when the caller names no budget.
pub const DEFAULT_PAGE_BYTES: usize = 256 * 1024;

/// One page of a virtual file.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Page {
  /// The rendered lines, joined by newlines; line numbers are suppressed under
  /// `raw`.
  pub text: String,
  /// `l` of the first record the file still holds.
  pub first_line: u64,
  /// `l` of the last line this page returned, or 0 when it returned none.
  pub last_line: u64,
  /// The highest `l` the file has ever held, dropped lines included.
  pub total_lines: u64,
  /// Bytes the file holds.
  pub bytes: u64,
  /// What to read next, when whole lines remain unread.
  pub next_selector: Option<Vec<String>>,
  /// The page stopped at the byte budget.
  pub truncated: bool,
  /// Lines were dropped from the head of this result.
  pub head_dropped: bool,
  /// The first line the file holds is only the tail of a larger line.
  pub partial_first_line: bool,
  /// The result has an `end` record, so no producer can append to it any more.
  pub closed: bool,
  /// Why it ended, when it is closed.
  pub end_reason: Option<EndReason>,
}

impl Page {
  /// The facts this page implies.
  ///
  /// A page is not the producer's terminal frame: it reports what the file holds
  /// now, which is what a caller needs to decide whether to read the rest. The
  /// byte count is the file's, because a compaction that dropped the head did not
  /// leave the original total behind.
  pub fn facts(&self) -> sigil_protocol::rpc::result::Facts {
    let complete = self.closed && self.end_reason == Some(EndReason::SourceEnd);
    sigil_protocol::rpc::result::Facts {
      bytes_seen: self.bytes,
      bytes_kept: self.bytes,
      total_lines: self.total_lines,
      head_dropped: self.head_dropped,
      partial_first_line: self.partial_first_line,
      source_complete: complete,
      incomplete_reason: if complete {
        None
      } else {
        self.end_reason.map(|reason| match reason {
          EndReason::SourceEnd => sigil_protocol::rpc::result::IncompleteReason::Decode,
          EndReason::Ceiling => sigil_protocol::rpc::result::IncompleteReason::Ceiling,
          EndReason::Disconnect => sigil_protocol::rpc::result::IncompleteReason::Disconnect,
          EndReason::Decode => sigil_protocol::rpc::result::IncompleteReason::Decode,
          EndReason::NodeShutdown => sigil_protocol::rpc::result::IncompleteReason::NodeShutdown,
        })
      },
      exit_code: None,
      signal: None,
      duration_ms: None,
      parts: Vec::new(),
    }
  }
}

/// Read one page of one result.
///
/// The selector follows the shared grammar; an unusable token is an
/// `InvalidInput` error rather than a silently different page.
pub fn page<S: Storage>(
  store: &Store<S>,
  key: &Key,
  selector: &[String],
  max_bytes: usize,
) -> io::Result<Page> {
  let budget = if max_bytes == 0 {
    DEFAULT_PAGE_BYTES
  } else {
    max_bytes
  };
  // A compaction can rename the file between the scan and the seek, which would
  // make every checkpoint an offset into bytes that are no longer there. The
  // generation is re-checked after the scan; a mismatch rescans once.
  let mut attempt = 0;
  let checkpoints = loop {
    let checkpoints = scan(store, key)?;
    if store.generation(key) == checkpoints.generation || attempt > 0 {
      break checkpoints;
    }
    attempt += 1;
  };
  let mut source = ResultLines {
    store,
    key: key.clone(),
    checkpoints: checkpoints.clone(),
  };
  let line_page =
    read_lines(&mut source, selector, RESULT_READ, budget).map_err(|error| match error {
      LineError::Selector(error) => io::Error::new(io::ErrorKind::InvalidInput, error.to_string()),
      LineError::Source(error) => io::Error::other(error.message),
    })?;
  Ok(Page {
    text: line_page.text,
    first_line: line_page.first_line,
    last_line: line_page.last_line,
    total_lines: line_page.total_lines,
    bytes: store.len(key).unwrap_or(0),
    next_selector: line_page.next_selector,
    truncated: line_page.truncated,
    head_dropped: checkpoints.first_line > 1,
    partial_first_line: checkpoints.partial_first_line,
    closed: checkpoints.closed,
    end_reason: checkpoints.end,
  })
}

/// A stored result's records as a line source for the shared driver.
struct ResultLines<'a, S> {
  store: &'a Store<S>,
  key: Key,
  checkpoints: Checkpoints,
}

impl<S: Storage> vfs_core::LineSource for ResultLines<'_, S> {
  fn normalize_cr(&self) -> bool {
    false
  }

  fn first_line(&self) -> u64 {
    self.checkpoints.first_line
  }

  fn total_lines(&self) -> u64 {
    self.checkpoints.total_lines
  }

  fn read_range(
    &mut self,
    span: Span,
    sink: &mut dyn FnMut(u64, &[u8], bool) -> bool,
  ) -> Result<(), sigil_protocol::error::ProtocolError> {
    use sigil_protocol::error::{ErrorCode, ProtocolError};

    let mut reader = open_at(self.store, &self.key, &self.checkpoints, span.start)
      .map_err(|error| ProtocolError::new(ErrorCode::UpstreamError, error.to_string()))?;
    let mut line = String::new();
    let mut current: Option<u64> = None;
    let mut content = String::new();
    loop {
      line.clear();
      let read = reader
        .read_line(&mut line)
        .map_err(|error| ProtocolError::new(ErrorCode::UpstreamError, error.to_string()))?;
      if read == 0 {
        if let Some(number) = current
          && span.holds(number)
          && !sink(number, content.as_bytes(), false)
        {
          return Ok(());
        }
        return Ok(());
      }
      if let Some(Record::R { l, d, .. }) = parse_record(line.trim_end_matches(['\n', '\r'])) {
        if current != Some(l) {
          if let Some(previous) = current {
            if span.holds(previous) && !sink(previous, content.as_bytes(), false) {
              return Ok(());
            }
            if previous >= span.end {
              return Ok(());
            }
          }
          current = Some(l);
          content.clear();
        }
        content.push_str(&d);
      }
    }
  }
}

/// Open one file for reading.
fn open_at<S: Storage>(
  store: &Store<S>,
  key: &Key,
  checkpoints: &Checkpoints,
  line: u64,
) -> io::Result<Box<dyn Source>> {
  let mut reader = store.open_source(key)?;
  let offset = checkpoint_offset(checkpoints, line);
  if offset > 0 {
    reader.seek(SeekFrom::Start(offset))?;
  }
  Ok(reader)
}

fn checkpoint_offset(checkpoints: &Checkpoints, line: u64) -> u64 {
  checkpoints
    .points
    .iter()
    .rev()
    .find(|(_, at)| *at <= line)
    .map(|(offset, _)| *offset)
    .unwrap_or(0)
}

/// Scan one file once, or reuse the checkpoints of an unchanged generation.
fn scan<S: Storage>(store: &Store<S>, key: &Key) -> io::Result<Checkpoints> {
  let generation = store.generation(key);
  let bytes = store.len(key).unwrap_or(0);
  if let Some(cached) = store.checkpoints(key, generation)
    && cached.bytes == bytes
  {
    return Ok(cached);
  }
  let mut reader = store.open_source(key)?;
  let mut offset = 0u64;
  let mut points: Vec<(u64, u64)> = Vec::new();
  let mut groups = 0u64;
  let mut current: Option<u64> = None;
  let mut first_line = 0u64;
  let mut total_lines = 0u64;
  let mut partial_first_line = false;
  let mut closed = false;
  let mut end: Option<EndReason> = None;
  let mut line = String::new();
  loop {
    line.clear();
    let read = reader.read_line(&mut line)?;
    if read == 0 {
      break;
    }
    match parse_record(line.trim_end_matches(['\n', '\r'])) {
      Some(Record::End { reason, .. }) => {
        closed = true;
        end = Some(reason);
      }
      Some(Record::R { l, partial, .. }) if current != Some(l) => {
        if groups.is_multiple_of(CHECKPOINT_LINES) {
          points.push((offset, l));
        }
        groups += 1;
        current = Some(l);
        total_lines = total_lines.max(l);
        if first_line == 0 {
          first_line = l;
          partial_first_line = partial;
        }
      }
      _ => {}
    }
    offset += read as u64;
  }
  let checkpoints = Checkpoints {
    generation,
    points,
    total_lines,
    first_line,
    partial_first_line,
    bytes,
    closed,
    end,
  };
  store.remember(key, checkpoints.clone());
  Ok(checkpoints)
}

#[cfg(test)]
mod tests;
