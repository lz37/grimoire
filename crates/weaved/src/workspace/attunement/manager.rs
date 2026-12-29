use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::workspace::EnvironmentSource;

use super::{
  REASON_ENVIRONMENT_INVALID, REASON_ENVIRONMENT_TIMEOUT, budget, invalid, source_name,
  unsupported, untrusted,
};
use crate::config::EnvironmentConfig;

const MAX_EXPORT_BYTES: usize = 4 * 1024 * 1024;
const MAX_DIAGNOSTIC_BYTES: usize = 4096;
const POLL_INTERVAL: Duration = Duration::from_millis(10);
const REAP_GRACE: Duration = Duration::from_millis(100);

type PipeResult = std::io::Result<(Vec<u8>, bool)>;

pub(super) struct Output {
  pub stdout: Vec<u8>,
  pub timeout_ms: u64,
}

/// Run the selected manager and read its bounded JSON export.
///
/// The manager's process tree stays owned until both pipe readers settle, and
/// the same deadline bounds the leader, stdout and stderr. A leader that exits
/// while a descendant still holds either pipe therefore times out instead of
/// blocking activation forever.
pub(super) fn run(
  root: &Path,
  source: EnvironmentSource,
  config: &EnvironmentConfig,
  requested_timeout: Option<u64>,
  request_deadline: Option<Duration>,
) -> Result<Output, ProtocolError> {
  if source == EnvironmentSource::Direnv && !cfg!(target_os = "linux") {
    return Err(unsupported(
      source,
      "direnv resolution is only implemented on Linux in this build",
    ));
  }
  let timeout_ms = budget(config, source, requested_timeout, request_deadline);
  let name = match source {
    EnvironmentSource::Direnv => "direnv",
    EnvironmentSource::Mise => "mise",
    EnvironmentSource::Native => {
      return Err(invalid(
        Some(source),
        "native environment performs no manager export",
      ));
    }
  };
  let bin = match config.bin(source) {
    Some(path) => path.to_string(),
    None => find_program(name)
      .map(|path| path.to_string_lossy().into_owned())
      .ok_or_else(|| {
        unsupported(
          source,
          format!("{name} is enabled but its executable is not on PATH"),
        )
      })?,
  };

  let mut command = Command::new(&bin);
  command
    .current_dir(root)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
  match source {
    EnvironmentSource::Direnv => {
      command
        .arg("export")
        .arg("json")
        .env("DIRENV_LOG_FORMAT", "");
    }
    EnvironmentSource::Mise => {
      command.arg("env").arg("--json");
      // `mise env` must never answer its trust prompt, trust a config because
      // this process inherited CI, or install a tool as a side effect of open.
      command.env("MISE_AUTO_INSTALL", "false");
      command.env("MISE_NO_HOOKS", "1");
      for key in [
        "CI",
        "GITHUB_ACTIONS",
        "GITLAB_CI",
        "CIRCLECI",
        "TRAVIS",
        "BUILDKITE",
        "TF_BUILD",
        "JENKINS_URL",
        "TEAMCITY_VERSION",
        "APPVEYOR",
        "DRONE",
        "BITBUCKET_BUILD_NUMBER",
        "CODEBUILD_BUILD_ID",
        "AZURE_PIPELINES",
        "MISE_YES",
      ] {
        command.env_remove(key);
      }
    }
    EnvironmentSource::Native => {}
  }
  #[cfg(unix)]
  {
    use std::os::unix::process::CommandExt;
    command.process_group(0);
  }
  let mut child = command.spawn().map_err(|error| {
    unsupported(source, format!("cannot start {name} at {bin}: {error}")).with_data(json!({
      "reason": super::REASON_ENVIRONMENT_UNSUPPORTED,
      "source": source_name(source),
      "bin": bin,
      "os_error": error.raw_os_error(),
    }))
  })?;
  let tree = Tree::attach(&child);
  let stdout = child.stdout.take().expect("stdout is piped");
  let stderr = child.stderr.take().expect("stderr is piped");
  let (stdout_tx, stdout_rx) = mpsc::sync_channel::<PipeResult>(1);
  let stdout_thread = thread::spawn(move || {
    let _ = stdout_tx.send(drain(stdout));
  });
  let (stderr_tx, stderr_rx) = mpsc::sync_channel::<PipeResult>(1);
  let stderr_thread = thread::spawn(move || {
    let _ = stderr_tx.send(drain(stderr));
  });

  let deadline = Instant::now() + Duration::from_millis(timeout_ms);
  let mut status = None;
  let mut stdout_result: Option<PipeResult> = None;
  let mut stderr_result: Option<PipeResult> = None;
  let mut stopped_failed_tree = false;
  loop {
    if status.is_none() {
      match child.try_wait() {
        Ok(Some(exit)) => status = Some(exit),
        Ok(None) => {}
        Err(error) => {
          tree.terminate(&mut child);
          reap_bounded(&mut child);
          return Err(invalid(
            Some(source),
            format!("cannot wait for {name}: {error}"),
          ));
        }
      }
    }
    if stdout_result.is_none() {
      stdout_result = poll(&stdout_rx);
    }
    if stderr_result.is_none() {
      stderr_result = poll(&stderr_rx);
    }
    if status.as_ref().is_some_and(|exit| !exit.success()) && !stopped_failed_tree {
      // A failed manager has no export worth waiting for; stop its descendants
      // so an inherited pipe cannot turn the failure into an indefinite join.
      stopped_failed_tree = true;
      tree.terminate(&mut child);
    }
    if status.is_some() && stdout_result.is_some() && stderr_result.is_some() {
      break;
    }
    if Instant::now() >= deadline {
      tree.terminate(&mut child);
      reap_bounded(&mut child);
      return Err(
        ProtocolError::new(
          ErrorCode::EnvironmentTimeout,
          format!("{name} did not finish within {timeout_ms} ms"),
        )
        .with_data(json!({
          "reason": REASON_ENVIRONMENT_TIMEOUT,
          "source": source_name(source),
          "timeout_ms": timeout_ms,
          "root": crate::fs::path::display(root),
          "hint": "raise open.timeout_ms only up to the node limit",
        })),
      );
    }
    let remaining = deadline.saturating_duration_since(Instant::now());
    thread::sleep(POLL_INTERVAL.min(remaining));
  }

  // Settlement finished within the deadline: release any descendant that
  // outlived the manager without keeping a pipe open.
  tree.terminate(&mut child);
  if stdout_thread.join().is_err() {
    return Err(invalid(
      Some(source),
      format!("the {name} stdout reader panicked"),
    ));
  }
  if stderr_thread.join().is_err() {
    return Err(invalid(
      Some(source),
      format!("the {name} stderr reader panicked"),
    ));
  }
  let status = status.expect("the settlement loop saw the manager exit");
  let (stdout, stdout_too_large) = stdout_result
    .expect("the settlement loop received stdout")
    .map_err(|error| invalid(Some(source), format!("cannot read {name} stdout: {error}")))?;
  let (stderr, _) = stderr_result
    .expect("the settlement loop received stderr")
    .map_err(|error| invalid(Some(source), format!("cannot read {name} stderr: {error}")))?;
  if stdout_too_large {
    return Err(invalid(
      Some(source),
      format!("{name} exported more than {MAX_EXPORT_BYTES} bytes"),
    ));
  }
  if !status.success() {
    let stderr = String::from_utf8_lossy(&stderr);
    let diagnostic = diagnostic(&stderr);
    if is_untrusted(&diagnostic, source) {
      return Err(untrusted(source, root, &diagnostic));
    }
    return Err(
      ProtocolError::new(
        ErrorCode::EnvironmentInvalid,
        format!("{name} failed with {}: {}", status, diagnostic),
      )
      .with_data(json!({
        "reason": REASON_ENVIRONMENT_INVALID,
        "source": source_name(source),
        "root": crate::fs::path::display(root),
        "exit": status.code(),
        "stderr": diagnostic,
      })),
    );
  }
  if stdout.len() > MAX_EXPORT_BYTES {
    return Err(invalid(
      Some(source),
      format!("{name} exported more than {MAX_EXPORT_BYTES} bytes"),
    ));
  }
  Ok(Output { stdout, timeout_ms })
}

fn poll(rx: &Receiver<PipeResult>) -> Option<PipeResult> {
  match rx.try_recv() {
    Ok(result) => Some(result),
    Err(TryRecvError::Empty) => None,
    Err(TryRecvError::Disconnected) => Some(Err(std::io::Error::other(
      "the pipe reader ended without a result",
    ))),
  }
}

fn reap_bounded(child: &mut Child) {
  let until = Instant::now() + REAP_GRACE;
  loop {
    match child.try_wait() {
      Ok(Some(_)) | Err(_) => return,
      Ok(None) if Instant::now() >= until => return,
      Ok(None) => thread::sleep(POLL_INTERVAL),
    }
  }
}

#[cfg(unix)]
struct Tree {
  pgid: i32,
}

#[cfg(unix)]
impl Tree {
  fn attach(child: &Child) -> Self {
    Self {
      pgid: child.id() as i32,
    }
  }

  fn terminate(&self, child: &mut Child) {
    // The child leads its own group. Keeping the group id lets a timeout kill
    // descendants that inherited a pipe even after the leader was reaped.
    // SAFETY: kill(2) with a negative pid signals that process group only.
    unsafe {
      libc::kill(-self.pgid, libc::SIGKILL);
    }
    let _ = child.kill();
  }
}

#[cfg(windows)]
struct Tree {
  job: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
impl Tree {
  fn attach(child: &Child) -> Self {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{
      AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
      JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
      SetInformationJobObject,
    };
    use windows_sys::Win32::System::Threading::{
      OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    // SAFETY: null attributes and name create an unnamed job object owned here.
    let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if job.is_null() {
      return Self {
        job: std::ptr::null_mut(),
      };
    }
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: the job handle is live and limits is a valid aligned structure.
    let configured = unsafe {
      SetInformationJobObject(
        job,
        JobObjectExtendedLimitInformation,
        (&raw const limits).cast(),
        std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
      )
    };
    if configured == 0 {
      // SAFETY: the handle came from CreateJobObjectW and is not used after.
      unsafe {
        let _ = CloseHandle(job);
      }
      return Self {
        job: std::ptr::null_mut(),
      };
    }
    // Opening by pid avoids depending on an unexposed std thread handle; the
    // returned process handle is closed right after assignment.
    // SAFETY: child has been spawned and the pid is still owned by this Child.
    let process = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, child.id()) };
    let assigned = if process.is_null() {
      0
    } else {
      // SAFETY: both handles are live; assignment duplicates nothing.
      let assigned = unsafe { AssignProcessToJobObject(job, process) };
      // SAFETY: process came from OpenProcess and is not used after.
      unsafe {
        let _ = CloseHandle(process);
      }
      assigned
    };
    if assigned == 0 {
      // SAFETY: closing the job does not affect the child when assignment failed.
      unsafe {
        let _ = CloseHandle(job);
      }
      return Self {
        job: std::ptr::null_mut(),
      };
    }
    Self { job }
  }

  fn terminate(&self, child: &mut Child) {
    if !self.job.is_null() {
      // SAFETY: the job handle remains owned and valid until Drop.
      unsafe {
        let _ = windows_sys::Win32::System::JobObjects::TerminateJobObject(self.job, 1);
      }
    } else {
      let pid = child.id().to_string();
      let _ = Command::new("taskkill")
        .args(["/PID", &pid, "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    }
    let _ = child.kill();
  }
}

#[cfg(windows)]
impl Drop for Tree {
  fn drop(&mut self) {
    if !self.job.is_null() {
      // SAFETY: the job handle is owned by this Tree and closed once.
      unsafe {
        let _ = windows_sys::Win32::Foundation::CloseHandle(self.job);
      }
    }
  }
}

#[cfg(not(any(unix, windows)))]
struct Tree;

#[cfg(not(any(unix, windows)))]
impl Tree {
  fn attach(_child: &Child) -> Self {
    Self
  }

  fn terminate(&self, child: &mut Child) {
    let _ = child.kill();
  }
}

fn is_untrusted(stderr: &str, source: EnvironmentSource) -> bool {
  let lower = stderr.to_ascii_lowercase();
  match source {
    EnvironmentSource::Direnv => {
      lower.contains("blocked")
        || lower.contains("not allowed")
        || lower.contains("direnv allow")
        || lower.contains("is not allowed")
    }
    EnvironmentSource::Mise => {
      lower.contains("not trusted") || lower.contains("untrusted") || lower.contains("mise trust")
    }
    EnvironmentSource::Native => false,
  }
}

fn diagnostic(stderr: &str) -> String {
  let trimmed = stderr.trim();
  if trimmed.len() <= MAX_DIAGNOSTIC_BYTES {
    return trimmed.to_string();
  }
  let mut end = MAX_DIAGNOSTIC_BYTES;
  while !trimmed.is_char_boundary(end) {
    end -= 1;
  }
  format!("{}…", &trimmed[..end])
}

/// Drain one pipe while the child runs. Keeping a bounded prefix means a broken
/// manager cannot grow this process's memory, while the pipe is still read to
/// EOF so the child never blocks on a full pipe.
fn drain(mut reader: impl Read) -> std::io::Result<(Vec<u8>, bool)> {
  let mut out = Vec::new();
  let mut too_large = false;
  let mut buffer = [0u8; 8192];
  loop {
    let read = reader.read(&mut buffer)?;
    if read == 0 {
      return Ok((out, too_large));
    }
    let room = MAX_EXPORT_BYTES.saturating_sub(out.len());
    if room == 0 {
      too_large = true;
      continue;
    }
    let keep = room.min(read);
    out.extend_from_slice(&buffer[..keep]);
    if keep < read {
      too_large = true;
    }
  }
}

fn find_program(name: &str) -> Option<PathBuf> {
  let path = std::env::var_os("PATH")?;
  let directories: Vec<PathBuf> = std::env::split_paths(&path).collect();
  #[cfg(windows)]
  {
    let extensions: Vec<String> = std::env::var("PATHEXT")
      .ok()
      .map(|value| {
        value
          .split(';')
          .filter(|extension| !extension.is_empty())
          .map(str::to_string)
          .collect()
      })
      .filter(|extensions: &Vec<String>| !extensions.is_empty())
      .unwrap_or_else(|| {
        [".COM", ".EXE", ".BAT", ".CMD"]
          .into_iter()
          .map(str::to_string)
          .collect()
      });
    find_program_in(name, &directories, &extensions, true)
  }
  #[cfg(not(windows))]
  {
    find_program_in(name, &directories, &[], false)
  }
}

/// The search both platforms share, with Windows `PATHEXT` expansion separated
/// so a test on any platform can exercise the case-insensitive suffix rule.
pub(super) fn find_program_in(
  name: &str,
  directories: &[PathBuf],
  extensions: &[String],
  windows: bool,
) -> Option<PathBuf> {
  if !windows {
    return directories
      .iter()
      .map(|directory| directory.join(name))
      .find(|candidate| candidate.is_file());
  }
  let has_extension = Path::new(name).extension().is_some();
  for directory in directories {
    if has_extension {
      let candidate = directory.join(name);
      if candidate.is_file() {
        return Some(candidate);
      }
      continue;
    }
    let mut candidates: Vec<PathBuf> = extensions
      .iter()
      .map(|extension| {
        let suffix = if extension.starts_with('.') {
          extension.clone()
        } else {
          format!(".{extension}")
        };
        directory.join(format!("{name}{suffix}"))
      })
      .collect();
    candidates.push(directory.join(name));
    if let Some(found) = candidates.into_iter().find(|candidate| candidate.is_file()) {
      return Some(found);
    }
  }
  None
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::test_support;

  #[test]
  fn windows_program_search_expands_pathext_and_rejects_other_names() {
    let dir = test_support::temp_dir("attunement-pathext");
    let exe = dir.join("mise.EXE");
    std::fs::write(&exe, b"fake").unwrap();
    let extensions = vec![".COM".to_string(), ".EXE".to_string()];
    assert_eq!(
      find_program_in("mise", std::slice::from_ref(&dir), &extensions, true),
      Some(exe)
    );
    assert_eq!(
      find_program_in("direnv", std::slice::from_ref(&dir), &extensions, true),
      None
    );
    assert_eq!(
      find_program_in("mise", std::slice::from_ref(&dir), &[], false),
      None,
      "Unix lookup is exact and does not append PATHEXT"
    );
  }

  #[test]
  fn mise_refuses_untrusted_config_and_is_not_mistaken_for_direnv() {
    assert!(is_untrusted(
      "Config files in /work are not trusted",
      EnvironmentSource::Mise
    ));
    assert!(is_untrusted(
      "direnv: error /work/.envrc is blocked. Run `direnv allow`",
      EnvironmentSource::Direnv
    ));
    assert!(!is_untrusted("permission denied", EnvironmentSource::Mise));
  }

  #[test]
  fn diagnostics_are_bounded_without_breaking_utf8() {
    let long = format!("{}é", "x".repeat(MAX_DIAGNOSTIC_BYTES));
    let diagnostic = diagnostic(&long);
    assert!(diagnostic.len() <= MAX_DIAGNOSTIC_BYTES + '…'.len_utf8());
    assert!(diagnostic.ends_with('…'));
  }
}
