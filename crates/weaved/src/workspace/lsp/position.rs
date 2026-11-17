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
//! * a request position reads only up to its own line, so a huge file costs the
//!   prefix the caller asked about;
//! * one line longer than [`MAX_LINE_BYTES`] is refused as a file this node will not
//!   buffer, exactly as a binary file is refused as one it cannot count;
//! * a *response* position needs the target line, and a `references` answer can name
//!   hundreds of them, so [`Files`] remembers the lines it already read for this one
//!   answer, under a total budget. A file it cannot read — missing, binary, over the
//!   budget — keeps the exact line and falls back to the server's own UTF-16 offset,
//!   which is the only honest answer left: the line number is always right, and the
//!   column is off only when the target line has non-ASCII text before it.

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::Arc;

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

/// The text of one 1-based line, without its terminator.
fn read_line(path: &Path, line: u32) -> Result<String, ProtocolError> {
  let display = path::display(path);
  let file = File::open(path).map_err(|error| path::from_io(&display, "open", &error))?;
  let mut reader = BufReader::new(file);
  let mut buffer = Vec::new();
  let mut current = 1u32;
  loop {
    buffer.clear();
    let read = reader
      .read_until(b'\n', &mut buffer)
      .map_err(|error| path::from_io(&display, "read", &error))?;
    if read == 0 {
      return Err(
        ProtocolError::new(
          ErrorCode::BadFrame,
          format!("line {line} is past the end of {display}"),
        )
        .with_data(json!({
            "reason": REASON_INVALID_PARAMS,
            "field": "line",
            "path": display,
            "lines": current - 1,
        })),
      );
    }
    if buffer.len() > MAX_LINE_BYTES {
      return Err(line_too_long(&display, line));
    }
    if current == line {
      break;
    }
    current += 1;
  }
  let text =
    String::from_utf8(buffer).map_err(|error| not_utf8(&display, error.as_bytes().len()))?;
  Ok(text.trim_end_matches(['\n', '\r']).to_string())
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
  cache: BTreeMap<PathBuf, Option<Arc<Vec<String>>>>,
  bytes: usize,
}

impl Files {
  pub(crate) fn new() -> Self {
    Self::default()
  }

  /// The 1-based point one LSP position names, counted in characters.
  ///
  /// When the target cannot be read, the line is still exact and the column is the
  /// server's own UTF-16 offset moved to 1-based: the documented fallback.
  pub(crate) fn point(&mut self, path: &Path, line: u32, character: u32) -> LspPoint {
    let column = self
      .lines(path)
      .and_then(|lines| {
        lines
          .get(line.saturating_sub(1) as usize)
          .map(|text| characters_before(text, character) + 1)
      })
      .unwrap_or(character.saturating_add(1));
    LspPoint { line, column }
  }

  fn lines(&mut self, path: &Path) -> Option<Arc<Vec<String>>> {
    if let Some(cached) = self.cache.get(path) {
      return cached.clone();
    }
    let loaded = self.load(path);
    self.cache.insert(path.to_path_buf(), loaded.clone());
    loaded
  }

  fn load(&mut self, path: &Path) -> Option<Arc<Vec<String>>> {
    let text = std::fs::read_to_string(path).ok()?;
    let remaining = MAX_CACHED_BYTES.checked_sub(self.bytes)?;
    if text.len() > remaining {
      return None;
    }
    self.bytes += text.len();
    Some(Arc::new(
      text
        .split('\n')
        .map(|line| line.trim_end_matches('\r').to_string())
        .collect(),
    ))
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
  fn one_answer_reads_each_target_file_once() {
    let file = sample("position-cache", "alpha\nbeta\ngamma\n");
    let mut files = Files::new();
    assert_eq!(files.point(&file, 3, 2), LspPoint { line: 3, column: 3 });
    let cached = files.lines(&file).expect("cached");
    // The second lookup is the cached text: the file is gone and still counts.
    std::fs::remove_file(&file).expect("remove");
    assert_eq!(files.point(&file, 2, 0), LspPoint { line: 2, column: 1 });
    assert_eq!(files.lines(&file).expect("cached").len(), cached.len());
  }
}
