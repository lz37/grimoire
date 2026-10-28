//! The line-selector suffix a model may append to a path: `:120-180`,
//! `:50+150`, `:-60`, `:raw`.
//!
//! weaved only ever applies a selector to the *base* path, and only after the
//! literal path (suffix included) did not exist. The forms are frozen in the
//! tool contract, so parsing is strict: an unrecognized suffix is a malformed
//! request, not a silent whole-file read.
//!
//! A bare `:50` selects line 50 alone. `:50-` runs to end of file, `:50+150`
//! takes 150 lines from 50, `:-60` takes the last 60 lines, and `:raw` (or a
//! bare `:`) leaves the window to the request's own `offset`/`limit`. A
//! descending range such as `:180-120` is the same window in ascending order.

/// Hard cap on lines returned by one read, whatever the selector asks for.
pub const MAX_WINDOW: u64 = 2000;

/// One parsed selector.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Selector {
    /// `:N` — line N alone.
    Single(u64),
    /// `:A-B` — inclusive range, normalized to `A <= B`.
    Range(u64, u64),
    /// `:A-` — from A to end of file.
    Open(u64),
    /// `:A+K` — K lines from A.
    Count(u64, u64),
    /// `:-K` — the last K lines.
    Tail(u64),
    /// `:raw` or `:` — no selector window of its own.
    Whole,
}

/// A resolved line window: a 1-based first line and a positive line count.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Window {
    pub offset: u64,
    pub limit: u64,
}

impl Window {
    pub fn new(offset: u64, limit: u64) -> Self {
        Self {
            offset,
            limit: limit.clamp(1, MAX_WINDOW),
        }
        .with_floor()
    }

    fn with_floor(self) -> Self {
        Self {
            offset: self.offset.max(1),
            limit: self.limit.max(1),
        }
    }
}

impl Selector {
    /// Parse the raw suffix, which includes its leading colon.
    ///
    /// Returns `None` for anything outside the frozen grammar, including a
    /// second colon: the caller reports that as a malformed request instead of
    /// guessing which part was the path.
    pub fn parse(suffix: &str) -> Option<Self> {
        let body = suffix.strip_prefix(':')?;
        if body.contains(':') {
            return None;
        }
        if body.is_empty() || body.eq_ignore_ascii_case("raw") {
            return Some(Self::Whole);
        }
        if let Some(rest) = body.strip_prefix('-') {
            return Some(Self::Tail(count(rest)?));
        }
        match body.find(['-', '+']) {
            None => Some(Self::Single(count(body)?)),
            Some(split) => {
                let (left, right) = body.split_at(split);
                let start = count(left)?;
                let separator = right.as_bytes()[0];
                let rest = &right[1..];
                match separator {
                    b'+' => Some(Self::Count(start, count(rest)?)),
                    _ if rest.is_empty() => Some(Self::Open(start)),
                    _ => {
                        let end = count(rest)?;
                        Some(Self::Range(start.min(end), start.max(end)))
                    }
                }
            }
        }
    }

    /// The window this selector asks for. `total_lines` is only consulted by the
    /// tail form; `default` is the request's own `offset`/`limit`, used by forms
    /// that name no range.
    pub fn window(self, total_lines: u64, default: Window) -> Window {
        let window = match self {
            Self::Single(line) => Window {
                offset: line,
                limit: 1,
            },
            Self::Range(start, end) => Window {
                offset: start,
                limit: end - start + 1,
            },
            Self::Open(start) => Window {
                offset: start,
                limit: MAX_WINDOW,
            },
            Self::Count(start, lines) => Window {
                offset: start,
                limit: lines,
            },
            Self::Tail(lines) => {
                // A tail larger than the line cap is clamped: one read can only
                // return `MAX_WINDOW` lines, so the last `MAX_WINDOW` are the
                // ones a caller could actually see.
                let lines = lines.min(MAX_WINDOW);
                Window {
                    offset: total_lines.saturating_sub(lines).saturating_add(1),
                    limit: lines,
                }
            }
            Self::Whole => default,
        };
        Window::new(window.offset, window.limit)
    }
}

/// A positive decimal number. Leading zeroes are harmless; overflow, signs and
/// empty input are not.
fn count(text: &str) -> Option<u64> {
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let value = text.parse::<u64>().ok()?;
    (value >= 1).then_some(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window(selector: &str, total: u64) -> Window {
        let parsed = Selector::parse(selector).expect("valid selector");
        parsed.window(total, Window::new(1, MAX_WINDOW))
    }

    #[test]
    fn every_frozen_form_parses() {
        assert_eq!(Selector::parse(":120-180"), Some(Selector::Range(120, 180)));
        assert_eq!(Selector::parse(":50+150"), Some(Selector::Count(50, 150)));
        assert_eq!(Selector::parse(":42"), Some(Selector::Single(42)));
        assert_eq!(Selector::parse(":120-"), Some(Selector::Open(120)));
        assert_eq!(Selector::parse(":-60"), Some(Selector::Tail(60)));
        assert_eq!(Selector::parse(":raw"), Some(Selector::Whole));
        assert_eq!(Selector::parse(":RAW"), Some(Selector::Whole));
        assert_eq!(Selector::parse(":"), Some(Selector::Whole));
    }

    #[test]
    fn descending_ranges_are_the_same_window() {
        assert_eq!(Selector::parse(":180-120"), Some(Selector::Range(120, 180)));
        assert_eq!(
            window(":180-120", 500),
            Window {
                offset: 120,
                limit: 61
            }
        );
    }

    #[test]
    fn windows_are_inclusive_and_capped() {
        assert_eq!(
            window(":120-180", 500),
            Window {
                offset: 120,
                limit: 61
            }
        );
        assert_eq!(
            window(":50+150", 500),
            Window {
                offset: 50,
                limit: 150
            }
        );
        assert_eq!(
            window(":42", 500),
            Window {
                offset: 42,
                limit: 1
            }
        );
        assert_eq!(
            window(":120-", 500),
            Window {
                offset: 120,
                limit: MAX_WINDOW
            }
        );
        assert_eq!(
            window(":1-100000", 200000),
            Window {
                offset: 1,
                limit: MAX_WINDOW
            }
        );
        assert_eq!(
            window(":5+100000", 10),
            Window {
                offset: 5,
                limit: MAX_WINDOW
            }
        );
        assert_eq!(window(":raw", 500), Window::new(1, MAX_WINDOW));
    }

    #[test]
    fn the_tail_form_counts_from_the_end() {
        assert_eq!(
            window(":-60", 500),
            Window {
                offset: 441,
                limit: 60
            }
        );
        assert_eq!(
            window(":-60", 60),
            Window {
                offset: 1,
                limit: 60
            }
        );
        assert_eq!(
            window(":-60", 10),
            Window {
                offset: 1,
                limit: 60
            }
        );
        assert_eq!(
            window(":-60", 0),
            Window {
                offset: 1,
                limit: 60
            }
        );
    }

    #[test]
    fn malformed_selectors_are_rejected() {
        for suffix in [
            "120-180", ":0", ":0-5", ":-0", ":5+0", ":abc", ":1-2:3", ":1-2-3", ":+5", ":--5",
            ": 5", ":5 ", ":5+",
        ] {
            assert_eq!(Selector::parse(suffix), None, "{suffix} must not parse");
        }
    }

    #[test]
    fn a_window_never_starts_before_line_one_or_asks_for_zero_lines() {
        assert_eq!(
            Window::new(0, 0),
            Window {
                offset: 1,
                limit: 1
            }
        );
        assert_eq!(
            Window::new(0, 9),
            Window {
                offset: 1,
                limit: 9
            }
        );
    }
}
