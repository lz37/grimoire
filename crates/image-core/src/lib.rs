//! Pure image crop/scale for `fs.image`.
//!
//! This crate is the pixel half of an image read: it takes the bytes a node
//! already read, the media type those bytes were judged to be, and at most one
//! transform, and returns the bytes a caller should receive. It performs no I/O,
//! has no async surface, and never sees a path: the node's file, version,
//! chunking, and cancellation rules stay in `weaved`.
//!
//! Three rules shape it:
//!
//! * **No transform is not a decode.** Without a transform the source bytes and
//!   media type come back untouched — a raw read must not fail because an image
//!   is subtly corrupt, and must not pay a decode/re-encode cycle for bytes it
//!   will stream as they are.
//! * **A transform always answers in PNG.** Crop and scale decode to RGBA8,
//!   apply the transform, and encode PNG; the returned media type is
//!   `image/png` even when the source was JPEG or WebP, because that is what the
//!   returned bytes now are.
//! * **Every bound is checked before it allocates.** Decoder limits come from
//!   [`Limits`] before the first decode, the decoded dimensions and pixel count
//!   are checked again afterwards, and an output that would exceed the pixel or
//!   encoded-byte ceiling fails instead of being produced and then discarded.
//!   Encoded output is counted as it is written, so an incompressible image
//!   cannot allocate its way past the byte ceiling first.
//!
//! Coordinates are pixels of the image **as displayed**: an EXIF orientation is
//! applied before a `rect` is interpreted or a `scale` is measured, so a
//! portrait photo is cropped in the orientation a viewer shows. Animated
//! containers (APNG, animated WebP) and formats whose transform is out of scope
//! (GIF) are refused rather than decoded to their first frame, because a
//! silently chosen frame is a picture the caller did not ask for.

#![forbid(unsafe_code)]

mod error;
mod limits;
mod media;
mod scan;
mod transform;

pub use error::{Error, ErrorKind};
pub use limits::Limits;
pub use media::MediaType;
pub use transform::{Dimensions, Processed, Rect, Scale, Transform, process};
