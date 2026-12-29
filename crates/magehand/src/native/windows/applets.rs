use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;
use std::{env, fs, io};

use sigil_protocol::error::ProtocolError;
use sigil_protocol::rpc::shared::REASON_INVALID_PARAMS;
use tokio::time::{Instant, sleep};
use windows_sys::Win32::Foundation::{
  ERROR_ACCESS_DENIED, ERROR_INVALID_FUNCTION, ERROR_NOT_SUPPORTED, ERROR_SHARING_VIOLATION,
  ERROR_USER_MAPPED_FILE,
};
use windows_sys::Win32::Security::{CONTAINER_INHERIT_ACE, OBJECT_INHERIT_ACE};
use windows_sys::Win32::Storage::FileSystem::CreateDirectoryW;

use super::security::Account;
use super::{BIN_DIR, TEMP_PREFIX, wide};
use crate::route::is_unix_alias;
use crate::{TARGETCALL, TARGETCALL_ALIASES};

const CLEANUP_GRACE: Duration = Duration::from_secs(2);

pub(super) fn filename(name: &str) -> String {
  format!("{name}.exe")
}

pub(super) fn fixed_name(name: &str) -> Option<&'static str> {
  std::iter::once(TARGETCALL)
    .chain(TARGETCALL_ALIASES)
    .find(|fixed| fixed.eq_ignore_ascii_case(name))
}

pub(super) fn names(
  dynamic: Vec<String>,
  daemon_name: &str,
) -> Result<HashMap<String, String>, ProtocolError> {
  let mut aliases = HashMap::with_capacity(dynamic.len() + 3);
  for name in dynamic {
    if fixed_name(&name).is_some() {
      continue;
    }
    if !is_unix_alias(&name) {
      return Err(ProtocolError::upstream(
        REASON_INVALID_PARAMS,
        format!("invalid shell command alias: {name:?}"),
      ));
    }
    // A name not representable as a Windows applet remains callable through
    // targetcall's explicit route. Case collisions cannot select by PATH.
    if name.eq_ignore_ascii_case(daemon_name) || name.len() > 251 || dos_device(&name) {
      continue;
    }
    aliases
      .entry(name.to_ascii_lowercase())
      .and_modify(|prior: &mut String| {
        if *prior != name {
          prior.clear(); // an empty name marks an ambiguous Windows spelling
        }
      })
      .or_insert(name);
  }
  aliases.retain(|_, name| !name.is_empty());
  aliases.extend(
    std::iter::once(TARGETCALL)
      .chain(TARGETCALL_ALIASES)
      .map(|name| (name.to_owned(), name.to_owned())),
  );
  Ok(aliases)
}

fn dos_device(name: &str) -> bool {
  let stem = name.split('.').next().unwrap_or(name);
  ["con", "prn", "aux", "nul"]
    .iter()
    .any(|device| stem.eq_ignore_ascii_case(device))
    || stem.split_at_checked(3).is_some_and(|(prefix, tail)| {
      (prefix.eq_ignore_ascii_case("com") || prefix.eq_ignore_ascii_case("lpt"))
        && matches!(tail.as_bytes(), [b'1'..=b'9'])
    })
}

pub(super) struct Applets(PathBuf);

impl Applets {
  pub(super) fn install<'a>(
    id: &str,
    account: &Account,
    names: impl Iterator<Item = &'a String>,
  ) -> io::Result<Self> {
    let image = env::current_exe()?;
    let root = std::path::absolute(env::temp_dir())?.join(format!("{TEMP_PREFIX}{id}"));
    let root_wide = wide(root.as_os_str());
    account.restricted(CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE, |attrs| {
      // SAFETY: root_wide is NUL-terminated; the descriptor stays live in
      // Account::restricted for this synchronous call.
      if unsafe { CreateDirectoryW(root_wide.as_ptr(), attrs) } == 0 {
        return Err(io::Error::last_os_error());
      }
      Ok(())
    })?;
    let applets = Self(root);
    let bin = applets.bin();
    fs::create_dir(&bin)?;
    let canonical = bin.join(filename(TARGETCALL));
    // Windows can refuse to unlink a mapped executable. Do not hard-link
    // applets to the daemon's image, which stays mapped across shell turns.
    fs::copy(image, &canonical)?;
    for name in names.filter(|&name| name != TARGETCALL) {
      install_alias(&canonical, &bin.join(filename(name)))?;
    }
    Ok(applets)
  }

  pub(super) fn bin(&self) -> PathBuf {
    self.0.join(BIN_DIR)
  }

  pub(super) async fn clean(mut self) {
    let deadline = Instant::now() + CLEANUP_GRACE;
    loop {
      match fs::remove_dir_all(&self.0) {
        Ok(()) => break,
        Err(error) if error.kind() == io::ErrorKind::NotFound => break,
        // A woken applet may still have its executable image mapped while
        // exiting. Only wait for Windows sharing/access errors, not other I/O.
        Err(error)
          if Instant::now() < deadline
            && error.raw_os_error().is_some_and(|code| {
              [
                ERROR_ACCESS_DENIED,
                ERROR_SHARING_VIOLATION,
                ERROR_USER_MAPPED_FILE,
              ]
              .contains(&(code as u32))
            }) =>
        {
          sleep(Duration::from_millis(20)).await;
        }
        Err(error) => {
          eprintln!("targetcall: cannot clean up the shell applets: {error}");
          break;
        }
      }
    }
    self.0.clear();
  }
}

impl Drop for Applets {
  fn drop(&mut self) {
    if !self.0.as_os_str().is_empty() {
      let _ = fs::remove_dir_all(&self.0);
    }
  }
}

fn install_alias(image: &Path, destination: &Path) -> io::Result<()> {
  match fs::hard_link(image, destination) {
    Err(error)
      if error.raw_os_error().is_some_and(|code| {
        matches!(code as u32, ERROR_NOT_SUPPORTED | ERROR_INVALID_FUNCTION)
      }) =>
    {
      fs::copy(image, destination).map(|_| ())
    }
    result => result,
  }
}
