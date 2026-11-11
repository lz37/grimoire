//! One line driver for every text reading surface.
//!
//! A source owns how lines are found; this driver owns numbering, `raw`,
//! 240-grapheme folding, the byte budget and the continuation selector. File
//! reads, stored results and in-memory text resources therefore cannot drift.

use std::fmt;

use sigil_protocol::ProtocolError;

use crate::fold::fold_line;
use crate::selection::{Capability, Selector, SelectorError, Span};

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

    /// Whether a trailing carriage return is part of a CRLF terminator.
    fn normalize_cr(&self) -> bool {
        true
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
    use crate::selection::{FS_READ, Span};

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
        ) -> Result<(), sigil_protocol::ProtocolError> {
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
        let page = read_lines(&mut source, &tokens(&["2-3"]), FS_READ, 1024).expect("page");
        assert_eq!(page.text, "2:b\n3:c");
        assert_eq!(page.page_start, 2);
        assert_eq!(page.last_line, 3);
        assert!(!page.truncated);

        let raw = read_lines(&mut source, &tokens(&["2-3", "raw"]), FS_READ, 1024).expect("raw");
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
            ) -> Result<(), sigil_protocol::ProtocolError> {
                // Budget 4 holds `a` plus the first three bytes of a four-byte emoji.
                let bytes = [b'a', 0xf0, 0x9f, 0x92];
                let _ = sink(1, &bytes, true);
                Ok(())
            }
        }
        let mut source = Capped;
        let page = read_lines(&mut source, &tokens(&["raw"]), FS_READ, 4).expect("page");
        assert_eq!(page.text, "a");
        assert!(!page.truncated);
        assert_eq!(page.next_selector, None);
    }

    #[test]
    fn a_budget_cuts_on_a_real_line_and_offers_the_rest() {
        let mut source = Lines {
            lines: vec![b"aaaa", b"bbbb", b"cccc"],
        };
        let page = read_lines(&mut source, &tokens(&["1-3"]), FS_READ, 9).expect("page");
        assert_eq!(page.text, "1:aaaa");
        assert!(page.truncated);
        assert_eq!(page.next_selector, Some(vec!["2-3".to_string()]));
    }

    #[test]
    fn an_oversized_first_line_continues_after_that_real_line() {
        let mut source = Lines {
            lines: vec![b"xxxxxxxxxxxxxxxxxxxx", b"y"],
        };
        let page = read_lines(&mut source, &tokens(&["1-2"]), FS_READ, 8).expect("page");
        assert_eq!(page.text.len(), 8);
        assert_eq!(page.last_line, 1);
        assert_eq!(page.next_selector, Some(vec!["2-2".to_string()]));
    }
}
