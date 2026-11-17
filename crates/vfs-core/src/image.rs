//! The image token grammar: one transform, never a second read.
//!
//! A filesystem read either pages text or reads one image. The image spelling
//! lives here, next to the rest of the selector grammar, so the host adapter and
//! the native node project the same refusals; the pixels themselves belong to
//! `image-core` on the node, which is the only side that decodes.
//!
//! * `img` reads the file's own bytes with no decode;
//! * `img:rect=X,Y,W,H` crops zero-based display pixels and never clamps;
//! * `img:scale=R` resizes the whole image, keeping its aspect ratio.
//!
//! One selector carries at most one image token, and it excludes every text
//! token. Mixing an image token with a text token is `img_combined`, asking for
//! two image tokens is `img_conflict`, and a token outside this grammar is
//! `invalid_selector`; each carries the token and action so a caller branches on
//! data rather than prose. Whether a rect lies inside the decoded image, whether
//! the source is a still frame and whether the output fits the node's ceilings
//! stay the node's calls.

use std::borrow::Cow;

use sigil_protocol::rpc::fs::FsImageTransform;

use super::selector::SelectorError;

/// The action every image-selector refusal names.
pub const IMAGE_ACTION: &str = "read.img";

/// `img` on its own: the file's own bytes, exactly as they are on disk.
const RAW_IMAGE_TOKEN: &str = "img";

/// An image token carries a transform after this prefix.
const IMAGE_PREFIX: &str = "img:";

/// The largest value the wire's `u32` pixel fields can carry.
const U32_MAX: u64 = 4_294_967_295;

/// Whether one token is spelled as an image token at all.
///
/// Only this grammar's own spellings are image tokens; `image` or `imgfoo` are
/// the text grammar's problem, so an action that cannot read images answers
/// `invalid_selector` for them rather than pretending they asked for a picture.
#[must_use]
pub fn is_image_token(token: &str) -> bool {
  token == RAW_IMAGE_TOKEN || token.starts_with(IMAGE_PREFIX)
}

/// One read selector, decided as an image read or not.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ImageSelection {
  /// Whether this selector asks for an image rather than a text window.
  pub image: bool,
  /// The crop or scale the node applies; absent reads the file as it is.
  pub transform: Option<FsImageTransform>,
}

impl ImageSelection {
  /// Decide whether one selector is an image read and which transform it names.
  ///
  /// # Errors
  ///
  /// Returns `img_combined` for an image token mixed with any other token,
  /// `img_conflict` for more than one image token, and `invalid_selector` with
  /// the token for one outside the grammar.
  pub fn parse<'a>(tokens: impl IntoIterator<Item = &'a str>) -> Result<Self, SelectorError> {
    let tokens: Vec<&str> = tokens.into_iter().collect();
    if !tokens.iter().any(|token| is_image_token(token)) {
      return Ok(Self::default());
    }
    if tokens.len() != 1 {
      let only_images = tokens.iter().all(|token| is_image_token(token));
      return Err(SelectorError::ImageCombined {
        action: Cow::Borrowed(IMAGE_ACTION),
        kind: if only_images {
          "img_conflict"
        } else {
          "img_combined"
        },
      });
    }
    let token = tokens[0];
    if token == RAW_IMAGE_TOKEN {
      return Ok(Self {
        image: true,
        transform: None,
      });
    }
    Ok(Self {
      image: true,
      transform: Some(parse_transform(token)?),
    })
  }

  /// The transform one image-mode read applies.
  ///
  /// Image mode is the read's own decision, so a selector that names only text
  /// ranges contradicts it: a read cannot be both an attachment and a page. An
  /// absent or empty selector is a raw read.
  ///
  /// # Errors
  ///
  /// Returns `img_combined` for a selector that names only text ranges or mixes
  /// an image token with them, plus the image grammar's own refusals.
  pub fn transform_for_mode<'a>(
    tokens: impl IntoIterator<Item = &'a str>,
  ) -> Result<Option<FsImageTransform>, SelectorError> {
    let tokens: Vec<&str> = tokens.into_iter().collect();
    let selection = Self::parse(tokens.iter().copied())?;
    if !tokens.is_empty() && !selection.image {
      return Err(SelectorError::ImageCombined {
        action: Cow::Borrowed(IMAGE_ACTION),
        kind: "img_combined",
      });
    }
    Ok(selection.transform)
  }
}

/// Parse the one token that follows the image prefix and names a transform.
fn parse_transform(token: &str) -> Result<FsImageTransform, SelectorError> {
  if let Some(value) = token.strip_prefix("img:rect=") {
    return rect_transform(token, value);
  }
  if let Some(value) = token.strip_prefix("img:scale=") {
    return scale_transform(token, value);
  }
  Err(malformed(
    token,
    "expected \"img\", \"img:rect=X,Y,W,H\", or \"img:scale=R\"",
  ))
}

/// `img:rect=X,Y,W,H`: four non-negative pixel counts, width and height positive.
fn rect_transform(token: &str, value: &str) -> Result<FsImageTransform, SelectorError> {
  let parts: Vec<&str> = value.split(',').collect();
  if parts.len() != 4 {
    return Err(malformed(
      token,
      "rect needs exactly four comma-separated pixel numbers X,Y,W,H",
    ));
  }
  let mut units = [0u64; 4];
  for (index, part) in parts.iter().enumerate() {
    if part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()) {
      return Err(malformed(
        token,
        "rect coordinates must be non-negative decimal integers",
      ));
    }
    let Ok(pixel) = part.parse::<u64>() else {
      return Err(malformed(
        token,
        "rect coordinates must fit a 32-bit unsigned pixel count",
      ));
    };
    if pixel > U32_MAX {
      return Err(malformed(
        token,
        "rect coordinates must fit a 32-bit unsigned pixel count",
      ));
    }
    units[index] = pixel;
  }
  if units[2] == 0 || units[3] == 0 {
    return Err(malformed(
      token,
      "rect width and height must both be above zero",
    ));
  }
  // Every value passed the `u32` bound, so the casts are exact.
  #[allow(clippy::cast_possible_truncation)]
  Ok(FsImageTransform::Rect {
    x: units[0] as u32,
    y: units[1] as u32,
    width: units[2] as u32,
    height: units[3] as u32,
  })
}

/// `img:scale=R`: one finite decimal above zero.
fn scale_transform(token: &str, value: &str) -> Result<FsImageTransform, SelectorError> {
  if !is_decimal(value) {
    return Err(malformed(token, "scale must be a decimal number"));
  }
  let Ok(scale) = value.parse::<f64>() else {
    return Err(malformed(token, "scale must be finite and above zero"));
  };
  if !scale.is_finite() || scale <= 0.0 {
    return Err(malformed(token, "scale must be finite and above zero"));
  }
  Ok(FsImageTransform::Scale { scale })
}

/// One positive decimal: digits, an optional fraction, and nothing else.
///
/// `0`, `-1`, `NaN`, `Infinity`, `.5`, `1.` and an exponent spelling all fail
/// the text, before the number is even read.
fn is_decimal(text: &str) -> bool {
  let mut parts = text.split('.');
  let Some(whole) = parts.next() else {
    return false;
  };
  let fraction = parts.next();
  if parts.next().is_some() {
    return false;
  }
  let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
  digits(whole) && fraction.is_none_or(digits)
}

/// Refuse one image token the grammar does not accept, naming what it expected.
fn malformed(token: &str, expectation: &'static str) -> SelectorError {
  SelectorError::ImageMalformed {
    action: Cow::Borrowed(IMAGE_ACTION),
    token: token.to_string(),
    expectation,
  }
}

#[cfg(test)]
mod tests {
  use sigil_protocol::rpc::fs::FsImageTransform;

  use super::{ImageSelection, is_image_token};

  fn data(error: super::SelectorError) -> serde_json::Value {
    error.protocol(super::IMAGE_ACTION).data.expect("data")
  }

  #[test]
  fn only_the_image_spellings_are_image_tokens() {
    assert!(is_image_token("img"));
    assert!(is_image_token("img:rect=0,0,1,1"));
    assert!(is_image_token("img:scale=2"));
    for token in ["image", "imgfoo", "Img", "1-2", "raw"] {
      assert!(!is_image_token(token), "{token}");
    }
  }

  #[test]
  fn a_text_selector_is_not_an_image_read() {
    assert!(!ImageSelection::parse([]).expect("empty").image);
    assert!(!ImageSelection::parse(["1-20", "raw"]).expect("text").image);
    assert!(!ImageSelection::parse(["image"]).expect("text").image);
  }

  #[test]
  fn reads_a_plain_img_as_the_file_itself() {
    assert_eq!(
      ImageSelection::parse(["img"]).expect("img"),
      ImageSelection {
        image: true,
        transform: None
      }
    );
    assert_eq!(
      ImageSelection::transform_for_mode(["img"]).expect("mode"),
      None
    );
  }

  #[test]
  fn carries_one_rect_as_zero_based_pixel_dimensions() {
    assert_eq!(
      ImageSelection::parse(["img:rect=10,20,30,40"]).expect("rect"),
      ImageSelection {
        image: true,
        transform: Some(FsImageTransform::Rect {
          x: 10,
          y: 20,
          width: 30,
          height: 40
        }),
      }
    );
    assert_eq!(
      ImageSelection::parse(["img:rect=4294967295,0,1,1"]).expect("max"),
      ImageSelection {
        image: true,
        transform: Some(FsImageTransform::Rect {
          x: 4_294_967_295,
          y: 0,
          width: 1,
          height: 1
        }),
      }
    );
  }

  #[test]
  fn carries_one_scale_as_a_finite_factor_above_zero() {
    for (text, expected) in [("0.5", 0.5), ("1", 1.0), ("2.25", 2.25)] {
      let selection = ImageSelection::parse([format!("img:scale={text}").as_str()]).expect("scale");
      assert_eq!(
        selection.transform,
        Some(FsImageTransform::Scale { scale: expected })
      );
    }
  }

  #[test]
  fn refuses_an_image_token_mixed_with_any_other_token() {
    for tokens in [
      vec!["img", "raw"],
      vec!["raw", "img"],
      vec!["img", "1-2"],
      vec!["folded:1-2", "img"],
    ] {
      let error = ImageSelection::parse(tokens.iter().copied()).expect_err("combined");
      let data = data(error);
      assert_eq!(data["reason"], "selector_unsupported");
      assert_eq!(data["kind"], "img_combined");
      assert_eq!(data["action"], "read.img");
      assert_eq!(data["accepted"], serde_json::json!(["img"]));
    }
  }

  #[test]
  fn refuses_more_than_one_image_token_as_a_conflict() {
    for tokens in [
      vec!["img", "img:scale=0.5"],
      vec!["img:rect=0,0,1,1", "img:scale=0.5"],
      vec!["img", "img"],
    ] {
      let error = ImageSelection::parse(tokens.iter().copied()).expect_err("conflict");
      let data = data(error);
      assert_eq!(data["kind"], "img_conflict");
      assert_eq!(data["action"], "read.img");
    }
  }

  #[test]
  fn refuses_rectangles_the_wire_cannot_represent() {
    for token in [
      "img:rect=1,2,3",
      "img:rect=1,2,3,4,5",
      "img:rect=",
      "img:rect=-1,0,1,1",
      "img:rect=0,0,0,1",
      "img:rect=0,0,1,0",
      "img:rect=1.5,0,1,1",
      "img:rect= 1,0,1,1",
      "img:rect=1,0,1,1 ",
      "img:rect=4294967296,0,1,1",
      "img:rect=99999999999999999999999,0,1,1",
      "img:crop=0,0,1,1",
      "img:rect",
    ] {
      let error = ImageSelection::parse([token]).expect_err(token);
      let data = data(error);
      assert_eq!(data["reason"], "invalid_selector", "{token}");
      assert_eq!(data["token"], token);
      assert_eq!(data["action"], "read.img");
    }
  }

  #[test]
  fn refuses_a_scale_that_is_not_a_finite_decimal_above_zero() {
    for token in [
      "img:scale=",
      "img:scale=0",
      "img:scale=-0.5",
      "img:scale=+0.5",
      "img:scale=NaN",
      "img:scale=Infinity",
      "img:scale=1e3",
      "img:scale=.5",
      "img:scale=1.",
      "img:scale=0.5.5",
      "img:scale=0,5",
      "img:scale",
    ] {
      let error = ImageSelection::parse([token]).expect_err(token);
      assert_eq!(data(error)["reason"], "invalid_selector", "{token}");
    }
  }

  #[test]
  fn image_mode_refuses_a_text_selector_before_anything_is_read() {
    for tokens in [vec!["1-2"], vec!["raw"], vec!["img", "raw"]] {
      let error = ImageSelection::transform_for_mode(tokens.iter().copied())
        .expect_err("text selector in image mode");
      assert_eq!(data(error)["kind"], "img_combined");
    }
    assert_eq!(ImageSelection::transform_for_mode([]).expect("empty"), None);
    assert_eq!(
      ImageSelection::transform_for_mode(["img:rect=1,2,3,4"]).expect("rect"),
      Some(FsImageTransform::Rect {
        x: 1,
        y: 2,
        width: 3,
        height: 4
      })
    );
  }
}
