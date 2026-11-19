//! The selector grammar shared by every reading surface.

use std::borrow::Cow;
use std::fmt;

use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};

use super::capability::Capability;
use super::image::is_image_token;

/// The prefix that moves a range into folded-line coordinates.
pub const FOLDED_PREFIX: &str = "folded:";

/// The window an absent selector opens on.
///
/// Every text surface reads the same document, so the default is one number:
/// the first 2000 folded lines, or the first 2000 logical lines when `raw`
/// suppresses numbering.
pub const DEFAULT_WINDOW: u64 = 2000;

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

  /// Whether this span names no units.
  #[must_use]
  pub fn is_empty(self) -> bool {
    self.end < self.start
  }
}

/// The coordinate a range counts.
///
/// A text source has logical lines and, additionally, folded lines: the same
/// sequence after the display fold. The two numbering schemes are separate
/// addresses, so one selector stays inside one of them.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Coordinate {
  /// One logical line.
  Logical,
  /// One folded line of a text source.
  Folded,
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
  /// Which numbering the tokens count.
  coordinate: Coordinate,
}

/// A selector that is not part of the grammar or not valid for an action.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SelectorError {
  /// A token did not parse.
  Malformed {
    /// The whole token, as the caller wrote it.
    token: String,
  },
  /// A token belongs to a reading mode this action does not offer.
  Unsupported {
    /// The action that refused the token.
    action: Cow<'static, str>,
    /// The machine-readable clash: `img_unsupported`, `mixed_units`,
    /// `raw_folded`.
    kind: &'static str,
    /// The token that clashed, for the caller to correct.
    token: String,
    /// The token classes the action does accept.
    accepted: Vec<&'static str>,
  },
  /// An image selector named more than one read.
  ImageCombined {
    /// The action every image refusal carries.
    action: Cow<'static, str>,
    /// `img_combined` for an image mixed with a text read, `img_conflict` for
    /// two image tokens.
    kind: &'static str,
  },
  /// An image token was outside its grammar.
  ImageMalformed {
    /// The action every image refusal carries.
    action: Cow<'static, str>,
    /// The whole token, as the caller wrote it.
    token: String,
    /// What the grammar expected in its place.
    expectation: &'static str,
  },
}

impl fmt::Display for SelectorError {
  fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
    match self {
      Self::Malformed { token } => write!(formatter, "invalid selector token: {token}"),
      Self::Unsupported {
        action,
        kind,
        token,
        ..
      } => {
        if *kind == "img_unsupported" {
          write!(formatter, "{action} cannot read images: {token}")
        } else if *kind == "mixed_units" {
          write!(
            formatter,
            "{action} cannot mix logical and folded coordinates: {token}"
          )
        } else if *kind == "raw_folded" {
          write!(
            formatter,
            "{action} cannot combine raw with a folded range: {token}"
          )
        } else {
          write!(formatter, "{action} does not accept {token}")
        }
      }
      Self::ImageCombined { kind, .. } => {
        if *kind == "img_conflict" {
          write!(
            formatter,
            "a selector accepts exactly one image token; a rect and a scale cannot be combined, and img cannot repeat"
          )
        } else {
          write!(
            formatter,
            "a read cannot be both an image and a text window; use exactly one of \"img\", \"img:rect=X,Y,W,H\", or \"img:scale=R\""
          )
        }
      }
      Self::ImageMalformed {
        action,
        token,
        expectation,
      } => write!(
        formatter,
        "invalid {action} selector token: {token} ({expectation})"
      ),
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
          "reason": sigil_protocol::rpc::shared::REASON_INVALID_SELECTOR,
          "field": "selector",
          "token": token,
          "action": action,
      })),
      Self::Unsupported {
        action,
        kind,
        token,
        accepted,
      } => ProtocolError::new(
        ErrorCode::BadFrame,
        format!("{action} does not accept {token}"),
      )
      .with_data(json!({
          "reason": sigil_protocol::rpc::shared::REASON_SELECTOR_UNSUPPORTED,
          "field": "selector",
          "kind": kind,
          "token": token,
          "action": action,
          "accepted": accepted,
      })),
      Self::ImageCombined { action, kind } => {
        let message = if kind == "img_conflict" {
          "a selector accepts exactly one image token; a rect and a scale cannot be combined, and img cannot repeat"
        } else {
          "a read cannot be both an image and a text window; use exactly one of \"img\", \"img:rect=X,Y,W,H\", or \"img:scale=R\""
        };
        ProtocolError::new(ErrorCode::BadFrame, message).with_data(json!({
            "reason": sigil_protocol::rpc::shared::REASON_SELECTOR_UNSUPPORTED,
            "field": "selector",
            "kind": kind,
            "action": action,
            "accepted": ["img"],
        }))
      }
      Self::ImageMalformed {
        action,
        token,
        expectation,
      } => ProtocolError::new(
        ErrorCode::BadFrame,
        format!("invalid {action} selector token: {token} ({expectation})"),
      )
      .with_data(json!({
          "reason": sigil_protocol::rpc::shared::REASON_INVALID_SELECTOR,
          "field": "selector",
          "token": token,
          "action": action,
      })),
    }
  }
}

impl Selector {
  /// Parse the token list against one action's capability.
  ///
  /// An absent selector becomes [`DEFAULT_WINDOW`]: folded `1-2000`. An empty
  /// list means the same thing; `["raw"]` means the default window without
  /// numbers and therefore always in logical coordinates, because `raw` and
  /// folded ranges cannot travel together.
  ///
  /// # Errors
  ///
  /// Returns the first token outside the grammar, an image token on a text
  /// action, or a selector that mixes coordinates or pairs `raw` with a folded
  /// range.
  pub fn parse<'a>(
    tokens: impl IntoIterator<Item = &'a str>,
    capability: Capability,
  ) -> Result<Self, SelectorError> {
    let mut parsed = Vec::new();
    let mut ranges = 0u64;
    let mut logical = 0u64;
    let mut folded = 0u64;
    let mut folded_token = String::new();
    let mut raw = false;
    let mut any = false;
    for token in tokens {
      any = true;
      if token == "raw" {
        raw = true;
        parsed.push(SelectorToken::Raw);
        continue;
      }
      if is_image_token(token) {
        return Err(SelectorError::Unsupported {
          action: capability.action.clone(),
          kind: "img_unsupported",
          token: token.to_string(),
          accepted: vec!["range", "raw"],
        });
      }
      ranges = ranges.saturating_add(1);
      if let Some(rest) = token.strip_prefix(FOLDED_PREFIX) {
        let piece = parse_piece(rest).map_err(|_| SelectorError::Malformed {
          token: token.to_string(),
        })?;
        folded = folded.saturating_add(1);
        folded_token = token.to_string();
        parsed.push(SelectorToken::Range(piece));
      } else {
        logical = logical.saturating_add(1);
        parsed.push(SelectorToken::Range(parse_piece(token)?));
      }
    }
    if logical > 0 && folded > 0 {
      return Err(SelectorError::Unsupported {
        action: capability.action.clone(),
        kind: "mixed_units",
        token: folded_token,
        accepted: vec!["logical", "folded"],
      });
    }
    if folded > 0 && raw {
      return Err(SelectorError::Unsupported {
        action: capability.action.clone(),
        kind: "raw_folded",
        token: folded_token,
        accepted: vec!["logical", "raw"],
      });
    }
    let mut coordinate = if folded > 0 {
      Coordinate::Folded
    } else {
      Coordinate::Logical
    };
    if !any || ranges == 0 {
      // Every text surface opens on folded lines, but `raw` cannot be paired
      // with them, so a raw-only selector stays in logical coordinates.
      if !raw {
        coordinate = Coordinate::Folded;
      }
      parsed.push(SelectorToken::Range(Piece::Span(1, DEFAULT_WINDOW)));
    }
    Ok(Self {
      tokens: parsed,
      coordinate,
    })
  }

  /// Which numbering this selector's ranges count.
  #[must_use]
  pub fn coordinate(&self) -> Coordinate {
    self.coordinate
  }

  /// Whether numbering is suppressed.
  #[must_use]
  pub fn raw(&self) -> bool {
    self
      .tokens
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

  /// Whether the unit is selected, given the total units.
  #[must_use]
  pub fn holds(&self, unit: u64, total: u64) -> bool {
    self.normalize(total).iter().any(|span| span.holds(unit))
  }
}

/// Parse one non-`raw`, non-`folded:` token.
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
  use super::{Coordinate, Selector, Span};
  use crate::{FS_READ, MCP_TOOL_DESCRIBE, NODE_INFO, RESULT_READ};

  fn parse(tokens: &[&str]) -> Selector {
    Selector::parse(tokens.iter().copied(), FS_READ).expect("valid selector")
  }

  #[test]
  fn an_absent_selector_opens_on_the_folded_window() {
    for capability in [RESULT_READ, FS_READ, NODE_INFO] {
      let selector = Selector::parse([], capability).expect("default");
      assert_eq!(selector.coordinate(), Coordinate::Folded);
      assert_eq!(
        selector.normalize(5_000),
        vec![Span {
          start: 1,
          end: 2_000
        }]
      );
    }
    let file = Selector::parse([], FS_READ).expect("file default");
    assert_eq!(
      file.normalize(1_000),
      vec![Span {
        start: 1,
        end: 1_000
      }]
    );
  }

  #[test]
  fn a_raw_only_selector_stays_in_logical_coordinates() {
    let selector = Selector::parse(["raw"], MCP_TOOL_DESCRIBE).expect("raw");
    assert_eq!(selector.coordinate(), Coordinate::Logical);
    assert!(selector.raw());
    assert_eq!(
      selector.normalize(9_000),
      vec![Span {
        start: 1,
        end: 2_000
      }]
    );
  }

  #[test]
  fn folded_ranges_parse_in_the_folded_coordinate() {
    let selector = Selector::parse(["folded:3-5"], NODE_INFO).expect("folded");
    assert_eq!(selector.coordinate(), Coordinate::Folded);
    assert_eq!(selector.normalize(10), vec![Span { start: 3, end: 5 }]);
    assert_eq!(
      Selector::parse(["folded:-2"], NODE_INFO)
        .expect("tail")
        .normalize(10),
      vec![Span { start: 9, end: 10 }]
    );
    assert!(
      Selector::parse(["folded:2+"], NODE_INFO).is_err(),
      "a count needs both numbers"
    );
  }

  #[test]
  fn coordinates_are_never_mixed() {
    let mixed = Selector::parse(["1-2", "folded:1-2"], NODE_INFO).expect_err("mixed");
    assert_eq!(
      mixed.protocol("node.info").data,
      Some(serde_json::json!({
        "reason": "selector_unsupported",
        "field": "selector",
        "kind": "mixed_units",
        "token": "folded:1-2",
        "action": "node.info",
        "accepted": ["logical", "folded"],
      }))
    );
    let raw_folded = Selector::parse(["raw", "folded:1"], NODE_INFO).expect_err("raw+folded");
    assert!(raw_folded.to_string().contains("raw"));
    assert!(
      raw_folded
        .protocol("node.info")
        .data
        .as_ref()
        .and_then(|data| data.get("kind"))
        .is_some_and(|kind| kind == "raw_folded")
    );
  }

  #[test]
  fn an_image_token_is_refused_by_every_text_action() {
    for token in ["img", "img:rect=0,0,1,1", "img:scale=2"] {
      let error = Selector::parse([token], NODE_INFO).expect_err("no images");
      let data = error.protocol("node.info").data.expect("data");
      assert_eq!(data["reason"], "selector_unsupported");
      assert_eq!(data["kind"], "img_unsupported");
      assert_eq!(data["token"], token);
    }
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
      serde_json::from_str(include_str!("../../../conformance/selector-cases.json"))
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
  fn holds_answers_membership() {
    let selector = parse(&["10-20"]);
    assert!(selector.holds(10, 100));
    assert!(selector.holds(20, 100));
    assert!(!selector.holds(21, 100));
    assert!(!selector.holds(9, 100));
  }
}
