//! Refusing containers whose first frame is not the whole picture.
//!
//! `image` decodes an APNG or an animated WebP to one frame and says nothing
//! about the rest. That is exactly the silent substitution this surface must not
//! make: a caller who asked to see a file would get a single frame of an
//! animation, with no way to tell. So the container is inspected before decoding
//! and anything animated is refused instead.
//!
//! The inspection is structural and cheap — PNG chunk types up to the first
//! `IDAT`, WebP RIFF chunk types plus the VP8X animation flag — and never
//! validates pixels. An unreadable or truncated container is left to the decoder,
//! which fails with a decode error of its own.

use crate::error::Error;
use crate::media::MediaType;

/// The eight bytes every PNG starts with.
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Refuse a media type or container that cannot be transformed as one still.
pub(crate) fn ensure_static(media_type: MediaType, source: &[u8]) -> Result<(), Error> {
  match media_type {
    MediaType::Gif => Err(Error::unsupported(
      "GIF images are served raw; a crop or scale transform is not supported",
    )),
    MediaType::Png if png_is_animated(source) => Err(Error::unsupported(
      "animated PNG (APNG) cannot be transformed; the whole animation has no single frame",
    )),
    MediaType::Webp if webp_is_animated(source) => Err(Error::unsupported(
      "animated WebP cannot be transformed; the whole animation has no single frame",
    )),
    MediaType::Png | MediaType::Webp | MediaType::Jpeg => Ok(()),
  }
}

/// Whether a PNG carries the `acTL` chunk that turns it into an APNG.
///
/// The chunk is looked for before the image data: `acTL` must precede the first
/// `IDAT` in a valid APNG, and stopping at `IDAT`/`IEND` means the common static
/// case costs a handful of header reads.
fn png_is_animated(source: &[u8]) -> bool {
  if !source.starts_with(&PNG_SIGNATURE) {
    return false;
  }
  let mut offset = PNG_SIGNATURE.len();
  while let Some(header) = read(source, offset, 8) {
    let length = usize::try_from(u32::from_be_bytes([
      header[0], header[1], header[2], header[3],
    ]))
    .unwrap_or(usize::MAX);
    let kind = &header[4..8];
    if kind == b"acTL" {
      return true;
    }
    if kind == b"IDAT" || kind == b"IEND" {
      return false;
    }
    // length + type + data + CRC; any overflow or wrap means the container is
    // not walkable, and the decoder reports that better than this scan could.
    let Some(next) = offset
      .checked_add(12)
      .and_then(|next| next.checked_add(length))
    else {
      return false;
    };
    if next <= offset {
      return false;
    }
    offset = next;
  }
  false
}

/// Whether a WebP container declares an animation.
///
/// An animated WebP has an `ANIM` chunk (global parameters), one `ANMF` per
/// frame, and the animation bit in a `VP8X` header. Any of the three is enough:
/// a file that has one and not the others is malformed, and refusing it is
/// better than decoding whichever frame the decoder happens to pick.
fn webp_is_animated(source: &[u8]) -> bool {
  if source.len() < 12 || &source[..4] != b"RIFF" || &source[8..12] != b"WEBP" {
    return false;
  }
  let mut offset = 12;
  while let Some(header) = read(source, offset, 8) {
    let kind = &header[..4];
    let size = usize::try_from(u32::from_le_bytes([
      header[4], header[5], header[6], header[7],
    ]))
    .unwrap_or(usize::MAX);
    let payload = offset + 8;
    match kind {
      b"ANIM" | b"ANMF" => return true,
      b"VP8X" => {
        // Bit 1 of the first flags byte is the animation flag.
        if let Some(flags) = read(source, payload, 1)
          && flags[0] & 0x02 != 0
        {
          return true;
        }
      }
      _ => {}
    }
    // Chunks are padded to an even length; the pad byte is not part of `size`.
    let Some(next) = payload
      .checked_add(size)
      .and_then(|next| next.checked_add(size & 1))
    else {
      return false;
    };
    if next <= offset {
      return false;
    }
    offset = next;
  }
  false
}

/// `count` bytes at `offset`, or `None` when the container ends first.
fn read(source: &[u8], offset: usize, count: usize) -> Option<&[u8]> {
  let end = offset.checked_add(count)?;
  source.get(offset..end)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn an_ordinary_png_is_static() {
    let mut png = PNG_SIGNATURE.to_vec();
    // IHDR then IDAT; no acTL ahead of the data.
    png.extend_from_slice(&13u32.to_be_bytes());
    png.extend_from_slice(b"IHDR");
    png.extend_from_slice(&[0; 13]);
    png.extend_from_slice(&[0; 4]);
    png.extend_from_slice(&1u32.to_be_bytes());
    png.extend_from_slice(b"IDAT");
    png.push(0);
    png.extend_from_slice(&[0; 4]);
    assert!(!png_is_animated(&png));
    assert!(ensure_static(MediaType::Png, &png).is_ok());
  }

  #[test]
  fn an_apng_is_refused() {
    let mut png = PNG_SIGNATURE.to_vec();
    png.extend_from_slice(&8u32.to_be_bytes());
    png.extend_from_slice(b"acTL");
    png.extend_from_slice(&[0; 8]);
    png.extend_from_slice(&[0; 4]);
    assert!(png_is_animated(&png));
    assert_eq!(
      ensure_static(MediaType::Png, &png)
        .expect_err("must be refused")
        .kind(),
      crate::ErrorKind::Unsupported
    );
  }

  #[test]
  fn a_static_webp_is_static() {
    let mut webp = b"RIFF".to_vec();
    webp.extend_from_slice(&16u32.to_le_bytes());
    webp.extend_from_slice(b"WEBP");
    webp.extend_from_slice(b"VP8X");
    webp.extend_from_slice(&10u32.to_le_bytes());
    // ICC only: no alpha, no animation.
    webp.push(0x20);
    webp.extend_from_slice(&[0; 9]);
    // The RIFF size in the fixture is a lower bound; the walk stops at the end.
    assert!(!webp_is_animated(&webp));
    assert!(ensure_static(MediaType::Webp, &webp).is_ok());
  }

  #[test]
  fn an_animated_webp_is_refused_for_any_of_its_three_markers() {
    let with_chunk = |kind: &[u8; 4]| {
      let mut webp = b"RIFF".to_vec();
      webp.extend_from_slice(&16u32.to_le_bytes());
      webp.extend_from_slice(b"WEBP");
      webp.extend_from_slice(kind);
      webp.extend_from_slice(&2u32.to_le_bytes());
      webp.extend_from_slice(&[0; 2]);
      webp
    };
    assert!(webp_is_animated(&with_chunk(b"ANIM")));
    assert!(webp_is_animated(&with_chunk(b"ANMF")));

    let mut flagged = b"RIFF".to_vec();
    flagged.extend_from_slice(&16u32.to_le_bytes());
    flagged.extend_from_slice(b"WEBP");
    flagged.extend_from_slice(b"VP8X");
    flagged.extend_from_slice(&10u32.to_le_bytes());
    flagged.push(0x02);
    flagged.extend_from_slice(&[0; 9]);
    assert!(webp_is_animated(&flagged));
    assert_eq!(
      ensure_static(MediaType::Webp, &flagged)
        .expect_err("must be refused")
        .kind(),
      crate::ErrorKind::Unsupported
    );
  }

  #[test]
  fn gif_is_refused_before_any_container_walk() {
    assert_eq!(
      ensure_static(MediaType::Gif, b"GIF89a")
        .expect_err("must be refused")
        .kind(),
      crate::ErrorKind::Unsupported
    );
  }

  #[test]
  fn truncated_containers_are_not_rewritten_into_animation() {
    assert!(!png_is_animated(&PNG_SIGNATURE));
    assert!(!webp_is_animated(b"RIFF"));
    assert!(!webp_is_animated(b"RIFF\x10\0\0\0WEBP"));
  }
}
