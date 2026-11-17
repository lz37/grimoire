//! Why a transform did not produce an image, as the categories a caller acts on.
//!
//! The variant is the decision the node reports; the message is for a human and
//! may change. Nothing here inspects the source file or the filesystem, so the
//! same error means the same thing for bytes that arrived over a link and bytes
//! that were read from disk.

use std::fmt;

/// The category of a refused transform.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
  /// The media type or its container cannot be transformed as one still image:
  /// GIF, APNG, animated WebP, or a format this crate does not decode.
  Unsupported,
  /// The requested rect or scale cannot be satisfied by this image: a rect
  /// outside it, a zero dimension, or a scale that is not a finite positive
  /// number.
  InvalidTransform,
  /// Decoding the source would exceed a decode limit (dimensions, pixel count,
  /// or decoder allocation).
  InputTooLarge,
  /// The transformed image would exceed an output limit (pixel count or encoded
  /// bytes).
  OutputTooLarge,
  /// The source bytes are not the image their media type claims, or are corrupt.
  Decode,
  /// The transformed image could not be encoded as PNG.
  Encode,
}

impl ErrorKind {
  /// Every category, in the order callers should read them.
  pub const ALL: [Self; 6] = [
    Self::Unsupported,
    Self::InvalidTransform,
    Self::InputTooLarge,
    Self::OutputTooLarge,
    Self::Decode,
    Self::Encode,
  ];

  /// The wire spelling a caller may key on, when one is needed.
  #[must_use]
  pub fn as_str(self) -> &'static str {
    match self {
      Self::Unsupported => "unsupported",
      Self::InvalidTransform => "invalid_transform",
      Self::InputTooLarge => "input_too_large",
      Self::OutputTooLarge => "output_too_large",
      Self::Decode => "decode",
      Self::Encode => "encode",
    }
  }
}

/// A refused transform: its category and a human-readable message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Error {
  kind: ErrorKind,
  message: String,
}

impl Error {
  /// A new error of `kind` with a free-form message.
  #[must_use]
  pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
    Self {
      kind,
      message: message.into(),
    }
  }

  /// The category of this error.
  #[must_use]
  pub fn kind(&self) -> ErrorKind {
    self.kind
  }

  /// The message, for a caller that forwards it verbatim.
  #[must_use]
  pub fn message(&self) -> &str {
    &self.message
  }

  pub(crate) fn unsupported(message: impl Into<String>) -> Self {
    Self::new(ErrorKind::Unsupported, message)
  }

  pub(crate) fn invalid_transform(message: impl Into<String>) -> Self {
    Self::new(ErrorKind::InvalidTransform, message)
  }

  pub(crate) fn input_too_large(message: impl Into<String>) -> Self {
    Self::new(ErrorKind::InputTooLarge, message)
  }

  pub(crate) fn output_too_large(message: impl Into<String>) -> Self {
    Self::new(ErrorKind::OutputTooLarge, message)
  }

  pub(crate) fn decode(message: impl Into<String>) -> Self {
    Self::new(ErrorKind::Decode, message)
  }

  pub(crate) fn encode(message: impl Into<String>) -> Self {
    Self::new(ErrorKind::Encode, message)
  }
}

impl fmt::Display for Error {
  fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
    write!(f, "{}: {}", self.kind.as_str(), self.message)
  }
}

impl std::error::Error for Error {}
