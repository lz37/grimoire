//! Target-native path handling: what weaved accepts, how it canonicalizes, and
//! what it refuses before a file is opened.
//!
//! Nothing here percent-decodes, normalizes Unicode, or rewrites `..`.
//! Validation rules out non-file namespaces and ambiguous spellings;
//! `canonicalize` lets the OS resolve the rest, including links.

use std::path::{Path, PathBuf};

use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::shared::REASON_IO_ERROR;

#[cfg(windows)]
mod windows;

/// `data.reason` for a path that does not exist on the target.
pub const REASON_NOT_FOUND: &str = "not_found";
/// `data.reason` for a string the target cannot name: empty, relative, NUL, or
/// the Windows extended-length prefix.
pub const REASON_ILLEGAL_ON_TARGET: &str = "illegal_on_target";
/// `data.reason` for a path that exists but is not a directory. Only an
/// operation that needs a directory (a command's working directory) can reach it.
pub const REASON_NOT_A_DIRECTORY: &str = "not_a_directory";

/// A `path_invalid` failure with structured `data`.
pub fn invalid(message: impl Into<String>, data: serde_json::Value) -> ProtocolError {
  ProtocolError::new(ErrorCode::PathInvalid, message).with_data(data)
}

/// `path_invalid` for a missing path, naming every candidate we tried.
pub fn not_found(attempted: &[String]) -> ProtocolError {
  let primary = attempted.first().cloned().unwrap_or_default();
  invalid(
    format!("no such file on this node: {primary}"),
    json!({
        "reason": REASON_NOT_FOUND,
        "path": primary,
        "attempted": attempted,
    }),
  )
}

/// Reject a string the target cannot name, and return it as a path.
///
/// Only syntax is checked here; existence and policy are separate steps so a
/// caller can try a literal path before a selector fallback without opening
/// anything it was not allowed to.
pub fn validate(raw: &str) -> Result<PathBuf, ProtocolError> {
  let reject = |message: String| {
    Err(invalid(
      message,
      json!({ "reason": REASON_ILLEGAL_ON_TARGET, "path": raw }),
    ))
  };
  if raw.is_empty() {
    return reject("path is empty".to_string());
  }
  if raw.contains('\0') {
    return reject("path contains a NUL byte".to_string());
  }
  #[cfg(windows)]
  validate_windows_components(raw)?;
  #[cfg(not(windows))]
  if raw.starts_with(r"\\?\") || raw.starts_with("//?/") {
    return reject("the \\\\?\\ long-path prefix is not supported".to_string());
  }
  let path = Path::new(raw);
  if !path.is_absolute() {
    return reject(format!("not an absolute target path: {raw}"));
  }
  Ok(path.to_path_buf())
}

/// The file namespace and component checks shared by absolute and workspace
/// paths. Apply this to a workspace-relative value before joining components.
#[cfg(windows)]
pub(crate) fn validate_windows_components(raw: &str) -> Result<(), ProtocolError> {
  windows::validate_components(raw)
}

/// True when the failure simply means "nothing at that path".
pub fn is_missing(error: &std::io::Error) -> bool {
  error.kind() == std::io::ErrorKind::NotFound
}

/// Map a filesystem error onto the frozen error table.
///
/// A missing path or a non-directory component is `path_invalid`; anything the
/// caller cannot fix by changing the path (permissions, device errors) is
/// `upstream_error` with the errno kept as structured data.
pub fn from_io(raw: &str, action: &str, error: &std::io::Error) -> ProtocolError {
  let reason = match error.kind() {
    std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory => REASON_NOT_FOUND,
    std::io::ErrorKind::InvalidInput | std::io::ErrorKind::InvalidFilename => {
      REASON_ILLEGAL_ON_TARGET
    }
    _ => {
      return ProtocolError::new(
        ErrorCode::UpstreamError,
        format!("cannot {action} {raw}: {error}"),
      )
      .with_data(json!({
          "reason": REASON_IO_ERROR,
          "path": raw,
          "kind": kind_name(error.kind()),
          "os_error": error.raw_os_error(),
      }));
    }
  };
  invalid(
    format!("cannot {action} {raw}: {error}"),
    json!({ "reason": reason, "path": raw }),
  )
}

fn kind_name(kind: std::io::ErrorKind) -> &'static str {
  match kind {
    std::io::ErrorKind::PermissionDenied => "permission_denied",
    std::io::ErrorKind::IsADirectory => "is_a_directory",
    std::io::ErrorKind::NotADirectory => "not_a_directory",
    std::io::ErrorKind::InvalidData => "invalid_data",
    std::io::ErrorKind::InvalidInput => "invalid_input",
    std::io::ErrorKind::InvalidFilename => "invalid_filename",
    _ => "io_error",
  }
}

/// Component-wise containment: `path` is `root` or lies below it.
///
/// Neither side is canonicalized here. Callers pass already resolved paths to
/// avoid treating a different case-sensitive directory as the same root.
pub(crate) fn contains(root: &Path, path: &Path) -> bool {
  relative(path, root).is_some()
}

#[cfg(windows)]
use windows::relative;

#[cfg(not(windows))]
fn relative<'a>(path: &'a Path, root: &Path) -> Option<&'a Path> {
  path.strip_prefix(root).ok()
}

/// The target-native spelling of a path for the wire.
///
/// `std::fs::canonicalize` returns a verbatim path on Windows; the model never
/// sent one and cannot use one, so the prefix is removed here.
pub fn display(path: &Path) -> String {
  let text = path.to_string_lossy();
  #[cfg(windows)]
  {
    strip_verbatim(text)
  }
  #[cfg(not(windows))]
  {
    text.into_owned()
  }
}

/// The model path of one target path: absolute, or relative to a workspace root.
///
/// A call that named a workspace is answered in workspace-root-relative form,
/// because that is the spelling the same call accepts back: the root itself is
/// `.`, a child is `src/main.ts` (or `src\main.ts` where the target spells it
/// that way), and nothing above the root is reachable. The projection is the
/// target's own component walk — separators, drive prefixes and case stay exactly
/// as the target spells them — so no caller may re-spell a path this side
/// produced. A path beside the root keeps its absolute spelling rather than a
/// fabricated relative one.
pub fn model(path: &Path, root: Option<&Path>) -> String {
  let Some(root) = root else {
    return display(path);
  };
  match relative(path, root) {
    Some(relative) if relative.as_os_str().is_empty() => ".".to_string(),
    Some(relative) => display(relative),
    None => display(path),
  }
}

#[cfg(any(windows, test))]
fn strip_verbatim(text: std::borrow::Cow<'_, str>) -> String {
  if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
    return format!(r"\\{rest}");
  }
  if let Some(rest) = text.strip_prefix(r"\\?\")
    && matches!(
      rest.as_bytes(),
      [b'a'..=b'z' | b'A'..=b'Z', b':', b'\\', ..]
    )
  {
    return rest.to_string();
  }
  text.into_owned()
}

/// Opaque observation token for preconditions: size, modification time and
/// the file identity when the platform's metadata provides it.
pub fn version(metadata: &std::fs::Metadata) -> String {
  let size = metadata.len();
  let mtime = modified_ns(metadata).unwrap_or(0);
  #[cfg(unix)]
  {
    use std::os::unix::fs::MetadataExt;
    format!("v1-{size}-{mtime}-{}-{}", metadata.dev(), metadata.ino())
  }
  #[cfg(windows)]
  {
    use std::os::windows::fs::MetadataExt;
    match (metadata.volume_serial_number(), metadata.file_index()) {
      (Some(volume), Some(index)) => format!("v1-{size}-{mtime}-{volume}-{index}"),
      _ => format!("v1-{size}-{mtime}-unidentified"),
    }
  }
  #[cfg(not(any(unix, windows)))]
  format!("v1-{size}-{mtime}-0-0")
}

/// Modification time in milliseconds since the Unix epoch.
pub fn mtime_ms(metadata: &std::fs::Metadata) -> Option<i64> {
  let nanos = modified_ns(metadata)?;
  i64::try_from(nanos / 1_000_000).ok()
}

fn modified_ns(metadata: &std::fs::Metadata) -> Option<u128> {
  metadata
    .modified()
    .ok()?
    .duration_since(std::time::UNIX_EPOCH)
    .ok()
    .map(|elapsed| elapsed.as_nanos())
}

#[cfg(test)]
mod tests;
