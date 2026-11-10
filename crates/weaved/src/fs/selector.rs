//! The line-selector suffix a model may append to a path: `:120-180`,
//! `:50+150`, `:-60`, `:raw`.
//!
//! weaved only ever applies a suffix to the *base* path, and only after the
//! literal path (suffix included) did not exist. The forms are frozen in the
//! tool contract, so parsing is strict: an unrecognized suffix is a malformed
//! request, not a silent whole-file read.
//!
//! The suffix is one more spelling of the selector list `read` and `result`
//! share: it parses into one token of that grammar (`"120-180"`, `"-60"`, …) and
//! the `raw` modifier, and the page is rendered by the one shared renderer. A
//! bare `:50` selects line 50 alone, `:50-` runs to end of file, `:50+150` takes
//! 150 lines from 50, `:-60` takes the last 60 lines, and `:` names no range at
//! all. A descending range such as `:180-120` is the same range in ascending
//! order.

/// The selector one path suffix contributes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Suffix {
    /// The one line-range token the suffix names, in the shared grammar.
    range: Option<String>,
    /// Whether the suffix asked for output without line numbers.
    raw: bool,
}

impl Suffix {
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
        if body.is_empty() {
            return Some(Self {
                range: None,
                raw: false,
            });
        }
        if body.eq_ignore_ascii_case("raw") {
            return Some(Self {
                range: None,
                raw: true,
            });
        }
        let range = if let Some(rest) = body.strip_prefix('-') {
            format!("-{}", count(rest)?)
        } else {
            match body.find(['-', '+']) {
                None => count(body)?.to_string(),
                Some(split) => {
                    let (left, right) = body.split_at(split);
                    let start = count(left)?;
                    let separator = right.as_bytes()[0];
                    let rest = &right[1..];
                    match separator {
                        b'+' => format!("{start}+{}", count(rest)?),
                        _ if rest.is_empty() => format!("{start}-"),
                        _ => {
                            let end = count(rest)?;
                            format!("{}-{}", start.min(end), start.max(end))
                        }
                    }
                }
            }
        };
        Some(Self {
            range: Some(range),
            raw: false,
        })
    }

    /// The tokens one read applies.
    ///
    /// A suffix that names a range is the whole selection: it replaces the
    /// request's own selector, which is what it did to the request's window
    /// before the shared grammar existed. A suffix that names no range is a
    /// modifier only, so the request's selector stands and `raw` is added.
    #[must_use]
    pub fn apply(&self, request: &[String]) -> Vec<String> {
        let mut tokens = match &self.range {
            Some(range) => vec![range.clone()],
            None => request.to_vec(),
        };
        if self.raw {
            tokens.push("raw".to_string());
        }
        tokens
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
    use super::Suffix;

    fn tokens(suffix: &str) -> Vec<String> {
        Suffix::parse(suffix).expect("valid suffix").apply(&[])
    }

    #[test]
    fn every_frozen_form_becomes_one_range_token() {
        assert_eq!(tokens(":50"), vec!["50".to_string()]);
        assert_eq!(tokens(":120-180"), vec!["120-180".to_string()]);
        assert_eq!(tokens(":50-"), vec!["50-".to_string()]);
        assert_eq!(tokens(":50+150"), vec!["50+150".to_string()]);
        assert_eq!(tokens(":-60"), vec!["-60".to_string()]);
    }

    #[test]
    fn a_descending_range_is_the_ascending_one() {
        assert_eq!(tokens(":180-120"), vec!["120-180".to_string()]);
    }

    #[test]
    fn a_bare_colon_names_no_range_and_raw_only_adds_the_modifier() {
        assert!(tokens(":").is_empty());
        assert_eq!(tokens(":raw"), vec!["raw".to_string()]);
        // Either spelling leaves the request's own selector alone.
        let request = vec!["2-3".to_string()];
        assert_eq!(
            Suffix::parse(":").expect("colon").apply(&request),
            vec!["2-3".to_string()]
        );
        assert_eq!(
            Suffix::parse(":raw").expect("raw").apply(&request),
            vec!["2-3".to_string(), "raw".to_string()]
        );
    }

    #[test]
    fn a_range_suffix_replaces_the_request_selector() {
        let request = vec!["2-3".to_string()];
        assert_eq!(
            Suffix::parse(":9-10").expect("range").apply(&request),
            vec!["9-10".to_string()]
        );
    }

    #[test]
    fn anything_outside_the_grammar_is_not_a_selector() {
        for suffix in [
            "", "1-2", ":0", ":1-0", ":1:2", ":a-b", ":1+0", ":-0", ": 1",
        ] {
            assert!(Suffix::parse(suffix).is_none(), "{suffix} must be rejected");
        }
    }
}
