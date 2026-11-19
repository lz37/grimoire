//! A text page for resources that are already in memory.
//!
//! The line grammar is the shared one; this source only supplies the bytes. The
//! shared [`read_lines`] driver owns numbering, `raw`, folding and the
//! continuation selector, so the two in-memory entries cannot page differently.
//!
//! Two carriage-return rules live here. [`read_text_page`] is the file-facing
//! rule and drops every trailing `\r`, exactly as a file line always has.
//! [`read_captured_text_page`] serves a captured reply: only the `\r` of a CRLF
//! terminator is removed, so a bare one at the end of the text stays content.

use sigil_protocol::error::ProtocolError;

use crate::{Capability, LineError, LinePage, LineSource, SelectorError, Span, read_lines};

/// One selected text page.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TextPage {
  /// The rendered page.
  pub text: String,
  /// First line this page selected, or 1 when the selection is empty.
  pub first_line: u64,
  /// Last line this page returned, or 0 when it returned none.
  pub last_line: u64,
  /// Number of real lines in the source.
  pub total_lines: u64,
  /// What to read next, when whole lines remain unread.
  pub next_selector: Option<Vec<String>>,
  /// The page left lines unread.
  pub truncated: bool,
}

/// A complete text as a line source.
///
/// Both in-memory readers split on the line feed and own nothing else; the one
/// datum that differs is the carriage-return rule, which decides whether a
/// trailing `\r` is the second half of a CRLF terminator or a byte the producer
/// wrote. A real line is the text between two line feeds: a trailing line feed
/// adds no phantom line, and an empty text therefore holds no lines at all — the
/// same answer the file reader gives for an empty file.
struct TextLines<'a> {
  lines: Vec<&'a [u8]>,
  /// Drop every trailing carriage return on read (`true`), the rule a file line
  /// has always followed, or only the `\r` of a CRLF, already removed while
  /// splitting (`false`), which is what a captured reply needs.
  normalize_cr: bool,
}

impl<'a> TextLines<'a> {
  /// A file's text: the driver drops every trailing carriage return.
  fn file(text: &'a str) -> Self {
    Self {
      lines: split_lines(text, false),
      normalize_cr: true,
    }
  }

  /// A captured text: only a CRLF terminator loses its carriage return, so a
  /// bare `\r` at end of text stays content.
  fn captured(text: &'a str) -> Self {
    Self {
      lines: split_lines(text, true),
      normalize_cr: false,
    }
  }
}

/// Split one text into the bytes of each real line.
///
/// `strip_crlf` drops the carriage return of a CRLF terminator as the line is
/// split; the last line, which no line feed terminates, is never changed.
fn split_lines(text: &str, strip_crlf: bool) -> Vec<&[u8]> {
  if text.is_empty() {
    return Vec::new();
  }
  let mut lines: Vec<&[u8]> = Vec::new();
  let mut rest = text;
  while let Some(index) = rest.find('\n') {
    let (head, after) = rest.split_at(index);
    let head = if strip_crlf {
      head.strip_suffix('\r').unwrap_or(head)
    } else {
      head
    };
    lines.push(head.as_bytes());
    rest = &after[1..];
  }
  if !rest.is_empty() {
    lines.push(rest.as_bytes());
  }
  lines
}

impl LineSource for TextLines<'_> {
  fn total_lines(&self) -> u64 {
    self.lines.len() as u64
  }

  fn normalize_cr(&self) -> bool {
    self.normalize_cr
  }

  fn read_range(
    &mut self,
    span: Span,
    sink: &mut dyn FnMut(u64, &[u8]) -> bool,
  ) -> Result<(), ProtocolError> {
    for line in span.start..=span.end {
      if !sink(line, self.lines[line as usize - 1]) {
        break;
      }
    }
    Ok(())
  }
}

/// Read one page of a complete text, keeping the driver's page envelope.
///
/// This is the file-facing entry the native readers and the WASM adapter share:
/// [`read_text`] projects the same page into [`TextPage`], while the adapter
/// publishes the [`LinePage`] fields as they are. A captured reply that must
/// keep a bare final carriage return is [`read_captured_text_page`] instead.
///
/// # Errors
///
/// Returns the action's selector error when a token is invalid or unsupported.
pub fn read_text_page(
  text: &str,
  tokens: &[String],
  capability: Capability,
) -> Result<LinePage, SelectorError> {
  let mut source = TextLines::file(text);
  read_lines(&mut source, tokens, capability).map_err(selector_error)
}

/// Read one page of a captured text, keeping a bare final carriage return.
///
/// A captured reply is not a file: exactly one carriage return directly before
/// a line feed is the CRLF terminator, and a `\r` that ends the text with no
/// line feed after it is content the producer wrote. [`read_text_page`] keeps
/// the file-facing rule instead, which drops every trailing carriage return.
///
/// Both entries share [`read_lines`], so the selector grammar, numbering, `raw`,
/// the display fold and the continuation selector cannot drift between them.
///
/// # Errors
///
/// Returns the action's selector error when a token is invalid or unsupported.
pub fn read_captured_text_page(
  text: &str,
  tokens: &[String],
  capability: Capability,
) -> Result<LinePage, SelectorError> {
  let mut source = TextLines::captured(text);
  read_lines(&mut source, tokens, capability).map_err(selector_error)
}

/// Project one driver failure onto the action's selector error.
fn selector_error(error: LineError) -> SelectorError {
  match error {
    LineError::Selector(error) => error,
    LineError::Source(error) => SelectorError::Malformed {
      token: error.message,
    },
  }
}

/// Apply one selector to a complete text source.
///
/// # Errors
///
/// Returns the action's selector error when a token is invalid or unsupported.
pub fn read_text(
  text: &str,
  tokens: &[String],
  capability: Capability,
) -> Result<TextPage, SelectorError> {
  let page = read_text_page(text, tokens, capability)?;
  Ok(TextPage {
    text: page.text,
    first_line: page.page_start.max(1),
    last_line: page.last_line,
    total_lines: page.total_lines,
    next_selector: page.next_selector,
    truncated: page.truncated,
  })
}

#[cfg(test)]
mod tests {
  use super::{read_captured_text_page, read_text, read_text_page};
  use crate::fold::CONTINUATION;
  use crate::{FS_READ, RESULT_READ, SelectorError, WORKSPACE_LIST};

  fn tokens(tokens: &[&str]) -> Vec<String> {
    tokens.iter().map(|token| token.to_string()).collect()
  }

  #[test]
  fn selects_and_numbers_real_lines() {
    let page = read_text("a\nb\nc\n", &tokens(&["2-3"]), FS_READ).expect("page");
    assert_eq!(page.text, "2:b\n3:c");
    assert_eq!(page.first_line, 2);
    assert_eq!(page.last_line, 3);
    assert_eq!(page.total_lines, 3);
    assert!(!page.truncated);
    assert_eq!(page.next_selector, None);
  }

  #[test]
  fn raw_drops_the_number_but_keeps_fold_markers() {
    let page = read_text("a\nb\n", &tokens(&["1-2", "raw"]), FS_READ).expect("page");
    assert_eq!(page.text, "a\nb");
  }

  #[test]
  fn an_oversized_first_line_is_returned_whole_with_the_next_real_line() {
    let input = format!("{}\nb\n", "x".repeat(200));
    let page = read_text(&input, &tokens(&["1-2"]), FS_READ).expect("page");
    assert_eq!(page.text.len(), 206, "`1:` plus 200 bytes, then line two");
    assert_eq!(page.last_line, 2);
    assert!(!page.truncated);
    assert_eq!(page.next_selector, None);
    assert!(!page.text.contains(CONTINUATION));
  }

  #[test]
  fn a_file_read_defaults_to_folded_lines_beyond_the_old_three_hundred() {
    let input = "x\n".repeat(301);
    let page = read_text(&input, &[], FS_READ).expect("page");
    assert_eq!(page.first_line, 1);
    assert_eq!(page.last_line, 301);
    assert_eq!(page.total_lines, 301);
    assert!(!page.truncated, "2000 folded lines cover 301 short lines");
    assert_eq!(page.next_selector, None);

    let long = "y\n".repeat(2_001);
    let next = read_text(&long, &[], FS_READ).expect("page");
    assert_eq!(next.last_line, 2_000);
    assert!(next.truncated);
    assert_eq!(
      next.next_selector,
      Some(vec!["folded:2001-2001".to_string()])
    );
  }

  #[test]
  fn a_stored_result_defaults_to_folded_lines() {
    let input = "x\n".repeat(2001);
    let page = read_text(&input, &[], RESULT_READ).expect("page");
    assert_eq!(page.last_line, 2_000);
    assert!(page.truncated);
    assert_eq!(
      page.next_selector,
      Some(vec!["folded:2001-2001".to_string()])
    );
  }

  #[test]
  fn a_folded_range_cuts_inside_one_logical_line() {
    let input = format!("{}\n", "x".repeat(250));
    let page = read_text(&input, &tokens(&["folded:2-2"]), FS_READ).expect("page");
    assert_eq!(page.text, format!("↳{}", "x".repeat(10)));
    assert_eq!(page.first_line, 1);
    assert_eq!(page.last_line, 1);
    assert_eq!(page.total_lines, 1);
    assert!(!page.truncated);
  }

  #[test]
  fn an_empty_explicit_range_reports_line_one() {
    let page = read_text("a\nb\n", &tokens(&["5-9"]), FS_READ).expect("page");
    assert_eq!(page.text, "");
    assert_eq!(page.first_line, 1);
    assert_eq!(page.last_line, 0);
    assert!(!page.truncated);
  }

  #[test]
  fn an_empty_text_holds_no_lines() {
    let page = read_text("", &[], FS_READ).expect("page");
    assert_eq!(page.text, "");
    assert_eq!(page.total_lines, 0);
    assert_eq!(page.last_line, 0);
    assert_eq!(page.next_selector, None);
    assert!(!page.truncated);
  }

  #[test]
  fn a_trailing_line_feed_adds_no_phantom_line() {
    let page = read_text("a\n", &[], FS_READ).expect("page");
    assert_eq!(page.text, "1:a");
    assert_eq!(page.total_lines, 1);
    assert_eq!(page.next_selector, None);
  }

  #[test]
  fn the_page_envelope_is_the_line_page() {
    let page = read_text_page("a\nb\nc\n", &tokens(&["2-3"]), FS_READ).expect("page");
    assert_eq!(page.text, "2:b\n3:c");
    assert_eq!(page.first_line, 1);
    assert_eq!(page.page_start, 2);
    assert_eq!(page.last_line, 3);
    assert_eq!(page.total_lines, 3);
    assert_eq!(page.logical_spans, vec![crate::Span { start: 2, end: 3 }]);
    assert!(!page.truncated);
    assert_eq!(page.next_selector, None);
  }

  #[test]
  fn raw_is_refused_where_the_action_has_no_numbering() {
    let error = read_text("a\n", &tokens(&["raw"]), WORKSPACE_LIST)
      .expect_err("items do not have line numbers");
    assert!(matches!(error, SelectorError::RawUnsupported { .. }));
  }

  #[test]
  fn a_captured_text_removes_only_the_crlf_terminator() {
    // The CR in front of the LF terminates the line; the one before it was
    // written by the producer and stays.
    let page =
      read_captured_text_page("x\r\r\n", &tokens(&["1", "raw"]), RESULT_READ).expect("page");
    assert_eq!(page.text, "x\r");
    assert_eq!(page.total_lines, 1);
    assert_eq!(page.next_selector, None);

    // A split pair is the same pair: one terminator, one content CR.
    let page = read_captured_text_page("a\r\r\nb\r\nc", &tokens(&["1-3", "raw"]), RESULT_READ)
      .expect("page");
    assert_eq!(page.text, "a\r\nb\nc");
    assert_eq!(page.total_lines, 3);
  }

  #[test]
  fn a_captured_text_keeps_a_literal_carriage_return_at_end_of_file() {
    // Nothing follows, so the `\r` is not a CRLF half: the inline preview and
    // the stored preview must show the byte the producer wrote.
    let page = read_captured_text_page("x\r", &tokens(&["1", "raw"]), RESULT_READ).expect("page");
    assert_eq!(page.text, "x\r");
    assert_eq!(page.total_lines, 1);

    // Folded coordinates count the same segment the page delivers.
    let wide = format!("{}\r", "x".repeat(crate::fold::FOLD_WIDTH));
    let page = read_captured_text_page(&wide, &[], RESULT_READ).expect("page");
    assert_eq!(
      page.text,
      format!("1:{}\n↳\r", "x".repeat(crate::fold::FOLD_WIDTH))
    );
    assert_eq!(page.total_lines, 1);
    assert!(!page.truncated);
    let tail = read_captured_text_page(&wide, &tokens(&["folded:2-2"]), RESULT_READ).expect("tail");
    assert_eq!(tail.text, "↳\r");
  }

  #[test]
  fn a_file_text_page_keeps_its_legacy_carriage_return_rule() {
    // The file-facing entry drops every trailing carriage return, with no CRLF
    // in sight; only the captured entry preserves a bare one.
    let page = read_text_page("x\r", &tokens(&["1", "raw"]), FS_READ).expect("page");
    assert_eq!(page.text, "x");
    let legacy = read_text("x\r", &tokens(&["1", "raw"]), FS_READ).expect("page");
    assert_eq!(legacy.text, "x");
  }

  #[test]
  fn a_captured_text_holds_the_same_lines_as_a_file_text() {
    for text in ["", "\n", "a", "a\n", "a\nb", "a\n\nb\n", "\r\n"] {
      let captured =
        read_captured_text_page(text, &tokens(&["1-", "raw"]), RESULT_READ).expect("captured");
      let file = read_text_page(text, &tokens(&["1-", "raw"]), RESULT_READ).expect("file");
      assert_eq!(
        captured.total_lines, file.total_lines,
        "line count for {text:?}"
      );
      assert_eq!(captured.text, file.text, "page for {text:?}");
    }
  }
}
