//! The ceilings one transform runs under.
//!
//! Two independent things are bounded: what a decoder may allocate while it
//! turns bytes into pixels, and what a transform may produce. Both are checked
//! with checked arithmetic before the allocation they guard, so a hostile or
//! merely huge image fails while the node still holds only the source bytes.
//!
//! The defaults are deliberately conservative for a node that shares a process
//! with the rest of `weaved`: a raw source is already at most the protocol's
//! `MAX_IMAGE_BYTES`, and a decode must not multiply that by an arbitrary
//! factor. The caller may narrow any field — `weaved` sets [`Limits::max_output_bytes`]
//! to the protocol constant — but the defaults are what a bare caller gets.

/// Hard ceilings for one transform.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
  /// Widest image a decoder may report, in pixels.
  pub max_decoded_width: u32,
  /// Tallest image a decoder may report, in pixels.
  pub max_decoded_height: u32,
  /// Most pixels a decoder may report (`width * height`).
  pub max_decoded_pixels: u64,
  /// Most bytes a decoder may allocate while producing the image, including
  /// the pixel buffer. This is the value handed to `image`'s `Limits::max_alloc`.
  pub max_decode_alloc: u64,
  /// Most pixels the transformed image may have.
  pub max_output_pixels: u64,
  /// Most bytes the encoded PNG may have.
  pub max_output_bytes: u64,
}

impl Limits {
  /// The ceilings a transform runs under unless its caller narrows them.
  ///
  /// 10 000 pixels per side and 20 megapixels accept every camera JPEG and
  /// screenshot this surface serves while staying inside one RGBA8 buffer this
  /// process can afford; 192 MiB of decoder allocation leaves room for a
  /// 16-bit-per-channel source of that pixel count, which is then narrowed to
  /// RGBA8 before any crop or resize. [`Limits::max_output_bytes`] matches the
  /// protocol's `MAX_IMAGE_BYTES`, so a transformed image is never larger than
  /// a raw one would have been.
  pub const DEFAULT: Self = Self {
    max_decoded_width: 10_000,
    max_decoded_height: 10_000,
    max_decoded_pixels: 20_000_000,
    max_decode_alloc: 192 * 1024 * 1024,
    max_output_pixels: 20_000_000,
    max_output_bytes: 8 * 1024 * 1024,
  };
}

impl Default for Limits {
  fn default() -> Self {
    Self::DEFAULT
  }
}
