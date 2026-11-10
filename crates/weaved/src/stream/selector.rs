//! The one selector grammar shared by `read` and `result`.
//!
//! A selector is a list of tokens: a line span, an open span, a tail count, a
//! start/count pair, and the `raw` modifier that suppresses line numbers. The
//! tokens are a union, so listing overlapping spans is not an error — the result
//! is the same lines once.
//!
//! ```text
//! ["100-200"]              lines 100..=200
//! ["100-"]                 lines 100..end
//! ["-100"]                 the last 100 lines
//! ["100+20"]               20 lines starting at 100
//! ["100-200", "raw"]       the same lines, without the `N:` prefix
//! ```
//!
//! Nothing here knows about storage. `normalize` needs the total line count
//! because a tail token and an open span are relative to it.

use std::fmt;

/// Where a selector token points, once a total is known.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Span {
    /// First line, inclusive, 1-based.
    pub start: u64,
    /// Last line, inclusive, 1-based.
    pub end: u64,
}

impl Span {
    /// Whether the line is inside this span.
    #[must_use]
    pub fn holds(self, line: u64) -> bool {
        self.start <= line && line <= self.end
    }
}

/// One parsed token.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Piece {
    /// `A-B`
    Span(u64, u64),
    /// `A-`
    Open(u64),
    /// `-N`
    Tail(u64),
    /// `A+C`
    Count(u64, u64),
}

/// A parsed selector.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Selector {
    pieces: Vec<Piece>,
    raw: bool,
}

/// A token that is not part of the grammar.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SelectorError {
    /// The rejected token, or an empty string when the list itself is empty.
    pub token: &'static str,
}

impl fmt::Display for SelectorError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.token.is_empty() {
            write!(formatter, "selector is empty")
        } else {
            write!(formatter, "invalid selector token: {}", self.token)
        }
    }
}

impl std::error::Error for SelectorError {}

impl Selector {
    /// The window a caller gets when it omits the selector.
    #[must_use]
    pub fn default_window() -> Self {
        Self {
            pieces: vec![Piece::Span(1, 300)],
            raw: false,
        }
    }

    /// Parse the token list; an empty list is the default window.
    ///
    /// # Errors
    ///
    /// Returns the first token that does not fit the grammar.
    pub fn parse<'a>(tokens: impl IntoIterator<Item = &'a str>) -> Result<Self, SelectorError> {
        let mut pieces = Vec::new();
        let mut raw = false;
        let mut any = false;
        for token in tokens {
            any = true;
            if token == "raw" {
                raw = true;
                continue;
            }
            pieces.push(parse_piece(token)?);
        }
        if !any {
            return Ok(Self::default_window());
        }
        if pieces.is_empty() {
            // `["raw"]` alone means the default window without numbers.
            pieces.push(Piece::Span(1, 300));
        }
        Ok(Self { pieces, raw })
    }

    /// Whether line numbers are suppressed.
    #[must_use]
    pub fn raw(&self) -> bool {
        self.raw
    }

    /// The spans this selector means, sorted and merged, given the total lines.
    #[must_use]
    pub fn normalize(&self, total: u64) -> Vec<Span> {
        let mut spans: Vec<Span> = self
            .pieces
            .iter()
            .map(|piece| match *piece {
                Piece::Span(from, to) => Span {
                    start: from.max(1),
                    end: to.min(total),
                },
                Piece::Open(from) => Span {
                    start: from.max(1),
                    end: total,
                },
                Piece::Tail(count) => Span {
                    start: total.saturating_sub(count).saturating_add(1).max(1),
                    end: total,
                },
                Piece::Count(from, count) => Span {
                    start: from.max(1),
                    end: from.saturating_add(count).saturating_sub(1).min(total),
                },
            })
            .filter(|span| span.start <= span.end)
            .collect();
        spans.sort_by_key(|span| span.start);
        let mut merged: Vec<Span> = Vec::with_capacity(spans.len());
        for span in spans {
            match merged.last_mut() {
                Some(last) if span.start <= last.end.saturating_add(1) => {
                    last.end = last.end.max(span.end);
                }
                _ => merged.push(span),
            }
        }
        merged
    }

    /// Whether the line is selected, given the total lines.
    #[must_use]
    pub fn holds(&self, line: u64, total: u64) -> bool {
        self.normalize(total).iter().any(|span| span.holds(line))
    }

    /// The spans that remain after `returned` lines were served, as tokens.
    ///
    /// `raw` is preserved, because a caller that asked for raw output wants the
    /// continuation to keep meaning the same thing.
    #[must_use]
    pub fn next_selector(&self, total: u64, returned: &[Span]) -> Option<Vec<String>> {
        let mut rest: Vec<Span> = self.normalize(total);
        for served in returned {
            let mut kept = Vec::with_capacity(rest.len());
            for span in rest {
                if served.end < span.start || served.start > span.end {
                    kept.push(span);
                    continue;
                }
                if span.start < served.start {
                    kept.push(Span {
                        start: span.start,
                        end: served.start - 1,
                    });
                }
                if served.end < span.end {
                    kept.push(Span {
                        start: served.end + 1,
                        end: span.end,
                    });
                }
            }
            rest = kept;
        }
        if rest.is_empty() {
            return None;
        }
        let mut tokens: Vec<String> = rest
            .iter()
            .map(|span| format!("{}-{}", span.start, span.end))
            .collect();
        if self.raw {
            tokens.push("raw".to_string());
        }
        Some(tokens)
    }
}

/// Parse one non-`raw` token.
fn parse_piece(token: &str) -> Result<Piece, SelectorError> {
    let reject = Err(SelectorError { token: "" });
    if let Some(rest) = token.strip_prefix('-') {
        return number(rest).map_or(reject, |count| Ok(Piece::Tail(count)));
    }
    if let Some((from, count)) = token.split_once('+') {
        return match (number(from), number(count)) {
            (Some(from), Some(count)) if count > 0 => Ok(Piece::Count(from, count)),
            _ => reject,
        };
    }
    if let Some((from, to)) = token.split_once('-') {
        return match (number(from), number(to)) {
            (Some(from), Some(to)) if from <= to => Ok(Piece::Span(from, to)),
            // `A-` is an open span; `number("")` is `None`, so it is handled here.
            (Some(from), None) if to.is_empty() => Ok(Piece::Open(from)),
            _ => reject,
        };
    }
    match number(token) {
        Some(line) => Ok(Piece::Span(line, line)),
        None => Err(SelectorError { token: "" }),
    }
}

/// A positive line number, or nothing.
fn number(text: &str) -> Option<u64> {
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    text.parse::<u64>().ok().filter(|value| *value > 0)
}

#[cfg(test)]
mod tests {
    use super::{Selector, Span};

    fn parse(tokens: &[&str]) -> Selector {
        Selector::parse(tokens.iter().copied()).expect("valid selector")
    }

    #[test]
    fn defaults_to_the_first_three_hundred_lines() {
        let selector = Selector::parse([]).expect("default");
        assert_eq!(selector.normalize(1000), vec![Span { start: 1, end: 300 }]);
    }

    #[test]
    fn parses_every_token_shape() {
        assert_eq!(
            parse(&["100-200"]).normalize(1000),
            vec![Span {
                start: 100,
                end: 200
            }]
        );
        assert_eq!(
            parse(&["100-"]).normalize(1000),
            vec![Span {
                start: 100,
                end: 1000
            }]
        );
        assert_eq!(
            parse(&["-100"]).normalize(1000),
            vec![Span {
                start: 901,
                end: 1000
            }]
        );
        assert_eq!(
            parse(&["100+20"]).normalize(1000),
            vec![Span {
                start: 100,
                end: 119
            }]
        );
        assert_eq!(
            parse(&["42"]).normalize(1000),
            vec![Span { start: 42, end: 42 }]
        );
    }

    #[test]
    fn merges_and_sorts_overlapping_spans() {
        let selector = parse(&["300-400", "100-200", "150-250"]);
        assert_eq!(
            selector.normalize(1000),
            vec![
                Span {
                    start: 100,
                    end: 250
                },
                Span {
                    start: 300,
                    end: 400
                }
            ]
        );
    }

    #[test]
    fn clamps_to_the_real_line_count() {
        assert_eq!(
            parse(&["1-500"]).normalize(40),
            vec![Span { start: 1, end: 40 }]
        );
        assert!(parse(&["100-200"]).normalize(40).is_empty());
        assert_eq!(
            parse(&["-100"]).normalize(10),
            vec![Span { start: 1, end: 10 }]
        );
    }

    #[test]
    fn keeps_raw_as_a_modifier() {
        let selector = parse(&["100-200", "raw"]);
        assert!(selector.raw());
        assert_eq!(
            selector.normalize(1000),
            vec![Span {
                start: 100,
                end: 200
            }]
        );
        assert_eq!(
            Selector::parse(["raw"]).expect("raw only").normalize(10),
            vec![Span { start: 1, end: 10 }]
        );
    }

    #[test]
    fn next_selector_keeps_raw_and_unserved_ranges() {
        let selector = parse(&["100-200", "330-440", "raw"]);
        let served = [Span {
            start: 100,
            end: 200,
        }];
        assert_eq!(
            selector.next_selector(1000, &served),
            Some(vec!["330-440".to_string(), "raw".to_string()])
        );
        assert_eq!(
            selector.next_selector(
                1000,
                &[Span {
                    start: 1,
                    end: 1000
                }]
            ),
            None
        );
    }

    #[test]
    fn rejects_tokens_outside_the_grammar() {
        for token in ["0", "10-5", "-0", "1+0", "abc", "1--2", ""] {
            assert!(
                Selector::parse([token]).is_err(),
                "{token} should be rejected"
            );
        }
    }

    #[test]
    fn holds_answers_membership() {
        let selector = parse(&["10-20"]);
        assert!(selector.holds(10, 100));
        assert!(selector.holds(20, 100));
        assert!(!selector.holds(21, 100));
        assert!(!selector.holds(9, 100));
    }
}
