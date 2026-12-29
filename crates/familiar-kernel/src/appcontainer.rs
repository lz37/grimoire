mod ledger;
mod staging;
#[cfg(test)]
mod tests;

use std::ffi::OsStr;
use std::fs::File;
use std::marker::PhantomData;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::{from_mut, from_ref, null, null_mut};
use std::time::{Duration, Instant};
use std::{fmt, io};

use windows_sys::Win32::Foundation::{
  DuplicateHandle, ERROR_BROKEN_PIPE, ERROR_INSUFFICIENT_BUFFER, ERROR_NO_DATA,
  ERROR_PIPE_NOT_CONNECTED, FILETIME, HANDLE, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE,
  SetHandleInformation, WAIT_FAILED, WAIT_OBJECT_0,
};
use windows_sys::Win32::Security::{
  EqualSid, GetTokenInformation, PSID, SECURITY_CAPABILITIES, TOKEN_APPCONTAINER_INFORMATION,
  TOKEN_GROUPS, TOKEN_INFORMATION_CLASS, TOKEN_QUERY, TOKEN_USER, TokenAppContainerSid,
  TokenCapabilities, TokenIsAppContainer, TokenUser,
};
use windows_sys::Win32::Storage::FileSystem::{
  FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_READ_ATTRIBUTES, FILE_TYPE_PIPE, GetFileType,
};
use windows_sys::Win32::System::Console::{
  GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};
use windows_sys::Win32::System::Diagnostics::Debug::{
  SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX, SEM_NOOPENFILEERRORBOX, SetErrorMode,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
  CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::JobObjects::{
  CreateJobObjectW, IsProcessInJob, JOB_OBJECT_LIMIT_ACTIVE_PROCESS, JOB_OBJECT_LIMIT_JOB_MEMORY,
  JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
  JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
};
use windows_sys::Win32::System::Pipes::{
  GetNamedPipeInfo, PIPE_SERVER_END, PIPE_TYPE_MESSAGE, PeekNamedPipe,
};
use windows_sys::Win32::System::SystemServices::PROCESS_MITIGATION_CHILD_PROCESS_POLICY;
use windows_sys::Win32::System::Threading::{
  CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW, DETACHED_PROCESS,
  DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcess,
  GetExitCodeProcess, GetProcessMitigationPolicy, GetProcessTimes, INFINITE,
  InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST, OpenProcess, OpenProcessToken,
  PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
  PROC_THREAD_ATTRIBUTE_JOB_LIST, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, PROCESS_INFORMATION,
  PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, ProcessChildProcessPolicy, ResumeThread,
  STARTF_USESTDHANDLES, STARTUPINFOEXW, TerminateProcess, UpdateProcThreadAttribute,
  WaitForMultipleObjects, WaitForSingleObject,
};
use windows_sys::Win32::System::WindowsProgramming::PROCESS_CREATION_CHILD_PROCESS_RESTRICTED;

use self::ledger::Ledger;
use self::staging::{Desktop, Profile, Stage};

pub(crate) const CHILD: &str = "--appcontainer-child";
pub(crate) const PROOF: &str =
  "{\"kind\":\"confined\",\"policy\":\"windows-x86_64-appcontainer-v1\"}\n";

const JOB_LIMITS: u32 = JOB_OBJECT_LIMIT_ACTIVE_PROCESS
  | JOB_OBJECT_LIMIT_JOB_MEMORY
  | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
const REAP_MS: u32 = 5_000;
const PIPE_POLL: Duration = Duration::from_millis(4);

#[derive(Debug)]
pub(crate) enum SupervisorError {
  Worker(io::Error),
  CleanupPending(io::Error),
}

impl From<io::Error> for SupervisorError {
  fn from(error: io::Error) -> Self {
    Self::Worker(error)
  }
}

impl fmt::Display for SupervisorError {
  fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
    match self {
      Self::Worker(error) => error.fmt(output),
      Self::CleanupPending(error) => write!(output, "AppContainer cleanup unconfirmed: {error}"),
    }
  }
}

impl std::error::Error for SupervisorError {
  fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
    let (Self::Worker(error) | Self::CleanupPending(error)) = self;
    Some(error)
  }
}

/// Only the supervisor owns the unnamed, non-inheritable job. The OS attaches
/// the guest during process creation, not in a subsequent assignment race.
pub(crate) fn supervise(memory: usize) -> Result<(), SupervisorError> {
  supervise_command(
    memory,
    &format!("familiar-kernel.exe {CHILD} --memory-bytes {memory}"),
  )
}

pub(crate) fn reap_appcontainers() -> Result<(), SupervisorError> {
  let user = supervisor_user()?;
  disable_error_dialogs();
  open_and_reap(&user)?;
  Ok(())
}

fn open_and_reap(user: &str) -> Result<Ledger, SupervisorError> {
  let ledger = Ledger::open(user).map_err(SupervisorError::CleanupPending)?;
  ledger.reap().map_err(SupervisorError::CleanupPending)?;
  Ok(ledger)
}

fn disable_error_dialogs() {
  // Neither launcher nor guest may put up a blocking Windows error dialog.
  unsafe { SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX) };
}

fn supervise_command(memory: usize, command: &str) -> Result<(), SupervisorError> {
  let user = supervisor_user()?;
  disable_error_dialogs();
  let stdio = pipe_stdio()?;
  let controller = controller_handle()?;
  let ledger = open_and_reap(&user)?;
  let pending = ledger.reserve().map_err(SupervisorError::CleanupPending)?;
  let outcome = (|| -> Result<(), SupervisorError> {
    let profile = Profile::create(&pending.name)?;
    let sid = staging::sid_string(profile.sid)?;
    let stage = Stage::create(&pending.runtime_path(), &user, &sid)?;
    let desktop = Desktop::create(&pending.name, &user, &sid)?;
    let (mut worker, thread) = Worker::start(memory, command, stdio, &profile, &stage, &desktop)?;
    let guest = worker
      .resume(thread, memory, profile.sid)
      .and_then(|()| worker.wait(&controller));
    worker.close().map_err(SupervisorError::CleanupPending)?;
    guest.map_err(Into::into)
  })();
  if !matches!(outcome, Err(SupervisorError::CleanupPending(_))) {
    pending.cleanup().map_err(SupervisorError::CleanupPending)?;
  }
  outcome
}

/// The internal entry is also callable as a command line. Refuse to parse Init
/// there until the actual process confinement has been checked.
pub(crate) fn verify_worker(memory: usize) -> io::Result<()> {
  let process = unsafe { GetCurrentProcess() };
  verify_token(process, None)?;
  verify_child_policy(process)?;
  // A null handle queries the current process's immediate job without granting
  // the child any job handle or ability to change the sandbox.
  verify_job(null_mut(), memory)?;
  for pipe in pipe_stdio()? {
    check(
      unsafe { SetHandleInformation(pipe, HANDLE_FLAG_INHERIT, 0) },
      "clearing guest stdio inheritance",
    )?;
  }
  Ok(())
}

fn pipe_stdio() -> io::Result<[HANDLE; 3]> {
  // Handle list below accepts only these explicitly supplied pipe streams, not
  // consoles, disk handles, or any other inherited controller resources.
  let pipes = unsafe {
    [
      GetStdHandle(STD_INPUT_HANDLE),
      GetStdHandle(STD_OUTPUT_HANDLE),
      GetStdHandle(STD_ERROR_HANDLE),
    ]
  };
  if pipes[0] == pipes[1]
    || pipes[0] == pipes[2]
    || pipes[1] == pipes[2]
    || pipes
      .iter()
      .any(|&pipe| unsafe { GetFileType(pipe) } != FILE_TYPE_PIPE)
  {
    return Err(io::Error::other(
      "AppContainer requires three dedicated stdio pipes",
    ));
  }
  // libuv's `pipe` stdio provides client endpoints. The guest must not be a
  // pipe server, which could let it attempt to impersonate a controller client.
  for pipe in pipes {
    let mut flags = 0;
    check(
      unsafe { GetNamedPipeInfo(pipe, &mut flags, null_mut(), null_mut(), null_mut()) },
      "checking a stdio pipe endpoint",
    )?;
    if flags & (PIPE_SERVER_END | PIPE_TYPE_MESSAGE) != 0 {
      return Err(io::Error::other(
        "AppContainer stdio requires byte-pipe clients",
      ));
    }
  }
  Ok(pipes)
}

fn controller_handle() -> io::Result<OwnedHandle> {
  // Discover the actual spawner independently of stdin, which may already
  // be closed in the controller's one-shot Init+EOF readiness probe.
  let pid = parent_pid()?;
  let controller = owned(
    unsafe {
      OpenProcess(
        PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
        0,
        pid,
      )
    },
    "opening the controller process",
  )?;
  // Reject a recycled PID rather than watching an unrelated newer process.
  if created_at(controller.as_raw_handle())? > created_at(unsafe { GetCurrentProcess() })? {
    return Err(io::Error::other("controller process has exited"));
  }
  Ok(controller)
}

fn parent_pid() -> io::Result<u32> {
  let snapshot = owned(
    unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) },
    "taking the controller process snapshot",
  )?;
  let pid = std::process::id();
  let mut entry = PROCESSENTRY32W {
    dwSize: size_of::<PROCESSENTRY32W>() as u32,
    ..Default::default()
  };
  let mut next = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
  while next != 0 {
    if entry.th32ProcessID == pid {
      return Ok(entry.th32ParentProcessID);
    }
    next = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
  }
  Err(last_os_error("locating the controller process"))
}

fn created_at(process: HANDLE) -> io::Result<u64> {
  let [mut created, mut exited, mut kernel, mut user] = [FILETIME::default(); 4];
  check(
    unsafe { GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) },
    "querying process creation time",
  )?;
  Ok(u64::from(created.dwHighDateTime) << 32 | u64::from(created.dwLowDateTime))
}

struct Worker {
  job: OwnedHandle,
  process: OwnedHandle,
  member: bool,
}

impl Worker {
  fn start(
    memory: usize,
    command: &str,
    pipes: [HANDLE; 3],
    profile: &Profile,
    stage: &Stage,
    desktop: &Desktop,
  ) -> io::Result<(Self, OwnedHandle)> {
    let job = new_job(memory)?;
    let [input, output, error] = pipes;
    let output_access = FILE_GENERIC_WRITE | FILE_READ_ATTRIBUTES;
    // libuv pipe clients may hold WRITE_DAC. Transfer only their protocol I/O
    // rights; the guest must not be able to change the channel's ACL.
    let pipes = [
      duplicate(input, FILE_GENERIC_READ)?,
      duplicate(output, output_access)?,
      duplicate(error, output_access)?,
    ];
    let handles = pipes.each_ref().map(AsRawHandle::as_raw_handle);
    let job_handle = job.as_raw_handle();
    let caps = SECURITY_CAPABILITIES {
      AppContainerSid: profile.sid,
      ..Default::default()
    };
    let policy = PROCESS_CREATION_CHILD_PROCESS_RESTRICTED;
    let mut attributes = Attributes::new(4)?;
    attributes.set(
      PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
      &handles,
      "stdio handle list",
    )?;
    attributes.set(
      PROC_THREAD_ATTRIBUTE_JOB_LIST,
      &job_handle,
      "process job list",
    )?;
    attributes.set(
      PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
      &caps,
      "AppContainer token",
    )?;
    attributes.set(
      PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY,
      &policy,
      "child process policy",
    )?;

    let mut desktop_name = wide(&desktop.name);
    let startup = STARTUPINFOEXW {
      StartupInfo: windows_sys::Win32::System::Threading::STARTUPINFOW {
        cb: size_of::<STARTUPINFOEXW>() as u32,
        lpDesktop: desktop_name.as_mut_ptr(),
        dwFlags: STARTF_USESTDHANDLES,
        hStdInput: handles[0],
        hStdOutput: handles[1],
        hStdError: handles[2],
        ..Default::default()
      },
      lpAttributeList: attributes.list,
    };
    let mut command = wide(command);
    let environment = stage.environment()?;
    let mut info = PROCESS_INFORMATION::default();
    // Explicit absolute image, fixed argv, explicit environment and cwd. In
    // particular, inheritable handles outside the list do not reach the guest.
    check(
      unsafe {
        CreateProcessW(
          stage.image.as_ptr(),
          command.as_mut_ptr(),
          null(),
          null(),
          1,
          EXTENDED_STARTUPINFO_PRESENT
            | CREATE_SUSPENDED
            | CREATE_UNICODE_ENVIRONMENT
            | DETACHED_PROCESS,
          environment.as_ptr().cast(),
          stage.directory.as_ptr(),
          &startup.StartupInfo,
          &mut info,
        )
      },
      "creating the suspended AppContainer worker",
    )?;
    drop(attributes);
    drop(pipes);
    // Successful CreateProcessW returns two caller-owned handles.
    let (process, thread) = unsafe {
      (
        OwnedHandle::from_raw_handle(info.hProcess),
        OwnedHandle::from_raw_handle(info.hThread),
      )
    };
    Ok((
      Self {
        job,
        process,
        member: false,
      },
      thread,
    ))
  }

  fn resume(&mut self, thread: OwnedHandle, memory: usize, sid: PSID) -> io::Result<()> {
    let process = self.process.as_raw_handle();
    let job = self.job.as_raw_handle();
    let mut member = 0;
    check(
      unsafe { IsProcessInJob(process, job, &mut member) },
      "checking the worker's job membership",
    )?;
    if member == 0 {
      return Err(io::Error::other("AppContainer worker is not a job member"));
    }
    self.member = true;
    verify_job(job, memory)?;
    verify_token(process, Some(sid))?;
    verify_child_policy(process)?;
    match unsafe { ResumeThread(thread.as_raw_handle()) } {
      1 => Ok(()),
      u32::MAX => Err(last_os_error("resuming the AppContainer worker")),
      _ => Err(io::Error::other(
        "unexpected AppContainer worker suspend count",
      )),
    }
  }

  fn wait(&self, controller: &OwnedHandle) -> io::Result<()> {
    const CONTROLLER_EXITED: u32 = WAIT_OBJECT_0 + 1;
    let handles = [self.process.as_raw_handle(), controller.as_raw_handle()];
    match unsafe { WaitForMultipleObjects(handles.len() as u32, handles.as_ptr(), 0, INFINITE) } {
      WAIT_OBJECT_0 => {
        let mut status = 0;
        check(
          unsafe { GetExitCodeProcess(handles[0], &mut status) },
          "querying the AppContainer worker exit status",
        )?;
        if status == 0 {
          Ok(())
        } else {
          Err(io::Error::other(format!(
            "AppContainer worker exited with status 0x{status:08x}"
          )))
        }
      }
      CONTROLLER_EXITED => Ok(()), // Closing the job also stops a busy worker.
      WAIT_FAILED => Err(last_os_error(
        "waiting for the controller or AppContainer worker",
      )),
      _ => Err(io::Error::other("unexpected AppContainer wait status")),
    }
  }

  fn close(self) -> io::Result<()> {
    let process = self.process.as_raw_handle();
    if !self.member {
      // A failed check must not leave an unverified suspended process behind.
      unsafe { TerminateProcess(process, 1) };
    }
    drop(self.job); // KILL_ON_JOB_CLOSE also applies to abrupt supervisor exit.
    match unsafe { WaitForSingleObject(process, REAP_MS) } {
      WAIT_OBJECT_0 => Ok(()),
      WAIT_FAILED => Err(last_os_error("reaping the AppContainer worker")),
      _ => Err(io::Error::other(
        "AppContainer worker did not signal after job close",
      )),
    }
  }
}

fn new_job(memory: usize) -> io::Result<OwnedHandle> {
  let job = owned(
    unsafe { CreateJobObjectW(null(), null()) },
    "creating the AppContainer job",
  )?;
  let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
  limits.BasicLimitInformation.LimitFlags = JOB_LIMITS;
  limits.BasicLimitInformation.ActiveProcessLimit = 1;
  limits.JobMemoryLimit = memory;
  check(
    unsafe {
      SetInformationJobObject(
        job.as_raw_handle(),
        JobObjectExtendedLimitInformation,
        from_ref(&limits).cast(),
        size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
      )
    },
    "setting the AppContainer job limits",
  )?;
  Ok(job)
}

fn verify_job(job: HANDLE, memory: usize) -> io::Result<()> {
  let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
  check(
    unsafe {
      QueryInformationJobObject(
        job,
        JobObjectExtendedLimitInformation,
        from_mut(&mut limits).cast(),
        size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        null_mut(),
      )
    },
    "querying the AppContainer job limits",
  )?;
  if limits.BasicLimitInformation.LimitFlags != JOB_LIMITS
    || limits.BasicLimitInformation.ActiveProcessLimit != 1
    || limits.JobMemoryLimit != memory
  {
    return Err(io::Error::other(
      "AppContainer job does not enforce the required limits",
    ));
  }
  Ok(())
}

fn verify_child_policy(process: HANDLE) -> io::Result<()> {
  let mut policy = PROCESS_MITIGATION_CHILD_PROCESS_POLICY::default();
  check(
    unsafe {
      GetProcessMitigationPolicy(
        process,
        ProcessChildProcessPolicy,
        from_mut(&mut policy).cast(),
        size_of::<PROCESS_MITIGATION_CHILD_PROCESS_POLICY>(),
      )
    },
    "querying the worker's child process policy",
  )?;
  // NoChildProcessCreation must be enforced; AllowSecureProcessCreation must
  // not exempt a subset of children. Audit-only is not sufficient.
  if unsafe { policy.Anonymous.Flags } & 0b101 != 0b001 {
    return Err(io::Error::other(
      "AppContainer worker can create child processes",
    ));
  }
  Ok(())
}

fn verify_token(process: HANDLE, expected_sid: Option<PSID>) -> io::Result<()> {
  let token = process_token(process)?;
  if !is_appcontainer(&token)? {
    return Err(io::Error::other(
      "worker does not have an AppContainer token",
    ));
  }
  let mut data = [0usize; 16]; // aligned, and large enough for the header plus one SID
  if let Some(expected) = expected_sid {
    token_info(
      &token,
      TokenAppContainerSid,
      &mut data,
      "querying TokenAppContainerSid",
    )?;
    // The SID pointer refers to this still-live, unmoved Win32 output buffer.
    let sid =
      unsafe { (*data.as_ptr().cast::<TOKEN_APPCONTAINER_INFORMATION>()).TokenAppContainer };
    if sid.is_null() || unsafe { EqualSid(sid, expected) } == 0 {
      return Err(io::Error::other(
        "worker token has the wrong AppContainer SID",
      ));
    }
  }
  token_info(
    &token,
    TokenCapabilities,
    &mut data,
    "querying TokenCapabilities",
  )?;
  if unsafe { (*data.as_ptr().cast::<TOKEN_GROUPS>()).GroupCount } != 0 {
    return Err(io::Error::other("AppContainer worker has capabilities"));
  }
  Ok(())
}

fn is_appcontainer(token: &OwnedHandle) -> io::Result<bool> {
  let mut data = [0usize; 1];
  token_info(
    token,
    TokenIsAppContainer,
    &mut data,
    "querying TokenIsAppContainer",
  )?;
  Ok(data[0] != 0)
}

fn supervisor_user() -> io::Result<String> {
  let token = process_token(unsafe { GetCurrentProcess() })?;
  if is_appcontainer(&token)? {
    return Err(io::Error::new(
      io::ErrorKind::PermissionDenied,
      "AppContainer guests cannot supervise workers or perform cleanup",
    ));
  }
  let mut data = [0usize; 16];
  token_info(&token, TokenUser, &mut data, "querying TokenUser")?;
  staging::sid_string(unsafe { (*data.as_ptr().cast::<TOKEN_USER>()).User.Sid })
}

fn process_token(process: HANDLE) -> io::Result<OwnedHandle> {
  let mut token = null_mut();
  check(
    unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) },
    "opening a process token",
  )?;
  // OpenProcessToken returned a fresh caller-owned handle.
  Ok(unsafe { OwnedHandle::from_raw_handle(token) })
}

fn token_info(
  token: &OwnedHandle,
  class: TOKEN_INFORMATION_CLASS,
  data: &mut [usize],
  stage: &'static str,
) -> io::Result<()> {
  let mut written = 0;
  check(
    unsafe {
      GetTokenInformation(
        token.as_raw_handle(),
        class,
        data.as_mut_ptr().cast(),
        size_of_val(data) as u32,
        &mut written,
      )
    },
    stage,
  )
}

struct Attributes<'a> {
  list: LPPROC_THREAD_ATTRIBUTE_LIST,
  _storage: Vec<usize>,
  _inputs: PhantomData<&'a ()>,
}

impl<'a> Attributes<'a> {
  fn new(count: u32) -> io::Result<Self> {
    let mut size = 0;
    // A null list queries its size. Back it with pointer-aligned storage.
    unsafe { InitializeProcThreadAttributeList(null_mut(), count, 0, &mut size) };
    if io::Error::last_os_error().raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32)
      || size == 0
    {
      return Err(last_os_error("sizing the AppContainer attribute list"));
    }
    let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
    let list = storage.as_mut_ptr().cast();
    check(
      unsafe { InitializeProcThreadAttributeList(list, count, 0, &mut size) },
      "initializing the AppContainer attribute list",
    )?;
    Ok(Self {
      list,
      _storage: storage,
      _inputs: PhantomData,
    })
  }

  fn set<T>(&mut self, attribute: u32, value: &'a T, stage: &'static str) -> io::Result<()> {
    // Win32 borrows the value until DeleteProcThreadAttributeList.
    check(
      unsafe {
        UpdateProcThreadAttribute(
          self.list,
          0,
          attribute as usize,
          from_ref(value).cast(),
          size_of::<T>(),
          null_mut(),
          null(),
        )
      },
      stage,
    )
  }
}

impl Drop for Attributes<'_> {
  fn drop(&mut self) {
    unsafe { DeleteProcThreadAttributeList(self.list) };
  }
}

fn duplicate(pipe: HANDLE, access: u32) -> io::Result<OwnedHandle> {
  let process = unsafe { GetCurrentProcess() };
  let mut child = null_mut();
  check(
    unsafe { DuplicateHandle(process, pipe, process, &mut child, access, 1, 0) },
    "duplicating a dedicated stdio pipe",
  )?;
  // DuplicateHandle returned a fresh caller-owned handle.
  Ok(unsafe { OwnedHandle::from_raw_handle(child) })
}

fn peek_input(pipe: HANDLE) -> io::Result<Option<u32>> {
  let mut available = 0;
  // Peek never consumes bytes. Only this single-threaded guest reads this end.
  if unsafe { PeekNamedPipe(pipe, null_mut(), 0, null_mut(), &mut available, null_mut()) } != 0 {
    return Ok(Some(available));
  }
  let error = io::Error::last_os_error();
  if pipe_closed(&error) {
    Ok(None)
  } else {
    Err(error)
  }
}

pub(crate) fn pipe_closed(error: &io::Error) -> bool {
  matches!(
    error.raw_os_error().map(|code| code as u32),
    Some(ERROR_BROKEN_PIPE | ERROR_NO_DATA | ERROR_PIPE_NOT_CONNECTED)
  )
}

pub(crate) fn wait_input(pipe: &File, deadline: Instant) -> io::Result<bool> {
  loop {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
      return Err(io::ErrorKind::TimedOut.into());
    }
    match peek_input(pipe.as_raw_handle())? {
      None => return Ok(false),
      Some(0) => std::thread::sleep(remaining.min(PIPE_POLL)),
      Some(_) => return Ok(true),
    }
  }
}

pub(crate) fn input_disconnected() -> bool {
  !matches!(
    peek_input(unsafe { GetStdHandle(STD_INPUT_HANDLE) }),
    Ok(Some(_))
  )
}

fn wide(value: impl AsRef<OsStr>) -> Vec<u16> {
  value.as_ref().encode_wide().chain(Some(0)).collect()
}

fn owned(handle: HANDLE, stage: &'static str) -> io::Result<OwnedHandle> {
  if handle.is_null() || handle == INVALID_HANDLE_VALUE {
    return Err(last_os_error(stage));
  }
  // The caller supplies a newly owned Windows handle, not a pseudo-handle.
  Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

fn check(ok: i32, stage: &'static str) -> io::Result<()> {
  if ok == 0 {
    Err(last_os_error(stage))
  } else {
    Ok(())
  }
}

fn last_os_error(stage: &'static str) -> io::Error {
  io::Error::other(format!("{stage}: {}", io::Error::last_os_error()))
}
