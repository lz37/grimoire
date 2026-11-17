//! The image types this crate accepts, and the decoder format of each.

/// A media type `fs.image` may hand to a transform.
///
/// These are the four types the protocol serves. `Gif` is a served type but not
/// a transformable one: it is here so the caller can be told that precisely
/// instead of the bytes being guessed at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaType {
  Png,
  Jpeg,
  Webp,
  Gif,
}

impl MediaType {
  /// Every media type, in the order the protocol lists them.
  pub const ALL: [Self; 4] = [Self::Png, Self::Jpeg, Self::Webp, Self::Gif];

  /// The wire spelling of this media type.
  #[must_use]
  pub fn as_str(self) -> &'static str {
    match self {
      Self::Png => "image/png",
      Self::Jpeg => "image/jpeg",
      Self::Webp => "image/webp",
      Self::Gif => "image/gif",
    }
  }

  /// The `image` format a transform decodes this type with.
  ///
  /// `None` for GIF: the format is understood, but not as something this crate
  /// transforms.
  #[must_use]
  pub(crate) fn decode_format(self) -> Option<image::ImageFormat> {
    match self {
      Self::Png => Some(image::ImageFormat::Png),
      Self::Jpeg => Some(image::ImageFormat::Jpeg),
      Self::Webp => Some(image::ImageFormat::WebP),
      Self::Gif => None,
    }
  }
}
