//! Native process trees. The child handle reaps the leader; the tree handle can
//! terminate descendants even while that wait is in progress.

use std::io;
use std::process::ExitStatus;

use process_wrap::tokio::{ChildWrapper, CommandWrap, KillOnDrop};
#[cfg(windows)]
use process_wrap::tokio::{CreationFlags, JobObject, JobObjectChild, JobObjectHandle};
#[cfg(unix)]
use process_wrap::tokio::{ProcessGroup, ProcessSession};

/// Services own their children through transport teardown.
pub(crate) fn configure_service(command: &mut CommandWrap) {
  configure_tree(command, false);
  #[cfg(not(windows))]
  command.wrap(KillOnDrop);
}

/// A bridged Unix shell needs a session, not just a process group. On Windows
/// assignment to the job happens before the child runs, and the kernel closes
/// the tree even if the daemon exits without unwinding.
pub(crate) fn configure_tree(command: &mut CommandWrap, isolated_session: bool) {
  #[cfg(unix)]
  if isolated_session {
    command.wrap(ProcessSession);
  } else {
    command.wrap(ProcessGroup::leader());
  }
  #[cfg(windows)]
  {
    // Win32 CREATE_NO_WINDOW: services and shells use pipes, not a console.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let _ = isolated_session;
    command
      .wrap(CreationFlags(CREATE_NO_WINDOW))
      .wrap(KillOnDrop)
      .wrap(JobObject);
  }
  #[cfg(not(any(unix, windows)))]
  let _ = (command, isolated_session);
}

/// Reap the leader without waiting for descendants that might still own pipes.
/// The wrapper remains alive, so its tree can still be terminated afterwards.
pub(crate) async fn wait_leader(child: &mut dyn ChildWrapper) -> io::Result<ExitStatus> {
  child.inner_mut().wait().await
}

/// Confirm that the Windows tree, not just the leader, has exited.
#[cfg(windows)]
pub(crate) async fn wait_tree(
  child: &mut dyn ChildWrapper,
  grace: std::time::Duration,
) -> io::Result<ExitStatus> {
  tokio::time::timeout(grace, child.wait())
    .await
    .map_err(|error| io::Error::new(io::ErrorKind::TimedOut, error))?
}

/// A Windows process path is either fully absolute or relative to an explicit
/// directory. Drive-relative and root-relative paths depend on ambient state.
#[cfg(windows)]
pub(crate) fn windows_location(raw: &str) -> io::Result<&std::path::Path> {
  use std::path::{Component, Path};

  crate::fs::path::validate_windows_components(raw)
    .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error.message))?;
  let path = Path::new(raw);
  if !path.is_absolute()
    && (path.has_root() || matches!(path.components().next(), Some(Component::Prefix(_))))
  {
    return Err(io::Error::new(
      io::ErrorKind::InvalidInput,
      format!("Windows process path depends on a current drive: {raw}"),
    ));
  }
  Ok(path)
}

/// Resolve a configured Windows program against its intended working directory.
/// A bare name still uses executable lookup rather than a workspace-relative file.
#[cfg(windows)]
pub(crate) fn windows_program<'a>(
  raw: &'a str,
  directory: &std::path::Path,
) -> io::Result<std::borrow::Cow<'a, std::path::Path>> {
  use std::borrow::Cow;

  let path = windows_location(raw)?;
  if !path.is_absolute() && raw.contains(['/', '\\']) {
    Ok(Cow::Owned(directory.join(path)))
  } else {
    Ok(Cow::Borrowed(path))
  }
}

/// The native job identity, not the interpreter's PID. A Windows command
/// bridge can use this handle to verify a pipe client's job membership.
#[cfg(windows)]
pub(crate) fn job_handle(child: &dyn ChildWrapper) -> &JobObjectHandle {
  (child as &dyn std::any::Any)
    .downcast_ref::<JobObjectChild>()
    .expect("a child launched by configure_tree belongs to a job")
    .job_handle()
}

/// A stop handle independent of the supervised child's wait and pipes.
#[derive(Debug, Default)]
pub(crate) struct Tree {
  #[cfg(unix)]
  group: Option<i32>,
  #[cfg(unix)]
  terminating: bool,
  #[cfg(windows)]
  job: Option<JobObjectHandle>,
}

impl Tree {
  pub(crate) fn new(child: &dyn ChildWrapper) -> Self {
    #[cfg(unix)]
    {
      Self {
        group: child.id().map(|pid| -(pid as i32)),
        terminating: false,
      }
    }
    #[cfg(windows)]
    {
      Self {
        job: Some(job_handle(child).clone()),
      }
    }
    #[cfg(not(any(unix, windows)))]
    {
      let _ = child;
      Self {}
    }
  }

  /// Request a stop once. Only the Unix SIGTERM path needs an escalation timer.
  pub(crate) fn terminate(&mut self) -> bool {
    #[cfg(unix)]
    if let Some(group) = self.group
      && !self.terminating
    {
      self.terminating = true;
      // SAFETY: a negative PID addresses a process group; no memory is passed.
      unsafe { libc::kill(group, libc::SIGTERM) };
      return true;
    }
    #[cfg(windows)]
    self.kill();
    false
  }

  /// End the entire tree, even if the leader has already exited.
  pub(crate) fn kill(&mut self) {
    #[cfg(unix)]
    {
      if let Some(group) = self.group.take() {
        // SAFETY: a negative PID addresses a process group; no memory is passed.
        unsafe { libc::kill(group, libc::SIGKILL) };
      }
      self.terminating = false;
    }
    #[cfg(windows)]
    if let Some(job) = self.job.take() {
      let _ = job.terminate(1);
    }
  }

  /// Forget the tree after settlement; never reuse a numeric group ID later.
  pub(crate) fn disarm(&mut self) {
    #[cfg(unix)]
    {
      self.group = None;
      self.terminating = false;
    }
    #[cfg(windows)]
    {
      self.job = None;
    }
  }
}

impl Drop for Tree {
  fn drop(&mut self) {
    self.kill();
  }
}

#[cfg(all(windows, test))]
mod tests;
