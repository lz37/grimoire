//! Target-native path handling: what weaved accepts, how it canonicalizes, and
//! what it refuses before a file is opened.
//!
//! The tail of a path is opaque: nothing here percent-decodes, normalizes
//! Unicode, or rewrites `..`. Validation only rejects strings the target cannot
//! name at all, and `canonicalize` lets the OS resolve the rest (following
//! symlinks), so every operation reports the path it actually touched. There is
//! no read/write policy above this: a valid path is a path the node operates on.

use std::path::{Component, Path, PathBuf};

use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::shared::REASON_IO_ERROR;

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
  // The extended-length prefix bypasses Win32 path validation; it must never
  // reach the filesystem.
  if raw.starts_with(r"\\?\") || raw.starts_with("//?/") {
    return reject("the \\\\?\\ long-path prefix is not supported".to_string());
  }
  let path = PathBuf::from(raw);
  if !path.is_absolute() {
    return reject(format!("not an absolute target path: {raw}"));
  }
  Ok(path)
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
/// Neither side is canonicalized here. Callers pass paths they have already
/// resolved, so the comparison is the target's own: `/work/proj2` is not inside
/// `/work/proj`, and on Windows the comparison folds ASCII case like the
/// filesystem does.
pub(crate) fn contains(root: &Path, path: &Path) -> bool {
  within(path, root)
}

/// Component-wise containment: `canonical` is `root` or lies below it.
fn within(canonical: &Path, root: &Path) -> bool {
  let mut path = canonical.components();
  for root_component in root.components() {
    match path.next() {
      Some(component) if same_component(component, root_component) => {}
      _ => return false,
    }
  }
  true
}

#[cfg(windows)]
fn same_component(left: Component<'_>, right: Component<'_>) -> bool {
  left
    .as_os_str()
    .to_string_lossy()
    .eq_ignore_ascii_case(&right.as_os_str().to_string_lossy())
}

#[cfg(not(windows))]
fn same_component(left: Component<'_>, right: Component<'_>) -> bool {
  left == right
}

/// The target-native spelling of a path for the wire.
///
/// `std::fs::canonicalize` returns a verbatim path on Windows; the model never
/// sent one and cannot use one, so the prefix is removed here.
pub fn display(path: &Path) -> String {
  let text = path.to_string_lossy().into_owned();
  #[cfg(windows)]
  {
    strip_verbatim(&text)
  }
  #[cfg(not(windows))]
  {
    text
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
  let relative = path.strip_prefix(root).ok();
  #[cfg(windows)]
  let relative = relative.or_else(|| relative_across_windows_prefixes(path, root));
  match relative {
    Some(relative) if relative.as_os_str().is_empty() => ".".to_string(),
    Some(relative) => display(relative),
    None => display(path),
  }
}

// A file URI can use an ordinary prefix for the same drive or share that a
// canonical workspace root names with a verbatim prefix. Compare only the
// aliases here; do not re-spell or resolve either path used for I/O.
#[cfg(windows)]
fn relative_across_windows_prefixes<'a>(path: &'a Path, root: &Path) -> Option<&'a Path> {
  use std::path::{Component, Prefix};

  let mut path = path.components();
  let mut root = root.components();
  let (Some(Component::Prefix(path_prefix)), Some(Component::Prefix(root_prefix))) =
    (path.next(), root.next())
  else {
    return None;
  };
  match (path_prefix.kind(), root_prefix.kind()) {
    (Prefix::Disk(a), Prefix::VerbatimDisk(b)) | (Prefix::VerbatimDisk(a), Prefix::Disk(b))
      if a == b =>
    {
      if path.next() != Some(Component::RootDir) || root.next() != Some(Component::RootDir) {
        return None;
      }
    }
    (Prefix::UNC(a, s), Prefix::VerbatimUNC(b, t))
    | (Prefix::VerbatimUNC(a, s), Prefix::UNC(b, t))
      if a == b && s == t =>
    {
      // The share itself also names a root without a trailing separator.
      if path.clone().next() == Some(Component::RootDir) {
        path.next();
      }
      if root.clone().next() == Some(Component::RootDir) {
        root.next();
      }
    }
    _ => return None,
  }
  root
    .all(|component| path.next() == Some(component))
    .then(|| path.as_path())
}

#[cfg(any(windows, test))]
fn strip_verbatim(text: &str) -> String {
  if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
    return format!(r"\\{rest}");
  }
  if let Some(rest) = text.strip_prefix(r"\\?\") {
    return rest.to_string();
  }
  if let Some(rest) = text.strip_prefix("//?/") {
    return rest.to_string();
  }
  text.to_string()
}

/// Opaque observation token for preconditions: size, modification time and
/// (where the platform has one) the file identity. Two different observations
/// must not collide, and the caller never parses it.
pub fn version(metadata: &std::fs::Metadata) -> String {
  let size = metadata.len();
  let mtime = modified_ns(metadata).unwrap_or(0);
  #[cfg(unix)]
  let identity = {
    use std::os::unix::fs::MetadataExt;
    format!("{}-{}", metadata.dev(), metadata.ino())
  };
  #[cfg(not(unix))]
  let identity = String::from("0-0");
  format!("v1-{size}-{mtime}-{identity}")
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
