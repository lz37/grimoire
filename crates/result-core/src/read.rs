//! The read half of a result: one page of a virtual file, by line range.
//!
//! A read never trusts an index and never keeps one on disk. The first read of a
//! file scans it and remembers a checkpoint every [`CHECKPOINT_LINES`] real lines
//! and every [`CHECKPOINT_LINES`] folded lines; a later read seeks to the
//! checkpoint at or before the first requested unit and scans from there. The
//! checkpoints live in memory, carry the generation of the file they describe, and
//! are dropped the moment a compaction moves the bytes ([`Store::bump_generation`]):
//! an offset that survived a rewrite would page a reader into the middle of
//! another line.
//!
//! The stored file is the truth of both coordinates. A logical line is the run of
//! records that share one `l`, and each of those records is one of its display
//! segments: the producer folded before it stored, so a logical page and a folded
//! page both hand the stored segments back instead of re-folding their text. The
//! `f` flag is the continuation marker the reader renders, and re-folding would
//! re-cut a line whose producer chose a whitespace break and hold a whole logical
//! line in memory to answer a page of it.
//!
//! A page never cuts inside a stored segment: the selector is the whole budget, so
//! an explicit range returns every selected segment in full, however wide the
//! logical line holding it is.

use std::io::{self, BufRead, Seek, SeekFrom};

use vfs_core::fold::Segment;
use vfs_core::{LineError, RESULT_READ, Span, read_lines};

use crate::key::Key;
use crate::limits::CHECKPOINT_LINES;
use crate::port::{Source, Storage};
use crate::record::{EndReason, Record, parse_record};
use crate::store::{Checkpoints, Store};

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
  /// The page left lines unread.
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
      created_s: None,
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
pub fn page<S: Storage>(store: &Store<S>, key: &Key, selector: &[String]) -> io::Result<Page> {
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
  let line_page = read_lines(&mut source, selector, RESULT_READ).map_err(|error| match error {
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
///
/// Both coordinates hand each record over as the segment the producer stored: a
/// logical range selects whole `l` groups through the logical checkpoints and a
/// folded range selects units through the folded ones. Neither path re-folds a
/// captured line, re-reads a line it does not serve, or holds more than the
/// record it is looking at — the stored presentation is the document.
struct ResultLines<'a, S> {
  store: &'a Store<S>,
  key: Key,
  checkpoints: Checkpoints,
}

impl<S: Storage> ResultLines<'_, S> {
  /// One reader positioned at the logical checkpoint at or before `line`.
  fn at_line(&self, line: u64) -> io::Result<Records> {
    open_at(
      self.store,
      &self.key,
      checkpoint_offset(&self.checkpoints.points, line),
    )
  }

  /// One reader positioned at the folded checkpoint at or before `unit`.
  fn at_unit(&self, unit: u64) -> io::Result<Records> {
    let (offset, first) = folded_origin(&self.checkpoints, unit);
    let mut records = open_at(self.store, &self.key, offset)?;
    records.unit = first;
    Ok(records)
  }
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

  fn total_folded_lines(&self) -> Option<u64> {
    // The scan already counted the stored segments: a folded page must not fold
    // the whole file again just to learn where its own range ends.
    Some(self.checkpoints.total_folded)
  }

  fn read_segments(
    &mut self,
    span: Span,
    sink: &mut dyn FnMut(u64, Segment, &str) -> bool,
  ) -> Result<(), sigil_protocol::error::ProtocolError> {
    // A logical range seeks by the logical checkpoints: the file stores one
    // record per display segment, so a line is served segment by segment, with
    // the flag the producer wrote deciding number and marker.
    let mut records = self.at_line(span.start).map_err(source_error)?;
    while let Some(record) = records.next().map_err(source_error)? {
      let Record::R { l, f, d, .. } = record else {
        continue;
      };
      if l < span.start {
        continue;
      }
      if l > span.end {
        return Ok(());
      }
      let kind = if f {
        Segment::Continuation
      } else {
        Segment::Start
      };
      if !sink(l, kind, &d) {
        return Ok(());
      }
    }
    Ok(())
  }

  fn read_range(
    &mut self,
    span: Span,
    sink: &mut dyn FnMut(u64, &[u8]) -> bool,
  ) -> Result<(), sigil_protocol::error::ProtocolError> {
    // The bytes of one logical line are its stored segments joined in file
    // order: the captured text with the producer's fold already applied.
    let mut content = String::new();
    let mut current: Option<u64> = None;
    self.read_segments(span, &mut |line, _, text| {
      if current != Some(line) {
        if let Some(previous) = current
          && !sink(previous, content.as_bytes())
        {
          return false;
        }
        content.clear();
        current = Some(line);
      }
      content.push_str(text);
      true
    })?;
    if let Some(number) = current {
      let _ = sink(number, content.as_bytes());
    }
    Ok(())
  }

  fn read_folded(
    &mut self,
    span: Span,
    sink: &mut dyn FnMut(u64, u64, Segment, &str) -> bool,
  ) -> Result<(), sigil_protocol::error::ProtocolError> {
    let mut records = self.at_unit(span.start).map_err(source_error)?;
    let mut unit = records.unit;
    while let Some(record) = records.next().map_err(source_error)? {
      let Record::R { l, f, d, .. } = record else {
        continue;
      };
      let served = unit;
      unit += 1;
      if served < span.start {
        continue;
      }
      if served > span.end {
        return Ok(());
      }
      // The stored flag is the presentation: a record after the first one of its
      // `l` is a continuation even when a compaction made it the first record the
      // file still holds.
      let kind = if f {
        Segment::Continuation
      } else {
        Segment::Start
      };
      if !sink(l, served, kind, &d) {
        return Ok(());
      }
    }
    Ok(())
  }
}

/// One file opened for reading, with its record buffer reused.
///
/// A record is one JSONL line, and the writer keeps one segment in one record, so
/// the buffer is bounded by the display fold's width plus JSON escaping — never by
/// the size of a logical line.
struct Records {
  reader: Box<dyn Source>,
  line: String,
  /// The folded line the next record takes, for a reader opened on a checkpoint.
  unit: u64,
}

impl Records {
  /// The next record, or `None` at the end of the file.
  ///
  /// A line that is not a record — a trailing partial write, a record kind this
  /// version does not know — is skipped rather than mistaken for the end.
  fn next(&mut self) -> io::Result<Option<Record>> {
    loop {
      self.line.clear();
      if self.reader.read_line(&mut self.line)? == 0 {
        return Ok(None);
      }
      if let Some(record) = parse_record(self.line.trim_end_matches(['\n', '\r'])) {
        return Ok(Some(record));
      }
    }
  }
}

/// Open one file for reading, starting at `offset`.
fn open_at<S: Storage>(store: &Store<S>, key: &Key, offset: u64) -> io::Result<Records> {
  let mut reader = store.open_source(key)?;
  if offset > 0 {
    reader.seek(SeekFrom::Start(offset))?;
  }
  Ok(Records {
    reader,
    line: String::new(),
    unit: 0,
  })
}

/// The byte offset a checkpoint list names for `unit`, or 0.
fn checkpoint_offset(points: &[(u64, u64)], unit: u64) -> u64 {
  points
    .iter()
    .rev()
    .find(|(_, at)| *at <= unit)
    .map(|(offset, _)| *offset)
    .unwrap_or(0)
}

/// The byte offset and folded line the checkpoints name for `unit`.
fn folded_origin(checkpoints: &Checkpoints, unit: u64) -> (u64, u64) {
  checkpoints
    .folded
    .iter()
    .rev()
    .find(|(_, at)| *at <= unit)
    .map_or((0, 1), |(offset, at)| (*offset, *at))
}

/// One read or parse failure, as the driver reports it.
fn source_error(error: io::Error) -> sigil_protocol::error::ProtocolError {
  use sigil_protocol::error::{ErrorCode, ProtocolError};
  ProtocolError::new(ErrorCode::UpstreamError, error.to_string())
}

/// Scan one file once, or reuse the checkpoints of an unchanged generation.
///
/// Both coordinates are indexed in one pass because both are properties of the
/// same records: a group start is a logical checkpoint, and every record is a
/// folded line.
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
  let mut folded: Vec<(u64, u64)> = Vec::new();
  let mut groups = 0u64;
  let mut units = 0u64;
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
      Some(Record::R { l, partial, .. }) => {
        if units.is_multiple_of(CHECKPOINT_LINES) {
          folded.push((offset, units + 1));
        }
        units += 1;
        if current != Some(l) {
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
      }
      _ => {}
    }
    offset += read as u64;
  }
  let checkpoints = Checkpoints {
    generation,
    points,
    folded,
    total_lines,
    total_folded: units,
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
