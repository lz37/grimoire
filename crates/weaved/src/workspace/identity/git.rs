//! Read the workspace's own Git metadata without leaving the workspace root.
//!
//! Unix opens the root once and walks `.git`, pointer targets and `commondir`
//! with `openat(..., O_NOFOLLOW)` directory-relative to that descriptor, so a
//! substituted symlink cannot redirect the read. A `.git` file or `commondir`
//! may only name a directory physically contained inside the workspace root;
//! anything outside is refused and reported as an ambiguous Git observation.

use std::path::{Component, Path, PathBuf};

use super::{GitConfig, MAX_GIT_CONFIG_BYTES, MAX_GIT_POINTER_BYTES};

pub(super) fn read_git_config(root: &Path) -> GitConfig {
  #[cfg(unix)]
  {
    unix::read_git_config(root)
  }
  #[cfg(not(unix))]
  {
    portable::read_git_config(root)
  }
}

fn single_pointer_line(text: &str) -> Option<String> {
  let mut lines = text.lines().filter(|line| !line.trim().is_empty());
  let line = lines.next()?.trim();
  if lines.next().is_some() || line.is_empty() || line.chars().any(char::is_control) {
    return None;
  }
  Some(line.to_string())
}

fn lexical_path(path: &Path) -> Option<PathBuf> {
  let mut normalized = PathBuf::new();
  for component in path.components() {
    match component {
      Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
      Component::RootDir => normalized.push(component.as_os_str()),
      Component::CurDir => {}
      Component::ParentDir => {
        if !normalized.pop() {
          return None;
        }
      }
      Component::Normal(part) => normalized.push(part),
    }
  }
  Some(normalized)
}

fn pointer_candidate(base: &Path, raw: &str) -> Option<PathBuf> {
  let path = Path::new(raw);
  let joined = if path.is_absolute() {
    path.to_path_buf()
  } else {
    base.join(path)
  };
  lexical_path(&joined)
}

#[cfg(unix)]
mod unix {
  use std::ffi::CString;
  use std::fs::File;
  use std::io::Read;
  use std::os::fd::{AsRawFd, FromRawFd};
  use std::os::unix::ffi::OsStrExt;
  use std::path::{Path, PathBuf};

  use super::{
    GitConfig, MAX_GIT_CONFIG_BYTES, MAX_GIT_POINTER_BYTES, lexical_path, pointer_candidate,
    single_pointer_line,
  };
  use crate::fs::path;

  pub(super) fn read_git_config(root: &Path) -> GitConfig {
    let root_fd = match open_root(root) {
      Ok(file) => file,
      Err(_) => return GitConfig::Invalid,
    };
    let dotgit = match open_at(
      &root_fd,
      ".git",
      libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK,
    ) {
      Ok(file) => file,
      Err(error) if path::is_missing(&error) => return GitConfig::Absent,
      Err(_) => return GitConfig::Invalid,
    };
    let metadata = match dotgit.metadata() {
      Ok(metadata) => metadata,
      Err(_) => return GitConfig::Invalid,
    };
    let (git_dir_fd, git_dir_path) = if metadata.is_dir() {
      (dotgit, root.join(".git"))
    } else if metadata.is_file() {
      let mut file = dotgit;
      let Some(bytes) = read_bounded(&mut file, MAX_GIT_POINTER_BYTES) else {
        return GitConfig::Invalid;
      };
      let Ok(text) = std::str::from_utf8(&bytes) else {
        return GitConfig::Invalid;
      };
      let Some(target) = text.strip_prefix("gitdir:").and_then(single_pointer_line) else {
        return GitConfig::Invalid;
      };
      let Some(candidate) = pointer_candidate(root, &target) else {
        return GitConfig::Invalid;
      };
      let Some(resolved) = walk_contained(&root_fd, root, &candidate) else {
        return GitConfig::Invalid;
      };
      resolved
    } else {
      return GitConfig::Invalid;
    };

    let (common_fd, _common_path) = match open_at(
      &git_dir_fd,
      "commondir",
      libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK,
    ) {
      Ok(mut file) => {
        let Some(bytes) = read_bounded(&mut file, MAX_GIT_POINTER_BYTES) else {
          return GitConfig::Invalid;
        };
        let Ok(text) = std::str::from_utf8(&bytes) else {
          return GitConfig::Invalid;
        };
        let Some(target) = single_pointer_line(text) else {
          return GitConfig::Invalid;
        };
        let Some(candidate) = pointer_candidate(&git_dir_path, &target) else {
          return GitConfig::Invalid;
        };
        let Some(resolved) = walk_contained(&root_fd, root, &candidate) else {
          return GitConfig::Invalid;
        };
        resolved
      }
      Err(error) if path::is_missing(&error) => (git_dir_fd, git_dir_path),
      Err(_) => return GitConfig::Invalid,
    };
    let mut config = match open_at(
      &common_fd,
      "config",
      libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK,
    ) {
      Ok(file) => file,
      Err(_) => return GitConfig::Invalid,
    };
    match read_bounded(&mut config, MAX_GIT_CONFIG_BYTES) {
      Some(bytes) => GitConfig::Present(bytes),
      None => GitConfig::Invalid,
    }
  }

  fn open_root(root: &Path) -> std::io::Result<File> {
    let path = CString::new(root.as_os_str().as_bytes())
      .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "NUL"))?;
    let fd = unsafe {
      libc::open(
        path.as_ptr(),
        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
      )
    };
    if fd < 0 {
      return Err(std::io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
  }

  fn open_at(dir: &File, name: &str, flags: libc::c_int) -> std::io::Result<File> {
    let name = CString::new(name)
      .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "NUL"))?;
    let fd = unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), flags | libc::O_CLOEXEC) };
    if fd < 0 {
      return Err(std::io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
  }

  fn walk_contained(root_fd: &File, root: &Path, candidate: &Path) -> Option<(File, PathBuf)> {
    let normalized = lexical_path(candidate)?;
    let relative = normalized.strip_prefix(root).ok()?;
    let mut current = root_fd.try_clone().ok()?;
    let mut walked = false;
    for component in relative.components() {
      let std::path::Component::Normal(part) = component else {
        return None;
      };
      let name = CString::new(part.as_bytes()).ok()?;
      let fd = unsafe {
        libc::openat(
          current.as_raw_fd(),
          name.as_ptr(),
          libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
      };
      if fd < 0 {
        return None;
      }
      current = unsafe { File::from_raw_fd(fd) };
      walked = true;
    }
    walked.then_some((current, normalized))
  }

  fn read_bounded(file: &mut File, limit: usize) -> Option<Vec<u8>> {
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || metadata.len() > limit as u64 {
      return None;
    }
    let mut bytes = Vec::new();
    let mut limited = (&mut *file).take((limit as u64).saturating_add(1));
    limited.read_to_end(&mut bytes).ok()?;
    if bytes.len() > limit {
      return None;
    }
    Some(bytes)
  }
}

#[cfg(not(unix))]
mod portable {
  use std::fs::{self, OpenOptions};
  use std::io::Read;
  use std::path::{Component, Path, PathBuf};

  use super::{
    GitConfig, MAX_GIT_CONFIG_BYTES, MAX_GIT_POINTER_BYTES, pointer_candidate, single_pointer_line,
  };
  use crate::fs::path;

  pub(super) fn read_git_config(root: &Path) -> GitConfig {
    let dotgit = root.join(".git");
    let metadata = match fs::symlink_metadata(&dotgit) {
      Ok(metadata) => metadata,
      Err(error) if path::is_missing(&error) => return GitConfig::Absent,
      Err(_) => return GitConfig::Invalid,
    };
    let (git_dir, git_dir_path) = if metadata.is_dir() {
      (dotgit.clone(), dotgit)
    } else if metadata.is_file() {
      let Some(bytes) = read_bounded_file(&dotgit, MAX_GIT_POINTER_BYTES) else {
        return GitConfig::Invalid;
      };
      let Ok(text) = std::str::from_utf8(&bytes) else {
        return GitConfig::Invalid;
      };
      let Some(target) = text.strip_prefix("gitdir:").and_then(single_pointer_line) else {
        return GitConfig::Invalid;
      };
      let Some(candidate) = pointer_candidate(root, &target) else {
        return GitConfig::Invalid;
      };
      let Some(resolved) = contained_dir(root, &candidate) else {
        return GitConfig::Invalid;
      };
      (resolved.clone(), resolved)
    } else {
      return GitConfig::Invalid;
    };

    let common = match fs::symlink_metadata(git_dir.join("commondir")) {
      Err(error) if path::is_missing(&error) => git_dir,
      Ok(metadata) if metadata.is_file() => {
        let Some(bytes) = read_bounded_file(&git_dir.join("commondir"), MAX_GIT_POINTER_BYTES)
        else {
          return GitConfig::Invalid;
        };
        let Ok(text) = std::str::from_utf8(&bytes) else {
          return GitConfig::Invalid;
        };
        let Some(target) = single_pointer_line(text) else {
          return GitConfig::Invalid;
        };
        let Some(candidate) = pointer_candidate(&git_dir_path, &target) else {
          return GitConfig::Invalid;
        };
        let Some(resolved) = contained_dir(root, &candidate) else {
          return GitConfig::Invalid;
        };
        resolved
      }
      _ => return GitConfig::Invalid,
    };
    match read_bounded_file(&common.join("config"), MAX_GIT_CONFIG_BYTES) {
      Some(bytes) => GitConfig::Present(bytes),
      None => GitConfig::Invalid,
    }
  }

  fn contained_dir(root: &Path, candidate: &Path) -> Option<PathBuf> {
    let normalized = super::lexical_path(candidate)?;
    let relative = normalized.strip_prefix(root).ok()?;
    let mut current = root.to_path_buf();
    let mut walked = false;
    for component in relative.components() {
      let Component::Normal(part) = component else {
        return None;
      };
      current.push(part);
      let metadata = fs::symlink_metadata(&current).ok()?;
      if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return None;
      }
      walked = true;
    }
    walked.then_some(current)
  }

  fn read_bounded_file(path: &Path, limit: usize) -> Option<Vec<u8>> {
    let metadata = fs::symlink_metadata(path).ok()?;
    if !metadata.file_type().is_file() || metadata.len() > limit as u64 {
      return None;
    }
    let mut file = OpenOptions::new().read(true).open(path).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || metadata.len() > limit as u64 {
      return None;
    }
    let mut bytes = Vec::new();
    file
      .take((limit as u64).saturating_add(1))
      .read_to_end(&mut bytes)
      .ok()?;
    if bytes.len() > limit {
      return None;
    }
    Some(bytes)
  }
}
