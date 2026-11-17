//! A text page for resources that are already in memory.
//!
//! The line grammar is the shared one; this source only supplies the bytes. The
//! shared [`read_lines`] driver owns numbering, `raw`, folding, the byte budget
//! and the continuation selector.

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
  /// The page stopped at its byte budget or left lines unread.
  pub truncated: bool,
}

/// A complete text as a line source.
///
/// A real line is the text between two line feeds: a trailing line feed adds no
/// phantom line, and an empty text therefore holds no lines at all — the same
/// answer the file reader gives for an empty file.
struct TextLines<'a> {
  lines: Vec<&'a [u8]>,
}

impl<'a> TextLines<'a> {
  fn new(text: &'a str) -> Self {
    if text.is_empty() {
      return Self { lines: Vec::new() };
    }
    let mut lines: Vec<&[u8]> = text.split('\n').map(str::as_bytes).collect();
    if text.ends_with('\n') {
      lines.pop();
    }
    Self { lines }
  }
}

impl LineSource for TextLines<'_> {
  fn total_lines(&self) -> u64 {
    self.lines.len() as u64
  }

  fn read_range(
    &mut self,
    span: Span,
    sink: &mut dyn FnMut(u64, &[u8], bool) -> bool,
  ) -> Result<(), ProtocolError> {
    for line in span.start..=span.end {
      if !sink(line, self.lines[line as usize - 1], false) {
        break;
      }
    }
    Ok(())
  }
}

/// Read one page of a complete text, keeping the driver's page envelope.
///
/// This is the single entry point the native readers and the WASM adapter
/// share: [`read_text`] projects the same page into [`TextPage`], while the
/// adapter publishes the [`LinePage`] fields as they are.
///
/// # Errors
///
/// Returns the action's selector error when a token is invalid or unsupported.
pub fn read_text_page(
  text: &str,
  tokens: &[String],
  capability: Capability,
  byte_budget: usize,
) -> Result<LinePage, SelectorError> {
  let mut source = TextLines::new(text);
  read_lines(&mut source, tokens, capability, byte_budget).map_err(|error| match error {
    LineError::Selector(error) => error,
    LineError::Source(error) => SelectorError::Malformed {
      token: error.message,
    },
  })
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
  byte_budget: usize,
) -> Result<TextPage, SelectorError> {
  let page = read_text_page(text, tokens, capability, byte_budget)?;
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
  use super::{read_text, read_text_page};
  use crate::fold::CONTINUATION;
  use crate::{FS_LIST, FS_READ, RESULT_READ, SelectorError};

  fn tokens(tokens: &[&str]) -> Vec<String> {
    tokens.iter().map(|token| token.to_string()).collect()
  }

  #[test]
  fn selects_and_numbers_real_lines() {
    let page = read_text("a\nb\nc\n", &tokens(&["2-3"]), FS_READ, 1024).expect("page");
    assert_eq!(page.text, "2:b\n3:c");
    assert_eq!(page.first_line, 2);
    assert_eq!(page.last_line, 3);
    assert_eq!(page.total_lines, 3);
    assert!(!page.truncated);
    assert_eq!(page.next_selector, None);
  }

  #[test]
  fn raw_drops_the_number_but_keeps_fold_markers() {
    let page = read_text("a\nb\n", &tokens(&["1-2", "raw"]), FS_READ, 1024).expect("page");
    assert_eq!(page.text, "a\nb");
  }

  #[test]
  fn an_oversized_first_line_continues_at_the_next_real_line() {
    let input = format!("{}\nb\n", "x".repeat(200));
    let page = read_text(&input, &tokens(&["1-2"]), FS_READ, 100).expect("page");
    assert_eq!(page.text.len(), 100);
    assert_eq!(page.last_line, 1);
    assert!(page.truncated);
    assert_eq!(page.next_selector, Some(vec!["2-2".to_string()]));
    assert!(!page.text.contains(CONTINUATION));
  }

  #[test]
  fn a_file_read_defaults_to_folded_lines_beyond_the_old_three_hundred() {
    let input = "x\n".repeat(301);
    let page = read_text(&input, &[], FS_READ, 1_000_000).expect("page");
    assert_eq!(page.first_line, 1);
    assert_eq!(page.last_line, 301);
    assert_eq!(page.total_lines, 301);
    assert!(!page.truncated, "2000 folded lines cover 301 short lines");
    assert_eq!(page.next_selector, None);

    let long = "y\n".repeat(2_001);
    let next = read_text(&long, &[], FS_READ, 1_000_000).expect("page");
    assert_eq!(next.last_line, 2_000);
    assert!(next.truncated);
    assert_eq!(
      next.next_selector,
      Some(vec!["folded:2001-2001".to_string()])
    );
  }

  #[test]
  fn a_stored_result_keeps_its_real_line_default() {
    let input = "x\n".repeat(301);
    let page = read_text(&input, &[], RESULT_READ, 1_000_000).expect("page");
    assert_eq!(page.last_line, 300);
    assert!(page.truncated);
    assert_eq!(page.next_selector, Some(vec!["301-301".to_string()]));
  }

  #[test]
  fn a_folded_range_cuts_inside_one_logical_line() {
    let input = format!("{}\n", "x".repeat(250));
    let page = read_text(&input, &tokens(&["folded:2-2"]), FS_READ, 1_024).expect("page");
    assert_eq!(page.text, format!("↳{}", "x".repeat(10)));
    assert_eq!(page.first_line, 1);
    assert_eq!(page.last_line, 1);
    assert_eq!(page.total_lines, 1);
    assert!(!page.truncated);
  }

  #[test]
  fn an_empty_explicit_range_reports_line_one() {
    let page = read_text("a\nb\n", &tokens(&["5-9"]), FS_READ, 1024).expect("page");
    assert_eq!(page.text, "");
    assert_eq!(page.first_line, 1);
    assert_eq!(page.last_line, 0);
    assert!(!page.truncated);
  }

  #[test]
  fn an_empty_text_holds_no_lines() {
    let page = read_text("", &[], FS_READ, 1024).expect("page");
    assert_eq!(page.text, "");
    assert_eq!(page.total_lines, 0);
    assert_eq!(page.last_line, 0);
    assert_eq!(page.next_selector, None);
    assert!(!page.truncated);
  }

  #[test]
  fn a_trailing_line_feed_adds_no_phantom_line() {
    let page = read_text("a\n", &[], FS_READ, 1024).expect("page");
    assert_eq!(page.text, "1:a");
    assert_eq!(page.total_lines, 1);
    assert_eq!(page.next_selector, None);
  }

  #[test]
  fn the_page_envelope_is_the_line_page() {
    let page = read_text_page("a\nb\nc\n", &tokens(&["2-3"]), FS_READ, 1024).expect("page");
    assert_eq!(page.text, "2:b\n3:c");
    assert_eq!(page.first_line, 1);
    assert_eq!(page.page_start, 2);
    assert_eq!(page.last_line, 3);
    assert_eq!(page.total_lines, 3);
    assert!(!page.truncated);
    assert_eq!(page.next_selector, None);
  }

  #[test]
  fn raw_is_refused_where_the_action_has_no_numbering() {
    let error = read_text("a\n", &tokens(&["raw"]), FS_LIST, 1024)
      .expect_err("items do not have line numbers");
    assert!(matches!(error, SelectorError::RawUnsupported { .. }));
  }
}
