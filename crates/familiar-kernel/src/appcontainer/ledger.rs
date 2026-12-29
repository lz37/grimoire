use std::fs::{self, File, OpenOptions, TryLockError};
use std::io;
use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};
use std::os::windows::io::AsRawHandle as _;
use std::path::{Path, PathBuf};
use std::ptr::{from_mut, from_ref};
use std::time::{Duration, Instant};

use uuid::Uuid;
use windows_sys::Win32::Foundation::{
  ERROR_ACCESS_DENIED, ERROR_DELETE_PENDING, ERROR_DIR_NOT_EMPTY, ERROR_LOCK_VIOLATION,
  ERROR_SHARING_VIOLATION, GENERIC_READ, GENERIC_WRITE,
};
use windows_sys::Win32::Storage::FileSystem::{
  DELETE, FILE_ATTRIBUTE_REPARSE_POINT, FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS,
  FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
  FILE_SHARE_WRITE, FILE_STANDARD_INFO, FileDispositionInfo, FileStandardInfo,
  GetFileInformationByHandleEx, SetFileInformationByHandle,
};

use super::staging::{self, IMAGE};

const PREFIX: &str = "grimoire-familiar-";
const DIRECTORY: &str = "Grimoire.Familiar.AppContainers.v1";
// Image disposition can remain pending after the process handle is signalled.
// Leave time for the host's startup deadline even when a handle stays busy.
const CLEANUP_GRACE: Duration = Duration::from_secs(2);

pub(super) struct Ledger {
  root: PathBuf,
  directory: PathBuf,
  _directory_handle: File,
}

impl Ledger {
  pub(super) fn open(user: &str) -> io::Result<Self> {
    let root = staging::local_app_data()?;
    staging::require_acls(&root)?;
    let directory = root.join(DIRECTORY);
    staging::create_ledger_directory(&directory, user)?;
    // Pin the ordinary directory while operating on its children. A junction
    // must never turn an enumeration of owned records into an unrelated sweep.
    let handle = no_follow(FILE_READ_ATTRIBUTES, FILE_SHARE_READ).open(&directory)?;
    require_plain(&handle, true)?;
    Ok(Self {
      root,
      directory,
      _directory_handle: handle,
    })
  }

  pub(super) fn reserve(&self) -> io::Result<Pending<'_>> {
    for _ in 0..4 {
      let name = format!("{PREFIX}{}", Uuid::new_v4().simple());
      let file = match marker_options()
        .write(true)
        .create_new(true)
        .open(self.directory.join(&name))
      {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
        Err(error) => return Err(error),
      };
      // A competing sweep may claim the fresh, still-empty reservation. No
      // resources may be created unless we hold its lock and it is still linked.
      if lock_marker(&file)? {
        file.sync_all()?;
        return Ok(Pending {
          ledger: self,
          name,
          file,
        });
      }
    }
    Err(io::Error::other(
      "could not reserve an AppContainer cleanup marker",
    ))
  }

  pub(super) fn reap(&self) -> io::Result<()> {
    let mut result = Ok(());
    for entry in fs::read_dir(&self.directory)? {
      let cleaned = entry.and_then(|entry| self.reap_entry(&entry));
      result = result.and(cleaned);
    }
    result
  }

  fn reap_entry(&self, entry: &fs::DirEntry) -> io::Result<()> {
    let Ok(name) = entry.file_name().into_string() else {
      return Ok(());
    };
    if !name.strip_prefix(PREFIX).is_some_and(|id| {
      id.len() == 32
        && id
          .bytes()
          .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    }) {
      return Ok(());
    }
    let path = entry.path();
    let file = match retry_cleanup(Instant::now() + CLEANUP_GRACE, || {
      marker_options().open(&path)
    }) {
      Ok(file) => file,
      Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
      Err(error) => return Err(error),
    };
    if lock_marker(&file)? {
      Pending {
        ledger: self,
        name,
        file,
      }
      .cleanup()?;
    }
    Ok(())
  }
}

pub(super) struct Pending<'a> {
  ledger: &'a Ledger,
  pub(super) name: String,
  file: File,
}

impl Pending<'_> {
  pub(super) fn runtime_path(&self) -> PathBuf {
    self.ledger.root.join(&self.name)
  }

  pub(super) fn cleanup(self) -> io::Result<()> {
    let path = self.runtime_path();
    // The ordinary image disposition cannot succeed while a killed guest's
    // executable is still mapped. Keep the profile until the image is gone.
    let deadline = Instant::now() + CLEANUP_GRACE;
    retry_cleanup(deadline, || remove_runtime(&path)).map_err(|error| {
      io::Error::other(format!(
        "removing AppContainer runtime {}: {error}",
        self.name
      ))
    })?;
    let name = super::wide(&self.name);
    retry_cleanup(deadline, || staging::delete_profile(&name)).map_err(|error| {
      io::Error::other(format!(
        "deleting AppContainer profile {}: {error}",
        self.name
      ))
    })?;
    // Remove the exact record while holding its lock, never after unlocking.
    retry_cleanup(deadline, || dispose(&self.file))
  }
}

fn marker_options() -> OpenOptions {
  no_follow(
    GENERIC_READ | GENERIC_WRITE | DELETE,
    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
  )
}

fn no_follow(access: u32, sharing: u32) -> OpenOptions {
  let mut options = File::options();
  options
    .access_mode(access)
    .share_mode(sharing)
    .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
  options
}

fn lock_marker(file: &File) -> io::Result<bool> {
  match file.try_lock() {
    Ok(()) => {}
    Err(TryLockError::WouldBlock) => return Ok(false),
    Err(TryLockError::Error(error)) => return Err(error),
  }
  let mut info = FILE_STANDARD_INFO::default();
  if unsafe {
    GetFileInformationByHandleEx(
      file.as_raw_handle(),
      FileStandardInfo,
      from_mut(&mut info).cast(),
      size_of::<FILE_STANDARD_INFO>() as u32,
    )
  } == 0
  {
    return Err(io::Error::last_os_error());
  }
  if info.DeletePending {
    return Ok(false);
  }
  require_plain(file, false)?;
  if info.EndOfFile != 0 || info.NumberOfLinks != 1 {
    return Err(io::Error::other("invalid AppContainer cleanup marker"));
  }
  Ok(true)
}

fn require_plain(file: &File, directory: bool) -> io::Result<()> {
  let metadata = file.metadata()?;
  let expected = if directory {
    metadata.is_dir()
  } else {
    metadata.is_file()
  };
  if !expected || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
    return Err(io::Error::other(
      "unexpected AppContainer cleanup entry type",
    ));
  }
  Ok(())
}

fn remove_runtime(path: &Path) -> io::Result<()> {
  let directory = match no_follow(DELETE | FILE_READ_ATTRIBUTES, FILE_SHARE_READ).open(path) {
    Ok(file) => file,
    Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
    Err(error) => return Err(error),
  };
  require_plain(&directory, true)?;
  match no_follow(DELETE | FILE_READ_ATTRIBUTES, 0).open(path.join(IMAGE)) {
    Ok(image) => {
      require_plain(&image, false)?;
      dispose(&image)?;
    }
    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
    Err(error) => return Err(error),
  }
  // Nonrecursive: an unexpected entry is not ours and is never removed.
  dispose(&directory)
}

fn dispose(file: &File) -> io::Result<()> {
  let info = FILE_DISPOSITION_INFO { DeleteFile: true };
  if unsafe {
    SetFileInformationByHandle(
      file.as_raw_handle(),
      FileDispositionInfo,
      from_ref(&info).cast(),
      size_of::<FILE_DISPOSITION_INFO>() as u32,
    )
  } == 0
  {
    return Err(io::Error::last_os_error());
  }
  Ok(())
}

fn retry_cleanup<T>(
  deadline: Instant,
  mut operation: impl FnMut() -> io::Result<T>,
) -> io::Result<T> {
  loop {
    match operation() {
      // A mapped image can refuse disposition or still occupy its directory
      // while deletion completes. Never recurse into unexpected contents.
      Err(error)
        if matches!(
          error.raw_os_error().map(|code| code as u32),
          Some(
            ERROR_SHARING_VIOLATION
              | ERROR_LOCK_VIOLATION
              | ERROR_DELETE_PENDING
              | ERROR_DIR_NOT_EMPTY
              | ERROR_ACCESS_DENIED
          )
        ) =>
      {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
          return Err(error);
        }
        std::thread::sleep(remaining.min(Duration::from_millis(40)))
      }
      result => return result,
    }
  }
}
