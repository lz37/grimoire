//! One `fs.read`: scan the file once, then render the selected page.
//!
//! Two passes keep memory bounded without an index. The first counts the
//! logical lines — and the folded lines, when the page is in folded
//! coordinates — and rejects a file whose bytes are not UTF-8; the second
//! serves the units the selector picked and renders them exactly
//! the way a stored result is rendered — `N:` on each real line's first segment
//! unless the selector carried `raw`, every folded continuation on its own line
//! behind `↳`. A logical page cuts only at a whole real line; a folded page cuts
//! exactly where its folded range ends.
//!
//! The selector is the frozen one: an omitted selector is `folded:1-2000`, an
//! unprefixed range counts source-file lines, `folded:` counts folded lines, and
//! `raw` drops the number. A folded page may therefore start or stop inside one
//! logical line; `first_line` and `last_line` stay logical-line addresses.
//!
//! The page is bounded by the selector: a whole real line is never cut, however
//! wide it is. A page that leaves whole lines unread reports `truncated` and the
//! selector for the units it did not reach.
//!
//! Line text loses its terminator, including the `\r` of a CRLF pair, which is
//! what the native `read` tool shows. Everything else is byte-exact: nothing is
//! trimmed or transcoded. The one re-wrap is the fold, which is the model-facing
//! display contract and is shared with `result`.

use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;

use serde_json::{Value, json};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::shared::{MAX_PROGRAM_BYTES, ProgramData, REASON_FILE_CHANGED};
use vfs_core::fold::{FoldedEvent, FoldedStream, Segment};
use vfs_core::{Coordinate, FS_READ, LineError, LinePage, LineSource, Selector, Span, read_lines};

use super::{not_a_file, not_utf8, path};

/// Read size. Large enough to amortize syscalls, small enough that neither pass
/// ever holds a whole file.
const CHUNK_BYTES: usize = 64 * 1024;

/// One page of one file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome {
  /// The rendered page: `N:` on each real line's first segment unless `raw`,
  /// continuations behind `↳`.
  pub text: String,
  /// The first line the file holds. A real file never drops its head, so this
  /// is always 1; the field exists so a file page and a result page read the
  /// same way.
  pub first_line: u64,
  /// Last line this page returned, or 0 when it returned none.
  pub last_line: u64,
  /// Lines in the file, not lines returned.
  pub total_lines: u64,
  /// What to read next, when units remain unread.
  pub next_selector: Option<Vec<String>>,
  /// The page left lines unread.
  pub truncated: bool,
  pub version: String,
  /// The complete file text, present only when a program budget was requested.
  pub program: Option<ProgramData>,
}

/// Read one file and render the page `selector` asks for.
#[cfg(test)]
pub fn read_file(target: &Path, selector: &[String]) -> Result<Outcome, ProtocolError> {
  read_file_with_program(target, selector, None)
}

/// Read one file and render the page `selector` asks for.
///
/// When `program_bytes` is present, the same scan also captures the complete
/// raw UTF-8 text up to that budget, independent of `selector` and before any
/// line numbering or folding. A file over the budget answers `limit` with no
/// value; the display page and version are unaffected.
pub fn read_file_with_program(
  target: &Path,
  selector: &[String],
  program_bytes: Option<u64>,
) -> Result<Outcome, ProtocolError> {
  let display = path::display(target);
  let mut file = File::open(target).map_err(|error| {
    // Windows denies an ordinary file open on a directory. Only confirmed
    // directories are path errors; other access failures keep the open error.
    #[cfg(windows)]
    if error.kind() == std::io::ErrorKind::PermissionDenied
      && target.metadata().is_ok_and(|metadata| metadata.is_dir())
    {
      return not_a_file(&display, "directory");
    }
    path::from_io(&display, "open", &error)
  })?;
  let before = file
    .metadata()
    .map_err(|error| path::from_io(&display, "stat", &error))?;
  if before.is_dir() {
    return Err(not_a_file(&display, "directory"));
  }
  if !before.is_file() {
    return Err(not_a_file(&display, "special"));
  }

  // Folded coordinates need the folded total; a logical page does not, so the
  // whole-file fold is only paid for when the selector asks for it. The driver
  // parses the same tokens again, so this cannot disagree with the page.
  let folded = match Selector::parse(selector.iter().map(String::as_str), FS_READ) {
    Ok(selector) => selector.coordinate() == Coordinate::Folded,
    Err(error) => return Err(error.protocol("read.text")),
  };
  let mut capture = program_bytes.map(RawCapture::new);
  let (total_lines, total_folded) = scan_file(&mut file, &display, folded, capture.as_mut())?;
  let mut source = FileLines {
    file,
    display: display.clone(),
    total_lines,
    total_folded,
  };
  let page: LinePage = read_lines(&mut source, selector, FS_READ).map_err(|error| match error {
    // The selector error already carries the canonical projection the WASM
    // adapter and the host raise; nothing here reinterprets it.
    LineError::Selector(error) => error.protocol("read.text"),
    LineError::Source(error) => error,
  })?;

  let after = source
    .file
    .metadata()
    .map_err(|error| path::from_io(&display, "stat", &error))?;
  let version = path::version(&before);
  if path::version(&after) != version {
    return Err(
      ProtocolError::new(
        ErrorCode::UpstreamError,
        format!("{display} changed while it was being read"),
      )
      .with_data(json!({ "reason": REASON_FILE_CHANGED, "path": display })),
    );
  }

  Ok(Outcome {
    text: page.text,
    first_line: page.first_line,
    last_line: page.last_line,
    total_lines: page.total_lines,
    next_selector: page.next_selector,
    truncated: page.truncated,
    version,
    program: capture.map(RawCapture::finish),
  })
}

/// Bounded capture of the raw file bytes for program data.
///
/// The scan still validates the whole file and its unchanged version; only this
/// copy stops at the budget. Once the budget is crossed the stored prefix is
/// discarded and the answer is `limit`, never a truncated value.
struct RawCapture {
  limit: u64,
  bytes: Vec<u8>,
  over: bool,
}

impl RawCapture {
  fn new(max_bytes: u64) -> Self {
    let limit = max_bytes.min(MAX_PROGRAM_BYTES);
    Self {
      limit,
      bytes: Vec::new(),
      over: limit == 0,
    }
  }

  fn push(&mut self, chunk: &[u8]) {
    if self.over {
      return;
    }
    if self.bytes.len() as u64 + chunk.len() as u64 > self.limit {
      self.over = true;
      self.bytes = Vec::new();
      return;
    }
    self.bytes.extend_from_slice(chunk);
  }

  fn finish(self) -> ProgramData {
    if self.over {
      return ProgramData::limit();
    }
    match String::from_utf8(self.bytes) {
      Ok(text) => ProgramData::bounded(Value::String(text), self.limit),
      Err(_) => ProgramData::limit(),
    }
  }
}

/// One file's lines, supplied to the shared line driver.
struct FileLines {
  file: File,
  display: String,
  total_lines: u64,
  /// The folded total `scan_file` counted, so a folded page never folds the
  /// whole file a second time. `None` when the page is in logical coordinates
  /// and the scan skipped the fold.
  total_folded: Option<u64>,
}

impl LineSource for FileLines {
  fn total_lines(&self) -> u64 {
    self.total_lines
  }

  fn total_folded_lines(&self) -> Option<u64> {
    self.total_folded
  }

  /// Fold while reading, so a folded page never buffers a logical line.
  ///
  /// The stream applies the same 240-grapheme fold, the same whitespace cut and
  /// the same CRLF rule as a rendered page, so a segment's text and its
  /// continuation marker are decided by the core, not by this reader.
  fn read_folded(
    &mut self,
    span: Span,
    sink: &mut dyn FnMut(u64, u64, Segment, &str) -> bool,
  ) -> Result<(), ProtocolError> {
    self
      .file
      .seek(SeekFrom::Start(0))
      .map_err(|error| path::from_io(&self.display, "read", &error))?;
    let mut reader = BufReader::with_capacity(CHUNK_BYTES, &mut self.file);
    let mut buffer = vec![0u8; CHUNK_BYTES];
    let mut folded = FoldedStream::new();
    let mut line = 1u64;
    let mut unit = 0u64;
    let mut emit = |event: FoldedEvent<'_>| match event {
      FoldedEvent::Segment { kind, text } => {
        unit = unit.saturating_add(1);
        if unit < span.start {
          return true;
        }
        // Units only grow, so the first one past the span ends the visit.
        unit <= span.end && sink(line, unit, kind, text)
      }
      FoldedEvent::EndLine => {
        line = line.saturating_add(1);
        true
      }
    };
    loop {
      let read = reader
        .read(&mut buffer)
        .map_err(|error| path::from_io(&self.display, "read", &error))?;
      if read == 0 {
        break;
      }
      if !folded.push(&buffer[..read], &mut emit) {
        return Ok(());
      }
    }
    folded.finish(&mut emit);
    Ok(())
  }

  fn read_range(
    &mut self,
    span: Span,
    sink: &mut dyn FnMut(u64, &[u8]) -> bool,
  ) -> Result<(), ProtocolError> {
    self
      .file
      .seek(SeekFrom::Start(0))
      .map_err(|error| path::from_io(&self.display, "read", &error))?;
    let mut reader = BufReader::with_capacity(CHUNK_BYTES, &mut self.file);
    let mut line = 0u64;
    let mut content = Vec::new();
    loop {
      let buffer = reader
        .fill_buf()
        .map_err(|error| path::from_io(&self.display, "read", &error))?;
      if buffer.is_empty() {
        break;
      }
      let consumed = buffer.len();
      for &byte in buffer {
        if byte == b'\n' {
          line += 1;
          if line >= span.start && line <= span.end && !sink(line, &content) {
            return Ok(());
          }
          content.clear();
          if line >= span.end {
            return Ok(());
          }
          continue;
        }
        if line + 1 >= span.start && line < span.end {
          content.push(byte);
        }
      }
      reader.consume(consumed);
    }
    // The final line has no newline; the counted total says whether it exists.
    if line < self.total_lines {
      line += 1;
      if line >= span.start && line <= span.end {
        let _ = sink(line, &content);
      }
    }
    Ok(())
  }
}

/// Count the file's logical and folded lines and reject bytes that are not UTF-8.
///
/// The folded total is counted byte-by-byte while the file is read, with the
/// same folder the display uses, so a node page and an in-memory page agree on
/// how many folded lines a file has.
fn scan_file(
  file: &mut File,
  display: &str,
  count_folded: bool,
  mut capture: Option<&mut RawCapture>,
) -> Result<(u64, Option<u64>), ProtocolError> {
  file
    .seek(SeekFrom::Start(0))
    .map_err(|error| path::from_io(display, "read", &error))?;

  let mut buffer = vec![0u8; CHUNK_BYTES];
  let mut consumed: u64 = 0;
  let mut newlines: u64 = 0;
  let mut last: Option<u8> = None;
  let mut pending: Vec<u8> = Vec::new();
  let mut pending_at: u64 = 0;
  let mut folded = count_folded.then(FoldedStream::new);
  let mut total_folded = 0u64;

  {
    let mut reader = BufReader::with_capacity(CHUNK_BYTES, &mut *file);
    loop {
      let read = reader
        .read(&mut buffer)
        .map_err(|error| path::from_io(display, "read", &error))?;
      if read == 0 {
        break;
      }
      let chunk = &buffer[..read];
      check_utf8(
        &mut pending,
        &mut pending_at,
        chunk,
        consumed,
        newlines,
        display,
      )?;
      if let Some(capture) = capture.as_deref_mut() {
        capture.push(chunk);
      }
      // The chunk is valid so far, so the fold sees exactly the bytes a page
      // would; a later invalid sequence aborts the read before any page exists.
      if let Some(folded) = &mut folded {
        let mut count = |event: FoldedEvent<'_>| {
          if matches!(event, FoldedEvent::Segment { .. }) {
            total_folded = total_folded.saturating_add(1);
          }
          true
        };
        folded.push(chunk, &mut count);
      }
      newlines += chunk.iter().filter(|byte| **byte == b'\n').count() as u64;
      last = chunk.last().copied();
      consumed += read as u64;
    }
  }

  if !pending.is_empty() {
    return Err(not_utf8(display, pending_at, newlines + 1));
  }
  if let Some(folded) = &mut folded {
    let mut count = |event: FoldedEvent<'_>| {
      if matches!(event, FoldedEvent::Segment { .. }) {
        total_folded = total_folded.saturating_add(1);
      }
      true
    };
    folded.finish(&mut count);
  }
  // A file that ends in a newline has no further line; anything else does.
  let total_lines = match last {
    Some(b'\n') | None => newlines,
    Some(_) => newlines + 1,
  };
  Ok((total_lines, folded.as_ref().map(|_| total_folded)))
}

/// Validate one chunk of UTF-8, carrying a split sequence to the next chunk.
///
/// `pending` never exceeds three bytes, so the joined buffer is one chunk plus
/// a handful of bytes and only exists when a multibyte character straddled the
/// previous boundary.
fn check_utf8(
  pending: &mut Vec<u8>,
  pending_at: &mut u64,
  chunk: &[u8],
  chunk_at: u64,
  complete_lines: u64,
  display: &str,
) -> Result<(), ProtocolError> {
  if pending.is_empty() {
    return match std::str::from_utf8(chunk) {
      Ok(_) => Ok(()),
      Err(error) if error.error_len().is_some() => Err(not_utf8(
        display,
        chunk_at + error.valid_up_to() as u64,
        line_of(chunk, error.valid_up_to(), complete_lines),
      )),
      Err(error) => {
        let rest = &chunk[error.valid_up_to()..];
        *pending_at = chunk_at + error.valid_up_to() as u64;
        pending.extend_from_slice(rest);
        Ok(())
      }
    };
  }

  let mut joined = Vec::with_capacity(pending.len() + chunk.len());
  joined.extend_from_slice(pending);
  joined.extend_from_slice(chunk);
  let base = *pending_at;
  match std::str::from_utf8(&joined) {
    Ok(_) => {
      pending.clear();
      Ok(())
    }
    Err(error) if error.error_len().is_some() => Err(not_utf8(
      display,
      base + error.valid_up_to() as u64,
      line_of(&joined, error.valid_up_to(), complete_lines),
    )),
    Err(error) => {
      let start = error.valid_up_to();
      *pending_at = base + start as u64;
      pending.clear();
      pending.extend_from_slice(&joined[start..]);
      Ok(())
    }
  }
}

/// The 1-based line an invalid byte falls on: complete lines before this data,
/// plus the newlines inside the valid prefix, plus one.
fn line_of(data: &[u8], valid_up_to: usize, complete_lines: u64) -> u64 {
  let newlines = data[..valid_up_to]
    .iter()
    .filter(|byte| **byte == b'\n')
    .count() as u64;
  complete_lines + newlines + 1
}

#[cfg(test)]
mod tests;
