//! One line driver for every text reading surface.
//!
//! A source owns how lines are found; this driver owns numbering, `raw`,
//! 240-grapheme folding, the byte budget and the continuation selector. File
//! reads, stored results and in-memory text resources therefore cannot drift.

use std::fmt;

use sigil_protocol::error::ProtocolError;

use crate::fold::{CONTINUATION, Segment, fold_line, folded_lines};
use crate::{Capability, Coordinate, Selector, SelectorError, Span};

/// One page of real lines.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LinePage {
  /// The rendered page.
  pub text: String,
  /// First line the source holds, or 1 when it holds none.
  pub first_line: u64,
  /// First line this page returned, or 0 when it returned none.
  pub page_start: u64,
  /// Last line this page returned, or 0 when it returned none.
  pub last_line: u64,
  /// Number of real lines in the source.
  pub total_lines: u64,
  /// What to read next, when whole lines remain unread.
  pub next_selector: Option<Vec<String>>,
  /// The page stopped at its byte budget or left lines unread.
  pub truncated: bool,
}

/// A source that can hand the driver one real line at a time.
pub trait LineSource {
  /// First line the source still holds.
  fn first_line(&self) -> u64 {
    1
  }

  /// Number of real lines in the source.
  fn total_lines(&self) -> u64;

  /// Number of folded lines the source holds, when it can say so without
  /// walking every line.
  ///
  /// A source that answers `None` is folded line by line to count them, which
  /// is what an in-memory text does. A node-side file reader that already scans
  /// the file answers `Some`, so a folded page does not fold the whole file
  /// twice.
  fn total_folded_lines(&self) -> Option<u64> {
    None
  }

  /// Whether a trailing carriage return is part of a CRLF terminator.
  fn normalize_cr(&self) -> bool {
    true
  }

  /// Visit the folded lines inside `span`, one segment at a time.
  ///
  /// `line` is the real line the segment belongs to, `unit` its 1-based folded
  /// index, and `kind` whether it is that line's first segment or a
  /// continuation. The default implementation folds the held lines, which is
  /// enough for an in-memory text; a file source overrides it to fold while it
  /// reads, so a page never buffers a whole line.
  ///
  /// # Errors
  ///
  /// Returns the source error when a line cannot be read.
  fn read_folded(
    &mut self,
    span: Span,
    sink: &mut dyn FnMut(u64, u64, Segment, &str) -> bool,
  ) -> Result<(), ProtocolError> {
    let normalize_cr = self.normalize_cr();
    let first = self.first_line();
    let total = self.total_lines();
    let mut unit = 0u64;
    self.read_range(
      Span {
        start: first,
        end: total,
      },
      &mut |line, bytes, overflowed| {
        for (kind, text) in fold_segments(content_of(bytes, overflowed, normalize_cr)) {
          unit = unit.saturating_add(1);
          if unit < span.start {
            continue;
          }
          if unit > span.end || !sink(line, unit, kind, &text) {
            return false;
          }
        }
        true
      },
    )
  }

  /// Visit the lines inside `span`, stopping when `sink` answers false.
  ///
  /// `overflowed` means the bytes are the bounded prefix of a line larger than
  /// the caller's line budget; the driver must not fold an incomplete tail as if
  /// it were the whole line.
  fn read_range(
    &mut self,
    span: Span,
    sink: &mut dyn FnMut(u64, &[u8], bool) -> bool,
  ) -> Result<(), ProtocolError>;
}

/// A selector or source failure.
#[derive(Debug)]
pub enum LineError {
  /// The token list is not valid for this capability.
  Selector(SelectorError),
  /// The source could not provide the requested lines.
  Source(ProtocolError),
}

impl fmt::Display for LineError {
  fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
    match self {
      Self::Selector(error) => error.fmt(formatter),
      Self::Source(error) => formatter.write_str(&error.message),
    }
  }
}

impl std::error::Error for LineError {}

impl From<SelectorError> for LineError {
  fn from(error: SelectorError) -> Self {
    Self::Selector(error)
  }
}

impl From<ProtocolError> for LineError {
  fn from(error: ProtocolError) -> Self {
    Self::Source(error)
  }
}

/// Read one page from a line source.
///
/// A logical selector serves whole lines; a folded selector serves folded lines
/// and may start or stop in the middle of one logical line, exactly where the
/// request put it.
///
/// # Errors
///
/// Returns the selector error when a token is invalid, or the source error when a
/// line cannot be read.
pub fn read_lines<S: LineSource>(
  source: &mut S,
  tokens: &[String],
  capability: Capability,
  byte_budget: usize,
) -> Result<LinePage, LineError> {
  let selector = Selector::parse(tokens.iter().map(String::as_str), capability)?;
  match selector.coordinate() {
    Coordinate::Logical => read_logical_lines(source, &selector, byte_budget),
    Coordinate::Folded => read_folded_lines(source, &selector, byte_budget),
  }
}

/// Serve whole logical lines.
fn read_logical_lines<S: LineSource>(
  source: &mut S,
  selector: &Selector,
  byte_budget: usize,
) -> Result<LinePage, LineError> {
  let total = source.total_lines();
  let first = source.first_line();
  let mut page = LinePage {
    first_line: first,
    total_lines: total,
    ..LinePage::default()
  };
  let mut ranges = selector.normalize(total);
  for span in &mut ranges {
    span.start = span.start.max(first);
  }
  ranges.retain(|span| span.start <= span.end);
  if ranges.is_empty() {
    return Ok(page);
  }

  let mut served: Vec<Span> = Vec::new();
  let mut budget = byte_budget;
  let normalize_cr = source.normalize_cr();
  for span in ranges {
    let mut stopped = false;
    let mut last_for_span = 0u64;
    source.read_range(span, &mut |line, bytes, overflowed| {
      let bytes = if overflowed {
        bytes
      } else if normalize_cr && bytes.last() == Some(&b'\r') {
        &bytes[..bytes.len() - 1]
      } else {
        bytes
      };
      let content = match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(error) => String::from_utf8_lossy(&bytes[..error.valid_up_to()]).into_owned(),
      };
      let folded = fold_line(&content);
      let rendered = if selector.raw() {
        folded
      } else {
        format!("{line}:{folded}")
      };
      let separator = usize::from(!page.text.is_empty());
      if page.text.is_empty() && rendered.len() + separator > budget {
        page.text.push_str(clip(&rendered, budget));
        page.page_start = line;
        page.last_line = line;
        page.truncated = true;
        served.push(Span {
          start: span.start,
          end: line,
        });
        stopped = true;
        return false;
      }
      if separator + rendered.len() > budget {
        page.truncated = true;
        if last_for_span >= span.start {
          served.push(Span {
            start: span.start,
            end: last_for_span,
          });
        }
        stopped = true;
        return false;
      }
      if separator == 1 {
        page.text.push('\n');
        budget = budget.saturating_sub(1);
      }
      page.text.push_str(&rendered);
      budget = budget.saturating_sub(rendered.len());
      page.page_start = if page.page_start == 0 {
        line
      } else {
        page.page_start
      };
      page.last_line = line;
      last_for_span = line;
      true
    })?;
    if stopped {
      break;
    }
    served.push(span);
  }

  page.next_selector = selector.next_selector(total, first, &served);
  page.truncated = page.truncated || page.next_selector.is_some();
  Ok(page)
}

/// Serve folded lines: each unit is one 240-grapheme segment of one logical line.
///
/// `first_line` and `last_line` stay logical-line addresses — the fold is a
/// presentation, not a second address — while the served ranges count folded
/// units. A page that begins in the middle of a logical line starts with the
/// continuation marker and no number, because the number belongs to the
/// logical line's first segment.
fn read_folded_lines<S: LineSource>(
  source: &mut S,
  selector: &Selector,
  byte_budget: usize,
) -> Result<LinePage, LineError> {
  let total_logical = source.total_lines();
  let first = source.first_line();
  let mut page = LinePage {
    first_line: first,
    total_lines: total_logical,
    ..LinePage::default()
  };
  if first > total_logical {
    return Ok(page);
  }
  let normalize_cr = source.normalize_cr();

  // Folded ranges need the whole folded total: `-N` and `A-` are stated against
  // the end of the document, and the default window is a folded range too.
  // A source that already scanned its bytes supplies it; otherwise the held
  // lines are folded to count them, using the same rule the page renders by.
  let total_folded = match source.total_folded_lines() {
    Some(total) => total,
    None => {
      let mut total = 0u64;
      source.read_range(
        Span {
          start: first,
          end: total_logical,
        },
        &mut |_, bytes, overflowed| {
          total = total.saturating_add(folded_lines(&content_of(bytes, overflowed, normalize_cr)));
          true
        },
      )?;
      total
    }
  };

  let ranges = selector.normalize(total_folded);
  if ranges.is_empty() {
    return Ok(page);
  }

  let mut served: Vec<Span> = Vec::new();
  let mut budget = byte_budget;
  for span in ranges {
    let mut stopped = false;
    let mut last_for_span = 0u64;
    source.read_folded(span, &mut |line, unit, kind, text| {
      let rendered = match kind {
        Segment::Start => format!("{line}:{text}"),
        Segment::Continuation => format!("{CONTINUATION}{text}"),
      };
      let separator = usize::from(!page.text.is_empty());
      if page.text.is_empty() && rendered.len() + separator > budget {
        page.text.push_str(clip(&rendered, budget));
        page.page_start = line;
        page.last_line = line;
        page.truncated = true;
        served.push(Span {
          start: span.start,
          end: unit,
        });
        stopped = true;
        return false;
      }
      if separator + rendered.len() > budget {
        page.truncated = true;
        if last_for_span >= span.start {
          served.push(Span {
            start: span.start,
            end: last_for_span,
          });
        }
        stopped = true;
        return false;
      }
      if separator == 1 {
        page.text.push('\n');
        budget = budget.saturating_sub(1);
      }
      page.text.push_str(&rendered);
      budget = budget.saturating_sub(rendered.len());
      page.page_start = if page.page_start == 0 {
        line
      } else {
        page.page_start
      };
      page.last_line = line;
      last_for_span = unit;
      true
    })?;
    if stopped {
      break;
    }
    served.push(span);
  }

  page.next_selector = selector.next_selector(total_folded, 1, &served);
  page.truncated = page.truncated || page.next_selector.is_some();
  Ok(page)
}

/// One line's bytes as text, with the CRLF carriage return dropped unless the
/// source keeps it.
fn content_of(bytes: &[u8], overflowed: bool, normalize_cr: bool) -> String {
  let bytes: &[u8] = if overflowed {
    bytes
  } else if normalize_cr && bytes.last() == Some(&b'\r') {
    &bytes[..bytes.len() - 1]
  } else {
    bytes
  };
  match std::str::from_utf8(bytes) {
    Ok(text) => text.to_owned(),
    Err(error) => String::from_utf8_lossy(&bytes[..error.valid_up_to()]).into_owned(),
  }
}

/// One logical line as folded segments: the first keeps the line's number, each
/// continuation carries [`CONTINUATION`] and no number.
fn fold_segments(content: String) -> Vec<(Segment, String)> {
  fold_line(&content)
    .split('\n')
    .enumerate()
    .map(|(index, part)| {
      if index == 0 {
        (Segment::Start, part.to_string())
      } else {
        (
          Segment::Continuation,
          part.strip_prefix(CONTINUATION).unwrap_or(part).to_string(),
        )
      }
    })
    .collect()
}

/// Cut a rendered line at the largest UTF-8 boundary within `budget` bytes.
fn clip(text: &str, budget: usize) -> &str {
  if text.len() <= budget {
    return text;
  }
  let mut cut = budget;
  while cut > 0 && !text.is_char_boundary(cut) {
    cut -= 1;
  }
  &text[..cut]
}

#[cfg(test)]
mod tests {
  use super::{LineSource, read_lines};
  use crate::{RESULT_READ, Span};

  struct Lines<'a> {
    lines: Vec<&'a [u8]>,
  }

  impl LineSource for Lines<'_> {
    fn total_lines(&self) -> u64 {
      self.lines.len() as u64
    }

    fn read_range(
      &mut self,
      span: Span,
      sink: &mut dyn FnMut(u64, &[u8], bool) -> bool,
    ) -> Result<(), sigil_protocol::error::ProtocolError> {
      for line in span.start..=span.end {
        if !sink(line, self.lines[line as usize - 1], false) {
          break;
        }
      }
      Ok(())
    }
  }

  fn tokens(tokens: &[&str]) -> Vec<String> {
    tokens.iter().map(|token| token.to_string()).collect()
  }

  #[test]
  fn one_driver_owns_numbering_raw_fold_and_continuation() {
    let mut source = Lines {
      lines: vec![b"a", b"b", b"c"],
    };
    let page = read_lines(&mut source, &tokens(&["2-3"]), RESULT_READ, 1024).expect("page");
    assert_eq!(page.text, "2:b\n3:c");
    assert_eq!(page.page_start, 2);
    assert_eq!(page.last_line, 3);
    assert!(!page.truncated);

    let raw = read_lines(&mut source, &tokens(&["2-3", "raw"]), RESULT_READ, 1024).expect("raw");
    assert_eq!(raw.text, "b\nc");
  }

  #[test]
  fn a_raw_capped_multibyte_line_keeps_its_valid_prefix() {
    struct Capped;
    impl LineSource for Capped {
      fn total_lines(&self) -> u64 {
        1
      }
      fn read_range(
        &mut self,
        _span: Span,
        sink: &mut dyn FnMut(u64, &[u8], bool) -> bool,
      ) -> Result<(), sigil_protocol::error::ProtocolError> {
        // Budget 4 holds `a` plus the first three bytes of a four-byte emoji.
        let bytes = [b'a', 0xf0, 0x9f, 0x92];
        let _ = sink(1, &bytes, true);
        Ok(())
      }
    }
    let mut source = Capped;
    let page = read_lines(&mut source, &tokens(&["raw"]), RESULT_READ, 4).expect("page");
    assert_eq!(page.text, "a");
    assert!(!page.truncated);
    assert_eq!(page.next_selector, None);
  }

  #[test]
  fn a_budget_cuts_on_a_real_line_and_offers_the_rest() {
    let mut source = Lines {
      lines: vec![b"aaaa", b"bbbb", b"cccc"],
    };
    let page = read_lines(&mut source, &tokens(&["1-3"]), RESULT_READ, 9).expect("page");
    assert_eq!(page.text, "1:aaaa");
    assert!(page.truncated);
    assert_eq!(page.next_selector, Some(vec!["2-3".to_string()]));
  }

  #[test]
  fn an_oversized_first_line_continues_after_that_real_line() {
    let mut source = Lines {
      lines: vec![b"xxxxxxxxxxxxxxxxxxxx", b"y"],
    };
    let page = read_lines(&mut source, &tokens(&["1-2"]), RESULT_READ, 8).expect("page");
    assert_eq!(page.text.len(), 8);
    assert_eq!(page.last_line, 1);
    assert_eq!(page.next_selector, Some(vec!["2-2".to_string()]));
  }

  #[test]
  fn a_folded_default_serves_two_thousand_folded_lines() {
    let lines: Vec<String> = (1..=2_001).map(|index| index.to_string()).collect();
    let bytes: Vec<&[u8]> = lines.iter().map(String::as_bytes).collect();
    let mut source = Lines { lines: bytes };
    let page = read_lines(&mut source, &[], crate::NODE_INFO, 1_000_000).expect("page");
    assert_eq!(page.total_lines, 2_001);
    assert_eq!(page.page_start, 1);
    assert_eq!(page.last_line, 2_000);
    assert!(page.truncated);
    assert_eq!(
      page.next_selector,
      Some(vec!["folded:2001-2001".to_string()])
    );
    assert!(page.text.ends_with("2000:2000"));
  }

  #[test]
  fn a_folded_range_cuts_inside_one_logical_line() {
    let long = "x".repeat(250);
    let mut source = Lines {
      lines: vec![long.as_bytes()],
    };
    let page = read_lines(
      &mut source,
      &tokens(&["folded:2-2"]),
      crate::NODE_INFO,
      1024,
    )
    .expect("page");
    assert_eq!(page.text, format!("↳{}", "x".repeat(10)));
    assert_eq!(page.first_line, 1);
    assert_eq!(page.page_start, 1);
    assert_eq!(page.last_line, 1);
    assert_eq!(page.total_lines, 1);
    assert!(!page.truncated);
    assert_eq!(page.next_selector, None);
  }

  #[test]
  fn a_folded_page_keeps_the_number_of_a_line_it_starts_on() {
    let mut source = Lines {
      lines: vec![b"a", b"b", b"c"],
    };
    let page = read_lines(
      &mut source,
      &tokens(&["folded:2-3"]),
      crate::NODE_INFO,
      1024,
    )
    .expect("page");
    assert_eq!(page.text, "2:b\n3:c");
    assert_eq!(page.page_start, 2);
    assert_eq!(page.last_line, 3);
  }

  #[test]
  fn a_folded_default_stops_exactly_at_the_two_thousandth_segment() {
    let line = "z".repeat(crate::fold::FOLD_WIDTH * 2_001);
    let mut source = Lines {
      lines: vec![line.as_bytes()],
    };
    let page = read_lines(&mut source, &[], crate::NODE_INFO, usize::MAX).expect("page");
    assert_eq!(page.total_lines, 1);
    assert_eq!(page.first_line, 1);
    assert_eq!(page.last_line, 1);
    assert!(page.truncated);
    assert_eq!(
      page.next_selector,
      Some(vec!["folded:2001-2001".to_string()])
    );
    let rendered = page.text.split('\n').count();
    assert_eq!(rendered, 2_000, "one rendered line per folded segment");
    assert!(page.text.starts_with("1:zzz"));
    assert!(page.text.contains('\n'));
  }

  #[test]
  fn a_folded_union_serves_each_named_segment_once() {
    let long = "y".repeat(500);
    let mut source = Lines {
      lines: vec![b"a", long.as_bytes(), b"c"],
    };
    let page = read_lines(
      &mut source,
      &tokens(&["folded:1-1", "folded:3-3"]),
      crate::NODE_INFO,
      1024,
    )
    .expect("page");
    // Unit 1 is line 1's only segment; unit 3 is the second half of line 2, and
    // line 3 has moved to folded unit 4.
    assert_eq!(page.text, format!("1:a\n↳{}", "y".repeat(240)));
    assert_eq!(page.page_start, 1);
    assert_eq!(page.last_line, 2);
    assert_eq!(page.next_selector, None);
  }

  #[test]
  fn a_folded_budget_cut_continues_with_the_folded_coordinate() {
    let mut source = Lines {
      lines: vec![b"aaaa", b"bbbb"],
    };
    let page =
      read_lines(&mut source, &tokens(&["folded:1-2"]), crate::NODE_INFO, 9).expect("page");
    assert_eq!(page.text, "1:aaaa");
    assert!(page.truncated);
    assert_eq!(page.next_selector, Some(vec!["folded:2-2".to_string()]));
  }
}
