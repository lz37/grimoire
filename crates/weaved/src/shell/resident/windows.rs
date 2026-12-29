//! One Windows interpreter and its control pipe. Standard input is the null
//! device; neither input to a program nor its output can become a driver frame.

#[path = "windows/job.rs"]
mod job;

use std::io;
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use magehand::Injection;
use process_wrap::tokio::{ChildWrapper, CommandWrap};
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};
use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
use windows_sys::Win32::System::Pipes::GetNamedPipeClientProcessId;

use super::{CommandChannel, Environment, MageHand, Reply};
use crate::process::{configure_tree, job_handle, wait_leader, wait_tree};
use crate::shell::powershell;

const BOOTSTRAP: &str = include_str!("windows/bootstrap.ps1");
const DRIVER: &str = include_str!("windows/driver.cs");
const PIPE_NAME: &str = "WEAVED_RESIDENT_PIPE";
const MAX_PATH_BYTES: usize = 3 * 32_767;
const READ_CHUNK: usize = 16 * 1024;

pub(super) struct Process {
  child: Box<dyn ChildWrapper>,
  control: Option<NamedPipeServer>,
  pid: u32,
  cwd: PathBuf,
  exiting: bool,
}

impl Process {
  pub(super) async fn start(
    program: &Path,
    workdir: &Path,
    environment: &Environment,
  ) -> io::Result<Self> {
    let pipe = format!("weaved-resident-{}", uuid::Uuid::new_v4());
    let mut control = ServerOptions::new()
      .first_pipe_instance(true)
      .reject_remote_clients(true)
      .create(format!(r"\\.\pipe\{pipe}"))?;
    let mut command = CommandWrap::with_new(program, |command| {
      command
        .current_dir(workdir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .env_clear();
      for (key, value) in super::super::base_env() {
        if !environment.is_unset(&key) {
          command.env(key, value);
        }
      }
      command
        .envs(&environment.env)
        .env_remove(magehand::TARGETCALL_BIN_ENV)
        .env_remove(magehand::TARGETCALL_SOCKET_ENV)
        .env(PIPE_NAME, &pipe);
      let restore_path = powershell::snapshot_configured_path(command, environment);
      command.args([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        bootstrap_command(restore_path),
      ]);
    });
    configure_tree(&mut command, false);
    let mut child = command.spawn()?;
    let pid = child.id().expect("unreaped interpreter has a pid");
    tokio::select! {
      result = control.connect() => result?,
      exit = wait_leader(&mut *child) => return Err(io::Error::other(format!(
        "PowerShell exited before connecting to its resident driver: {}", exit?
      ))),
    }
    verify_client(&control, pid)?;
    write_field(&mut control, DRIVER).await?;
    match control.read_u8().await {
      Ok(b'R') => {}
      Ok(b'F') => {
        return Err(io::Error::other(format!(
          "cannot initialize the PowerShell resident driver: {}",
          read_text(&mut control).await?
        )));
      }
      Ok(_) => return Err(io::Error::other("invalid PowerShell readiness frame")),
      Err(error) => {
        return Err(io::Error::new(
          error.kind(),
          format!("PowerShell resident driver did not start: {error}"),
        ));
      }
    }
    Ok(Self {
      child,
      control: Some(control),
      pid,
      cwd: workdir.to_path_buf(),
      exiting: false,
    })
  }

  pub(super) fn activate(&self, bridge: MageHand) -> CommandChannel {
    bridge.activate(&*self.child)
  }

  pub(super) async fn evaluate(
    &mut self,
    outputs: &mut Outputs,
    workdir: Option<&Path>,
    injection: Option<&Injection>,
    code: &str,
  ) -> io::Result<Option<Reply>> {
    let control = self.control.as_mut().expect("live resident control pipe");
    let workdir = workdir.map(directory_for_driver).transpose()?;
    write_field(control, workdir.as_deref().unwrap_or("")).await?;
    for path in [
      injection.map(|i| &i.bin_dir),
      injection.map(|i| &i.executable),
      injection.map(|i| &i.socket),
    ] {
      let value = match path {
        Some(path) => path.to_str().ok_or_else(|| {
          io::Error::new(
            io::ErrorKind::InvalidInput,
            "the command bridge path is not Unicode",
          )
        })?,
        None => "",
      };
      write_field(control, value).await?;
    }
    write_field(control, code).await?;
    let mut buffer = [0; READ_CHUNK];
    loop {
      let kind = match control.read_u8().await {
        Ok(kind) => kind,
        Err(error)
          if matches!(
            error.kind(),
            io::ErrorKind::UnexpectedEof | io::ErrorKind::BrokenPipe
          ) =>
        {
          self.exiting = true;
          return Ok(None);
        }
        Err(error) => return Err(error),
      };
      match kind {
        b'O' | b'E' => {
          let output = if kind == b'O' {
            &mut outputs.0[0]
          } else {
            &mut outputs.0[1]
          };
          let mut left = control.read_u32_le().await? as usize;
          while left > 0 {
            let take = left.min(buffer.len());
            control.read_exact(&mut buffer[..take]).await?;
            output.write_all(&buffer[..take]).await?;
            left -= take;
          }
        }
        b'S' | b'X' => {
          let status = ExitStatus::from_raw(control.read_u32_le().await?);
          self.cwd = PathBuf::from(read_text(control).await?);
          self.exiting = kind == b'X';
          return Ok(Some(Reply::Exit(status)));
        }
        b'D' => return Ok(Some(Reply::DirectoryFailed)),
        _ => return Err(io::Error::other("invalid PowerShell driver frame")),
      }
    }
  }

  /// Call only after revoking this turn's bridge. The driver stops in-process
  /// jobs and detaches its console before we reap all OS descendants.
  pub(super) async fn clean(&mut self) -> io::Result<Option<ExitStatus>> {
    if self.exiting || self.child.inner_mut().try_wait()?.is_some() {
      let status = wait_leader(&mut *self.child).await?;
      self.close();
      wait_tree(&mut *self.child, super::super::DRAIN_GRACE).await?;
      return Ok(Some(status));
    }
    let control = self.control.as_mut().expect("live resident control pipe");
    control.write_u8(b'C').await?;
    match control.read_u8().await? {
      b'K' => {}
      b'F' => return Err(io::Error::other("PowerShell could not clean up its turn")),
      _ => return Err(io::Error::other("invalid PowerShell cleanup reply")),
    }
    job::stop_descendants(job_handle(&*self.child), self.pid).await?;
    self.child.inner_mut().try_wait()
  }

  pub(super) fn cwd(&mut self) -> io::Result<PathBuf> {
    if self.child.inner_mut().try_wait()?.is_some() {
      return Err(io::Error::other("the PowerShell interpreter exited"));
    }
    let cwd = std::fs::canonicalize(&self.cwd)?;
    if !cwd.is_dir() {
      return Err(io::Error::other(
        "the PowerShell working directory is unavailable",
      ));
    }
    Ok(cwd)
  }

  pub(super) fn close(&mut self) {
    if self.control.take().is_some() {
      let _ = self.child.start_kill();
    }
  }

  pub(super) async fn stop(mut self) {
    self.close();
    let _ = wait_tree(&mut *self.child, super::super::DRAIN_GRACE).await;
  }
}

fn bootstrap_command(restore_path: bool) -> &'static str {
  use std::sync::LazyLock;

  static DEFAULT: LazyLock<String> = LazyLock::new(|| encode_bootstrap(""));
  static RESTORE_PATH: LazyLock<String> =
    LazyLock::new(|| encode_bootstrap(powershell::RESTORE_PATH));
  if restore_path {
    &RESTORE_PATH
  } else {
    &DEFAULT
  }
}

fn encode_bootstrap(prelude: &str) -> String {
  let utf16: Vec<u8> = prelude
    .encode_utf16()
    .chain(BOOTSTRAP.encode_utf16())
    .flat_map(u16::to_le_bytes)
    .collect();
  STANDARD.encode(utf16)
}

fn directory_for_driver(path: &Path) -> io::Result<String> {
  if path.to_str().is_none() {
    return Err(io::Error::new(
      io::ErrorKind::InvalidInput,
      "PowerShell cannot address this working directory as Unicode",
    ));
  }
  Ok(crate::fs::path::display(path))
}

fn verify_client(control: &NamedPipeServer, expected: u32) -> io::Result<()> {
  let mut actual = 0;
  // SAFETY: the server handle and the destination are live for the call.
  if unsafe { GetNamedPipeClientProcessId(control.as_raw_handle(), &mut actual) } == 0 {
    return Err(io::Error::last_os_error());
  }
  if actual != expected {
    return Err(io::Error::new(
      io::ErrorKind::PermissionDenied,
      "unexpected client on the resident PowerShell pipe",
    ));
  }
  Ok(())
}

async fn write_field(pipe: &mut NamedPipeServer, text: &str) -> io::Result<()> {
  let length = u32::try_from(text.len())
    .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))?;
  pipe.write_u32_le(length).await?;
  pipe.write_all(text.as_bytes()).await
}

async fn read_text(pipe: &mut NamedPipeServer) -> io::Result<String> {
  let size = pipe.read_u32_le().await? as usize;
  if size > MAX_PATH_BYTES {
    return Err(io::Error::other("oversized PowerShell driver message"));
  }
  let mut bytes = vec![0; size];
  pipe.read_exact(&mut bytes).await?;
  String::from_utf8(bytes).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

/// Two bounded channels for this turn's bytes, separate from command input.
pub(super) struct Outputs([DuplexStream; 2]);

impl Outputs {
  pub(super) fn open() -> io::Result<(Self, [DuplexStream; 2])> {
    let (stdout, out) = tokio::io::duplex(READ_CHUNK);
    let (stderr, err) = tokio::io::duplex(READ_CHUNK);
    Ok((Self([out, err]), [stdout, stderr]))
  }
}

#[cfg(test)]
#[path = "windows/tests.rs"]
mod tests;
