use sigil_protocol::error::ProtocolError;
use vfs_core::{Capability, LineError, LinePage, LineSource, Span, read_lines};

pub(crate) fn push_cell(out: &mut String, value: &str) {
  out.push(' ');
  for ch in value.chars() {
    match ch {
      '&' => out.push_str("&amp;"),
      '<' => out.push_str("&lt;"),
      '>' => out.push_str("&gt;"),
      '|' => out.push_str("&#124;"),
      '`' => out.push_str("&#96;"),
      '\\' => out.push_str("&#92;"),
      '*' => out.push_str("&#42;"),
      '[' => out.push_str("&#91;"),
      ']' => out.push_str("&#93;"),
      '\r' => out.push_str("&#13;"),
      '\n' => out.push_str("<br>"),
      _ => out.push(ch),
    }
  }
  out.push_str(" |");
}

/// Preserve identifiers and path separators in the model-visible document.
pub(crate) fn push_identity_cell(out: &mut String, value: &str) {
  out.push(' ');
  for ch in value.chars() {
    match ch {
      '|' => out.push_str("&#124;"),
      '\r' => out.push_str("&#13;"),
      '\n' => out.push_str("<br>"),
      _ => out.push(ch),
    }
  }
  out.push_str(" |");
}

struct ViewLines<F> {
  total: usize,
  render: F,
  row: String,
}

impl<F: FnMut(usize, &mut String)> LineSource for ViewLines<F> {
  fn normalize_cr(&self) -> bool {
    // The renderer supplies complete lines, not bytes with a line terminator.
    false
  }

  fn total_lines(&self) -> u64 {
    self.total as u64
  }

  fn read_range(
    &mut self,
    span: Span,
    sink: &mut dyn FnMut(u64, &[u8]) -> bool,
  ) -> Result<(), ProtocolError> {
    for line in span.start..=span.end {
      self.row.clear();
      (self.render)((line - 1) as usize, &mut self.row);
      if !sink(line, self.row.as_bytes()) {
        break;
      }
    }
    Ok(())
  }
}

pub(crate) fn read_view(
  total: usize,
  render: impl FnMut(usize, &mut String),
  tokens: &[String],
  capability: Capability,
) -> Result<LinePage, LineError> {
  let mut source = ViewLines {
    total,
    render,
    row: String::new(),
  };
  read_lines(&mut source, tokens, capability)
}

/// Row indices for a table whose header takes `header_lines` logical lines.
pub(crate) fn selected_rows(
  page: &LinePage,
  header_lines: usize,
  rows: usize,
) -> impl Iterator<Item = usize> + '_ {
  let first = header_lines as u64 + 1;
  let last = header_lines as u64 + rows as u64;
  page.logical_spans.iter().flat_map(move |span| {
    (span.start.max(first)..=span.end.min(last)).map(move |line| (line - first) as usize)
  })
}

/// Append text that is not a table cell.
///
/// A line break would otherwise split one heading, error line or label line in
/// two and put every line after it at the wrong number; every other character is
/// written as it is, because this renders text a source authored.
pub(crate) fn push_text(out: &mut String, text: &str) {
  for ch in text.chars() {
    match ch {
      '\n' | '\r' => out.push_str("<br>"),
      _ => out.push(ch),
    }
  }
}
