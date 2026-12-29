use std::collections::BTreeMap;
use std::ffi::{CString, OsStr};
use std::fs::{self, DirBuilder};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::os::unix::net::UnixStream as StdUnixStream;
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};

use magehand::Injection;
use tokio::io::unix::AsyncFd;
use tokio::io::{AsyncReadExt, AsyncWriteExt, Interest};
use tokio::net::UnixStream;
use tokio::net::unix::pipe;
use tokio::process::Child;

use super::{CommandChannel, Environment, MageHand, Reply, supervisor};

pub(super) const CONTROL_FD: RawFd = 3;
pub(super) const SHELL_INPUT_FD: RawFd = 4;
pub(super) const SHELL_OUTPUT_FD: RawFd = 5;
pub(super) const CLEAN: u8 = b'C';
pub(super) const KEPT: u8 = b'K';
pub(super) const EXITED: u8 = b'X';

/// Closing the control socket asks the subreaper to kill and reap everything,
/// including on an aborted Tokio future or unexpected death of the daemon.
pub(super) struct Process {
  control: Option<UnixStream>,
  helper: Child,
  input: pipe::Sender,
  output: pipe::Receiver,
  pidfd: AsyncFd<OwnedFd>,
  pid: libc::pid_t,
}

impl Process {
  pub(super) async fn start(
    program: &Path,
    workdir: &Path,
    environment: &Environment,
  ) -> io::Result<Self> {
    let (control, child_control) = StdUnixStream::pair()?;
    control.set_nonblocking(true)?;
    let mut control = UnixStream::from_std(control)?;
    let (input, child_input) = pipe::pipe()?;
    let (child_output, mut output) = pipe::pipe()?;
    let fds = [
      duplicate(child_control.as_raw_fd())?,
      duplicate(child_input.into_blocking_fd()?.as_raw_fd())?,
      duplicate(child_output.into_blocking_fd()?.as_raw_fd())?,
    ];
    drop(child_control);
    let mut command = supervisor::command(program);
    command
      .current_dir(workdir)
      .stdin(Stdio::null())
      .stdout(Stdio::null());
    // SAFETY: pre_exec only uses async-signal-safe dup2 and does not touch
    // any global state. The source fds are all higher than the destinations.
    unsafe {
      command.pre_exec(move || {
        for (source, dest) in fds
          .iter()
          .zip([CONTROL_FD, SHELL_INPUT_FD, SHELL_OUTPUT_FD])
        {
          if libc::dup2(source.as_raw_fd(), dest) == -1 {
            return Err(io::Error::last_os_error());
          }
        }
        Ok(())
      });
    }
    let helper = command.spawn()?;
    drop(command);
    let mut env: BTreeMap<&str, &str> = BTreeMap::new();
    let base = super::super::base_env();
    env.extend(
      base
        .iter()
        .filter(|(key, _)| !environment.is_unset(key))
        .map(|(key, value)| (key.as_str(), value.as_str())),
    );
    env.extend(
      environment
        .env
        .iter()
        .map(|(key, value)| (key.as_str(), value.as_str())),
    );
    env.remove(magehand::TARGETCALL_BIN_ENV);
    env.remove(magehand::TARGETCALL_SOCKET_ENV);
    let env = serde_json::to_vec(&env)?;
    control.write_u32(env.len() as u32).await?;
    control.write_all(&env).await?;
    let pid = control.read_i32().await?;
    // SAFETY: OwnedFd pins the descriptor for the whole registration; we
    // only observe exit readiness and never replace or close it behind Tokio.
    let pidfd =
      unsafe { AsyncFd::register_with_interest(supervisor::pidfd(pid)?, Interest::READABLE)? };
    if output.read_u8().await? != b'R' {
      return Err(io::Error::other("Bash did not enter the shell driver"));
    }
    Ok(Self {
      control: Some(control),
      helper,
      input,
      output,
      pidfd,
      pid,
    })
  }

  pub(super) fn activate(&self, bridge: MageHand) -> CommandChannel {
    bridge.activate_session(self.pid)
  }

  /// Ask Bash to evaluate one complete string. Output is tied to this call's
  /// pipe descriptors, not parsed for prompts, completion markers, or cwd.
  pub(super) async fn evaluate(
    &mut self,
    outputs: &mut Outputs,
    workdir: Option<&Path>,
    injection: Option<&Injection>,
    code: &str,
  ) -> io::Result<Option<Reply>> {
    let empty = OsStr::new("");
    let fields = [
      outputs.out.as_os_str(),
      outputs.err.as_os_str(),
      workdir.map_or(empty, Path::as_os_str),
      injection.map_or(empty, |app| app.bin_dir.as_os_str()),
      injection.map_or(empty, |app| app.executable.as_os_str()),
      injection.map_or(empty, |app| app.socket.as_os_str()),
      OsStr::new(code),
    ];
    for field in fields {
      self.input.write_all(field.as_bytes()).await?;
      self.input.write_all(b"\0").await?;
    }
    let kind = match self.output.read_u8().await {
      Ok(kind) => kind,
      // `exit` and `exec` are real Bash operations, not intercepted syntax.
      Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => {
        // An exec closes the driver before the replacement exits. Keep this
        // call (including its broker and budget) until the kernel reports exit.
        drop(self.pidfd.readable().await?);
        return Ok(None);
      }
      Err(error) => return Err(error),
    };
    let mut digits = [0; 3];
    self.output.read_exact(&mut digits).await?;
    if !digits.iter().all(u8::is_ascii_digit) {
      return Err(io::Error::other("invalid Bash completion status"));
    }
    let code = digits
      .into_iter()
      .fold(0, |acc, digit| acc * 10 + i32::from(digit - b'0'));
    match kind {
      b'E' if code <= 255 => Ok(Some(Reply::Exit(ExitStatus::from_raw(code << 8)))),
      b'D' => Ok(Some(Reply::DirectoryFailed)),
      _ => Err(io::Error::other("invalid Bash completion frame")),
    }
  }

  /// Only after the call's command channel is revoked, ask the supervisor for
  /// a descendant-free boundary or the interpreter's actual wait status.
  pub(super) async fn clean(&mut self) -> io::Result<Option<ExitStatus>> {
    let control = self.control.as_mut().expect("live supervisor control");
    control.write_u8(CLEAN).await?;
    match control.read_u8().await? {
      KEPT => Ok(None),
      EXITED => Ok(Some(ExitStatus::from_raw(control.read_i32().await?))),
      _ => Err(io::Error::other("invalid resident-shell supervisor reply")),
    }
  }

  pub(super) fn close(&mut self) {
    drop(self.control.take());
  }

  pub(super) async fn stop(mut self) {
    self.close();
    let _ = tokio::time::timeout(super::super::DRAIN_GRACE, self.helper.wait()).await;
  }

  pub(super) fn cwd(&mut self) -> io::Result<PathBuf> {
    if self.helper.try_wait()?.is_some() {
      return Err(io::Error::new(
        io::ErrorKind::BrokenPipe,
        "shell supervisor exited",
      ));
    }
    let link = PathBuf::from(format!("/proc/{}/cwd", self.pid));
    let cwd = fs::read_link(&link)?;
    let actual = fs::metadata(link)?;
    let named = fs::metadata(&cwd)?;
    if actual.dev() != named.dev() || actual.ino() != named.ino() {
      return Err(io::Error::new(
        io::ErrorKind::NotFound,
        "working directory was replaced",
      ));
    }
    Ok(cwd)
  }
}

fn duplicate(fd: RawFd) -> io::Result<OwnedFd> {
  // SAFETY: the caller owns fd until fcntl has obtained an independent copy.
  let copy = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, SHELL_OUTPUT_FD + 1) };
  if copy < 0 {
    return Err(io::Error::last_os_error());
  }
  // SAFETY: fcntl returned a new open descriptor.
  Ok(unsafe { OwnedFd::from_raw_fd(copy) })
}

/// One pair of private FIFOs per invocation. Keep a writer open until Bash
/// completes or dies, so a reader can distinguish 'not started' from EOF.
pub(super) struct Outputs {
  dir: PathBuf,
  out: PathBuf,
  err: PathBuf,
  _keep: Option<[pipe::Sender; 2]>,
}

impl Outputs {
  pub(super) fn open() -> io::Result<(Self, [pipe::Receiver; 2])> {
    let dir = std::path::absolute(std::env::temp_dir())?
      .join(format!("weaved-shell-{}", uuid::Uuid::new_v4()));
    DirBuilder::new().mode(0o700).create(&dir)?;
    let mut outputs = Self {
      out: dir.join("out"),
      err: dir.join("err"),
      dir,
      _keep: None,
    };
    for path in [&outputs.out, &outputs.err] {
      let name = CString::new(path.as_os_str().as_bytes())?;
      // SAFETY: name is a valid C string for the duration of the call.
      if unsafe { libc::mkfifo(name.as_ptr(), 0o600) } == -1 {
        return Err(io::Error::last_os_error());
      }
    }
    let out = pipe::OpenOptions::new().open_receiver(&outputs.out)?;
    let err = pipe::OpenOptions::new().open_receiver(&outputs.err)?;
    let out_keep = pipe::OpenOptions::new().open_sender(&outputs.out)?;
    let err_keep = pipe::OpenOptions::new().open_sender(&outputs.err)?;
    outputs._keep = Some([out_keep, err_keep]);
    Ok((outputs, [out, err]))
  }
}

impl Drop for Outputs {
  fn drop(&mut self) {
    let _ = fs::remove_file(&self.out);
    let _ = fs::remove_file(&self.err);
    let _ = fs::remove_dir(&self.dir);
  }
}
