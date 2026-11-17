use std::io::Write;

use image::ImageEncoder;
use serde_json::json;

use super::*;
use crate::test_support::temp_dir;

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// A PNG by magic number, whatever the body is: this module reads the header, it
/// does not validate pixels.
fn png(body: Vec<u8>) -> Vec<u8> {
  let mut bytes = PNG_SIGNATURE.to_vec();
  bytes.extend_from_slice(&body);
  bytes
}

fn write_sample(dir: &Path, name: &str, bytes: &[u8]) -> String {
  let path = dir.join(name);
  std::fs::write(&path, bytes).expect("write sample");
  path.to_string_lossy().into_owned()
}

fn params(path: &str) -> FsImageParams {
  FsImageParams {
    path: path.to_string(),
    transform: None,
    workspace: None,
  }
}

/// `fs.image` params that name a transform.
fn transformed(path: &str, transform: FsImageTransform) -> FsImageParams {
  FsImageParams {
    path: path.to_string(),
    transform: Some(transform),
    workspace: None,
  }
}

fn refused(path: &str) -> ProtocolError {
  read(&params(path), &crate::observe::Watch::default()).expect_err("must be refused")
}

#[test]
fn the_magic_number_names_each_supported_type() {
  assert_eq!(sniff(&png(Vec::new())), Some(ImageMediaType::Png));
  assert_eq!(
    sniff(&[0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]),
    Some(ImageMediaType::Jpeg)
  );
  let mut webp = b"RIFF".to_vec();
  webp.extend_from_slice(&[0, 0, 0, 0]);
  webp.extend_from_slice(b"WEBP");
  webp.push(0x56);
  assert_eq!(sniff(&webp), Some(ImageMediaType::Webp));
  assert_eq!(sniff(b"GIF87a...."), Some(ImageMediaType::Gif));
  assert_eq!(sniff(b"GIF89a...."), Some(ImageMediaType::Gif));
  // Near misses stay unrecognised instead of being guessed at.
  assert_eq!(sniff(b"not an image"), None);
  assert_eq!(sniff(b"RIFF"), None);
  assert_eq!(sniff(b"RIFFxxxxWEBX"), None);
  assert_eq!(sniff(b"GIF88a...."), None);
  assert_eq!(sniff(&[]), None);
}

#[test]
fn an_extension_is_served_trusted_and_everything_else_refused() {
  let dir = temp_dir("image-extension");
  let cases = [
    ("a.png", ImageMediaType::Png),
    ("a.jpg", ImageMediaType::Jpeg),
    ("a.jpeg", ImageMediaType::Jpeg),
    ("a.webp", ImageMediaType::Webp),
    ("a.gif", ImageMediaType::Gif),
    ("a.PNG", ImageMediaType::Png),
  ];
  for (name, expected) in cases {
    let path = dir.join(name);
    std::fs::write(&path, png(vec![1, 2, 3])).expect("write sample");
    assert_eq!(
      declared_type(&path).expect("a served extension"),
      Some(expected),
      "{name} must declare {expected:?}"
    );
  }

  let other = write_sample(&dir, "a.txt", b"plain text");
  let error = refused(&other);
  assert_eq!(error.code.as_str(), "path_invalid");
  assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
  let data = error.data.expect("structured data");
  assert_eq!(data["detail"], DETAIL_UNSUPPORTED_IMAGE_TYPE);
  assert_eq!(data["extension"], "txt");
  assert_eq!(
    data["supported"],
    json!(["png", "jpg", "jpeg", "webp", "gif"])
  );

  let bare = dir.join("logo");
  std::fs::write(&bare, png(vec![1])).expect("write sample");
  assert_eq!(declared_type(&bare).expect("no extension"), None);
}

#[test]
fn declared_and_content_types_must_agree() {
  let dir = temp_dir("image-agreement");

  // No extension: the magic number decides, and the metadata describes the
  // bytes that were actually streamed.
  let bare = write_sample(&dir, "logo", &png(vec![0; 8]));
  let image = read(&params(&bare), &crate::observe::Watch::default()).expect("a bare png passes");
  assert_eq!(image.media_type, ImageMediaType::Png);
  assert_eq!(image.bytes, 16);
  assert_eq!(chunk_count(image.bytes), 1);
  assert_eq!(image.data.len(), 16);

  // A .png that holds JPEG bytes is a caller mistake, not a guess.
  let lying = write_sample(&dir, "lying.png", &[0xFF, 0xD8, 0xFF, 0x00, 0x00, 0x00]);
  let error = refused(&lying);
  assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
  let data = error.data.expect("structured data");
  assert_eq!(data["detail"], DETAIL_IMAGE_TYPE_MISMATCH);
  assert_eq!(data["declared"], "image/png");
  assert_eq!(data["content"], "image/jpeg");

  // A .png that is not an image at all.
  let text = write_sample(&dir, "text.png", b"hello");
  let error = refused(&text);
  assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
  assert_eq!(
    error.data.expect("structured data")["detail"],
    DETAIL_IMAGE_TYPE_MISMATCH
  );

  // No extension and no recognisable bytes.
  let notes = write_sample(&dir, "notes", b"plain text");
  let error = refused(&notes);
  assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
  assert_eq!(
    error.data.expect("structured data")["detail"],
    DETAIL_NOT_AN_IMAGE
  );

  // A directory is not a file this method serves.
  let directory = dir.to_string_lossy().into_owned();
  let error = refused(&directory);
  assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
  assert_eq!(
    error.data.expect("structured data")["detail"],
    DETAIL_NOT_A_REGULAR_FILE
  );
}

#[test]
fn an_empty_file_is_refused_before_it_is_sniffed() {
  let dir = temp_dir("image-empty");
  let empty = write_sample(&dir, "empty.png", b"");
  let error = refused(&empty);
  assert_eq!(error.code.as_str(), "path_invalid");
  assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
  let data = error.data.expect("structured data");
  assert_eq!(data["detail"], DETAIL_EMPTY);
  assert_eq!(data["bytes"], 0);
}

#[test]
fn an_oversized_file_is_refused_without_reading_it() {
  let dir = temp_dir("image-large");
  let huge = dir.join("huge.png");
  let sparse = std::fs::File::create(&huge).expect("create");
  sparse.set_len(MAX_IMAGE_BYTES + 1).expect("sparse length");
  let error = refused(&huge.to_string_lossy());
  assert_eq!(error.code.as_str(), "path_invalid");
  assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
  let data = error.data.expect("structured data");
  assert_eq!(data["detail"], DETAIL_IMAGE_TOO_LARGE);
  assert_eq!(data["bytes"], MAX_IMAGE_BYTES + 1);
  assert_eq!(data["max_bytes"], MAX_IMAGE_BYTES);
}

#[test]
fn a_file_that_grew_after_the_stat_is_read_only_up_to_the_limit() {
  let dir = temp_dir("image-growth");
  let path = dir.join("grow.png");
  std::fs::write(&path, png(vec![0; 4])).expect("write sample");
  let before = std::fs::metadata(&path).expect("stat");
  // The file outgrows the contract after the observation the read was planned
  // from: the read must stop at the limit instead of following it to EOF.
  let grown = std::fs::OpenOptions::new()
    .write(true)
    .open(&path)
    .expect("open");
  grown.set_len(MAX_IMAGE_BYTES * 3 + 7).expect("grow sparse");
  drop(grown);

  let mut handle = std::fs::File::open(&path).expect("reopen");
  let data = read_capped(&mut handle, before.len()).expect("bounded read");
  assert_eq!(
    data.len() as u64,
    MAX_IMAGE_BYTES + 1,
    "the read stops one byte past the limit"
  );
  assert!(
    data.capacity() as u64 <= MAX_IMAGE_BYTES + 1,
    "capacity {} must stay inside the limit",
    data.capacity()
  );
}

#[test]
fn a_file_that_grew_after_the_stat_is_refused_as_too_large() {
  let dir = temp_dir("image-growth-refused");
  let path = dir.join("grow.png");
  std::fs::write(&path, png(vec![0; 4])).expect("write sample");
  let before = std::fs::metadata(&path).expect("stat");
  let grown = std::fs::OpenOptions::new()
    .write(true)
    .open(&path)
    .expect("open");
  grown.set_len(MAX_IMAGE_BYTES * 2).expect("grow sparse");
  drop(grown);

  let display = path.to_string_lossy().into_owned();
  let error = load(&path, &display, &before).expect_err("over the limit");
  assert_eq!(error.code.as_str(), "path_invalid");
  assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
  let data = error.data.expect("structured data");
  assert_eq!(data["detail"], DETAIL_IMAGE_TOO_LARGE);
  assert_eq!(data["bytes"], MAX_IMAGE_BYTES + 1);
  assert_eq!(data["max_bytes"], MAX_IMAGE_BYTES);
}

#[test]
fn a_file_exactly_at_the_limit_is_served_in_full() {
  let dir = temp_dir("image-at-limit");
  let path = dir.join("limit.png");
  let mut exact = std::fs::File::create(&path).expect("create");
  exact.write_all(&png(Vec::new())).expect("header");
  exact.set_len(MAX_IMAGE_BYTES).expect("sparse to the limit");
  drop(exact);

  let image = read(
    &params(&path.to_string_lossy()),
    &crate::observe::Watch::default(),
  )
  .expect("a file at the limit is served");
  assert_eq!(image.bytes, MAX_IMAGE_BYTES);
  assert_eq!(image.data.len() as u64, MAX_IMAGE_BYTES);
  assert_eq!(image.media_type, ImageMediaType::Png);
}

#[test]
fn bytes_are_sliced_on_the_chunk_boundary_and_counted() {
  let dir = temp_dir("image-chunks");
  let body = vec![0xABu8; (IMAGE_CHUNK_BYTES as usize) * 2 + 1000];
  let path = write_sample(&dir, "big.png", &png(body));
  let image = read(&params(&path), &crate::observe::Watch::default()).expect("reads");
  assert_eq!(image.bytes, image.data.len() as u64);
  assert_eq!(chunk_count(image.bytes), 3);
  let lengths: Vec<usize> = image.slices().map(|slice| slice.len()).collect();
  assert_eq!(
    lengths,
    vec![IMAGE_CHUNK_BYTES as usize, IMAGE_CHUNK_BYTES as usize, 1008],
    "a chunk is exactly IMAGE_CHUNK_BYTES except the last one"
  );
  let joined: Vec<u8> = image
    .slices()
    .flat_map(|slice| slice.iter().copied())
    .collect();
  assert_eq!(joined, image.data, "the chunks reassemble the file");
  assert_eq!(chunk_count(1), 1);
  assert_eq!(chunk_count(0), 0);
  assert_eq!(chunk_count(IMAGE_CHUNK_BYTES + 1), 2);
}

#[test]
fn an_image_read_records_the_version_it_returned() {
  let dir = temp_dir("image-watch");
  let sample = write_sample(&dir, "a.png", &png(vec![0; 4]));
  let watch = crate::observe::Watch::default();
  let image = read(&params(&sample), &watch).expect("read the image");
  let canonical = std::fs::canonicalize(&sample).expect("canonical");
  assert_eq!(
    watch
      .fresh(&canonical)
      .expect("the image read is an observation"),
    image.version
  );
}

#[test]
fn image_paths_follow_the_same_rules_as_the_rest_of_fs() {
  let dir = temp_dir("image-policy");
  write_sample(&dir, "a.png", &png(vec![0; 4]));

  assert_eq!(
    read(&params("relative/a.png"), &crate::observe::Watch::default())
      .expect_err("relative")
      .reason(),
    Some(path::REASON_ILLEGAL_ON_TARGET)
  );
  assert_eq!(
    read(
      &params(&dir.join("absent.png").to_string_lossy()),
      &crate::observe::Watch::default()
    )
    .expect_err("missing")
    .reason(),
    Some(path::REASON_NOT_FOUND)
  );
}

#[test]
fn a_file_that_changed_between_the_two_observations_is_refused() {
  let dir = temp_dir("image-changed");
  let first = write_sample(&dir, "first.png", &png(vec![0; 4]));
  let second = write_sample(&dir, "second.png", &png(vec![0; 8]));
  let before = std::fs::metadata(&first).expect("stat");
  let after = std::fs::metadata(&second).expect("stat");

  let error = verify_unchanged(&first, &before, &after, before.len())
    .expect_err("a replaced file must be refused");
  assert_eq!(error.code.as_str(), "upstream_error");
  assert_eq!(error.reason(), Some(REASON_FILE_CHANGED));
  let data = error.data.expect("structured data");
  assert_ne!(data["before"], data["after"]);

  // A stable observation reports the version of exactly those bytes.
  assert_eq!(
    verify_unchanged(&first, &before, &before, before.len()).expect("stable"),
    path::version(&before)
  );
  // The same observation with a different byte count is a change too.
  assert_eq!(
    verify_unchanged(&first, &before, &before, before.len() + 1)
      .expect_err("a short read is a change")
      .reason(),
    Some(REASON_FILE_CHANGED)
  );
}

// ---- transforms ---------------------------------------------------------
//
// The transform path decodes what it is given, so these fixtures are real
// images rather than the signature-only bytes the raw tests use.

/// An RGBA PNG encoded in memory, with one distinct colour per pixel.
fn encoded_png(width: u32, height: u32) -> Vec<u8> {
  let image = image::RgbaImage::from_fn(width, height, |x, y| {
    image::Rgba([(x as u8) * 40, (y as u8) * 40, 7, 200])
  });
  let mut bytes = Vec::new();
  image::codecs::png::PngEncoder::new(&mut bytes)
    .write_image(
      image.as_raw(),
      width,
      height,
      image::ExtendedColorType::Rgba8,
    )
    .expect("encode PNG fixture");
  bytes
}

/// `data.detail` of a refused image call, when it has one.
fn detail(error: &ProtocolError) -> Option<&str> {
  error
    .data
    .as_ref()
    .and_then(|data| data.get("detail"))
    .and_then(|value| value.as_str())
}

#[test]
fn a_transform_streams_a_png_and_reports_the_bytes_it_sent() {
  let dir = temp_dir("image-transform");
  let source = encoded_png(4, 3);
  let path = write_sample(&dir, "crop.png", &source);
  let image = read(
    &transformed(
      &path,
      FsImageTransform::Rect {
        x: 1,
        y: 1,
        width: 2,
        height: 2,
      },
    ),
    &crate::observe::Watch::default(),
  )
  .expect("transform");

  assert_eq!(image.media_type, ImageMediaType::Png);
  assert_eq!(image.width, Some(2));
  assert_eq!(image.height, Some(2));
  assert_eq!(image.bytes, image.data.len() as u64);
  assert_ne!(image.data, source, "the transform re-encodes");
  assert!(image.data.starts_with(&PNG_SIGNATURE));
  let decoded = image::load_from_memory_with_format(&image.data, image::ImageFormat::Png)
    .expect("transformed bytes are a PNG")
    .to_rgba8();
  assert_eq!(decoded.dimensions(), (2, 2));
}

#[test]
fn a_transform_and_a_raw_read_share_the_source_version() {
  let dir = temp_dir("image-version-shared");
  let source = encoded_png(4, 3);
  let path = write_sample(&dir, "same.png", &source);
  let watch = crate::observe::Watch::default();
  let raw = read(&params(&path), &watch).expect("raw");
  let scaled = read(
    &transformed(&path, FsImageTransform::Scale { scale: 0.5 }),
    &watch,
  )
  .expect("transform");

  // One file, one version: a transform is a view of the source, not a write.
  assert_eq!(scaled.version, raw.version);
  assert_eq!(raw.bytes, source.len() as u64);
  assert_eq!(raw.width, None, "a raw read never decodes the file");
  assert_eq!(raw.height, None);
  assert_eq!(scaled.width, Some(2));
  assert_eq!(scaled.height, Some(2));
}

#[test]
fn a_gif_transform_is_refused_though_the_raw_read_is_served() {
  let dir = temp_dir("image-gif-transform");
  let path = write_sample(&dir, "loop.gif", b"GIF89a animated bytes");
  let raw = read(&params(&path), &crate::observe::Watch::default()).expect("raw gif");
  assert_eq!(raw.media_type, ImageMediaType::Gif);

  let error = read(
    &transformed(&path, FsImageTransform::Scale { scale: 1.0 }),
    &crate::observe::Watch::default(),
  )
  .expect_err("a GIF has no single frame to transform");
  assert_eq!(error.code, ErrorCode::PathInvalid);
  assert_eq!(detail(&error), Some(DETAIL_IMAGE_TRANSFORM_UNSUPPORTED));
}

#[test]
fn an_out_of_bounds_rect_is_refused_with_its_detail() {
  let dir = temp_dir("image-rect-bounds");
  let path = write_sample(&dir, "small.png", &encoded_png(4, 3));
  let error = read(
    &transformed(
      &path,
      FsImageTransform::Rect {
        x: 3,
        y: 0,
        width: 2,
        height: 2,
      },
    ),
    &crate::observe::Watch::default(),
  )
  .expect_err("the rect reaches past the right edge");
  assert_eq!(detail(&error), Some(DETAIL_IMAGE_TRANSFORM_INVALID));
}

#[test]
fn a_declared_type_mismatch_is_refused_before_the_transform_runs() {
  let dir = temp_dir("image-mismatch-transform");
  let mut jpeg = vec![0xFF, 0xD8, 0xFF];
  jpeg.extend_from_slice(b"not actually a JPEG body");
  let path = write_sample(&dir, "photo.png", &jpeg);
  let error = read(
    &transformed(&path, FsImageTransform::Scale { scale: 1.0 }),
    &crate::observe::Watch::default(),
  )
  .expect_err("the name and the content disagree");
  assert_eq!(detail(&error), Some(DETAIL_IMAGE_TYPE_MISMATCH));
}

#[test]
fn a_corrupt_source_is_a_decode_failure() {
  let dir = temp_dir("image-corrupt-transform");
  let path = write_sample(&dir, "broken.png", &png(b"not a chunk stream".to_vec()));
  let error = read(
    &transformed(&path, FsImageTransform::Scale { scale: 1.0 }),
    &crate::observe::Watch::default(),
  )
  .expect_err("the body is not a PNG");
  assert_eq!(detail(&error), Some(DETAIL_IMAGE_DECODE_FAILED));
}

#[test]
fn a_refused_transform_records_no_observation() {
  let dir = temp_dir("image-no-observation");
  let path = write_sample(&dir, "broken.png", &png(b"not a chunk stream".to_vec()));
  let watch = crate::observe::Watch::default();
  read(
    &transformed(&path, FsImageTransform::Scale { scale: 1.0 }),
    &watch,
  )
  .expect_err("the body is not a PNG");
  // A version the caller never received must not authorise a later write.
  let canonical = std::fs::canonicalize(&path).expect("canonical");
  assert!(
    watch.fresh(&canonical).is_err(),
    "a refused transform must not record an observation"
  );
}
