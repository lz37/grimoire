use std::path::{Component, Path, Prefix};

use serde_json::json;
use sigil_protocol::error::ProtocolError;

use super::{REASON_ILLEGAL_ON_TARGET, invalid};

pub(super) fn validate_components(raw: &str) -> Result<(), ProtocolError> {
  let reject = |message| {
    Err(invalid(
      message,
      json!({ "reason": REASON_ILLEGAL_ON_TARGET, "path": raw }),
    ))
  };
  // Protect the namespaces even with mixed separators (which the Win32 path
  // layer can rewrite after Rust parses the path).
  if let [a, b, marker, separator, ..] = raw.as_bytes()
    && is_separator(*a)
    && is_separator(*b)
    && is_separator(*separator)
  {
    match *marker {
      b'?' => return reject("the \\\\?\\ long-path prefix is not supported"),
      b'.' => return reject("the \\\\.\\ device namespace is not supported"),
      _ => {}
    }
  }
  for component in Path::new(raw).components() {
    match component {
      Component::Prefix(prefix) => match prefix.kind() {
        Prefix::Disk(_) => {}
        Prefix::UNC(server, share)
          if valid_share_part(server.as_encoded_bytes())
            && valid_share_part(share.as_encoded_bytes()) =>
        {
          let share = share.as_encoded_bytes();
          if share.eq_ignore_ascii_case(b"pipe") || share.eq_ignore_ascii_case(b"mailslot") {
            return reject("a UNC device is not a file share");
          }
        }
        Prefix::UNC(..) => return reject("a UNC path requires a valid server and file share"),
        Prefix::DeviceNS(_) => return reject("the Windows device namespace is not supported"),
        _ => return reject("the Windows long-path prefix is not supported"),
      },
      Component::Normal(part) => {
        let name = part.as_encoded_bytes();
        if !valid_name(name) {
          return reject("invalid Windows path component (including alternate data streams)");
        }
        if dos_device_name(name) {
          return reject("a reserved Windows device name is not a file path");
        }
      }
      _ => {}
    }
  }
  Ok(())
}

fn is_separator(byte: u8) -> bool {
  matches!(byte, b'\\' | b'/')
}

fn valid_name(name: &[u8]) -> bool {
  !name.ends_with(b".")
    && !name.ends_with(b" ")
    && !name
      .iter()
      .any(|&byte| byte < b' ' || matches!(byte, b'<' | b'>' | b':' | b'"' | b'|' | b'?' | b'*'))
}

fn valid_share_part(name: &[u8]) -> bool {
  !name.is_empty() && valid_name(name)
}

fn dos_device_name(name: &[u8]) -> bool {
  let stem = name.split(|&byte| byte == b'.').next().unwrap_or(name);
  let end = stem
    .iter()
    .rposition(|&byte| byte != b' ')
    .map_or(0, |index| index + 1);
  let stem = &stem[..end];
  if [
    b"CON".as_slice(),
    b"PRN",
    b"AUX",
    b"NUL",
    b"CONIN$",
    b"CONOUT$",
  ]
  .iter()
  .any(|device| stem.eq_ignore_ascii_case(device))
  {
    return true;
  }
  let Some((prefix, number)) = stem.split_at_checked(3) else {
    return false;
  };
  (prefix.eq_ignore_ascii_case(b"COM") || prefix.eq_ignore_ascii_case(b"LPT"))
    && matches!(
      number,
      [b'1'..=b'9'] | b"\xc2\xb9" | b"\xc2\xb2" | b"\xc2\xb3"
    )
}

/// Canonical components are compared exactly: an NTFS directory can be case
/// sensitive. Only the normal/verbatim notation of the drive or share differs.
pub(super) fn relative<'a>(path: &'a Path, root: &Path) -> Option<&'a Path> {
  let mut path = path.components();
  let mut root = root.components();
  if let Some(Component::Prefix(root_prefix)) = root.clone().next() {
    root.next();
    let Some(Component::Prefix(path_prefix)) = path.next() else {
      return None;
    };
    match (path_prefix.kind(), root_prefix.kind()) {
      (Prefix::Disk(a) | Prefix::VerbatimDisk(a), Prefix::Disk(b) | Prefix::VerbatimDisk(b))
        if a == b => {}
      (
        Prefix::UNC(a, s) | Prefix::VerbatimUNC(a, s),
        Prefix::UNC(b, t) | Prefix::VerbatimUNC(b, t),
      ) if a
        .as_encoded_bytes()
        .eq_ignore_ascii_case(b.as_encoded_bytes())
        && s
          .as_encoded_bytes()
          .eq_ignore_ascii_case(t.as_encoded_bytes()) =>
      {
        // An ordinary UNC prefix has an implicit root; a verbatim UNC prefix
        // has no RootDir component unless the input spelled out a separator.
        if path.clone().next() == Some(Component::RootDir) {
          path.next();
        }
        if root.clone().next() == Some(Component::RootDir) {
          root.next();
        }
      }
      (a, b) if a == b => {}
      _ => return None,
    }
  }
  root
    .all(|component| path.next() == Some(component))
    .then_some(path.as_path())
}
