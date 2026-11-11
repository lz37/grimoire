//! The selector grammar shared by every reading surface.

use std::fmt;

use serde_json::json;
use sigil_protocol::{ErrorCode, ProtocolError};

use super::capability::Capability;

/// Where one selector token points, once a total is known.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Span {
    /// First unit, inclusive, 1-based.
    pub start: u64,
    /// Last unit, inclusive, 1-based.
    pub end: u64,
}

impl Span {
    /// Whether the unit is inside this span.
    #[must_use]
    pub fn holds(self, unit: u64) -> bool {
        self.start <= unit && unit <= self.end
    }

    /// Number of units the span names.
    #[must_use]
    pub fn len(self) -> u64 {
        self.end.saturating_sub(self.start).saturating_add(1)
    }
}

/// One parsed token.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Piece {
    /// `A-B`
    Span(u64, u64),
    /// `A-`
    Open(u64),
    /// `-N`
    Tail(u64),
    /// `A+C`
    Count(u64, u64),
}

/// A token in the selector grammar.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SelectorToken {
    /// A range.
    Range(Piece),
    /// Suppress Grimoire's numbering.
    Raw,
}

/// One parsed selector.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Selector {
    tokens: Vec<SelectorToken>,
    /// The window was supplied by the capability, not by the caller.
    implicit: bool,
}

/// A selector that is not part of the grammar or not valid for an action.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SelectorError {
    /// A token did not parse.
    Malformed { token: String },
    /// `raw` was requested but the action has nothing to suppress.
    RawUnsupported { action: &'static str },
    /// More than one range was requested but the action accepts one.
    MultipleUnsupported { action: &'static str },
}

impl fmt::Display for SelectorError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Malformed { token } => write!(formatter, "invalid selector token: {token}"),
            Self::RawUnsupported { action } => write!(formatter, "{action} does not support raw"),
            Self::MultipleUnsupported { action } => {
                write!(formatter, "{action} accepts one range")
            }
        }
    }
}

impl std::error::Error for SelectorError {}

impl SelectorError {
    /// Project the grammar error into the wire error table.
    #[must_use]
    pub fn protocol(self, action: &str) -> ProtocolError {
        match self {
            Self::Malformed { token } => ProtocolError::new(
                ErrorCode::BadFrame,
                format!("invalid {action} selector token: {token}"),
            )
            .with_data(json!({
                "reason": sigil_protocol::REASON_INVALID_SELECTOR,
                "field": "selector",
                "token": token,
                "action": action,
            })),
            Self::RawUnsupported { action } => ProtocolError::new(
                ErrorCode::BadFrame,
                format!("raw is not supported for {action}; use an item range"),
            )
            .with_data(json!({
                "reason": sigil_protocol::REASON_SELECTOR_UNSUPPORTED,
                "field": "selector",
                "kind": "raw",
                "action": action,
                "accepted": ["range"],
            })),
            Self::MultipleUnsupported { action } => {
                ProtocolError::new(ErrorCode::BadFrame, format!("{action} accepts one range"))
                    .with_data(json!({
                        "reason": sigil_protocol::REASON_SELECTOR_UNSUPPORTED,
                        "field": "selector",
                        "kind": "range",
                        "action": action,
                        "accepted": ["range"],
                    }))
            }
        }
    }
}

impl Selector {
    /// Parse the token list against one action's capability.
    ///
    /// An absent selector becomes the capability's default window. An empty
    /// list means the same thing; `["raw"]` means the default window without
    /// numbers.
    ///
    /// # Errors
    ///
    /// Returns the first token outside the grammar, a `raw` token the action
    /// cannot honor, or a second range when the action accepts one.
    pub fn parse<'a>(
        tokens: impl IntoIterator<Item = &'a str>,
        capability: Capability,
    ) -> Result<Self, SelectorError> {
        let mut parsed = Vec::new();
        let mut ranges = 0u64;
        let mut raw = false;
        let mut any = false;
        for token in tokens {
            any = true;
            if token == "raw" {
                raw = true;
                parsed.push(SelectorToken::Raw);
                continue;
            }
            ranges = ranges.saturating_add(1);
            parsed.push(SelectorToken::Range(parse_piece(token)?));
        }
        if !capability.raw && raw {
            return Err(SelectorError::RawUnsupported {
                action: capability.action,
            });
        }
        if ranges > 1 && !capability.multiple_ranges {
            return Err(SelectorError::MultipleUnsupported {
                action: capability.action,
            });
        }
        if !any || ranges == 0 {
            parsed.push(SelectorToken::Range(Piece::Span(
                1,
                capability.default_items,
            )));
        }
        Ok(Self {
            tokens: parsed,
            implicit: ranges == 0,
        })
    }

    /// Whether numbering is suppressed.
    #[must_use]
    pub fn raw(&self) -> bool {
        self.tokens
            .iter()
            .any(|token| matches!(token, SelectorToken::Raw))
    }

    /// The ranges this selector means, sorted and merged, given the total units.
    #[must_use]
    pub fn normalize(&self, total: u64) -> Vec<Span> {
        let mut spans: Vec<Span> = self
            .tokens
            .iter()
            .filter_map(|token| match token {
                SelectorToken::Raw => None,
                SelectorToken::Range(piece) => Some(match *piece {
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
                }),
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

    /// What remains after the served spans, as selector tokens.
    ///
    /// `raw` survives because a continuation of a raw request must keep the
    /// same presentation. `first` clamps ranges to what a compacted result
    /// still holds; callers with a complete source pass `1`.
    #[must_use]
    pub fn next_selector(&self, total: u64, first: u64, served: &[Span]) -> Option<Vec<String>> {
        let mut rest: Vec<Span> = if self.implicit {
            let start = served
                .iter()
                .map(|span| span.end)
                .max()
                .unwrap_or(0)
                .saturating_add(1)
                .max(first);
            if start <= total {
                vec![Span { start, end: total }]
            } else {
                Vec::new()
            }
        } else {
            self.normalize(total)
                .into_iter()
                .filter_map(|span| {
                    let start = span.start.max(first);
                    (start <= span.end).then_some(Span {
                        start,
                        end: span.end,
                    })
                })
                .collect()
        };
        for served in served {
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
        if self.raw() {
            tokens.push("raw".to_string());
        }
        Some(tokens)
    }
    /// Whether the unit is selected, given the total units.
    #[must_use]
    pub fn holds(&self, unit: u64, total: u64) -> bool {
        self.normalize(total).iter().any(|span| span.holds(unit))
    }
}

/// Parse one non-`raw` token.
fn parse_piece(token: &str) -> Result<Piece, SelectorError> {
    if let Some(rest) = token.strip_prefix('-') {
        return number(rest).map_or_else(
            || {
                Err(SelectorError::Malformed {
                    token: token.to_string(),
                })
            },
            |count| Ok(Piece::Tail(count)),
        );
    }
    if let Some((from, count)) = token.split_once('+') {
        return match (number(from), number(count)) {
            (Some(from), Some(count)) if count > 0 => Ok(Piece::Count(from, count)),
            _ => Err(SelectorError::Malformed {
                token: token.to_string(),
            }),
        };
    }
    if let Some((from, to)) = token.split_once('-') {
        return match (number(from), number(to)) {
            (Some(from), Some(to)) if from <= to => Ok(Piece::Span(from, to)),
            (Some(from), None) if to.is_empty() => Ok(Piece::Open(from)),
            _ => Err(SelectorError::Malformed {
                token: token.to_string(),
            }),
        };
    }
    number(token).map_or_else(
        || {
            Err(SelectorError::Malformed {
                token: token.to_string(),
            })
        },
        |unit| Ok(Piece::Span(unit, unit)),
    )
}

/// A positive decimal unit number.
fn number(text: &str) -> Option<u64> {
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    text.parse::<u64>().ok().filter(|value| *value > 0)
}

#[cfg(test)]
mod tests {
    use super::{Selector, Span};
    use crate::selection::FS_READ;

    fn parse(tokens: &[&str]) -> Selector {
        Selector::parse(tokens.iter().copied(), FS_READ).expect("valid selector")
    }

    #[test]
    fn defaults_to_the_first_three_hundred_lines() {
        assert_eq!(
            Selector::parse([], FS_READ)
                .expect("default")
                .normalize(1000),
            vec![Span { start: 1, end: 300 }]
        );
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
        assert_eq!(
            parse(&["300-400", "100-200", "150-250"]).normalize(1000),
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
    fn matches_the_shared_ts_fixture() {
        let cases: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../../../../fixtures/selector-cases.json"))
                .expect("fixture");
        for case in cases {
            let tokens: Vec<&str> = case["tokens"]
                .as_array()
                .expect("tokens")
                .iter()
                .map(|token| token.as_str().expect("token"))
                .collect();
            let total = case["total"].as_u64().expect("total");
            let expected: Vec<Span> = case["spans"]
                .as_array()
                .expect("spans")
                .iter()
                .map(|pair| {
                    let pair = pair.as_array().expect("pair");
                    Span {
                        start: pair[0].as_u64().expect("start"),
                        end: pair[1].as_u64().expect("end"),
                    }
                })
                .collect();
            assert_eq!(
                parse(&tokens).normalize(total),
                expected,
                "{}",
                case["name"]
            );
        }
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
            Selector::parse(["raw"], FS_READ)
                .expect("raw only")
                .normalize(10),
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
            selector.next_selector(1000, 1, &served),
            Some(vec!["330-440".to_string(), "raw".to_string()])
        );
        assert_eq!(
            selector.next_selector(
                1000,
                1,
                &[Span {
                    start: 1,
                    end: 1000
                }]
            ),
            None
        );
    }

    #[test]
    fn next_selector_clamps_a_compacted_head() {
        let selector = parse(&["1-10"]);
        assert_eq!(
            selector.next_selector(10, 5, &[Span { start: 5, end: 7 }]),
            Some(vec!["8-10".to_string()])
        );
    }

    #[test]
    fn accepts_leading_zeroes_like_the_host_parser() {
        assert_eq!(
            parse(&["01-02"]).normalize(10),
            vec![Span { start: 1, end: 2 }]
        );
    }

    #[test]
    fn rejects_tokens_outside_the_grammar() {
        for token in ["0", "10-5", "-0", "1+0", "abc", "1--2", ""] {
            assert!(
                Selector::parse([token], FS_READ).is_err(),
                "{token} should be rejected"
            );
        }
    }

    #[test]
    fn raw_is_refused_where_the_action_cannot_suppress_numbers() {
        let error = Selector::parse(["raw"], crate::selection::FS_LIST)
            .expect_err("raw is not an item feature");
        assert!(error.to_string().contains("does not support raw"));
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
