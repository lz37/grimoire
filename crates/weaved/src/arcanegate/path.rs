use std::ffi::{OsStr, OsString};
use std::fs::{self, File, Metadata, OpenOptions, ReadDir};
use std::io::{self, ErrorKind};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::json;
use sigil_protocol::error::{ProtocolError, REASON_STALE_VERSION};
use sigil_protocol::rpc::transfer::{TRANSFER_PATH_BYTES, TransferKind, TransferSkip};

use super::MAX_DEPTH;
use crate::fs::path;
use crate::workspace::Registry;

pub(super) const TEMP_PREFIX: &str = ".grimoire-transfer-";
const MAX_COMPONENT_BYTES: usize = 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(super) struct Identity(u64, u64);

/// Node-local identity and version. No token from the other endpoint can
/// authorize a write here, and directory identity ignores its child count.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Stamp {
  pub identity: Identity,
  pub kind: Option<TransferKind>,
  pub bytes: u64,
  modified: Option<SystemTime>,
  changed: (i64, i64),
}

impl Stamp {
  pub fn version(&self) -> String {
    let changed = self.changed;
    let modified = self
      .modified
      .map_or(i128::MIN, |time| match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_nanos() as i128,
        Err(before_epoch) => -(before_epoch.duration().as_nanos() as i128),
      });
    format!(
      "transfer-v1-{}-{}-{}-{}-{}-{modified}",
      self.identity.0, self.identity.1, self.bytes, changed.0, changed.1
    )
  }

  pub fn of(meta: &Metadata) -> io::Result<Self> {
    #[cfg(unix)]
    let (identity, changed) = {
      use std::os::unix::fs::MetadataExt as _;
      (
        Identity(meta.dev(), meta.ino()),
        (meta.ctime(), meta.ctime_nsec()),
      )
    };
    #[cfg(windows)]
    let (identity, changed) = {
      use std::os::windows::fs::MetadataExt as _;
      let identity = meta
        .volume_serial_number()
        .zip(meta.file_index())
        .map(|(volume, index)| Identity(u64::from(volume), index))
        .ok_or_else(|| io::Error::other("file identity is unavailable"))?;
      (identity, (meta.creation_time() as i64, 0))
    };
    #[cfg(not(any(unix, windows)))]
    return Err(io::Error::new(
      ErrorKind::Unsupported,
      "transfer identity is unavailable",
    ));
    #[cfg(any(unix, windows))]
    Ok(Self {
      identity,
      kind: safe_kind(meta),
      bytes: meta.len(),
      modified: meta.modified().ok(),
      changed,
    })
  }
}

fn safe_kind(meta: &Metadata) -> Option<TransferKind> {
  #[cfg(windows)]
  {
    use std::os::windows::fs::MetadataExt as _;
    if meta.file_attributes() & 0x400 != 0 {
      return None; // FILE_ATTRIBUTE_REPARSE_POINT, including junctions.
    }
  }
  if meta.is_file() {
    Some(TransferKind::File)
  } else if meta.is_dir() {
    Some(TransferKind::Directory)
  } else {
    None
  }
}

fn open_dir(path: &Path) -> io::Result<File> {
  let mut options = OpenOptions::new();
  options.read(true);
  #[cfg(unix)]
  {
    use std::os::unix::fs::OpenOptionsExt as _;
    options.custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY);
  }
  #[cfg(windows)]
  {
    use std::os::windows::fs::OpenOptionsExt as _;
    // Hold each parent without FILE_SHARE_DELETE, and open the entry, not
    // the target of a reparse point. Inspect its attributes after opening.
    options
      .custom_flags(0x0200_0000 | 0x0020_0000)
      .share_mode(0x1 | 0x2);
  }
  options.open(path)
}

fn open_file(path: &Path) -> io::Result<File> {
  let mut options = OpenOptions::new();
  options.read(true);
  #[cfg(unix)]
  {
    use std::os::unix::fs::OpenOptionsExt as _;
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
  }
  #[cfg(windows)]
  {
    use std::os::windows::fs::OpenOptionsExt as _;
    options.custom_flags(0x0020_0000);
  }
  options.open(path)
}

fn stamp(path: &Path) -> io::Result<Stamp> {
  #[cfg(windows)]
  let meta = {
    use std::os::windows::fs::OpenOptionsExt as _;
    OpenOptions::new()
      .access_mode(0)
      .custom_flags(0x0200_0000 | 0x0020_0000)
      .open(path)?
      .metadata()?
  };
  #[cfg(not(windows))]
  let meta = fs::symlink_metadata(path)?;
  Stamp::of(&meta)
}

#[derive(Debug)]
pub(super) struct Directory {
  path: PathBuf,
  identity: Identity,
  #[cfg(target_os = "linux")]
  file: File,
  #[cfg(windows)]
  _file: File,
  #[cfg(windows)]
  _parent: Option<Arc<Self>>,
}

impl Directory {
  pub fn open(path: &Path) -> Result<Arc<Self>, ProtocolError> {
    let mut root = PathBuf::new();
    let mut dir = None;
    for part in path.components() {
      match part {
        Component::Prefix(_) | Component::RootDir => root.push(part.as_os_str()),
        Component::Normal(name) => {
          let current = match dir.take() {
            Some(current) => current,
            None => Self::open_at(root.clone(), &root, None)?,
          };
          dir = Some(current.child(name)?);
        }
        _ => return Err(illegal(path, "invalid transfer directory")),
      }
    }
    match dir {
      Some(dir) => Ok(dir),
      None => Self::open_at(root.clone(), &root, None),
    }
  }

  fn open_at(
    path: PathBuf,
    local: &Path,
    parent: Option<Arc<Self>>,
  ) -> Result<Arc<Self>, ProtocolError> {
    #[cfg(not(windows))]
    let _ = parent;
    let file = open_dir(local)
      .map_err(|e| io_error(&path, "open transfer directory without following links", &e))?;
    let current = file_stamp(&file, &path)?;
    if current.kind != Some(TransferKind::Directory) {
      return Err(illegal(
        &path,
        "transfer directory is not an ordinary directory",
      ));
    }
    Ok(Arc::new(Self {
      path,
      identity: current.identity,
      #[cfg(target_os = "linux")]
      file,
      #[cfg(windows)]
      _file: file,
      #[cfg(windows)]
      _parent: parent,
    }))
  }

  pub fn child(self: &Arc<Self>, name: &OsStr) -> Result<Arc<Self>, ProtocolError> {
    Self::open_at(
      self.path.join(name),
      &self.local().join(name),
      Some(Arc::clone(self)),
    )
  }

  #[cfg(target_os = "linux")]
  fn local(&self) -> PathBuf {
    use std::os::fd::AsRawFd as _;
    // All child operations are anchored to the open directory, not to a path
    // whose already-checked ancestors could now have been replaced by links.
    PathBuf::from(format!("/proc/self/fd/{}", self.file.as_raw_fd()))
  }

  #[cfg(not(target_os = "linux"))]
  fn local(&self) -> PathBuf {
    self.path.clone()
  }

  pub fn path(&self) -> &Path {
    &self.path
  }

  pub fn identity(&self) -> Identity {
    self.identity
  }

  pub fn entries(&self) -> Result<ReadDir, ProtocolError> {
    fs::read_dir(self.local()).map_err(|e| io_error(&self.path, "list transfer directory", &e))
  }

  pub fn assert_current(&self) -> Result<(), ProtocolError> {
    if Self::open(&self.path)?.identity != self.identity {
      return Err(stale(&self.path));
    }
    Ok(())
  }
}

/// A leaf and the ordinary directory through which it may be accessed.
pub(super) struct Place {
  pub dir: Arc<Directory>,
  // A missing leaf denotes a filesystem root, not an absent entry.
  name: Option<OsString>,
}

impl Place {
  pub fn open(path: &Path) -> Result<Self, ProtocolError> {
    if let (Some(name), Some(parent)) = (path.file_name(), path.parent()) {
      return Ok(Self::child(Directory::open(parent)?, name.to_owned()));
    }
    Ok(Self {
      dir: Directory::open(path)?,
      name: None,
    })
  }

  pub fn child(dir: Arc<Directory>, name: OsString) -> Self {
    Self {
      dir,
      name: Some(name),
    }
  }

  pub fn path(&self) -> PathBuf {
    self
      .name
      .as_ref()
      .map_or_else(|| self.dir.path.clone(), |name| self.dir.path.join(name))
  }

  pub fn directory(&self) -> Result<Arc<Directory>, ProtocolError> {
    match &self.name {
      Some(name) => self.dir.child(name),
      None => Ok(Arc::clone(&self.dir)),
    }
  }

  pub fn stat(&self) -> Result<Option<Stamp>, ProtocolError> {
    if self.name.is_none() {
      let path = self.dir.path();
      return stamp(path)
        .map(Some)
        .map_err(|e| io_error(path, "stat transfer root", &e));
    }
    match stamp(&self.local()) {
      Ok(metadata) => Ok(Some(metadata)),
      Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
      Err(e) => Err(io_error(&self.path(), "stat transfer path", &e)),
    }
  }

  pub fn read(&self, expected: &Stamp) -> Result<File, ProtocolError> {
    let file =
      open_file(&self.local()).map_err(|e| io_error(&self.path(), "open transfer file", &e))?;
    if &file_stamp(&file, &self.path())? != expected {
      return Err(stale(&self.path()));
    }
    Ok(file)
  }

  pub fn create_directory(&self) -> Result<(), ProtocolError> {
    fs::create_dir(self.local())
      .map_err(|e| destination_error(&self.path(), "create transfer directory", &e))
  }

  pub fn temp_file(&self, name: &str) -> Result<File, ProtocolError> {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create_new(true);
    #[cfg(unix)]
    {
      use std::os::unix::fs::OpenOptionsExt as _;
      options.mode(0o600);
    }
    #[cfg(windows)]
    {
      use std::os::windows::fs::OpenOptionsExt as _;
      options.share_mode(0x1 | 0x4); // Allow publication/removal but not another writer.
    }
    options
      .open(self.dir.local().join(name))
      .map_err(|e| io_error(&self.path(), "create transfer stage", &e))
  }

  pub fn temp_stamp(&self, name: &str) -> Result<Stamp, ProtocolError> {
    stamp(&self.dir.local().join(name))
      .map_err(|e| io_error(&self.path(), "stat transfer stage", &e))
  }

  pub fn remove_temp(&self, name: &str) {
    let _ = fs::remove_file(self.dir.local().join(name));
  }

  /// Returns whether publishing consumed the temporary name.
  pub fn publish(&self, temp: &str, replace: bool) -> Result<bool, ProtocolError> {
    let local = self.dir.local();
    let temp = local.join(temp);
    let final_path = local.join(self.name.as_ref().expect("a file has a leaf"));
    #[cfg(windows)]
    let result = windows_publish(&temp, &final_path, replace).map(|()| true);
    #[cfg(not(windows))]
    let result = if replace {
      fs::rename(temp, final_path).map(|()| true)
    } else {
      // An absence check followed by rename would overwrite a racing create.
      fs::hard_link(temp, final_path).map(|()| false)
    };
    result.map_err(|e| destination_error(&self.path(), "publish transfer file", &e))
  }

  fn local(&self) -> PathBuf {
    let dir = self.dir.local();
    match &self.name {
      Some(name) => dir.join(name),
      None => dir,
    }
  }
}

#[cfg(windows)]
fn windows_publish(temp: &Path, final_path: &Path, replace: bool) -> io::Result<()> {
  use std::os::windows::ffi::OsStrExt as _;

  #[link(name = "kernel32")]
  unsafe extern "system" {
    #[link_name = "MoveFileExW"]
    fn move_file(existing: *const u16, new_name: *const u16, flags: u32) -> i32;
  }

  let wide = |path: &Path| {
    r"\\?\"
      .encode_utf16()
      .chain(path.as_os_str().encode_wide())
      .chain([0])
      .collect::<Vec<_>>()
  };
  let temp = wide(temp);
  let final_path = wide(final_path);
  // Both strings are validated local drive paths, NUL-terminated and live for
  // the call. Omit COPY_ALLOWED, so a cross-volume fallback cannot publish.
  let flags = if replace { 1 } else { 0 }; // MOVEFILE_REPLACE_EXISTING
  let moved = unsafe { move_file(temp.as_ptr(), final_path.as_ptr(), flags) };
  if moved == 0 {
    Err(io::Error::last_os_error())
  } else {
    Ok(())
  }
}

pub(super) fn file_stamp(file: &File, at: &Path) -> Result<Stamp, ProtocolError> {
  file
    .metadata()
    .and_then(|meta| Stamp::of(&meta))
    .map_err(|e| io_error(at, "inspect opened transfer file", &e))
}

/// Reuse target-native workspace routing, then reject spellings and special
/// entries that a transfer must not interpret (regardless of ordinary fs rules).
pub(super) fn resolve(
  registry: &Registry,
  workspace: Option<&str>,
  raw: &str,
) -> Result<PathBuf, ProtocolError> {
  if raw.len() > TRANSFER_PATH_BYTES {
    return Err(illegal(
      Path::new(""),
      "transfer path exceeds the path limit",
    ));
  }
  let absolute = match workspace {
    Some(workspace) => registry.resolve(workspace, raw)?,
    None => path::validate(raw)?,
  };
  let mut normalized = PathBuf::new();
  let mut depth = 0;
  for part in absolute.components() {
    match part {
      Component::Prefix(prefix) => {
        #[cfg(windows)]
        if !matches!(prefix.kind(), std::path::Prefix::Disk(_)) {
          return Err(illegal(&absolute, "transfer requires a local drive path"));
        }
        normalized.push(prefix.as_os_str());
      }
      Component::RootDir => normalized.push(part.as_os_str()),
      Component::Normal(name) => {
        let name = name
          .to_str()
          .ok_or_else(|| illegal(&absolute, "non-UTF-8 transfer path"))?;
        validate_name(name).map_err(|detail| illegal(&absolute, detail))?;
        normalized.push(name);
        depth += 1;
      }
      _ => {
        return Err(illegal(
          &absolute,
          "transfer path cannot contain parent segments",
        ));
      }
    }
  }
  if depth > MAX_DEPTH || normalized.as_os_str().len() > TRANSFER_PATH_BYTES {
    return Err(illegal(
      Path::new(raw),
      "transfer path exceeds the path limit",
    ));
  }
  Ok(normalized)
}

pub(super) fn reserved(name: &str) -> Option<TransferSkip> {
  if name.eq_ignore_ascii_case(".git") {
    Some(TransferSkip::GitMetadata)
  } else if name
    .get(..TEMP_PREFIX.len())
    .is_some_and(|prefix| prefix.eq_ignore_ascii_case(TEMP_PREFIX))
  {
    Some(TransferSkip::TransferTemporary)
  } else {
    None
  }
}

pub(super) fn validate_relative(parts: &[String]) -> Result<(), ProtocolError> {
  if parts.len() > MAX_DEPTH
    || parts.iter().map(|p| p.len() + 1).sum::<usize>() > TRANSFER_PATH_BYTES
  {
    return Err(illegal(
      Path::new(""),
      "relative transfer path exceeds the path limit",
    ));
  }
  for name in parts {
    validate_name(name).map_err(|detail| illegal(Path::new(name), detail))?;
  }
  Ok(())
}

fn validate_name(name: &str) -> Result<(), &'static str> {
  if name.len() > MAX_COMPONENT_BYTES
    || matches!(name, "" | "." | "..")
    || name.contains(['/', '\0'])
    || reserved(name).is_some()
  {
    return Err("invalid or reserved transfer path component");
  }
  #[cfg(windows)]
  if !windows_name(name) {
    return Err("transfer name is illegal on Windows");
  }
  Ok(())
}

#[cfg(any(windows, test))]
pub(super) fn windows_name(name: &str) -> bool {
  if name.ends_with([' ', '.']) || name.chars().any(|c| c < ' ' || "\\:*?\"<>|".contains(c)) {
    return false;
  }
  let stem = name
    .split('.')
    .next()
    .unwrap_or_default()
    .trim_end_matches(' ')
    .to_ascii_uppercase();
  !matches!(
    stem.as_str(),
    "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
  ) && !stem
    .strip_prefix("COM")
    .or_else(|| stem.strip_prefix("LPT"))
    .is_some_and(|suffix| {
      matches!(
        suffix,
        "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "\u{b9}" | "\u{b2}" | "\u{b3}"
      )
    })
}

pub(super) fn illegal(at: &Path, message: &str) -> ProtocolError {
  path::invalid(
    message,
    json!({ "reason": path::REASON_ILLEGAL_ON_TARGET, "path": path::display(at) }),
  )
}

pub(super) fn stale(at: &Path) -> ProtocolError {
  ProtocolError::precondition(
    REASON_STALE_VERSION,
    format!("transfer path changed: {}", path::display(at)),
  )
}

pub(super) fn io_error(at: &Path, action: &str, error: &io::Error) -> ProtocolError {
  path::from_io(&path::display(at), action, error)
}

fn destination_error(at: &Path, action: &str, error: &io::Error) -> ProtocolError {
  if error.kind() == ErrorKind::AlreadyExists {
    return ProtocolError::precondition(
      sigil_protocol::error::REASON_ALREADY_EXISTS,
      format!("transfer destination already exists: {}", path::display(at)),
    );
  }
  io_error(at, action, error)
}
