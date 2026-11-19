//! One line driver for every text reading surface.
//!
//! A source owns how lines are found and, when it stores the presentation, how
//! they were folded; this driver owns numbering, `raw`, 240-grapheme folding,
//! the continuation selector and the page. File reads, stored results and
//! in-memory text resources therefore cannot drift.

use std::fmt;
use std::fmt::Write as _;

use sigil_protocol::error::ProtocolError;
use sigil_protocol::rpc::shared::ReadPage;

use crate::fold::{CONTINUATION, Segment, for_each_segment};
use crate::selector::FOLDED_PREFIX;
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
  /// The page left lines unread.
  pub truncated: bool,
  /// The logical lines this page actually served, merged and inclusive.
  ///
  /// Internal to the reader: a folded page maps the folded units it served
  /// back onto their real lines, so a caller can tell which logical rows the
  /// page covers without re-deriving the fold.
  pub logical_spans: Vec<Span>,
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

  /// Visit the display segments of the selected logical lines.
  ///
  /// A segment is one folded line of the document: the first of a logical line
  /// is a [`Segment::Start`], each later one a [`Segment::Continuation`]. The
  /// default folds every selected line with the display fold, which is what a
  /// source holding plain text needs. A source that already stores folded
  /// segments — a captured result — overrides it and hands them over as they
  /// were captured, so neither the page nor the count folds the text a second
  /// time.
  ///
  /// # Errors
  ///
  /// Returns the source error when a line cannot be read.
  fn read_segments(
    &mut self,
    span: Span,
    sink: &mut dyn FnMut(u64, Segment, &str) -> bool,
  ) -> Result<(), ProtocolError> {
    let normalize_cr = self.normalize_cr();
    self.read_range(span, &mut |line, bytes| {
      let content = content_of(bytes, normalize_cr);
      for_each_segment(&content, &mut |kind, text| sink(line, kind, text))
    })
  }

  /// Visit the folded lines inside `span`, one segment at a time.
  ///
  /// `line` is the real line the segment belongs to, `unit` its 1-based folded
  /// index, and `kind` whether it is that line's first segment or a
  /// continuation. The default numbers the segments [`read_segments`] hands
  /// over; a file source overrides it to fold while it reads, so a page never
  /// buffers a whole line.
  ///
  /// [`read_segments`]: LineSource::read_segments
  ///
  /// # Errors
  ///
  /// Returns the source error when a line cannot be read.
  fn read_folded(
    &mut self,
    span: Span,
    sink: &mut dyn FnMut(u64, u64, Segment, &str) -> bool,
  ) -> Result<(), ProtocolError> {
    let whole = Span {
      start: self.first_line(),
      end: self.total_lines(),
    };
    let mut unit = 0u64;
    self.read_segments(whole, &mut |line, kind, text| {
      unit = unit.saturating_add(1);
      if unit < span.start {
        return true;
      }
      unit <= span.end && sink(line, unit, kind, text)
    })
  }

  /// Visit the lines inside `span`, stopping when `sink` answers false.
  ///
  /// The bytes are the whole line, without its line feed, exactly as the source
  /// holds it; the driver owns CRLF normalization and any rendering.
  fn read_range(
    &mut self,
    span: Span,
    sink: &mut dyn FnMut(u64, &[u8]) -> bool,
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

impl LineError {
  /// Project a page error to the same protocol shape on native and WASM.
  pub fn protocol(self, action: &str) -> ProtocolError {
    match self {
      Self::Selector(error) => error.protocol(action),
      Self::Source(error) => error,
    }
  }
}

impl From<LinePage> for ReadPage {
  fn from(page: LinePage) -> Self {
    Self {
      text: page.text,
      first_line: page.page_start.max(1),
      last_line: page.last_line,
      total_lines: page.total_lines,
      truncated: page.truncated,
      next_selector: page.next_selector,
    }
  }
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
) -> Result<LinePage, LineError> {
  let selector = Selector::parse(tokens.iter().map(String::as_str), capability)?;
  match selector.coordinate() {
    Coordinate::Logical => read_logical_lines(source, &selector),
    Coordinate::Folded => read_folded_lines(source, &selector),
  }
}

/// Serve whole logical lines as the segments the source holds for them.
///
/// A logical line is one document line, and the source decides how it is
/// presented: plain text is folded here, a captured result hands back the
/// segments its producer stored. Each served segment is one display line — the
/// first keeps the line number, every continuation carries [`CONTINUATION`] and
/// no number — so folded and logical pages render the same document.
fn read_logical_lines<S: LineSource>(
  source: &mut S,
  selector: &Selector,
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
  let raw = selector.raw();
  let mut started = false;
  for &span in &ranges {
    source.read_segments(span, &mut |line, kind, text| {
      if started {
        page.text.push('\n');
      }
      started = true;
      match kind {
        Segment::Start => {
          if !raw {
            let _ = write!(page.text, "{line}:");
          }
        }
        Segment::Continuation => page.text.push_str(CONTINUATION),
      }
      page.text.push_str(text);
      if page.page_start == 0 {
        page.page_start = line;
      }
      page.last_line = line;
      true
    })?;
  }

  page.next_selector = next_line_selector(selector, total, &ranges);
  page.logical_spans = ranges;
  page.truncated = page.next_selector.is_some();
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

  // Folded ranges need the whole folded total: `-N` and `A-` are stated against
  // the end of the document, and the default window is a folded range too.
  // A source that already scanned its bytes supplies it; otherwise the segments
  // are counted through the same producer that serves them, so the count and
  // the page can never disagree about a line — a second fold rule would count
  // away a segment (a retained `\r`) that the page still delivers.
  let total_folded = match source.total_folded_lines() {
    Some(total) => total,
    None => {
      let mut total = 0u64;
      source.read_segments(
        Span {
          start: first,
          end: total_logical,
        },
        &mut |_, _, _| {
          total = total.saturating_add(1);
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

  let mut logical_spans: Vec<Span> = Vec::new();
  let mut started = false;
  for &span in &ranges {
    source.read_folded(span, &mut |line, _unit, kind, text| {
      match logical_spans.last_mut() {
        Some(last) if line <= last.end => {}
        Some(last) if line == last.end.saturating_add(1) => last.end = line,
        _ => logical_spans.push(Span {
          start: line,
          end: line,
        }),
      }
      if started {
        page.text.push('\n');
      }
      started = true;
      match kind {
        Segment::Start => {
          let _ = write!(page.text, "{line}:");
        }
        Segment::Continuation => page.text.push_str(CONTINUATION),
      }
      page.text.push_str(text);
      if page.page_start == 0 {
        page.page_start = line;
      }
      page.last_line = line;
      true
    })?;
  }

  page.logical_spans = logical_spans;
  page.next_selector = next_line_selector(selector, total_folded, &ranges);
  page.truncated = page.next_selector.is_some();
  Ok(page)
}

/// Resume after the last selected unit with the same width as the served union.
fn next_line_selector(selector: &Selector, total: u64, served: &[Span]) -> Option<Vec<String>> {
  let last = served.last()?.end;
  if last >= total {
    return None;
  }
  let width = served
    .iter()
    .map(|span| span.end - span.start + 1)
    .sum::<u64>();
  let start = last + 1;
  let end = last.saturating_add(width).min(total);
  let prefix = match selector.coordinate() {
    Coordinate::Logical => "",
    Coordinate::Folded => FOLDED_PREFIX,
  };
  let mut next = vec![format!("{prefix}{start}-{end}")];
  if selector.raw() {
    next.push("raw".to_string());
  }
  Some(next)
}

/// One line's bytes as text, with the CRLF carriage return dropped unless the
/// source keeps it.
fn content_of(bytes: &[u8], normalize_cr: bool) -> String {
  let bytes: &[u8] = if normalize_cr && bytes.last() == Some(&b'\r') {
    &bytes[..bytes.len() - 1]
  } else {
    bytes
  };
  match std::str::from_utf8(bytes) {
    Ok(text) => text.to_owned(),
    Err(error) => String::from_utf8_lossy(&bytes[..error.valid_up_to()]).into_owned(),
  }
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
      sink: &mut dyn FnMut(u64, &[u8]) -> bool,
    ) -> Result<(), sigil_protocol::error::ProtocolError> {
      for line in span.start..=span.end {
        if !sink(line, self.lines[line as usize - 1]) {
          break;
        }
      }
      Ok(())
    }
  }

  fn tokens(tokens: &[&str]) -> Vec<String> {
    tokens.iter().map(|token| token.to_string()).collect()
  }

  /// A source whose lines keep their carriage returns, like a captured page.
  struct KeptLines<'a> {
    lines: Vec<&'a [u8]>,
  }

  impl LineSource for KeptLines<'_> {
    fn normalize_cr(&self) -> bool {
      false
    }

    fn total_lines(&self) -> u64 {
      self.lines.len() as u64
    }

    fn read_range(
      &mut self,
      span: Span,
      sink: &mut dyn FnMut(u64, &[u8]) -> bool,
    ) -> Result<(), sigil_protocol::error::ProtocolError> {
      for line in span.start..=span.end {
        if !sink(line, self.lines[line as usize - 1]) {
          break;
        }
      }
      Ok(())
    }
  }

  #[test]
  fn the_folded_total_counts_the_segments_the_page_delivers() {
    // 240 graphemes plus a carriage return the source keeps as content: the page
    // delivers that `\r` as a segment of its own, so the counted total must see
    // it instead of dropping it as a CRLF half.
    let kept = format!("{}\r", "x".repeat(crate::fold::FOLD_WIDTH));
    let mut source = KeptLines {
      lines: vec![kept.as_bytes()],
    };
    let page = read_lines(&mut source, &[], crate::NODE_INFO).expect("page");
    assert_eq!(page.total_lines, 1);
    assert_eq!(
      page.text,
      format!("1:{}\n↳\r", "x".repeat(crate::fold::FOLD_WIDTH))
    );
    assert!(!page.truncated);
    assert_eq!(page.next_selector, None);

    let second =
      read_lines(&mut source, &tokens(&["folded:2-2"]), crate::NODE_INFO).expect("segment");
    assert_eq!(second.text, "↳\r", "the counted segment is a delivered one");
    assert_eq!(second.logical_spans, vec![Span { start: 1, end: 1 }]);

    // The logical coordinate hands the same segments over.
    let logical = read_lines(&mut source, &tokens(&["1"]), RESULT_READ).expect("line");
    assert_eq!(logical.text, page.text);
  }

  #[test]
  fn a_content_carriage_return_is_not_dropped_as_a_second_crlf_half() {
    // `content_of` removes the CRLF terminator; a second `\r` is content, so the
    // count must not fold it away again after the CRLF rule already applied.
    let line = format!("{}\r\r", "y".repeat(crate::fold::FOLD_WIDTH));
    let mut source = Lines {
      lines: vec![line.as_bytes()],
    };
    let page = read_lines(&mut source, &[], crate::NODE_INFO).expect("page");
    assert_eq!(
      page.text,
      format!("1:{}\n↳\r", "y".repeat(crate::fold::FOLD_WIDTH))
    );
    assert!(!page.truncated);
    assert_eq!(
      page.next_selector, None,
      "the counted total is the delivered total"
    );
    let tail = read_lines(&mut source, &tokens(&["folded:2-2"]), crate::NODE_INFO).expect("tail");
    assert_eq!(tail.text, "↳\r");
  }

  #[test]
  fn one_driver_owns_numbering_raw_fold_and_continuation() {
    let mut source = Lines {
      lines: vec![b"a", b"b", b"c"],
    };
    let page = read_lines(&mut source, &tokens(&["2-3"]), RESULT_READ).expect("page");
    assert_eq!(page.text, "2:b\n3:c");
    assert_eq!(page.page_start, 2);
    assert_eq!(page.last_line, 3);
    assert_eq!(page.logical_spans, vec![Span { start: 2, end: 3 }]);
    assert!(!page.truncated);

    let raw = read_lines(&mut source, &tokens(&["2-3", "raw"]), RESULT_READ).expect("raw");
    assert_eq!(raw.text, "b\nc");
  }

  #[test]
  fn explicit_raw_pages_keep_blank_lines_and_continue_with_merged_width() {
    let mut source = Lines {
      lines: vec![b""; 11],
    };
    source.lines[1] = b"a";
    source.lines[4] = b"b";
    let page = read_lines(
      &mut source,
      &tokens(&["1-2", "2-3", "5", "raw"]),
      RESULT_READ,
    )
    .expect("page");
    assert_eq!(page.text, "\na\n\nb");
    assert!(page.truncated);
    assert_eq!(page.next_selector, Some(tokens(&["6-9", "raw"])));
  }

  #[test]
  fn an_invalid_utf8_tail_is_dropped_at_the_last_valid_boundary() {
    struct InvalidUtf8;
    impl LineSource for InvalidUtf8 {
      fn total_lines(&self) -> u64 {
        1
      }
      fn read_range(
        &mut self,
        _span: Span,
        sink: &mut dyn FnMut(u64, &[u8]) -> bool,
      ) -> Result<(), sigil_protocol::error::ProtocolError> {
        // `a` then the first three bytes of a four-byte emoji: the line cannot
        // be UTF-8, so the reader keeps the valid prefix.
        let bytes = [b'a', 0xf0, 0x9f, 0x92];
        let _ = sink(1, &bytes);
        Ok(())
      }
    }
    let mut source = InvalidUtf8;
    let page = read_lines(&mut source, &tokens(&["raw"]), RESULT_READ).expect("page");
    assert_eq!(page.text, "a");
    assert!(!page.truncated);
    assert_eq!(page.next_selector, None);
  }

  #[test]
  fn an_explicit_range_returns_every_selected_line_whole() {
    let wide = "x".repeat(4_000);
    let mut source = Lines {
      lines: (0..10).map(|_| wide.as_bytes()).collect(),
    };
    let page = read_lines(&mut source, &tokens(&["1-10"]), RESULT_READ).expect("page");
    assert!(
      !page.truncated,
      "the selector, not a byte budget, ends a page"
    );
    assert_eq!(page.last_line, 10);
    let expected = (1..=10)
      .map(|line| format!("{line}:{}", crate::fold::fold_line(&wide)))
      .collect::<Vec<_>>()
      .join("\n");
    assert_eq!(page.text, expected);
    assert_eq!(
      page.logical_spans,
      vec![Span { start: 1, end: 10 }],
      "the whole requested range was served"
    );
  }

  #[test]
  fn an_oversized_first_line_is_returned_whole_with_the_next_line() {
    let long = "x".repeat(20);
    let mut source = Lines {
      lines: vec![long.as_bytes(), b"y"],
    };
    let page = read_lines(&mut source, &tokens(&["1-2"]), RESULT_READ).expect("page");
    assert_eq!(page.text, format!("1:{long}\n2:y"));
    assert_eq!(page.last_line, 2);
    assert!(!page.truncated);
    assert_eq!(page.next_selector, None);
  }

  #[test]
  fn a_folded_default_serves_two_thousand_folded_lines() {
    let lines: Vec<String> = (1..=2_001).map(|index| index.to_string()).collect();
    let bytes: Vec<&[u8]> = lines.iter().map(String::as_bytes).collect();
    let mut source = Lines { lines: bytes };
    let page = read_lines(&mut source, &[], crate::NODE_INFO).expect("page");
    assert_eq!(page.total_lines, 2_001);
    assert_eq!(page.page_start, 1);
    assert_eq!(page.last_line, 2_000);
    assert!(page.truncated);
    assert_eq!(
      page.next_selector,
      Some(vec!["folded:2001-2001".to_string()])
    );
    assert_eq!(
      page.logical_spans,
      vec![Span {
        start: 1,
        end: 2_000
      }],
      "two thousand one-segment lines are one merged logical span"
    );
    assert!(page.text.ends_with("2000:2000"));
  }

  #[test]
  fn a_folded_range_cuts_inside_one_logical_line() {
    let long = "x".repeat(250);
    let mut source = Lines {
      lines: vec![long.as_bytes()],
    };
    let page = read_lines(&mut source, &tokens(&["folded:2-2"]), crate::NODE_INFO).expect("page");
    assert_eq!(page.text, format!("↳{}", "x".repeat(10)));
    assert_eq!(page.first_line, 1);
    assert_eq!(page.page_start, 1);
    assert_eq!(page.last_line, 1);
    assert_eq!(page.total_lines, 1);
    assert_eq!(
      page.logical_spans,
      vec![Span { start: 1, end: 1 }],
      "a folded unit maps back to its logical line"
    );
    assert!(!page.truncated);
    assert_eq!(page.next_selector, None);
  }

  #[test]
  fn a_folded_page_keeps_the_number_of_a_line_it_starts_on() {
    let mut source = Lines {
      lines: vec![b"a", b"b", b"c"],
    };
    let page = read_lines(&mut source, &tokens(&["folded:2-3"]), crate::NODE_INFO).expect("page");
    assert_eq!(page.text, "2:b\n3:c");
    assert_eq!(page.page_start, 2);
    assert_eq!(page.last_line, 3);
    assert_eq!(page.logical_spans, vec![Span { start: 2, end: 3 }]);
  }

  #[test]
  fn a_folded_default_stops_exactly_at_the_two_thousandth_segment() {
    let line = "z".repeat(crate::fold::FOLD_WIDTH * 2_001);
    let mut source = Lines {
      lines: vec![line.as_bytes()],
    };
    let page = read_lines(&mut source, &[], crate::NODE_INFO).expect("page");
    assert_eq!(page.total_lines, 1);
    assert_eq!(page.first_line, 1);
    assert_eq!(page.last_line, 1);
    assert!(page.truncated);
    assert_eq!(
      page.next_selector,
      Some(vec!["folded:2001-2001".to_string()])
    );
    assert_eq!(
      page.logical_spans,
      vec![Span { start: 1, end: 1 }],
      "every served segment belongs to the same logical line"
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
    )
    .expect("page");
    // Line 2 spans units 2-4; unit 3 is its second segment.
    assert_eq!(page.text, format!("1:a\n↳{}", "y".repeat(240)));
    assert_eq!(page.page_start, 1);
    assert_eq!(page.last_line, 2);
    assert_eq!(
      page.logical_spans,
      vec![Span { start: 1, end: 2 }],
      "consecutive served logical lines merge"
    );
    assert_eq!(page.next_selector, Some(tokens(&["folded:4-5"])));
  }

  #[test]
  fn a_folded_selection_of_disjoint_lines_keeps_disjoint_spans() {
    let long = "y".repeat(500);
    let mut source = Lines {
      lines: vec![b"a", long.as_bytes(), b"c"],
    };
    let page = read_lines(
      &mut source,
      &tokens(&["folded:1-1", "folded:5-5"]),
      crate::NODE_INFO,
    )
    .expect("page");
    assert_eq!(page.text, "1:a\n3:c");
    assert_eq!(
      page.logical_spans,
      vec![Span { start: 1, end: 1 }, Span { start: 3, end: 3 },],
      "a skipped logical line stays a gap"
    );
  }

  #[test]
  fn a_logical_union_reports_disjoint_spans() {
    let mut source = Lines {
      lines: vec![b"a", b"b", b"c"],
    };
    let page = read_lines(&mut source, &tokens(&["1", "3"]), RESULT_READ).expect("page");
    assert_eq!(page.text, "1:a\n3:c");
    assert_eq!(
      page.logical_spans,
      vec![Span { start: 1, end: 1 }, Span { start: 3, end: 3 },]
    );
    assert!(!page.truncated);
  }
}
