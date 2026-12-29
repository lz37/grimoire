use std::fs::{File, OpenOptions};
use std::io;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsHandle, AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use process_wrap::tokio::JobObjectHandle;
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use windows_sys::Win32::Foundation::{ERROR_PIPE_BUSY, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows_sys::Win32::Storage::FileSystem::{
  FILE_APPEND_DATA, FILE_GENERIC_READ, FILE_GENERIC_WRITE, SECURITY_IDENTIFICATION,
};
use windows_sys::Win32::System::JobObjects::IsProcessInJob;
use windows_sys::Win32::System::Pipes::{
  GetNamedPipeClientProcessId, GetNamedPipeServerProcessId, WaitNamedPipeW,
};
use windows_sys::Win32::System::Threading::{
  OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, WaitForSingleObject,
};

use super::security::Account;
use super::{MAX_SHELL_CLIENTS, TEMP_PREFIX, wide};

const PREFIX: &str = r"\\.\pipe\targetcall-";
const CONNECT_WAIT: Duration = Duration::from_secs(1);

pub(super) fn address(id: &str) -> PathBuf {
  PathBuf::from(format!("{PREFIX}{id}"))
}

pub(super) fn id(path: &Path) -> Option<&str> {
  path.to_str()?.strip_prefix(PREFIX)
}

pub(super) fn applet_id(dir: &str) -> Option<&str> {
  let id = dir.strip_prefix(TEMP_PREFIX)?;
  daemon_pid(id)?;
  Some(id)
}

fn daemon_pid(id: &str) -> Option<u32> {
  let (pid, nonce) = id.split_once('-')?;
  if nonce.len() != 32 || !nonce.bytes().all(|byte| byte.is_ascii_hexdigit()) {
    return None;
  }
  pid.parse().ok().filter(|pid| *pid != 0)
}

pub(super) fn server(
  account: &Account,
  address: &Path,
  first: bool,
) -> io::Result<NamedPipeServer> {
  account.restricted(0, |attrs| {
    // SAFETY: restricted() keeps the initialized descriptor and attributes
    // alive until CreateNamedPipeW returns, and sets bInheritHandle to false.
    unsafe {
      ServerOptions::new()
        .reject_remote_clients(true)
        .first_pipe_instance(first)
        .max_instances(MAX_SHELL_CLIENTS + 1)
        .create_with_security_attributes_raw(address, std::ptr::from_mut(attrs).cast())
    }
  })
}

pub(super) fn client(address: &Path) -> io::Result<File> {
  let expected = id(address)
    .and_then(daemon_pid)
    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid local command pipe"))?;
  let mut options = OpenOptions::new();
  options
    // FILE_APPEND_DATA is also FILE_CREATE_PIPE_INSTANCE. The applet needs
    // ordinary read/write access, not the right to create a server instance.
    .access_mode(FILE_GENERIC_READ | (FILE_GENERIC_WRITE & !FILE_APPEND_DATA))
    .share_mode(0)
    .security_qos_flags(SECURITY_IDENTIFICATION);
  let mut opened = options.open(address);
  if busy(&opened) {
    let address_wide = wide(address.as_os_str());
    let deadline = Instant::now() + CONNECT_WAIT;
    while busy(&opened) {
      let remaining = deadline.saturating_duration_since(Instant::now());
      if remaining.is_zero() {
        break;
      }
      // SAFETY: the path is a validated, NUL-terminated local pipe name;
      // waiting is bounded and takes place before any request is written.
      if unsafe { WaitNamedPipeW(address_wide.as_ptr(), remaining.as_millis() as u32 + 1) } == 0 {
        return Err(io::Error::last_os_error());
      }
      opened = options.open(address);
    }
  }
  let file = opened?;
  let mut pid = 0;
  // SAFETY: the owned pipe handle and output slot are live for this call.
  if unsafe { GetNamedPipeServerProcessId(file.as_raw_handle(), &mut pid) } == 0 {
    return Err(io::Error::last_os_error());
  }
  if pid != expected {
    return Err(io::Error::new(
      io::ErrorKind::PermissionDenied,
      "the command pipe is not owned by its node daemon",
    ));
  }
  Ok(file)
}

fn busy(opened: &io::Result<File>) -> bool {
  opened
    .as_ref()
    .is_err_and(|error| error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32))
}

pub(super) struct Peer {
  process: OwnedHandle,
  pid: u32,
}

impl Peer {
  pub(super) fn open(stream: &NamedPipeServer) -> io::Result<Self> {
    let mut pid = 0;
    // SAFETY: the server owns a connected pipe and pid is writable.
    if unsafe { GetNamedPipeClientProcessId(stream.as_raw_handle(), &mut pid) } == 0 {
      return Err(os_error("cannot identify the command pipe client"));
    }
    // SAFETY: OpenProcess returns a new, non-inheritable handle on success.
    let handle = unsafe {
      OpenProcess(
        PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
        0,
        pid,
      )
    };
    if handle.is_null() {
      return Err(os_error("cannot open the command pipe client's process"));
    }
    // Keep a handle to that process, not just its possibly reusable PID.
    // SAFETY: successful OpenProcess transfers ownership to this guard.
    Ok(Self {
      process: unsafe { OwnedHandle::from_raw_handle(handle) },
      pid,
    })
  }

  pub(super) fn check_job(&self, job: &JobObjectHandle) -> io::Result<()> {
    let process = self.process.as_raw_handle();
    let job = job.as_handle().as_raw_handle();
    let mut member = 0;
    // SAFETY: both owned handles stay valid and member is writable.
    if unsafe { IsProcessInJob(process, job, &mut member) } == 0 {
      return Err(os_error("cannot verify the command pipe client's job"));
    }
    if member == 0 {
      return Err(io::Error::new(
        io::ErrorKind::PermissionDenied,
        format!(
          "the command pipe client is outside the wrapped shell job (client PID {}); \
           if using Microsoft Store (MSIX) PowerShell, set [shells].pwsh to an unpackaged pwsh.exe",
          self.pid
        ),
      ));
    }
    self.check_live()
  }

  pub(super) fn check_live(&self) -> io::Result<()> {
    // SAFETY: the process handle allows a nonblocking liveness check.
    match unsafe { WaitForSingleObject(self.process.as_raw_handle(), 0) } {
      WAIT_TIMEOUT => Ok(()),
      WAIT_OBJECT_0 => Err(io::Error::new(
        io::ErrorKind::BrokenPipe,
        "the command pipe client exited",
      )),
      _ => Err(os_error("cannot verify the command pipe client's liveness")),
    }
  }
}

fn os_error(operation: &str) -> io::Error {
  let error = io::Error::last_os_error();
  io::Error::new(error.kind(), format!("{operation}: {error}"))
}
