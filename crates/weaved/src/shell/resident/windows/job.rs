use std::os::windows::io::{AsHandle, AsRawHandle, FromRawHandle, OwnedHandle};
use std::time::Duration;
use std::{io, ptr};

use process_wrap::tokio::JobObjectHandle;
use windows_sys::Win32::Foundation::{
  ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::System::JobObjects::{
  IsProcessInJob, JobObjectBasicProcessIdList, QueryInformationJobObject,
};
use windows_sys::Win32::System::Threading::{
  OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
  TerminateProcess, WaitForSingleObject,
};

const REAP_LIMIT: usize = 1_024;
const REAP_POLL: Duration = Duration::from_millis(10);

// JOBOBJECT_BASIC_PROCESS_ID_LIST ends in a variable length ULONG_PTR array.
#[repr(C)]
struct ProcessIds {
  assigned: u32,
  count: u32,
  ids: [usize; REAP_LIMIT],
}

/// The caller bounds the sweep and retires the entire job if it cannot finish.
pub(super) async fn stop_descendants(job: &JobObjectHandle, leader: u32) -> io::Result<()> {
  while let Some(stopping) = stop_snapshot(job, leader)? {
    // TerminateProcess is asynchronous. Don't reopen or terminate a process
    // again while it is exiting; wait on the exact handle we verified.
    for (pid, process) in stopping {
      loop {
        // SAFETY: the owned process handle includes SYNCHRONIZE.
        match unsafe { WaitForSingleObject(process.as_raw_handle(), 0) } {
          WAIT_OBJECT_0 => break,
          WAIT_TIMEOUT => tokio::time::sleep(REAP_POLL).await,
          _ => return Err(process_error("wait for", pid, io::Error::last_os_error())),
        }
      }
    }
    // A child could have started another process before its termination.
    // Recheck membership even if every process in the snapshot already exited.
    tokio::time::sleep(REAP_POLL).await;
  }
  Ok(())
}

fn stop_snapshot(
  job: &JobObjectHandle,
  leader: u32,
) -> io::Result<Option<Vec<(u32, OwnedHandle)>>> {
  let job = job.as_handle().as_raw_handle();
  let mut processes = ProcessIds {
    assigned: 0,
    count: 0,
    ids: [0; REAP_LIMIT],
  };
  // SAFETY: the job survives this call; the kernel receives an aligned buffer
  // of the supplied length and cannot write more process IDs than it fits.
  if unsafe {
    QueryInformationJobObject(
      job,
      JobObjectBasicProcessIdList,
      (&raw mut processes).cast(),
      std::mem::size_of::<ProcessIds>() as u32,
      ptr::null_mut(),
    )
  } == 0
  {
    return Err(io::Error::last_os_error());
  }
  let mut stopping = None;
  for &pid in &processes.ids[..processes.count as usize] {
    if pid == leader as usize {
      continue;
    }
    let stopping = stopping.get_or_insert_with(Vec::new);
    let pid = u32::try_from(pid).map_err(io::Error::other)?;
    let observe = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE;
    let (process, can_terminate) = match open_process(pid, observe | PROCESS_TERMINATE) {
      Ok(process) => (process, true),
      Err(error) if error.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) => {
        // A detached console host may exit as the children using it die.
        // A read-only handle still proves its exit; absence of termination
        // access alone must never let a member survive into the next turn.
        let process =
          open_process(pid, observe).map_err(|error| process_error("observe", pid, error))?;
        (process, false)
      }
      Err(error) => return Err(process_error("open", pid, error)),
    };
    let Some(process) = process else { continue };
    let handle = process.as_raw_handle();
    let mut member = 0;
    // SAFETY: both handles are live and the output parameter is writable.
    if unsafe { IsProcessInJob(handle, job, &mut member) } == 0 {
      return Err(process_error("verify", pid, io::Error::last_os_error()));
    }
    // Membership on this handle rules out PID reuse outside this job.
    if member == 0 {
      continue;
    }
    // SAFETY: when can_terminate is true, this same verified handle has
    // PROCESS_TERMINATE and cannot be reused underneath us.
    if can_terminate && unsafe { TerminateProcess(handle, 1) } == 0 {
      let error = io::Error::last_os_error();
      // Windows also returns access denied when the process has just exited.
      // In both cases require the process object to become signaled below.
      if error.raw_os_error() != Some(ERROR_ACCESS_DENIED as i32) {
        return Err(process_error("terminate", pid, error));
      }
    }
    stopping.push((pid, process));
  }
  Ok(stopping)
}

fn open_process(pid: u32, access: u32) -> io::Result<Option<OwnedHandle>> {
  // SAFETY: OpenProcess returns a fresh owned handle (or null).
  let process = unsafe { OpenProcess(access, 0, pid) };
  if !process.is_null() {
    // SAFETY: the successful call transferred ownership to this guard.
    return Ok(Some(unsafe { OwnedHandle::from_raw_handle(process) }));
  }
  let error = io::Error::last_os_error();
  if error.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) {
    // It exited between enumeration and opening its handle.
    Ok(None)
  } else {
    Err(error)
  }
}

fn process_error(operation: &str, pid: u32, error: io::Error) -> io::Error {
  io::Error::new(
    error.kind(),
    format!("cannot {operation} Windows job process {pid}: {error}"),
  )
}
