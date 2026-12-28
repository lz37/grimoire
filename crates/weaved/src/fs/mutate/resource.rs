//! New resource files are created relative to a proven directory, not by
//! canonicalizing an absent path and then reopening it by name.

use std::path::Path;

use sigil_protocol::error::ProtocolError;
use sigil_protocol::rpc::fs::{FsWriteParams, FsWriteResult};

use super::Exclusive;
use crate::observe::Watch;

pub(crate) fn create_ordered(
  params: FsWriteParams,
  workspace_root: Option<&Path>,
  agents_root: Option<&Path>,
  watch: &Watch,
  _ordered: &Exclusive,
) -> Result<FsWriteResult, ProtocolError> {
  #[cfg(unix)]
  {
    unix::create(params, workspace_root, agents_root, watch)
  }
  #[cfg(not(unix))]
  {
    let _ = (params, workspace_root, agents_root, watch);
    Err(ProtocolError::upstream(
      "resource_creation_unsupported",
      "creating resource directories safely is not supported on this node",
    ))
  }
}

#[cfg(unix)]
mod unix {
  use std::borrow::Cow;
  use std::ffi::{CStr, CString, OsStr};
  use std::fs::File;
  use std::io::{self, ErrorKind, Write as _};
  use std::os::fd::{AsRawFd, FromRawFd, RawFd};
  use std::os::unix::ffi::OsStrExt;
  use std::path::{Component, Path};

  use serde_json::json;
  use sigil_protocol::error::{ProtocolError, REASON_STALE_VERSION};
  use sigil_protocol::rpc::fs::{FsWriteParams, FsWriteResult, Precondition, WriteOperation};

  use super::super::{TEMP_ATTEMPTS, already_exists, invalid_param, path};
  use crate::observe::Watch;
  use crate::paths::AGENTS_DIR;

  const DIRECTORY: libc::c_int = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW;
  const MAX_RESOURCE_BYTES: usize = 64 * 1024;

  pub(super) fn create(
    params: FsWriteParams,
    workspace_root: Option<&Path>,
    agents_root: Option<&Path>,
    watch: &Watch,
  ) -> Result<FsWriteResult, ProtocolError> {
    let FsWriteParams {
      path: requested,
      content,
      precondition: Some(Precondition::ResourceAbsent { project }),
      format,
      ..
    } = params
    else {
      unreachable!("resource creation needs its own precondition");
    };
    if format == Some(true) {
      return Err(invalid_param(
        "fs.write",
        "format",
        "cannot format a resource create",
      ));
    }
    if content.len() > MAX_RESOURCE_BYTES {
      return Err(invalid_param(
        "fs.write",
        "content",
        "exceeds the 64 KiB resource limit",
      ));
    }
    let raw = requested.as_str();
    let (root, relative) = match (workspace_root, &project) {
      (Some(root), None) => (Cow::Borrowed(root), Some(raw)),
      (None, Some(project)) => {
        let root = path::validate(&project.path)?;
        let relative = below(raw, &root);
        (Cow::Owned(root), relative)
      }
      (None, None) => {
        let root = agents_root
          .and_then(Path::parent)
          .filter(|root| root.is_absolute())
          .ok_or_else(|| outside(raw))?;
        (Cow::Borrowed(root), below(raw, root))
      }
      (Some(_), Some(_)) => {
        return Err(invalid_param(
          "fs.write",
          "precondition",
          "a project proof requires a node target",
        ));
      }
    };
    let relative = relative
      .filter(|name| resource_path(name))
      .ok_or_else(|| outside(raw))?;
    let (parents, name) = relative
      .strip_prefix(".agents/")
      .expect("recognized resource is in .agents")
      .rsplit_once('/')
      .expect("recognized resource has parents");
    let root_dir = open_root(&root, raw)?;
    if let Some(project) = &project
      && directory_version(&root_dir, raw)? != project.version
    {
      return Err(ProtocolError::precondition(
        REASON_STALE_VERSION,
        "resource directory changed",
      ));
    }
    let mut dir = ensure_directory(&root_dir, c".agents", raw)?;
    let project_version = project
      .as_ref()
      .map(|_| directory_version(&root_dir, raw))
      .transpose()?;
    for name in parents.split('/') {
      dir = ensure_directory(&dir, &c_name(OsStr::new(name), raw)?, raw)?;
    }
    let name = c_name(OsStr::new(name), raw)?;
    let target = root.join(relative);
    let display = path::display(&target);
    let version = publish(&dir, &name, content.as_bytes(), &display)?;
    watch.record_program(&target, &version);
    Ok(FsWriteResult {
      path: display,
      operation: WriteOperation::Created,
      version,
      before: None,
      after: content,
      project_version,
      workspace: None,
      lsp: Vec::new(),
      format: None,
    })
  }

  fn directory_version(dir: &File, raw: &str) -> Result<String, ProtocolError> {
    let metadata = dir
      .metadata()
      .map_err(|err| path::from_io(raw, "stat project", &err))?;
    Ok(path::version(&metadata))
  }

  fn below<'a>(raw: &'a str, root: &Path) -> Option<&'a str> {
    raw
      .strip_prefix(root.to_str()?.trim_end_matches('/'))?
      .strip_prefix('/')
  }

  fn resource_path(relative: &str) -> bool {
    let mut parts = relative.split('/');
    if parts.next() != Some(AGENTS_DIR) {
      return false;
    }
    let name = |part: &str| {
      !matches!(part, "" | "." | "..")
        && part
          .bytes()
          .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"._-".contains(&byte))
    };
    match parts.next() {
      Some("commands") => {
        parts
          .next()
          .and_then(|file| file.strip_suffix(".md"))
          .is_some_and(name)
          && parts.next().is_none()
      }
      Some("skills") => {
        if !parts.next().is_some_and(name) {
          return false;
        }
        match parts.next() {
          Some("SKILL.md") => parts.next().is_none(),
          Some(part) => name(part) && parts.all(name),
          None => false,
        }
      }
      _ => false,
    }
  }

  fn outside(raw: &str) -> ProtocolError {
    path::invalid(
      "resource path must stay inside an ordinary .agents directory",
      json!({ "reason": "resource_path_outside_source", "path": raw }),
    )
  }

  fn c_name(name: &OsStr, raw: &str) -> Result<CString, ProtocolError> {
    CString::new(name.as_bytes()).map_err(|_| outside(raw))
  }

  fn open_at(dir: RawFd, name: &CStr, flags: libc::c_int) -> io::Result<File> {
    // SAFETY: the directory fd and C string remain live during the call. Only
    // a successful call produces a fresh fd, which is transferred to File.
    let fd = unsafe {
      libc::openat(
        dir,
        name.as_ptr(),
        flags | libc::O_CLOEXEC,
        0o666 as libc::c_uint,
      )
    };
    if fd < 0 {
      return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
  }

  fn dir_error(raw: &str, error: &io::Error) -> ProtocolError {
    if error.kind() == ErrorKind::NotADirectory || error.raw_os_error() == Some(libc::ELOOP) {
      return outside(raw);
    }
    path::from_io(raw, "open resource directory", error)
  }

  fn open_root(root: &Path, raw: &str) -> Result<File, ProtocolError> {
    let mut parts = root.components();
    if parts.next() != Some(Component::RootDir) {
      return Err(outside(raw));
    }
    let mut dir = open_at(libc::AT_FDCWD, c"/", DIRECTORY).map_err(|err| dir_error(raw, &err))?;
    for part in parts {
      let Component::Normal(part) = part else {
        return Err(outside(raw));
      };
      dir = open_at(dir.as_raw_fd(), &c_name(part, raw)?, DIRECTORY)
        .map_err(|err| dir_error(raw, &err))?;
    }
    Ok(dir)
  }

  fn ensure_directory(parent: &File, name: &CStr, raw: &str) -> Result<File, ProtocolError> {
    let fd = parent.as_raw_fd();
    match open_at(fd, name, DIRECTORY) {
      Ok(dir) => return Ok(dir),
      Err(err) if err.kind() == ErrorKind::NotFound => {}
      Err(err) => return Err(dir_error(raw, &err)),
    }
    // SAFETY: both arguments borrow live objects, and name is one component.
    if unsafe { libc::mkdirat(fd, name.as_ptr(), 0o777) } != 0 {
      let err = io::Error::last_os_error();
      if err.kind() != ErrorKind::AlreadyExists {
        return Err(path::from_io(raw, "create resource directory", &err));
      }
    }
    open_at(fd, name, DIRECTORY).map_err(|err| dir_error(raw, &err))
  }

  struct TempName<'a> {
    dir: &'a File,
    name: CString,
  }

  impl Drop for TempName<'_> {
    fn drop(&mut self) {
      // SAFETY: remove only the temporary name beside the held directory.
      unsafe { libc::unlinkat(self.dir.as_raw_fd(), self.name.as_ptr(), 0) };
    }
  }

  fn publish(dir: &File, name: &CStr, bytes: &[u8], raw: &str) -> Result<String, ProtocolError> {
    let fd = dir.as_raw_fd();
    let exists = || {
      let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
      // SAFETY: the buffer is valid for writes; the metadata itself isn't read.
      let rc = unsafe {
        libc::fstatat(
          fd,
          name.as_ptr(),
          stat.as_mut_ptr(),
          libc::AT_SYMLINK_NOFOLLOW,
        )
      };
      if rc == 0 {
        return Err(already_exists(raw));
      }
      let err = io::Error::last_os_error();
      if err.kind() == ErrorKind::NotFound {
        Ok(())
      } else {
        Err(path::from_io(raw, "stat", &err))
      }
    };
    exists()?;
    for _ in 0..TEMP_ATTEMPTS {
      let temp = CString::new(format!(".weaved-{}.tmp", uuid::Uuid::new_v4().simple()))
        .expect("generated temp name has no NUL");
      let mut file = match open_at(fd, &temp, libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL) {
        Ok(file) => file,
        Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
        Err(err) => return Err(path::from_io(raw, "create temp file", &err)),
      };
      let temp = TempName { dir, name: temp };
      file
        .write_all(bytes)
        .map_err(|err| path::from_io(raw, "write", &err))?;
      file
        .sync_all()
        .map_err(|err| path::from_io(raw, "sync", &err))?;
      let metadata = file
        .metadata()
        .map_err(|err| path::from_io(raw, "stat", &err))?;
      // SAFETY: both names are live single components of the held directory.
      // A link publishes complete bytes but cannot replace any existing entry.
      if unsafe { libc::linkat(fd, temp.name.as_ptr(), fd, name.as_ptr(), 0) } != 0 {
        let err = io::Error::last_os_error();
        return Err(if err.kind() == ErrorKind::AlreadyExists {
          already_exists(raw)
        } else {
          path::from_io(raw, "publish resource", &err)
        });
      }
      return Ok(path::version(&metadata));
    }
    Err(ProtocolError::upstream(
      "temp_unavailable",
      format!("cannot allocate a temp file beside {raw}"),
    ))
  }
}
