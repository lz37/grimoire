//! A text page for resources that are already in memory.
//!
//! The line grammar is the shared one; this driver only applies it to a complete
//! UTF-8 string. Remote files and stored results keep their own streaming
//! sources, but they use the same selector and continuation calculation.

use crate::selection::{Capability, Selector, SelectorError, Span};
use crate::stream::fold::fold_line;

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

/// Split one in-memory text into real lines, dropping CRLF's carriage return.
fn lines(text: &str) -> Vec<&str> {
    let mut lines: Vec<&str> = text
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();
    if text.ends_with('\n') {
        lines.pop();
    }
    lines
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
    let selector = Selector::parse(tokens.iter().map(String::as_str), capability)?;
    let lines = lines(text);
    let total = lines.len() as u64;
    let spans = selector.normalize(total);
    let mut page = TextPage {
        first_line: spans.first().map_or(1, |span| span.start),
        total_lines: total,
        ..TextPage::default()
    };
    if spans.is_empty() {
        return Ok(page);
    }

    let mut served: Vec<Span> = Vec::new();
    let mut bytes = 0usize;
    'spans: for span in spans {
        for line in span.start..=span.end {
            let folded = fold_line(lines[line as usize - 1]);
            let rendered = if selector.raw() {
                folded
            } else {
                format!("{line}:{folded}")
            };
            let separator = usize::from(!page.text.is_empty());
            if page.text.is_empty() && rendered.len() + separator > byte_budget {
                page.text.push_str(clip(&rendered, byte_budget));
                page.last_line = line;
                page.truncated = true;
                served.push(Span {
                    start: span.start,
                    end: line,
                });
                page.next_selector = selector.next_selector(total, 1, &served);
                return Ok(page);
            }
            if bytes + separator + rendered.len() > byte_budget {
                page.truncated = true;
                if page.last_line >= span.start {
                    served.push(Span {
                        start: span.start,
                        end: page.last_line,
                    });
                }
                break 'spans;
            }
            if separator == 1 {
                page.text.push('\n');
                bytes += 1;
            }
            page.text.push_str(&rendered);
            bytes += rendered.len();
            page.last_line = line;
        }
        served.push(span);
    }

    page.next_selector = selector.next_selector(total, 1, &served);
    page.truncated = page.truncated || page.next_selector.is_some();
    Ok(page)
}

#[cfg(test)]
mod tests {
    use super::read_text;
    use crate::selection::{FS_READ, SelectorError};
    use crate::stream::fold::CONTINUATION;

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
    fn a_default_window_continues_at_line_301() {
        let input = "x\n".repeat(301);
        let page = read_text(&input, &[], FS_READ, 1_000_000).expect("page");
        assert_eq!(page.last_line, 300);
        assert!(page.truncated);
        assert_eq!(page.next_selector, Some(vec!["301-301".to_string()]));
    }

    #[test]
    fn raw_is_refused_where_the_action_has_no_numbering() {
        let error = read_text("a\n", &tokens(&["raw"]), crate::selection::FS_LIST, 1024)
            .expect_err("items do not have line numbers");
        assert!(matches!(error, SelectorError::RawUnsupported { .. }));
    }
}
