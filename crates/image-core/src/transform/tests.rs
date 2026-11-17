//! Pixel-level tests for the transform contract.
//!
//! Every fixture is built in memory with the same crate that decodes it, so the
//! tests do not depend on binary blobs and a pixel assertion failures names the
//! transform rather than a file format quirk. PNG and WebP are lossless, so
//! crops and identity scales are compared exactly; JPEG is lossy, so its
//! assertions are about geometry and the dominant channel, which is what the
//! contract promises for it.

use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::codecs::webp::WebPEncoder;
use image::{
  ExtendedColorType, ImageEncoder, ImageFormat, Rgb, RgbImage, Rgba, RgbaImage,
  load_from_memory_with_format,
};

use crate::{ErrorKind, Limits, MediaType, Rect, Scale, Transform, process};

/// The eight bytes every PNG starts with.
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// A 4x3 fixture with a distinct colour and alpha per pixel, so a crop that is
/// off by one row, column, or channel is visible.
fn fixture() -> RgbaImage {
  RgbaImage::from_fn(4, 3, |x, y| {
    Rgba([
      (x as u8) * 60 + 4,
      (y as u8) * 80 + 3,
      0x20,
      (x as u8) * 20 + (y as u8) * 5,
    ])
  })
}

/// An 8x4 JPEG fixture: the left half red, the right half blue.
fn two_tone() -> RgbImage {
  RgbImage::from_fn(8, 4, |x, _| {
    if x < 4 {
      Rgb([255, 0, 0])
    } else {
      Rgb([0, 0, 255])
    }
  })
}

fn png(image: &RgbaImage) -> Vec<u8> {
  let mut bytes = Vec::new();
  PngEncoder::new(&mut bytes)
    .write_image(
      image.as_raw(),
      image.width(),
      image.height(),
      ExtendedColorType::Rgba8,
    )
    .expect("encode PNG fixture");
  bytes
}

fn webp(image: &RgbaImage) -> Vec<u8> {
  let mut bytes = Vec::new();
  WebPEncoder::new_lossless(&mut bytes)
    .write_image(
      image.as_raw(),
      image.width(),
      image.height(),
      ExtendedColorType::Rgba8,
    )
    .expect("encode WebP fixture");
  bytes
}

fn jpeg(image: &RgbImage, quality: u8, exif: Option<Vec<u8>>) -> Vec<u8> {
  let mut bytes = Vec::new();
  let mut encoder = JpegEncoder::new_with_quality(&mut bytes, quality);
  if let Some(exif) = exif {
    encoder.set_exif_metadata(exif).expect("set EXIF fixture");
  }
  encoder
    .encode(
      image.as_raw(),
      image.width(),
      image.height(),
      ExtendedColorType::Rgb8,
    )
    .expect("encode JPEG fixture");
  bytes
}

/// A little-endian TIFF block carrying only an EXIF orientation tag.
fn tiff_orientation(orientation: u8) -> Vec<u8> {
  let mut tiff = Vec::new();
  tiff.extend_from_slice(b"II");
  tiff.extend_from_slice(&42u16.to_le_bytes());
  tiff.extend_from_slice(&8u32.to_le_bytes()); // IFD0 starts right after the header
  tiff.extend_from_slice(&1u16.to_le_bytes()); // one entry
  tiff.extend_from_slice(&0x0112u16.to_le_bytes()); // Orientation
  tiff.extend_from_slice(&3u16.to_le_bytes()); // SHORT
  tiff.extend_from_slice(&1u32.to_le_bytes()); // count
  tiff.extend_from_slice(&u32::from(orientation).to_le_bytes());
  tiff.extend_from_slice(&0u32.to_le_bytes()); // no next IFD
  tiff
}

/// Decode the PNG bytes a transform produced.
fn decoded_png(bytes: &[u8]) -> RgbaImage {
  load_from_memory_with_format(bytes, ImageFormat::Png)
    .expect("transformed bytes are a PNG")
    .to_rgba8()
}

#[test]
fn a_raw_read_returns_the_same_bytes_and_media_type() {
  let source = png(&fixture());
  let out = process(source.clone(), MediaType::Png, None, &Limits::default()).expect("raw read");
  assert_eq!(out.bytes, source);
  assert_eq!(out.media_type, MediaType::Png);
  assert_eq!(out.dimensions, None);
}

#[test]
fn a_raw_read_never_decodes() {
  // The signature says PNG; the body is not one. A raw read must not care.
  let mut source = PNG_SIGNATURE.to_vec();
  source.extend_from_slice(b"this is not a decodable PNG body");
  let out = process(source.clone(), MediaType::Png, None, &Limits::default()).expect("raw read");
  assert_eq!(out.bytes, source);
  assert_eq!(out.media_type, MediaType::Png);
}

#[test]
fn a_raw_read_keeps_every_served_media_type() {
  for media_type in MediaType::ALL {
    let source = b"bytes the node already sniffed".to_vec();
    let out = process(source.clone(), media_type, None, &Limits::default()).expect("raw read");
    assert_eq!(out.bytes, source);
    assert_eq!(out.media_type, media_type);
  }
}

#[test]
fn a_crop_uses_zero_based_display_pixels() {
  let image = fixture();
  let source = png(&image);
  let out = process(
    source,
    MediaType::Png,
    Some(Transform::Rect(Rect {
      x: 1,
      y: 1,
      width: 2,
      height: 2,
    })),
    &Limits::default(),
  )
  .expect("crop");
  assert_eq!(out.media_type, MediaType::Png);
  assert_eq!(
    out.dimensions,
    Some(crate::Dimensions {
      width: 2,
      height: 2
    })
  );
  let cropped = decoded_png(&out.bytes);
  for (x, y) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
    assert_eq!(cropped.get_pixel(x, y), image.get_pixel(x + 1, y + 1));
  }
}

#[test]
fn a_crop_keeps_transparency_exact() {
  let mut image = RgbaImage::new(3, 2);
  image.put_pixel(0, 0, Rgba([10, 20, 30, 0]));
  image.put_pixel(1, 0, Rgba([40, 50, 60, 128]));
  image.put_pixel(2, 0, Rgba([70, 80, 90, 255]));
  image.put_pixel(0, 1, Rgba([1, 2, 3, 4]));
  image.put_pixel(1, 1, Rgba([5, 6, 7, 8]));
  image.put_pixel(2, 1, Rgba([9, 10, 11, 12]));
  let out = process(
    png(&image),
    MediaType::Png,
    Some(Transform::Rect(Rect {
      x: 0,
      y: 0,
      width: 3,
      height: 1,
    })),
    &Limits::default(),
  )
  .expect("crop");
  let cropped = decoded_png(&out.bytes);
  assert_eq!(cropped.get_pixel(0, 0), image.get_pixel(0, 0));
  assert_eq!(cropped.get_pixel(1, 0), image.get_pixel(1, 0));
  assert_eq!(cropped.get_pixel(2, 0), image.get_pixel(2, 0));
  assert_eq!(cropped.get_pixel(1, 0).0[3], 128);
}

#[test]
fn a_whole_image_rect_is_the_identity_on_pixels() {
  let image = fixture();
  let out = process(
    png(&image),
    MediaType::Png,
    Some(Transform::Rect(Rect {
      x: 0,
      y: 0,
      width: 4,
      height: 3,
    })),
    &Limits::default(),
  )
  .expect("crop");
  let cropped = decoded_png(&out.bytes);
  for y in 0..3 {
    for x in 0..4 {
      assert_eq!(cropped.get_pixel(x, y), image.get_pixel(x, y));
    }
  }
}

#[test]
fn a_rect_that_reaches_past_the_edge_is_refused_instead_of_clamped() {
  let source = png(&fixture());
  for rect in [
    // one column too wide
    Rect {
      x: 3,
      y: 0,
      width: 2,
      height: 2,
    },
    // one row too tall
    Rect {
      x: 0,
      y: 2,
      width: 2,
      height: 2,
    },
    // x at the right edge
    Rect {
      x: 4,
      y: 0,
      width: 1,
      height: 1,
    },
  ] {
    let error = process(
      source.clone(),
      MediaType::Png,
      Some(Transform::Rect(rect)),
      &Limits::default(),
    )
    .expect_err("out-of-bounds rect");
    assert_eq!(error.kind(), ErrorKind::InvalidTransform, "{rect:?}");
  }
}

#[test]
fn a_zero_sized_rect_is_refused() {
  let source = png(&fixture());
  for rect in [
    Rect {
      x: 0,
      y: 0,
      width: 0,
      height: 1,
    },
    Rect {
      x: 0,
      y: 0,
      width: 1,
      height: 0,
    },
  ] {
    let error = process(
      source.clone(),
      MediaType::Png,
      Some(Transform::Rect(rect)),
      &Limits::default(),
    )
    .expect_err("zero-sized rect");
    assert_eq!(error.kind(), ErrorKind::InvalidTransform);
  }
}

#[test]
fn an_unrepresentable_rect_is_refused_without_arithmetic() {
  let source = png(&fixture());
  let error = process(
    source,
    MediaType::Png,
    Some(Transform::Rect(Rect {
      x: u32::MAX,
      y: 0,
      width: 2,
      height: 1,
    })),
    &Limits::default(),
  )
  .expect_err("overflowing rect");
  assert_eq!(error.kind(), ErrorKind::InvalidTransform);
}

#[test]
fn a_scale_rounds_each_side_and_never_goes_below_one_pixel() {
  let source = png(&fixture());
  let half = process(
    source.clone(),
    MediaType::Png,
    Some(Transform::Scale(Scale { factor: 0.5 })),
    &Limits::default(),
  )
  .expect("scale half");
  // 4 * 0.5 = 2, 3 * 0.5 = 1.5 -> 2.
  assert_eq!(
    half.dimensions,
    Some(crate::Dimensions {
      width: 2,
      height: 2
    })
  );

  let tiny = process(
    source.clone(),
    MediaType::Png,
    Some(Transform::Scale(Scale { factor: 0.01 })),
    &Limits::default(),
  )
  .expect("scale tiny");
  assert_eq!(
    tiny.dimensions,
    Some(crate::Dimensions {
      width: 1,
      height: 1
    })
  );

  let up = process(
    source,
    MediaType::Png,
    Some(Transform::Scale(Scale { factor: 1.5 })),
    &Limits::default(),
  )
  .expect("scale up");
  // 4 * 1.5 = 6, 3 * 1.5 = 4.5 -> 5 (round half away from zero).
  assert_eq!(
    up.dimensions,
    Some(crate::Dimensions {
      width: 6,
      height: 5
    })
  );
}

#[test]
fn a_scale_keeps_the_aspect_ratio_and_encodes_the_actual_size() {
  let out = process(
    png(&fixture()),
    MediaType::Png,
    Some(Transform::Scale(Scale { factor: 2.0 })),
    &Limits::default(),
  )
  .expect("scale");
  assert_eq!(
    out.dimensions,
    Some(crate::Dimensions {
      width: 8,
      height: 6
    })
  );
  let scaled = decoded_png(&out.bytes);
  assert_eq!(scaled.dimensions(), (8, 6));
}

#[test]
fn a_non_finite_or_non_positive_scale_is_refused() {
  let source = png(&fixture());
  for factor in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, 0.0, -1.0] {
    let error = process(
      source.clone(),
      MediaType::Png,
      Some(Transform::Scale(Scale { factor })),
      &Limits::default(),
    )
    .expect_err("invalid scale");
    assert_eq!(error.kind(), ErrorKind::InvalidTransform, "{factor}");
  }
}

#[test]
fn a_scale_whose_output_pixels_exceed_the_ceiling_is_refused() {
  let limits = Limits {
    max_output_pixels: 12,
    ..Limits::default()
  };
  let error = process(
    png(&fixture()),
    MediaType::Png,
    Some(Transform::Scale(Scale { factor: 2.0 })),
    &limits,
  )
  .expect_err("output pixels over the ceiling");
  assert_eq!(error.kind(), ErrorKind::OutputTooLarge);
}

#[test]
fn a_scale_that_overflows_the_dimension_type_is_refused() {
  let error = process(
    png(&fixture()),
    MediaType::Png,
    Some(Transform::Scale(Scale { factor: 1e30 })),
    &Limits::default(),
  )
  .expect_err("scale overflow");
  assert_eq!(error.kind(), ErrorKind::InvalidTransform);
}

#[test]
fn a_jpeg_crop_yields_a_png_of_the_requested_size() {
  let source = jpeg(&two_tone(), 100, None);
  let out = process(
    source,
    MediaType::Jpeg,
    Some(Transform::Rect(Rect {
      x: 2,
      y: 1,
      width: 2,
      height: 2,
    })),
    &Limits::default(),
  )
  .expect("jpeg crop");
  assert_eq!(out.media_type, MediaType::Png);
  assert!(out.bytes.starts_with(&PNG_SIGNATURE));
  assert_eq!(
    out.dimensions,
    Some(crate::Dimensions {
      width: 2,
      height: 2
    })
  );
  assert_eq!(decoded_png(&out.bytes).dimensions(), (2, 2));
}

#[test]
fn a_jpeg_crop_keeps_the_region_it_asked_for() {
  let out = process(
    jpeg(&two_tone(), 100, None),
    MediaType::Jpeg,
    Some(Transform::Rect(Rect {
      x: 1,
      y: 1,
      width: 2,
      height: 2,
    })),
    &Limits::default(),
  )
  .expect("jpeg crop");
  let pixel = decoded_png(&out.bytes).get_pixel(0, 0).0;
  assert!(pixel[0] > 200, "expected the red half, got {pixel:?}");
  assert!(pixel[2] < 60, "expected the red half, got {pixel:?}");
}

#[test]
fn a_webp_scale_keeps_transparency_and_pixels_exact() {
  let image = fixture();
  let out = process(
    webp(&image),
    MediaType::Webp,
    Some(Transform::Scale(Scale { factor: 1.0 })),
    &Limits::default(),
  )
  .expect("webp scale");
  assert_eq!(
    out.dimensions,
    Some(crate::Dimensions {
      width: 4,
      height: 3
    })
  );
  let scaled = decoded_png(&out.bytes);
  for y in 0..3 {
    for x in 0..4 {
      assert_eq!(scaled.get_pixel(x, y), image.get_pixel(x, y));
    }
  }
}

#[test]
fn a_webp_crop_uses_display_pixels() {
  let image = fixture();
  let out = process(
    webp(&image),
    MediaType::Webp,
    Some(Transform::Rect(Rect {
      x: 2,
      y: 1,
      width: 2,
      height: 2,
    })),
    &Limits::default(),
  )
  .expect("webp crop");
  let cropped = decoded_png(&out.bytes);
  for (x, y) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
    assert_eq!(cropped.get_pixel(x, y), image.get_pixel(x + 2, y + 1));
  }
}

#[test]
fn an_exif_orientation_is_applied_before_the_rect_is_interpreted() {
  // Orientation 6 rotates the stored 8x4 image a quarter turn clockwise, so the
  // image a viewer shows is 4x8. A rect is in those display pixels.
  let source = jpeg(&two_tone(), 100, Some(tiff_orientation(6)));
  let tall = process(
    source.clone(),
    MediaType::Jpeg,
    Some(Transform::Rect(Rect {
      x: 0,
      y: 0,
      width: 4,
      height: 8,
    })),
    &Limits::default(),
  )
  .expect("the displayed image is 4x8");
  assert_eq!(
    tall.dimensions,
    Some(crate::Dimensions {
      width: 4,
      height: 8
    })
  );

  // The stored orientation would have accepted this and refused the rect above.
  let wide = process(
    source,
    MediaType::Jpeg,
    Some(Transform::Rect(Rect {
      x: 0,
      y: 0,
      width: 8,
      height: 4,
    })),
    &Limits::default(),
  )
  .expect_err("8x4 is the stored size, not the displayed one");
  assert_eq!(wide.kind(), ErrorKind::InvalidTransform);
}

#[test]
fn an_exif_orientation_rotates_the_pixels_into_place() {
  let source = jpeg(&two_tone(), 100, Some(tiff_orientation(6)));
  // Display pixel (0,0) is the stored bottom-left, which is red; display pixel
  // (3,7) is the stored top-right, which is blue.
  let top_left = process(
    source.clone(),
    MediaType::Jpeg,
    Some(Transform::Rect(Rect {
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    })),
    &Limits::default(),
  )
  .expect("crop");
  let red = decoded_png(&top_left.bytes).get_pixel(0, 0).0;
  assert!(red[0] > 200 && red[2] < 60, "expected red, got {red:?}");

  let bottom_right = process(
    source,
    MediaType::Jpeg,
    Some(Transform::Rect(Rect {
      x: 3,
      y: 7,
      width: 1,
      height: 1,
    })),
    &Limits::default(),
  )
  .expect("crop");
  let blue = decoded_png(&bottom_right.bytes).get_pixel(0, 0).0;
  assert!(blue[2] > 200 && blue[0] < 60, "expected blue, got {blue:?}");
}

#[test]
fn an_apng_is_refused_rather_than_decoded_to_its_first_frame() {
  let mut source = PNG_SIGNATURE.to_vec();
  source.extend_from_slice(&8u32.to_be_bytes());
  source.extend_from_slice(b"acTL");
  source.extend_from_slice(&[0; 8]);
  source.extend_from_slice(&[0; 4]);
  let error = process(
    source,
    MediaType::Png,
    Some(Transform::Scale(Scale { factor: 1.0 })),
    &Limits::default(),
  )
  .expect_err("APNG");
  assert_eq!(error.kind(), ErrorKind::Unsupported);
}

#[test]
fn an_animated_webp_is_refused_rather_than_decoded_to_its_first_frame() {
  let mut source = b"RIFF".to_vec();
  source.extend_from_slice(&16u32.to_le_bytes());
  source.extend_from_slice(b"WEBP");
  source.extend_from_slice(b"ANIM");
  source.extend_from_slice(&6u32.to_le_bytes());
  source.extend_from_slice(&[0; 6]);
  let error = process(
    source,
    MediaType::Webp,
    Some(Transform::Scale(Scale { factor: 1.0 })),
    &Limits::default(),
  )
  .expect_err("animated WebP");
  assert_eq!(error.kind(), ErrorKind::Unsupported);
}

#[test]
fn a_gif_transform_is_refused() {
  let error = process(
    b"GIF89a".to_vec(),
    MediaType::Gif,
    Some(Transform::Scale(Scale { factor: 1.0 })),
    &Limits::default(),
  )
  .expect_err("GIF transform");
  assert_eq!(error.kind(), ErrorKind::Unsupported);
}

#[test]
fn corrupt_bytes_are_a_decode_error() {
  let mut source = PNG_SIGNATURE.to_vec();
  source.extend_from_slice(b"not a chunk stream");
  let error = process(
    source,
    MediaType::Png,
    Some(Transform::Rect(Rect {
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    })),
    &Limits::default(),
  )
  .expect_err("corrupt PNG");
  assert_eq!(error.kind(), ErrorKind::Decode);
}

#[test]
fn a_decoded_image_over_the_dimension_ceiling_is_refused() {
  let limits = Limits {
    max_decoded_width: 2,
    ..Limits::default()
  };
  let error = process(
    png(&fixture()),
    MediaType::Png,
    Some(Transform::Scale(Scale { factor: 1.0 })),
    &limits,
  )
  .expect_err("width over the ceiling");
  assert_eq!(error.kind(), ErrorKind::InputTooLarge);
}

#[test]
fn a_decoded_image_over_the_pixel_ceiling_is_refused() {
  let limits = Limits {
    max_decoded_pixels: 11,
    ..Limits::default()
  };
  let error = process(
    png(&fixture()),
    MediaType::Png,
    Some(Transform::Scale(Scale { factor: 1.0 })),
    &limits,
  )
  .expect_err("pixels over the ceiling");
  assert_eq!(error.kind(), ErrorKind::InputTooLarge);
}

#[test]
fn a_decode_allocation_over_the_ceiling_is_refused_before_the_buffer_exists() {
  let limits = Limits {
    max_decode_alloc: 47,
    ..Limits::default()
  };
  let error = process(
    png(&fixture()),
    MediaType::Png,
    Some(Transform::Scale(Scale { factor: 1.0 })),
    &limits,
  )
  .expect_err("allocation over the ceiling");
  assert_eq!(error.kind(), ErrorKind::InputTooLarge);
}

#[test]
fn the_encoded_byte_ceiling_is_enforced_while_writing() {
  let limits = Limits {
    max_output_bytes: 16,
    ..Limits::default()
  };
  let error = process(
    png(&fixture()),
    MediaType::Png,
    Some(Transform::Scale(Scale { factor: 1.0 })),
    &limits,
  )
  .expect_err("encoded bytes over the ceiling");
  assert_eq!(error.kind(), ErrorKind::OutputTooLarge);
}

#[test]
fn a_transformed_image_is_always_a_png_with_its_real_size() {
  let out = process(
    png(&fixture()),
    MediaType::Png,
    Some(Transform::Rect(Rect {
      x: 1,
      y: 0,
      width: 3,
      height: 3,
    })),
    &Limits::default(),
  )
  .expect("crop");
  assert_eq!(out.media_type, MediaType::Png);
  assert!(out.bytes.starts_with(&PNG_SIGNATURE));
  assert_eq!(
    out.dimensions,
    Some(crate::Dimensions {
      width: 3,
      height: 3
    })
  );
  assert_eq!(
    image::guess_format(&out.bytes).expect("sniff"),
    ImageFormat::Png
  );
}
