//! Positions, between the characters the wire counts and the UTF-16 LSP counts.
//!
//! LSP addresses a position as a line and a *UTF-16 code unit* offset, because that
//! is what a JavaScript editor can count in a string. This protocol addresses one as
//! a line and a *character* offset, because that is what a caller reading a file as
//! text can count. The two agree on ASCII and diverge on every other script — an
//! emoji before the cursor is two units and one character; a `漢` is one of each;
//! anything outside the BMP is two units and one character — so the conversion has
//! to read the document. Nothing else in this node keeps the text: [`super::docs`]
//! holds versions and diagnostics, never the bytes.
//!
//! Reading is bounded rather than trusted:
//!
//! * a request position skips preceding lines without buffering them, up to its own
//!   line, so a huge file costs the prefix the caller asked about;
//! * a target line longer than [`MAX_LINE_BYTES`] is refused as text this node will
//!   not buffer, exactly as a binary target line is refused as one it cannot count;
//! * a *response* position needs the target line, and a `references` answer can name
//!   hundreds of them, so [`Files`] remembers the lines it already read for this one
//!   answer, under a total budget, and keeps bounded sparse seek checkpoints for files
//!   too large to cache whole. A file it cannot read — missing, binary, over the
//!   budget — keeps the exact line and falls back to the server's own UTF-16 offset,
//!   which is the only honest answer left: the line number is always right, and the
//!   column is off only when the target line has non-ASCII text before it.

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::lsp::LspPoint;
use sigil_protocol::rpc::shared::{DETAIL_LINE_TOO_LONG, DETAIL_NOT_UTF8, REASON_INVALID_PARAMS};

use crate::fs::path;

/// Longest single line this module will buffer to count characters in it.
///
/// A file with a longer "line" is not text a position can address: one pathological
/// file must not be able to make one hover allocate unbounded memory.
const MAX_LINE_BYTES: usize = 1024 * 1024;

/// Bytes of target text one answer may remember while it converts positions.
const MAX_CACHED_BYTES: usize = 32 * 1024 * 1024;

/// Bytes of individually read target lines one answer may remember as a
/// fallback when a whole file is too large for [`MAX_CACHED_BYTES`].
const MAX_CACHED_LINE_BYTES: usize = 4 * 1024 * 1024;

/// Bytes buffered from one source file while scanning it.
const READ_BUFFER_BYTES: usize = 64 * 1024;

/// Minimum byte distance between sparse line-start checkpoints in a file too
/// large to cache whole.
const CHECKPOINT_STRIDE_BYTES: u64 = 64 * 1024;

/// Maximum sparse checkpoints remembered for one file.
const MAX_CHECKPOINTS_PER_FILE: usize = 1024;

/// The LSP position for one 1-based character position.
///
/// The requested line must exist: a caller that asks about line 900 of a ten-line
/// file asked about text that is not there, and `bad_frame` names the parameter
/// rather than silently answering about the end of the document. A column past the
/// end of its line is clamped to the line's end, which is where an editor puts a
/// cursor asked to go further right.
pub(crate) fn to_utf16(path: &Path, line: u32, column: u32) -> Result<Value, ProtocolError> {
  if line == 0 {
    return Err(invalid_field(path, "line", "must be at least 1"));
  }
  if column == 0 {
    return Err(invalid_field(path, "column", "must be at least 1"));
  }
  let text = read_line(path, line)?;
  let character: u32 = text
    .chars()
    .take(column.saturating_sub(1) as usize)
    .map(|character| character.len_utf16() as u32)
    .sum();
  Ok(json!({ "line": line - 1, "character": character }))
}

/// How many characters precede `character` (a 0-based UTF-16 offset) in `text`.
///
/// An offset that lands inside a surrogate pair counts the character that pair
/// encodes, which is what an editor would do with a cursor placed there.
fn characters_before(text: &str, character: u32) -> u32 {
  let mut units = 0u32;
  let mut characters = 0u32;
  for one in text.chars() {
    if units >= character {
      break;
    }
    units += one.len_utf16() as u32;
    characters += 1;
  }
  characters
}

/// The 1-based character column of one UTF-16 offset in one line of text.
///
/// The line may carry its `\n` or `\r\n` terminator; it is ignored so a cursor
/// past the end clamps to the line's content, just as [`Files::point`] does.
fn column_in_line(line: &str, character: u32) -> u32 {
  characters_before(line.trim_end_matches(['\n', '\r']), character) + 1
}

/// The text of one 1-based line, without its terminator.
fn read_line(path: &Path, line: u32) -> Result<String, ProtocolError> {
  if line == 0 {
    return Err(invalid_field(path, "line", "must be at least 1"));
  }
  let display = path::display(path);
  let file = open_source(path).map_err(|error| path::from_io(&display, "open", &error))?;
  let mut reader = BufReader::with_capacity(READ_BUFFER_BYTES, file);
  let mut current = 1u32;
  while current < line {
    let skipped = reader
      .skip_until(b'\n')
      .map_err(|error| path::from_io(&display, "read", &error))?;
    if skipped == 0 {
      return Err(line_past_end(&display, line, current - 1));
    }
    current += 1;
  }
  match read_bounded_line(&mut reader).map_err(|error| path::from_io(&display, "read", &error))? {
    BoundedLine::End => Err(line_past_end(&display, line, current - 1)),
    BoundedLine::TooLong => Err(line_too_long(&display, line)),
    BoundedLine::Line(bytes) => {
      let text =
        String::from_utf8(bytes).map_err(|error| not_utf8(&display, error.as_bytes().len()))?;
      Ok(trim_line(text))
    }
  }
}

enum BoundedLine {
  Line(Vec<u8>),
  TooLong,
  End,
}

/// Read one target line under [`MAX_LINE_BYTES`], stopping as soon as the limit is crossed.
fn read_bounded_line<R: BufRead>(reader: &mut R) -> std::io::Result<BoundedLine> {
  let mut bytes = Vec::new();
  let size = reader
    .take(MAX_LINE_BYTES as u64)
    .read_until(b'\n', &mut bytes)?;
  Ok(if size == 0 {
    BoundedLine::End
  } else if size == MAX_LINE_BYTES && bytes.last() != Some(&b'\n') && !reader.fill_buf()?.is_empty()
  {
    BoundedLine::TooLong
  } else {
    BoundedLine::Line(bytes)
  })
}

fn trim_line(mut text: String) -> String {
  let end = text.trim_end_matches(['\n', '\r']).len();
  text.truncate(end);
  text
}

fn line_past_end(display: &str, line: u32, lines: u32) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::BadFrame,
    format!("line {line} is past the end of {display}"),
  )
  .with_data(json!({
      "reason": REASON_INVALID_PARAMS,
      "field": "line",
      "path": display,
      "lines": lines,
  }))
}

/// The 1-based character column a caller named by column or by symbol.
///
/// `column` wins when both are given: it is the exact position the caller already
/// resolved. A `symbol` is a literal substring of that line with an optional `#N`
/// suffix selecting the Nth occurrence — the form a model can produce without
/// counting characters — and a substring that does not occur is this call's error,
/// never a guess at a nearby position.
pub(crate) fn resolve_column(
  path: &Path,
  line: u32,
  column: Option<u32>,
  symbol: Option<&str>,
) -> Result<u32, ProtocolError> {
  if let Some(column) = column {
    if column == 0 {
      return Err(invalid_field(path, "column", "must be at least 1"));
    }
    return Ok(column);
  }
  let Some(symbol) = symbol.filter(|symbol| !symbol.is_empty()) else {
    return Err(invalid_field(
      path,
      "column",
      "one of column or symbol is required",
    ));
  };
  if line == 0 {
    return Err(invalid_field(path, "line", "must be at least 1"));
  }
  let display = path::display(path);
  let text = read_line(path, line)?;
  let (needle, wanted) = occurrence(symbol);
  let mut seen = 0u32;
  for (offset, _) in text.match_indices(needle) {
    seen += 1;
    if seen == wanted {
      // One-based, counted in characters: the same unit the wire names.
      let column = text[..offset].chars().count() as u32 + 1;
      return Ok(column);
    }
  }
  Err(
    ProtocolError::new(
      ErrorCode::BadFrame,
      format!("{needle:?} does not occur on line {line} of {display}"),
    )
    .with_data(json!({
        "reason": REASON_SYMBOL_NOT_FOUND,
        "field": "symbol",
        "path": display,
        "line": line,
        "symbol": needle,
        "occurrence": wanted,
        "occurrences": seen,
    })),
  )
}

/// `data.reason` for a symbol this node could not find on the named line.
pub(crate) const REASON_SYMBOL_NOT_FOUND: &str = "symbol_not_found";

/// How many characters the identifier at one position is, at least one.
///
/// A code action asks about a *range*, and the only honest range a caller who
/// named a position has is the token there. The run is the one an editor would
/// select: letters, digits, `_`, `$` and the `::` that names a qualified path. A
/// position on whitespace is one character, which is what an editor's cursor also
/// means.
pub(crate) fn word_length(path: &Path, line: u32, column: u32) -> Result<u32, ProtocolError> {
  if column == 0 {
    return Err(invalid_field(path, "column", "must be at least 1"));
  }
  let text = read_line(path, line)?;
  let chars: Vec<char> = text
    .chars()
    .skip(column.saturating_sub(1) as usize)
    .collect();
  let mut length = 0usize;
  let mut index = 0usize;
  while index < chars.len() {
    let character = chars[index];
    if character.is_alphanumeric() || matches!(character, '_' | '$') {
      index += 1;
      length += 1;
      continue;
    }
    // `::` names part of a qualified path; a single `:` ends the token.
    if character == ':' && length > 0 && chars.get(index + 1) == Some(&':') {
      index += 2;
      length += 2;
      continue;
    }
    break;
  }
  Ok(u32::try_from(length.max(1)).unwrap_or(u32::MAX))
}

/// The substring and which occurrence a `symbol` argument names.
///
/// `foo#2` is the second `foo`; a `#` that does not end in a positive number is
/// part of the symbol, because a language may well contain one in a name.
fn occurrence(symbol: &str) -> (&str, u32) {
  match symbol.rsplit_once('#') {
    Some((needle, nth)) if !needle.is_empty() => match nth.parse::<u32>() {
      Ok(nth) if nth >= 1 => (needle, nth),
      _ => (symbol, 1),
    },
    _ => (symbol, 1),
  }
}

/// The target lines one answer already read, under a shared byte budget.
///
/// Keyed by path rather than by `(path, line)` on purpose: a `references` answer
/// names many lines of the same few files, and re-reading a file per line would make
/// the conversion quadratic in the number of hits.
#[derive(Debug, Default)]
pub(crate) struct Files {
  /// Whole-file lines, or `None` for a file this answer will not read again.
  cache: BTreeMap<PathBuf, Option<CachedFile>>,
  bytes: usize,
  /// Bounded single-line reads for files too large to cache whole.
  target_lines: BTreeMap<(PathBuf, u32), Option<String>>,
  target_bytes: usize,
  /// Sparse seek checkpoints for files read under the bounded target-line path.
  indexes: BTreeMap<PathBuf, SparseFile>,
}

#[derive(Debug)]
struct CachedFile {
  text: String,
  starts: Vec<u32>,
}

impl CachedFile {
  fn line(&self, index: usize) -> Option<&str> {
    let start = *self.starts.get(index)? as usize;
    let end = self
      .starts
      .get(index + 1)
      .map_or(self.text.len(), |&next| next as usize);
    Some(&self.text[start..end])
  }
}

impl Files {
  pub(crate) fn new() -> Self {
    Self::default()
  }

  /// The 1-based point one LSP position names, counted in characters.
  ///
  /// When the whole file does not fit the answer's cache budget, the target
  /// line is read on its own under [`MAX_LINE_BYTES`]. Only when that line cannot
  /// be read either (missing, binary, or too long) is the documented fallback
  /// used: the line is still exact and the column is the server's own UTF-16
  /// offset moved to 1-based.
  pub(crate) fn point(&mut self, path: &Path, line: u32, character: u32) -> LspPoint {
    let column = self
      .exact_column(path, line, character)
      .unwrap_or(character.saturating_add(1));
    LspPoint { line, column }
  }

  /// The 1-based character column of one UTF-16 offset, or `None` when the
  /// target line cannot be read under the bounded reader.
  fn exact_column(&mut self, path: &Path, line: u32, character: u32) -> Option<u32> {
    let index = line.checked_sub(1)? as usize;
    if !self.cache.contains_key(path) {
      let loaded = self.load(path);
      self.cache.insert(path.to_path_buf(), loaded);
    }
    if let Some(Some(file)) = self.cache.get(path) {
      return file.line(index).map(|text| column_in_line(text, character));
    }
    let key = (path.to_path_buf(), line);
    if let Some(cached) = self.target_lines.get(&key) {
      return cached
        .as_deref()
        .map(|text| column_in_line(text, character));
    }
    let text = self.read_fallback_line(path, line);
    let column = text.as_deref().map(|text| column_in_line(text, character));
    let cost = text.as_ref().map_or(0, String::capacity);
    if self.target_bytes.saturating_add(cost) <= MAX_CACHED_LINE_BYTES {
      self.target_bytes += cost;
      self.target_lines.insert(key, text);
    }
    column
  }

  fn read_fallback_line(&mut self, path: &Path, line: u32) -> Option<String> {
    if self
      .indexes
      .get(path)
      .is_some_and(|index| index.is_past_end(line))
    {
      return None;
    }
    let file = open_source(path).ok()?;
    if !self.indexes.contains_key(path) {
      let len = file.metadata().ok().map_or(0, |metadata| metadata.len());
      self
        .indexes
        .insert(path.to_path_buf(), SparseFile::new(len));
    }
    let index = self.indexes.get_mut(path)?;
    let mut reader = BufReader::with_capacity(READ_BUFFER_BYTES, file);
    index.read_line(&mut reader, line).ok().flatten()
  }

  fn load(&mut self, path: &Path) -> Option<CachedFile> {
    let remaining = MAX_CACHED_BYTES.checked_sub(self.bytes)?;
    let file = std::fs::File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    if size > remaining as u64 {
      return None;
    }
    let mut text = String::with_capacity(size as usize);
    file
      .take(remaining as u64 + 1)
      .read_to_string(&mut text)
      .ok()?;
    // Count before allocation: a newline-heavy index can exceed the file size.
    let count = text.split('\n').count();
    let cost = text.capacity() + count * size_of::<u32>();
    if cost > remaining {
      return None;
    }
    let mut starts = Vec::with_capacity(count);
    starts.push(0);
    starts.extend(
      text
        .match_indices('\n')
        .map(|(offset, _)| (offset + 1) as u32),
    );
    self.bytes += cost;
    Some(CachedFile { text, starts })
  }
}

/// Bounded sparse line-start checkpoints for one file read in target-line mode.
#[derive(Debug)]
struct SparseFile {
  /// 1-based line number to byte offset of its first byte; line 1 is always present.
  checkpoints: BTreeMap<u32, u64>,
  /// Minimum byte distance between checkpoints added while scanning.
  stride: u64,
  /// Total line count, once scanning reached EOF.
  line_count: Option<u32>,
}

impl SparseFile {
  fn new(file_len: u64) -> Self {
    let stride = file_len
      .div_ceil(MAX_CHECKPOINTS_PER_FILE as u64)
      .max(CHECKPOINT_STRIDE_BYTES);
    let mut checkpoints = BTreeMap::new();
    checkpoints.insert(1, 0);
    Self {
      checkpoints,
      stride,
      line_count: None,
    }
  }

  fn is_past_end(&self, line: u32) -> bool {
    self.line_count.is_some_and(|total| line > total)
  }

  fn read_line<R: BufRead + Seek>(
    &mut self,
    reader: &mut R,
    line: u32,
  ) -> std::io::Result<Option<String>> {
    if line == 0 || self.is_past_end(line) {
      return Ok(None);
    }
    let (start_line, start_offset) = self
      .checkpoints
      .range(..=line)
      .next_back()
      .map_or((1, 0), |(&line, &offset)| (line, offset));
    reader.seek(SeekFrom::Start(start_offset))?;
    let mut current = start_line;
    let mut offset = start_offset;
    // Dense hits near the start must not consume the index before the tail is read.
    let mut next_checkpoint = start_offset.saturating_add(self.stride);
    while current < line {
      let skipped = reader.skip_until(b'\n')? as u64;
      if skipped == 0 {
        self.line_count = Some(current - 1);
        return Ok(None);
      }
      offset = offset.saturating_add(skipped);
      current += 1;
      if offset >= next_checkpoint && self.checkpoints.len() < MAX_CHECKPOINTS_PER_FILE {
        self.checkpoints.insert(current, offset);
        next_checkpoint = offset.saturating_add(self.stride);
      }
    }
    match read_bounded_line(reader)? {
      BoundedLine::End => {
        self.line_count = Some(line - 1);
        Ok(None)
      }
      BoundedLine::TooLong => Ok(None),
      BoundedLine::Line(bytes) => Ok(String::from_utf8(bytes).ok().map(trim_line)),
    }
  }
}

fn line_too_long(display: &str, line: u32) -> ProtocolError {
  path::invalid(
    format!("{display} line {line} is longer than this node will count"),
    json!({
        "reason": path::REASON_ILLEGAL_ON_TARGET,
        "detail": DETAIL_LINE_TOO_LONG,
        "path": display,
        "line": line,
        "limit": MAX_LINE_BYTES,
    }),
  )
}

fn not_utf8(display: &str, bytes: usize) -> ProtocolError {
  path::invalid(
    format!("{display} is not UTF-8 text"),
    json!({
        "reason": path::REASON_ILLEGAL_ON_TARGET,
        "detail": DETAIL_NOT_UTF8,
        "path": display,
        "bytes": bytes,
    }),
  )
}

fn invalid_field(path: &Path, field: &str, detail: &str) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::BadFrame,
    format!("invalid lsp position parameter `{field}`: {detail}"),
  )
  .with_data(json!({
      "reason": REASON_INVALID_PARAMS,
      "field": field,
      "path": path::display(path),
  }))
}

#[cfg(not(test))]
type Source = std::fs::File;
#[cfg(test)]
type Source = counting::CountingFile;

#[cfg(not(test))]
fn open_source(path: &Path) -> std::io::Result<Source> {
  std::fs::File::open(path)
}

#[cfg(test)]
fn open_source(path: &Path) -> std::io::Result<Source> {
  counting::CountingFile::open(path)
}

/// Test-only file wrapper counting bytes read from the underlying file.
#[cfg(test)]
mod counting {
  use std::cell::Cell;
  use std::fs::File;
  use std::io::{Read, Seek, SeekFrom};
  use std::path::Path;

  thread_local! {
    static READ_BYTES: Cell<u64> = const { Cell::new(0) };
  }

  pub(super) fn reset() {
    READ_BYTES.with(|bytes| bytes.set(0));
  }

  pub(super) fn bytes() -> u64 {
    READ_BYTES.with(Cell::get)
  }

  pub(super) struct CountingFile(File);

  impl CountingFile {
    pub(super) fn open(path: &Path) -> std::io::Result<Self> {
      Ok(Self(File::open(path)?))
    }

    pub(super) fn metadata(&self) -> std::io::Result<std::fs::Metadata> {
      self.0.metadata()
    }
  }

  impl Read for CountingFile {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
      let read = self.0.read(buffer)?;
      READ_BYTES.with(|bytes| bytes.set(bytes.get().saturating_add(read as u64)));
      Ok(read)
    }
  }

  impl Seek for CountingFile {
    fn seek(&mut self, position: SeekFrom) -> std::io::Result<u64> {
      self.0.seek(position)
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::test_support::temp_dir;

  fn sample(label: &str, body: &str) -> PathBuf {
    let dir = temp_dir(label);
    let file = dir.join("a.txt");
    std::fs::write(&file, body).expect("write");
    file
  }

  #[test]
  fn an_ascii_line_maps_one_to_one() {
    let file = sample("position-ascii", "first\nsecond line\nthird\n");
    assert_eq!(
      to_utf16(&file, 2, 8).expect("position"),
      json!({ "line": 1, "character": 7 })
    );
    // Past the end of the line: clamped to the line's end.
    assert_eq!(
      to_utf16(&file, 2, 900).expect("position"),
      json!({ "line": 1, "character": 11 })
    );
  }

  #[test]
  fn a_non_ascii_line_counts_utf16_units_not_characters() {
    // `漢` is one character and one UTF-16 unit; `😀` is one character and two.
    let file = sample("position-wide", "// 漢字 😀 ok\n");
    // Column 4 is the space after `漢字`: three characters before it, three units.
    assert_eq!(
      to_utf16(&file, 1, 4).expect("position")["character"],
      json!(3)
    );
    // Column 5 is the emoji: four characters before it, but the emoji itself
    // starts at unit 4 and ends at unit 6.
    assert_eq!(
      to_utf16(&file, 1, 5).expect("position")["character"],
      json!(4)
    );
    // Column 6 is the space after the emoji: five characters before it and five
    // UTF-16 units, because only the emoji is two.
    assert_eq!(
      to_utf16(&file, 1, 6).expect("position")["character"],
      json!(5)
    );
    // And back: unit 6 starts the character after that space, 1-based.
    let mut files = Files::new();
    assert_eq!(files.point(&file, 1, 6), LspPoint { line: 1, column: 7 });
    assert_eq!(files.point(&file, 1, 4), LspPoint { line: 1, column: 5 });
  }

  #[test]
  fn a_line_past_the_end_is_a_bad_frame_naming_the_field() {
    let file = sample("position-range", "one\ntwo\n");
    let error = to_utf16(&file, 9, 1).expect_err("out of range");
    assert_eq!(error.code, ErrorCode::BadFrame);
    assert_eq!(error.reason(), Some("invalid_params"));
    let data = error.data.expect("data");
    assert_eq!(data["field"], "line");
    assert_eq!(data["lines"], 2);

    assert_eq!(
      to_utf16(&file, 0, 1).expect_err("zero line").code,
      ErrorCode::BadFrame
    );
    assert_eq!(
      to_utf16(&file, 1, 0).expect_err("zero column").code,
      ErrorCode::BadFrame
    );
  }

  #[test]
  fn a_binary_file_is_refused_rather_than_counted() {
    let dir = temp_dir("position-binary");
    let file = dir.join("bin");
    std::fs::write(&file, b"ok\n\xff\xfe\n").expect("write");
    let error = to_utf16(&file, 2, 1).expect_err("not text");
    assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
    let data = error.data.expect("data");
    assert_eq!(data["detail"], "not_utf8");

    // The response direction degrades instead: the line and the server's own
    // offset are still the best answer there is.
    let mut files = Files::new();
    assert_eq!(files.point(&file, 2, 3), LspPoint { line: 2, column: 4 });
  }

  #[test]
  fn a_missing_target_keeps_the_line_and_the_servers_offset() {
    let dir = temp_dir("position-missing");
    let mut files = Files::new();
    assert_eq!(
      files.point(&dir.join("absent.rs"), 7, 0),
      LspPoint { line: 7, column: 1 }
    );
  }

  #[test]
  fn a_file_beyond_the_cache_budget_reads_its_target_line_bounded() {
    let file = sample("position-bounded", "😀😀x\n");
    let mut files = Files::new();
    // Exhaust the whole-file budget; the bounded target-line reader still
    // converts the requested line instead of claiming the UTF-16 offset.
    files.bytes = MAX_CACHED_BYTES;
    assert_eq!(files.point(&file, 1, 4), LspPoint { line: 1, column: 3 });
  }

  #[test]
  fn one_answer_reads_each_target_file_once() {
    let file = sample("position-cache", "alpha\nbeta\ngamma\n");
    let mut files = Files::new();
    assert_eq!(files.point(&file, 3, 2), LspPoint { line: 3, column: 3 });
    // The second lookup uses the original bytes, even after the file is gone.
    std::fs::remove_file(&file).expect("remove");
    assert_eq!(files.exact_column(&file, 2, 3), Some(4));
  }

  #[test]
  fn forced_exhaustion_skips_an_oversized_prefix_before_a_short_line() {
    let dir = temp_dir("position-oversized-prefix");
    let file = dir.join("a.txt");
    let mut body = vec![b'a'; MAX_LINE_BYTES + 1];
    body.extend_from_slice("\n😀x\r\n".as_bytes());
    std::fs::write(&file, &body).expect("write");

    // A preceding line beyond the limit is skipped without being buffered and
    // does not stop conversion of the short emoji line after it.
    assert_eq!(
      to_utf16(&file, 2, 2).expect("position"),
      json!({ "line": 1, "character": 2 })
    );

    let mut files = Files::new();
    files.bytes = MAX_CACHED_BYTES;
    assert_eq!(files.point(&file, 2, 2), LspPoint { line: 2, column: 2 });
    // Past the line end clamps to the trimmed content, excluding `\r\n`.
    assert_eq!(
      files.point(&file, 2, u32::MAX),
      LspPoint { line: 2, column: 3 }
    );
  }

  #[test]
  fn dense_prefix_does_not_exhaust_the_index_before_later_hits() {
    let mut body = "a\n".repeat(MAX_CHECKPOINTS_PER_FILE);
    body.push_str(&"x".repeat(2 * MAX_LINE_BYTES));
    body.push_str("\nfirst\nsecond\n");
    let file = sample("position-dense-prefix", &body);
    let mut files = Files::new();
    files.bytes = MAX_CACHED_BYTES;
    let prefix = MAX_CHECKPOINTS_PER_FILE as u32;
    for line in 1..=prefix {
      assert_eq!(files.exact_column(&file, line, 1), Some(2));
    }
    assert_eq!(files.exact_column(&file, prefix + 2, 5), Some(6));
    super::counting::reset();
    assert_eq!(files.exact_column(&file, prefix + 3, 6), Some(7));
    assert!(super::counting::bytes() <= READ_BUFFER_BYTES as u64);
  }

  #[test]
  fn forced_exhaustion_seeks_shuffled_and_caches_duplicate_lines() {
    let dir = temp_dir("position-shuffled");
    let file = dir.join("a.txt");
    let filler = "x".repeat(1000);
    let make_line = |index: u32| format!("line {index:04} 漢😀{filler}");
    let mut body = String::new();
    for index in 0..2000u32 {
      body.push_str(&make_line(index));
      body.push_str("\r\n");
    }
    std::fs::write(&file, &body).expect("write");
    let len = body.len() as u64;

    let mut files = Files::new();
    files.bytes = MAX_CACHED_BYTES;
    let mut targets: Vec<u32> = (0..200u32)
      .map(|index| 1901 + ((index * 37) % 100))
      .collect();
    targets.extend([2000, 1901, 2000, 1950, 1901]);
    let character = 13;

    super::counting::reset();
    for &line in &targets {
      let expected = characters_before(&make_line(line - 1), character) + 1;
      assert_eq!(
        files.point(&file, line, character),
        LspPoint {
          line,
          column: expected
        }
      );
    }
    let reads = super::counting::bytes();
    let calls = targets.len() as u64;
    // One pass to reach the first near-end target plus at most two buffers per
    // location: the prefix is never read again for each reference.
    assert!(
      reads <= len + calls * 2 * READ_BUFFER_BYTES as u64,
      "read {reads} bytes for {calls} locations in a {len}-byte file"
    );

    // Duplicate locations come from the target-line cache without reopening the file.
    super::counting::reset();
    for &line in &targets {
      let expected = characters_before(&make_line(line - 1), character) + 1;
      assert_eq!(
        files.point(&file, line, character),
        LspPoint {
          line,
          column: expected
        }
      );
    }
    assert_eq!(super::counting::bytes(), 0);
  }
}
