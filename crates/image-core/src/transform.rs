//! Decode the source, apply exactly one transform, encode the result as PNG.
//!
//! The order inside a transform is fixed and is part of the contract:
//!
//! 1. refuse a container that has no single still frame ([`crate::scan`]);
//! 2. decode with decoder limits set, then check the decoded dimensions, pixel
//!    count, and decoder allocation again;
//! 3. apply the EXIF orientation, so coordinates are display pixels;
//! 4. narrow to RGBA8, run one crop or one `resize_exact(.., Lanczos3)`, and
//!    check the output pixel ceiling before that allocation happens;
//! 5. encode PNG through a writer that refuses the byte past the encoded-size
//!    ceiling.
//!
//! RGBA8 is the one pixel representation a transform produces. It keeps alpha
//! exact for every source type this crate accepts, bounds a decoded 20-megapixel
//! image at 80 MiB before any output buffer exists, and avoids a colour-type
//! matrix between decode and encode where a channel could be dropped.

use std::io::{self, Write};

use image::codecs::png::PngEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, ExtendedColorType, ImageDecoder, ImageEncoder, ImageReader, RgbaImage};

use crate::error::Error;
use crate::limits::Limits;
use crate::media::MediaType;
use crate::scan;

/// The rectangle a transform crops, in display pixels.
///
/// `x` and `y` are zero-based; `width` and `height` must be greater than zero,
/// and the rectangle must lie entirely inside the oriented image. Nothing is
/// clamped: a rect that reaches one pixel past the edge is refused rather than
/// silently shrunk to what exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
  pub x: u32,
  pub y: u32,
  pub width: u32,
  pub height: u32,
}

/// The factor a transform scales by, keeping the aspect ratio.
///
/// The factor must be finite and greater than zero. Each side is multiplied and
/// rounded independently, and each rounded side is at least one pixel.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Scale {
  pub factor: f64,
}

/// The one transform a request may apply.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Transform {
  Rect(Rect),
  Scale(Scale),
}

/// The pixel size of a transformed image.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Dimensions {
  pub width: u32,
  pub height: u32,
}

/// What a transform produced.
///
/// `dimensions` is `Some` exactly when a transform ran: a raw read never decodes
/// the image, so it cannot honestly report a size, and does not pretend to.
#[derive(Debug, Clone)]
pub struct Processed {
  pub bytes: Vec<u8>,
  pub media_type: MediaType,
  pub dimensions: Option<Dimensions>,
}

/// Turn source bytes into the bytes a caller should receive.
///
/// Without a transform this is the identity on the bytes and the media type: the
/// source is moved through, never decoded, so a raw read cannot fail on image
/// content and cannot change the bytes it streams.
///
/// With a transform the source is decoded under `limits`, the EXIF orientation is
/// applied, one crop or one resize runs, and the result is encoded as PNG. The
/// returned media type is [`MediaType::Png`] because that is what the returned
/// bytes are.
pub fn process(
  source: Vec<u8>,
  media_type: MediaType,
  transform: Option<Transform>,
  limits: &Limits,
) -> Result<Processed, Error> {
  let Some(transform) = transform else {
    return Ok(Processed {
      bytes: source,
      media_type,
      dimensions: None,
    });
  };
  scan::ensure_static(media_type, &source)?;
  let image = decode(&source, media_type, limits)?;
  let (image, dimensions) = apply(image, transform, limits)?;
  let bytes = encode(&image, limits)?;
  Ok(Processed {
    bytes,
    media_type: MediaType::Png,
    dimensions: Some(dimensions),
  })
}

/// Decode `source` into RGBA8 with every decode limit enforced.
fn decode(source: &[u8], media_type: MediaType, limits: &Limits) -> Result<RgbaImage, Error> {
  let Some(format) = media_type.decode_format() else {
    return Err(Error::unsupported(format!(
      "{} is not a transformable image type",
      media_type.as_str()
    )));
  };
  let mut reader = ImageReader::with_format(std::io::Cursor::new(source), format);
  // PNG reads its limits when the decoder is constructed, so they are supplied
  // to the reader rather than only to `set_limits` afterwards.
  reader.limits(decoder_limits(limits));
  let mut decoder = reader
    .into_decoder()
    .map_err(|error| decode_error(media_type, error))?;

  let (width, height) = decoder.dimensions();
  check_decoded(width, height, media_type, limits)?;
  // A decoder reports how many bytes it needs for the whole image; refusing here
  // is what keeps a huge image from being allocated before the pixel ceiling can
  // be checked.
  let needed = decoder.total_bytes();
  if needed > limits.max_decode_alloc {
    return Err(Error::input_too_large(format!(
      "{} would need {needed} bytes to decode, beyond the {}-byte decode limit",
      media_type.as_str(),
      limits.max_decode_alloc
    )));
  }

  // EXIF orientation, when the format carries one. A malformed EXIF block is not
  // a reason to refuse a decodable image: "the orientation that can be obtained"
  // is none.
  let orientation = decoder
    .orientation()
    .unwrap_or(image::metadata::Orientation::NoTransforms);
  let mut image =
    DynamicImage::from_decoder(decoder).map_err(|error| decode_error(media_type, error))?;
  // A decoder's reported dimensions are checked again against what it actually
  // produced, so the limits hold even if the two ever disagreed.
  check_decoded(image.width(), image.height(), media_type, limits)?;
  image.apply_orientation(orientation);
  // Rotating by a quarter turn swaps the sides; the bounds hold for either.
  check_decoded(image.width(), image.height(), media_type, limits)?;
  Ok(image.to_rgba8())
}

/// The decoder limits that mirror [`Limits`].
fn decoder_limits(limits: &Limits) -> image::Limits {
  let mut decoder_limits = image::Limits::default();
  decoder_limits.max_image_width = Some(limits.max_decoded_width);
  decoder_limits.max_image_height = Some(limits.max_decoded_height);
  decoder_limits.max_alloc = Some(limits.max_decode_alloc);
  decoder_limits
}

/// Map a decoder failure to the category a caller acts on.
///
/// A decoder that refused its own limits is an input that was too large, not a
/// corrupt file: keeping the two apart is what lets a caller tell "ask for a
/// smaller view" from "this file is broken".
fn decode_error(media_type: MediaType, error: image::ImageError) -> Error {
  match &error {
    image::ImageError::Limits(_) => Error::input_too_large(format!(
      "{} exceeds a decode limit: {error}",
      media_type.as_str()
    )),
    _ => Error::decode(format!(
      "{} could not be decoded: {error}",
      media_type.as_str()
    )),
  }
}

/// Refuse dimensions or a pixel count beyond the decode ceilings.
fn check_decoded(
  width: u32,
  height: u32,
  media_type: MediaType,
  limits: &Limits,
) -> Result<(), Error> {
  if width == 0 || height == 0 {
    return Err(Error::decode(format!(
      "{} image has no pixels ({width}x{height})",
      media_type.as_str()
    )));
  }
  if width > limits.max_decoded_width || height > limits.max_decoded_height {
    return Err(Error::input_too_large(format!(
      "{} image is {width}x{height}, beyond the {}x{} decode limit",
      media_type.as_str(),
      limits.max_decoded_width,
      limits.max_decoded_height
    )));
  }
  let pixels = u64::from(width)
    .checked_mul(u64::from(height))
    .ok_or_else(|| {
      Error::input_too_large(format!(
        "{} image {width}x{height} has an unrepresentable pixel count",
        media_type.as_str()
      ))
    })?;
  if pixels > limits.max_decoded_pixels {
    return Err(Error::input_too_large(format!(
      "{} image has {pixels} pixels, beyond the {} pixel decode limit",
      media_type.as_str(),
      limits.max_decoded_pixels
    )));
  }
  Ok(())
}

/// Run the one transform the request named.
fn apply(
  image: RgbaImage,
  transform: Transform,
  limits: &Limits,
) -> Result<(RgbaImage, Dimensions), Error> {
  match transform {
    Transform::Rect(rect) => crop(image, rect, limits),
    Transform::Scale(scale) => resize(image, scale, limits),
  }
}

/// Crop exactly the requested rectangle out of the oriented image.
fn crop(image: RgbaImage, rect: Rect, limits: &Limits) -> Result<(RgbaImage, Dimensions), Error> {
  let (width, height) = image.dimensions();
  if rect.width == 0 || rect.height == 0 {
    return Err(Error::invalid_transform(format!(
      "rect {}x{} must have a width and a height greater than zero",
      rect.width, rect.height
    )));
  }
  let right = rect.x.checked_add(rect.width).ok_or_else(|| {
    Error::invalid_transform(format!(
      "rect x={} width={} is unrepresentable",
      rect.x, rect.width
    ))
  })?;
  let bottom = rect.y.checked_add(rect.height).ok_or_else(|| {
    Error::invalid_transform(format!(
      "rect y={} height={} is unrepresentable",
      rect.y, rect.height
    ))
  })?;
  if right > width || bottom > height {
    return Err(Error::invalid_transform(format!(
      "rect ({},{}) {}x{} lies outside the {width}x{height} image",
      rect.x, rect.y, rect.width, rect.height
    )));
  }
  check_output_pixels(rect.width, rect.height, limits)?;
  let cropped =
    image::imageops::crop_imm(&image, rect.x, rect.y, rect.width, rect.height).to_image();
  Ok((
    cropped,
    Dimensions {
      width: rect.width,
      height: rect.height,
    },
  ))
}

/// Scale the image by `scale`, keeping the aspect ratio, with Lanczos3.
fn resize(
  image: RgbaImage,
  scale: Scale,
  limits: &Limits,
) -> Result<(RgbaImage, Dimensions), Error> {
  let factor = scale.factor;
  if !factor.is_finite() || factor <= 0.0 {
    return Err(Error::invalid_transform(format!(
      "scale {factor} must be a finite number greater than zero"
    )));
  }
  let width = scaled_dimension(image.width(), factor)?;
  let height = scaled_dimension(image.height(), factor)?;
  check_output_pixels(width, height, limits)?;
  let resized = DynamicImage::ImageRgba8(image)
    .resize_exact(width, height, FilterType::Lanczos3)
    .to_rgba8();
  // `resize_exact` promises these dimensions; the assertion keeps the reported
  // size honest if that promise ever changed.
  debug_assert_eq!((resized.width(), resized.height()), (width, height));
  Ok((resized, Dimensions { width, height }))
}

/// One side after scaling: rounded to the nearest pixel, never below one.
fn scaled_dimension(length: u32, factor: f64) -> Result<u32, Error> {
  let scaled = f64::from(length) * factor;
  if !scaled.is_finite() || scaled > f64::from(u32::MAX) {
    return Err(Error::invalid_transform(format!(
      "scaling {length} pixels by {factor} is not a usable dimension"
    )));
  }
  let rounded = scaled.round().max(1.0);
  // `as u32` saturates in Rust, and `rounded` is at most `u32::MAX` here.
  Ok(rounded as u32)
}

/// Refuse an output pixel count beyond the ceiling before any buffer is made.
fn check_output_pixels(width: u32, height: u32, limits: &Limits) -> Result<(), Error> {
  let pixels = u64::from(width)
    .checked_mul(u64::from(height))
    .ok_or_else(|| {
      Error::output_too_large(format!(
        "transformed image {width}x{height} is unrepresentable"
      ))
    })?;
  if pixels > limits.max_output_pixels {
    return Err(Error::output_too_large(format!(
      "transformed image {width}x{height} has {pixels} pixels, beyond the {} pixel limit",
      limits.max_output_pixels
    )));
  }
  Ok(())
}

/// Encode RGBA8 as PNG, refusing the byte past the encoded-size ceiling.
fn encode(image: &RgbaImage, limits: &Limits) -> Result<Vec<u8>, Error> {
  let mut sink = Sink {
    data: Vec::new(),
    limit: limits.max_output_bytes,
    exceeded: false,
  };
  let encoded = PngEncoder::new(&mut sink).write_image(
    image.as_raw(),
    image.width(),
    image.height(),
    ExtendedColorType::Rgba8,
  );
  match encoded {
    Ok(()) => Ok(sink.data),
    Err(_) if sink.exceeded => Err(Error::output_too_large(format!(
      "the transformed {}x{} image does not fit in {} encoded bytes",
      image.width(),
      image.height(),
      limits.max_output_bytes
    ))),
    Err(error) => Err(Error::encode(format!("PNG encoding failed: {error}"))),
  }
}

/// A writer that holds at most `limit` bytes and remembers that it refused more.
///
/// PNG compression of incompressible pixels grows the output, so the ceiling has
/// to be enforced as bytes are produced rather than after the fact: checking
/// afterwards would mean the oversized buffer had already been allocated.
struct Sink {
  data: Vec<u8>,
  limit: u64,
  exceeded: bool,
}

impl Sink {
  /// The position one more write of `length` bytes would end at, if allowed.
  fn end(&self, length: usize) -> Option<u64> {
    u64::try_from(self.data.len())
      .ok()?
      .checked_add(u64::try_from(length).ok()?)
  }
}

impl Write for Sink {
  fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
    match self.end(buf.len()) {
      Some(end) if end <= self.limit => {
        self.data.extend_from_slice(buf);
        Ok(buf.len())
      }
      _ => {
        self.exceeded = true;
        Err(io::Error::other(
          "encoded image exceeds the output byte ceiling",
        ))
      }
    }
  }

  fn flush(&mut self) -> io::Result<()> {
    Ok(())
  }
}

#[cfg(test)]
mod tests;
