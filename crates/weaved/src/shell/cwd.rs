//! Node-scoped default working directory, resolved once per executing node.
//!
//! An omitted `workdir`/`path` is never an empty-string sentinel and is never
//! resolved on the caller. The executing node checks, in order: its explicit
//! `shells.default_workdir`, the execution user's valid HOME (then the system
//! user directory), and its trusted non-root startup directory. An explicit
//! configuration that is unusable is an error, not a reason to fall back. A
//! filesystem root is accepted only when configured explicitly, not through a
//! link or another path that canonicalizes to the root.

use std::path::{Path, PathBuf};

use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::shared::REASON_INVALID_PARAMS;

use crate::config::ShellConfig;
use crate::fs;

/// The node's default-directory policy, captured when the node resolves its
/// shell settings.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NodeCwd {
  configured: Option<String>,
  home: Option<PathBuf>,
  startup: Option<PathBuf>,
}

impl NodeCwd {
  /// Capture the configured default and the platform facts a node may use.
  pub fn detect(config: &ShellConfig) -> Self {
    Self {
      configured: config.default_workdir.clone(),
      home: execution_home(),
      startup: std::env::current_dir().ok(),
    }
  }

  /// A node default for an omitted `workdir`.
  pub fn resolve_omitted(&self) -> Result<PathBuf, ProtocolError> {
    self.resolve_omitted_field("workdir")
  }

  /// Resolve an omitted path for `field` (shell uses `workdir`, search `path`).
  pub fn resolve_omitted_field(&self, field: &str) -> Result<PathBuf, ProtocolError> {
    if let Some(raw) = &self.configured {
      // An explicitly configured default is strict: an invalid value never
      // falls back to the home or startup directory, and only the literal root
      // spelling may resolve to `/`.
      return configured_directory(raw);
    }
    if let Some(home) = &self.home
      && let Some(directory) = usable_directory(home, false)
    {
      return Ok(directory);
    }
    if let Some(startup) = &self.startup
      && let Some(directory) = usable_directory(startup, false)
    {
      return Ok(directory);
    }
    Err(workdir_required(field))
  }

  /// Build an exact policy for tests without reading the process environment.
  #[cfg(test)]
  pub(crate) fn for_test(
    configured: Option<&str>,
    home: Option<&Path>,
    startup: Option<&Path>,
  ) -> Self {
    Self {
      configured: configured.map(str::to_owned),
      home: home.map(Path::to_path_buf),
      startup: startup.map(Path::to_path_buf),
    }
  }
}

/// Resolve a shell/request workdir: a named workspace makes `raw` relative to
/// its root, and an omitted value uses `.` in a workspace or the node default
/// outside one. Explicit empty values are still refused.
pub(crate) fn resolve_workdir(
  requested: Option<&str>,
  workspace: Option<&str>,
  workspaces: &crate::workspace::Registry,
  node_cwd: &NodeCwd,
) -> Result<PathBuf, ProtocolError> {
  match workspace {
    Some(name) => {
      let raw = requested.unwrap_or(".");
      let joined = workspaces.resolve(name, raw)?;
      directory(&fs::path::display(&joined))
    }
    None => match requested {
      Some(raw) => directory(raw),
      None => node_cwd.resolve_omitted(),
    },
  }
}

/// Canonical absolute working directory.
pub(crate) fn directory(raw: &str) -> Result<PathBuf, ProtocolError> {
  let path = fs::path::validate(raw)?;
  let canonical =
    std::fs::canonicalize(path).map_err(|error| fs::path::from_io(raw, "resolve", &error))?;
  if !canonical.is_dir() {
    return Err(fs::path::invalid(
      format!("not a directory on this node: {raw}"),
      json!({ "reason": fs::path::REASON_NOT_A_DIRECTORY, "path": raw }),
    ));
  }
  Ok(canonical)
}

/// Canonical configured default, refusing a path that only reaches the root
/// through a link or another non-root spelling.
fn configured_directory(raw: &str) -> Result<PathBuf, ProtocolError> {
  let canonical = directory(raw)?;
  if is_root(&canonical) && !explicitly_requests_root(raw) {
    return Err(fs::path::invalid(
      format!("configured default working directory resolves to the filesystem root: {raw}"),
      json!({ "reason": fs::path::REASON_ILLEGAL_ON_TARGET, "path": raw }),
    ));
  }
  Ok(canonical)
}

fn explicitly_requests_root(raw: &str) -> bool {
  let path = Path::new(raw);
  path.is_absolute() && is_root(path)
}

fn usable_directory(candidate: &Path, allow_root: bool) -> Option<PathBuf> {
  if candidate.as_os_str().is_empty() || !candidate.is_absolute() {
    return None;
  }
  let text = candidate.to_string_lossy();
  if text.contains('\0') {
    return None;
  }
  let canonical = std::fs::canonicalize(candidate).ok()?;
  if !canonical.is_dir() {
    return None;
  }
  if !allow_root && is_root(&canonical) {
    return None;
  }
  Some(canonical)
}

fn is_root(path: &Path) -> bool {
  #[cfg(windows)]
  {
    // A verbatim UNC share may have a synthetic prefix but no separator.
    path.components().all(|component| {
      matches!(
        component,
        std::path::Component::Prefix(_) | std::path::Component::RootDir
      )
    })
  }
  #[cfg(not(windows))]
  {
    path.parent().is_none()
  }
}

fn workdir_required(field: &str) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::BadFrame,
    "workdir is required: this node has no usable default working directory",
  )
  .with_data(json!({
      "reason": REASON_INVALID_PARAMS,
      "field": field,
  }))
}

/// The execution user's home when it really belongs to that user, otherwise
/// the system user directory. A host-supplied HOME for another user is never
/// trusted as the node default.
#[cfg(unix)]
fn execution_home() -> Option<PathBuf> {
  let uid = unsafe { libc::geteuid() };
  if let Some(home) = std::env::var_os("HOME")
    && !home.is_empty()
  {
    let candidate = PathBuf::from(home);
    if home_matches_user(&candidate, uid)
      && let Some(directory) = usable_directory(&candidate, false)
    {
      return Some(directory);
    }
  }
  system_home(uid).and_then(|home| usable_directory(&home, false))
}

#[cfg(unix)]
fn home_matches_user(home: &Path, uid: u32) -> bool {
  use std::os::unix::fs::MetadataExt;
  std::fs::metadata(home)
    .map(|metadata| metadata.is_dir() && metadata.uid() == uid)
    .unwrap_or(false)
}

#[cfg(unix)]
fn system_home(uid: u32) -> Option<PathBuf> {
  let mut buffer_len = unsafe { libc::sysconf(libc::_SC_GETPW_R_SIZE_MAX) };
  if buffer_len <= 0 {
    buffer_len = 16 * 1024;
  }
  let mut buffer = vec![0u8; buffer_len as usize];
  let mut entry: libc::passwd = unsafe { std::mem::zeroed() };
  let mut result: *mut libc::passwd = std::ptr::null_mut();
  let status = unsafe {
    libc::getpwuid_r(
      uid,
      &mut entry,
      buffer.as_mut_ptr().cast(),
      buffer.len(),
      &mut result,
    )
  };
  if status != 0 || result.is_null() || entry.pw_dir.is_null() {
    return None;
  }
  let home = unsafe { std::ffi::CStr::from_ptr(entry.pw_dir) }
    .to_str()
    .ok()?
    .to_string();
  if home.is_empty() {
    return None;
  }
  Some(PathBuf::from(home))
}

#[cfg(windows)]
fn execution_home() -> Option<PathBuf> {
  for key in ["USERPROFILE", "HOME"] {
    if let Some(home) = std::env::var_os(key)
      && !home.is_empty()
      && let Some(directory) = usable_directory(&PathBuf::from(home), false)
    {
      return Some(directory);
    }
  }
  None
}

#[cfg(not(any(unix, windows)))]
fn execution_home() -> Option<PathBuf> {
  None
}

#[cfg(test)]
mod tests;
