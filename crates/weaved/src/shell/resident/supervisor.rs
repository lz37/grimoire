//! A subreaper per resident interpreter, not a daemon-wide process policy.
//! Orphans (including double-forks and new sessions) remain our children. The
//! daemon can lose its link or die; EOF on its private socket still ends the tree.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::mem::MaybeUninit;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixStream as StdUnixStream;
use std::os::unix::process::ExitStatusExt;
use std::path::Path;
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::Duration;
use std::{fs, io};

use process_wrap::tokio::{ChildWrapper, CommandWrap, ProcessSession};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::process::Command;

use super::process::{CLEAN, CONTROL_FD, EXITED, KEPT, SHELL_INPUT_FD, SHELL_OUTPUT_FD};

const DRIVER: &str = include_str!("driver.bash");
const SETTLE_INTERVAL: Duration = Duration::from_millis(5);
#[cfg(not(test))]
const MODE: &str = "--internal-resident-shell";

pub(super) fn supported() -> bool {
  static SUPPORTED: LazyLock<bool> = LazyLock::new(|| {
    fs::metadata("/proc/thread-self/children").is_ok()
      && pidfd(std::process::id() as libc::pid_t)
        .and_then(|fd| signal(&fd, 0))
        .is_ok()
  });
  *SUPPORTED
}

pub(super) fn command(program: &Path) -> Command {
  // Execute the running image, even when an update has replaced its pathname.
  let mut command = Command::new("/proc/self/exe");
  command.env_clear();
  #[cfg(not(test))]
  command.arg(MODE).arg(program);
  #[cfg(test)]
  command
    .args([
      "--exact",
      "shell::resident::supervisor::run_test_helper",
      "--ignored",
    ])
    .env("WEAVED_TEST_RESIDENT_PROGRAM", program);
  command
}

#[cfg(not(test))]
pub(crate) fn maybe_run() -> Option<std::process::ExitCode> {
  let mut args = std::env::args_os().skip(1);
  if args.next().as_deref() != Some(std::ffi::OsStr::new(MODE)) {
    return None;
  }
  Some(
    match args
      .next()
      .ok_or_else(|| io::Error::other("missing Bash executable"))
      .and_then(entry)
    {
      Ok(()) => std::process::ExitCode::SUCCESS,
      Err(error) => {
        eprintln!("weaved: resident shell supervisor: {error}");
        std::process::ExitCode::FAILURE
      }
    },
  )
}

#[cfg(test)]
#[test]
#[ignore = "private subprocess entry used by resident shell tests"]
fn run_test_helper() {
  if let Some(program) = std::env::var_os("WEAVED_TEST_RESIDENT_PROGRAM") {
    entry(program).expect("resident shell supervisor");
  }
}

fn entry(program: OsString) -> io::Result<()> {
  // Mark the private fds close-on-exec again. Only the shell's standard input
  // and output are intentionally passed down; the daemon socket stays here.
  let control = inherited(CONTROL_FD)?;
  let input = inherited(SHELL_INPUT_FD)?;
  let output = inherited(SHELL_OUTPUT_FD)?;
  // SAFETY: prctl sets only this helper's subreaper flag.
  if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1 as libc::c_ulong, 0, 0, 0) } == -1 {
    return Err(io::Error::last_os_error());
  }
  let control = StdUnixStream::from(control);
  control.set_nonblocking(true)?;
  tokio::runtime::Builder::new_current_thread()
    .enable_all()
    .build()?
    .block_on(
      async move { supervise(UnixStream::from_std(control)?, program, input, output).await },
    )
}

fn inherited(fd: RawFd) -> io::Result<OwnedFd> {
  // SAFETY: called once per descriptor installed by the daemon before exec.
  if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
    return Err(io::Error::last_os_error());
  }
  Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

async fn supervise(
  mut control: UnixStream,
  program: OsString,
  input: OwnedFd,
  output: OwnedFd,
) -> io::Result<()> {
  let mut env = vec![0; control.read_u32().await? as usize];
  control.read_exact(&mut env).await?;
  let environment: BTreeMap<String, String> = serde_json::from_slice(&env)?;
  let mut wrapped = CommandWrap::with_new(&program, |command| {
    command
      // -p prevents BASH_ENV, imported functions and options from executing
      // before the protocol starts; no interactive setup files are used.
      .args(["--noprofile", "--norc", "-p", "-c", DRIVER, "bash"])
      .env_clear()
      .envs(environment)
      .stdin(Stdio::from(input))
      .stdout(Stdio::from(output))
      .stderr(Stdio::null());
  });
  wrapped.wrap(ProcessSession);
  let mut child = wrapped.spawn()?;
  drop(wrapped);
  let pid = child.id().expect("spawned Bash has a PID") as libc::pid_t;
  let result = serve(&mut control, &mut *child, pid).await;
  // `serve` may have returned on EOF at any point in a turn. Do not kill the
  // helper itself: it must stay alive to collect newly orphaned descendants.
  let _ = child.inner_mut().start_kill();
  let _ = child.inner_mut().wait().await;
  reap_tree().await?;
  match result {
    Err(error)
      if matches!(
        error.kind(),
        io::ErrorKind::BrokenPipe | io::ErrorKind::UnexpectedEof | io::ErrorKind::ConnectionReset
      ) =>
    {
      Ok(())
    }
    other => other,
  }
}

async fn serve(
  control: &mut UnixStream,
  bash: &mut dyn ChildWrapper,
  pid: libc::pid_t,
) -> io::Result<()> {
  control.write_i32(pid).await?;
  while control.read_u8().await? == CLEAN {
    let kept = tokio::time::timeout(super::super::DRAIN_GRACE, clean_boundary(pid)).await??;
    if !kept {
      let status = bash.inner_mut().wait().await?;
      reap_tree().await?;
      control.write_u8(EXITED).await?;
      control.write_i32(status.into_raw()).await?;
      return Ok(());
    }
    control.write_u8(KEPT).await?;
  }
  Err(io::Error::other(
    "invalid resident-shell supervisor request",
  ))
}

async fn clean_boundary(bash: libc::pid_t) -> io::Result<bool> {
  // While Bash is stopped it cannot start new children (including from
  // traps). Every killed intermediary hands its surviving descendants to us.
  let bash_fd = pidfd(bash)?;
  signal(&bash_fd, libc::SIGSTOP)?;
  loop {
    let mut info = MaybeUninit::<libc::siginfo_t>::zeroed();
    // SAFETY: we own this Bash child; WNOWAIT leaves its exit status for Tokio.
    let result = unsafe {
      libc::waitid(
        libc::P_PID,
        bash as libc::id_t,
        info.as_mut_ptr(),
        libc::WEXITED | libc::WSTOPPED | libc::WNOHANG | libc::WNOWAIT,
      )
    };
    if result < 0 {
      return Err(io::Error::last_os_error());
    }
    // SAFETY: the kernel filled siginfo_t or left a zeroed pid for WNOHANG.
    let info = unsafe { info.assume_init() };
    if unsafe { info.si_pid() } != 0 {
      if info.si_code != libc::CLD_STOPPED {
        return Ok(false);
      }
      break;
    }
    tokio::time::sleep(SETTLE_INTERVAL).await;
  }
  let helper = std::process::id() as libc::pid_t;
  loop {
    let children = child_ids(bash)?;
    let mut live = false;
    for child in &children {
      live |= kill_child(*child, bash)?;
    }
    if !live && !children.is_empty() {
      // /proc/.../children can omit later entries if a child exits during
      // enumeration. A stopped parent cannot create another direct child;
      // verify the remaining nonempty case against independent proc entries.
      for entry in fs::read_dir("/proc")? {
        let Ok(entry) = entry else { continue };
        let name = entry.file_name();
        if let Some(pid) = name.to_str().and_then(|name| name.parse().ok()) {
          live |= kill_child(pid, bash)?;
        }
      }
    }
    let adopted = supervisor_children()?;
    for child in adopted.iter().copied().filter(|pid| *pid != bash) {
      kill_child(child, helper)?;
      // SAFETY: waitpid on this exact adopted child, not on Bash.
      unsafe { libc::waitpid(child, std::ptr::null_mut(), libc::WNOHANG) };
    }
    // Do not interpret disappearance during a scan as a proof: any adopted
    // process observed in this pass can have handed over more children.
    if !live && adopted.iter().all(|pid| *pid == bash) {
      signal(&bash_fd, libc::SIGCONT)?;
      return Ok(true);
    }
    tokio::time::sleep(SETTLE_INTERVAL).await;
  }
}

async fn reap_tree() -> io::Result<()> {
  let helper = std::process::id() as libc::pid_t;
  loop {
    // SAFETY: this single-purpose process owns only the Bash tree. Bash has
    // been waited for already, so there is no competing consumer of statuses.
    let result = unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) };
    match result {
      pid if pid > 0 => continue,
      0 => (),
      _ => match io::Error::last_os_error() {
        error if error.raw_os_error() == Some(libc::ECHILD) => return Ok(()),
        error if error.kind() == io::ErrorKind::Interrupted => continue,
        error => return Err(error),
      },
    }
    for child in supervisor_children()? {
      kill_child(child, helper)?;
    }
    tokio::time::sleep(SETTLE_INTERVAL).await;
  }
}

fn child_ids(parent: libc::pid_t) -> io::Result<Vec<libc::pid_t>> {
  let mut children = Vec::new();
  read_children(
    format!("/proc/{parent}/task/{parent}/children"),
    &mut children,
  )?;
  Ok(children)
}

fn supervisor_children() -> io::Result<Vec<libc::pid_t>> {
  let mut children = Vec::new();
  // Children are listed per task. The kernel can reparent orphans to the
  // thread-group leader even if another thread spawned Bash.
  for task in fs::read_dir("/proc/self/task")? {
    let mut path = task?.path();
    path.push("children");
    if let Err(error) = read_children(path, &mut children)
      && error.kind() != io::ErrorKind::NotFound
    {
      return Err(error);
    }
  }
  Ok(children)
}

fn read_children(path: impl AsRef<Path>, children: &mut Vec<libc::pid_t>) -> io::Result<()> {
  for part in fs::read_to_string(path)?.split_ascii_whitespace() {
    children.push(part.parse().map_err(io::Error::other)?);
  }
  Ok(())
}

fn kill_child(pid: libc::pid_t, parent: libc::pid_t) -> io::Result<bool> {
  let stat = format!("/proc/{pid}/stat");
  if !owned_child(&stat, parent)? {
    return Ok(false);
  }
  let fd = match pidfd(pid) {
    Ok(fd) => fd,
    Err(error) if error.raw_os_error() == Some(libc::ESRCH) => return Ok(false),
    Err(error) => return Err(error),
  };
  // Check parentage again after pinning the PID, so a reused numeric PID in
  // a stale /proc snapshot can never direct a signal to another tree.
  if !owned_child(&stat, parent)? {
    return Ok(false);
  }
  signal(&fd, libc::SIGKILL)?;
  Ok(true)
}

fn owned_child(stat: &str, parent: libc::pid_t) -> io::Result<bool> {
  let data = match fs::read(stat) {
    Ok(data) => data,
    Err(error)
      if matches!(
        error.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
      ) =>
    {
      return Ok(false);
    }
    Err(error) => return Err(error),
  };
  let Some(end) = data.iter().rposition(|byte| *byte == b')') else {
    return Ok(false);
  };
  let mut fields = data[end + 1..]
    .split(|byte| byte.is_ascii_whitespace())
    .filter(|part| !part.is_empty());
  let state = fields.next();
  let ppid = fields
    .next()
    .and_then(|part| std::str::from_utf8(part).ok())
    .and_then(|part| part.parse().ok());
  Ok(ppid == Some(parent) && !matches!(state, Some(b"Z" | b"X")))
}

pub(super) fn pidfd(pid: libc::pid_t) -> io::Result<OwnedFd> {
  // SAFETY: pidfd_open takes a process number and flags, no pointers.
  let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, libc::O_NONBLOCK) };
  if fd < 0 {
    return Err(io::Error::last_os_error());
  }
  // SAFETY: the syscall returned a newly owned close-on-exec descriptor.
  Ok(unsafe { OwnedFd::from_raw_fd(fd as RawFd) })
}

fn signal(fd: &OwnedFd, signal: libc::c_int) -> io::Result<()> {
  // SAFETY: the fd pins the recipient, with no optional siginfo payload.
  let result = unsafe {
    libc::syscall(
      libc::SYS_pidfd_send_signal,
      fd.as_raw_fd(),
      signal,
      std::ptr::null::<libc::siginfo_t>(),
      0,
    )
  };
  if result == 0 {
    return Ok(());
  }
  let error = io::Error::last_os_error();
  if error.raw_os_error() == Some(libc::ESRCH) {
    Ok(())
  } else {
    Err(error)
  }
}
