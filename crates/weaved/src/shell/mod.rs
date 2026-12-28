//! Foreground shells keep link-local Agent state on capable Linux nodes.
//! One-shot invocations and registered jobs keep separate process lifetimes.
//!
//! Four rules shape this module:
//!
//! * **No inherited environment.** The child starts with an empty environment
//!   plus the documented basics ([`BASE_ENV`]); project activation stays the
//!   command's job (`direnv exec`, `nix develop -c`, ...).
//! * **The result is the node's, and memory comes first.** Output is folded as it
//!   arrives into one [`Stream`] per command: a result that stays within its
//!   inline budget is answered whole and never touches the disk, and one that
//!   crosses it becomes a JSONL file under `<state-dir>/streams/` that
//!   `result.read` pages later. `shell.start` creates that file before the first
//!   byte, so a job is readable while it runs; `shell.run` creates it only when it
//!   has to.
//! * **One process tree.** Every child is spawned through `process-wrap`: the
//!   leader of its own process group on Unix, the root of its own job object on
//!   Windows. A stop signals the whole group (SIGTERM, then SIGKILL once the job's
//!   grace has passed), and the guard owning the group also kills on drop: a link
//!   that dies mid-command leaves no orphan behind. A background job outlives the
//!   link on purpose, so its group is owned by the job record, where a kill and the
//!   attach it raced meet under one lock.
//! * **The command budget is not the transport budget.** `timeout_ms` kills the
//!   command and reports what it printed; `request.deadline_ms` is the caller's
//!   backstop and is answered with the plain `timeout` of the dispatcher. A
//!   background job has no command budget: it runs until it ends or is killed.
//!
//! `workdir` is a target-native path unless the request names a `workspace`, in
//! which case it is relative to that registered root; an omitted workdir is `.`
//! in a workspace and the executing node's own default outside one. Either way
//! it is resolved once before the process starts, and the result carries no
//! workspace field: the shell result describes the process, not the association.

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use futures_util::future::BoxFuture;
use magehand::{Channel as CommandChannel, MageHand};
#[cfg(windows)]
use process_wrap::tokio::JobObject;
use process_wrap::tokio::{ChildWrapper, CommandWrap};
#[cfg(unix)]
use process_wrap::tokio::{ProcessGroup, ProcessSession};
use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::frame::ShellInfo;
use sigil_protocol::rpc::command::ShellCommands;
use sigil_protocol::rpc::job::{JobKillParams, JobStatus};
use sigil_protocol::rpc::result::Facts;
use sigil_protocol::rpc::shared::{DEFAULT_RESULT_BYTES, REASON_INVALID_PARAMS};
use sigil_protocol::rpc::shell::{
  ShellKind, ShellRunParams, ShellRunResult, ShellStartParams, ShellStartResult, ShellState,
  ShellTail,
};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::config::ShellConfig;
use crate::exec::{
  REASON_DEADLINE, REASON_RESULT_UNAVAILABLE, StopSignal, StreamTask, Terminal, cancelled,
  deadline_error, decode,
};
use crate::fs;
use crate::job::{Job, JobManager};
use crate::notices::Notices;
use crate::stream::{
  Channel, EndReason, ResultOwner, Stream, StreamStore, Tail, Verdict, valid_budget,
};
use crate::workspace::Registry;

mod cwd;
mod plan;
mod program;
#[cfg(target_os = "linux")]
pub(crate) mod resident;

pub use cwd::NodeCwd;
use program::ProgramCapture;

/// The inline budget a request asked for, or the refusal it earns.
///
/// The node owns the retention rules, so the caller's `max_bytes` has to sit inside
/// them: a budget the node cannot store is a broken request, not something to
/// clamp silently.
fn result_budget(requested: Option<u64>, streams: &StreamStore) -> Result<u64, ProtocolError> {
  match requested {
    None => Ok(DEFAULT_RESULT_BYTES),
    Some(value) if valid_budget(value, streams.limits()) => Ok(value),
    Some(value) => Err(
      ProtocolError::new(
        ErrorCode::BadFrame,
        format!(
          "max_bytes {value} is outside the retention rules ({}..{})",
          4 * vfs_core::fold::FOLD_WIDTH,
          streams.limits().retain
        ),
      )
      .with_data(json!({
          "reason": REASON_INVALID_PARAMS,
          "field": "max_bytes",
          "max_bytes": streams.limits().retain,
          "min_bytes": 4 * vfs_core::fold::FOLD_WIDTH,
      })),
    ),
  }
}

/// Bytes requested per pipe read.
///
/// The chunk is part of the memory bound, not a preference: a larger read would
/// let one command hold more than the fold's own state between two writes.
const READ_CHUNK: usize = 8 * 1024;
/// How long the readers may keep draining after the command ended or was killed.
const DRAIN_GRACE: Duration = Duration::from_secs(2);

/// The only environment variables a command inherits: the documented basics, and
/// nothing else, so a secret the daemon happens to hold never reaches a command.
#[cfg(unix)]
pub const BASE_ENV: [&str; 6] = ["HOME", "PATH", "LANG", "TMPDIR", "USER", "SHELL"];

/// The Windows equivalents of [`BASE_ENV`], plus the three the loader needs to
/// start anything at all.
#[cfg(windows)]
pub const BASE_ENV: [&str; 7] = [
  "USERPROFILE",
  "PATH",
  "USERNAME",
  "TEMP",
  "TMP",
  "SYSTEMROOT",
  "PATHEXT",
];

#[cfg(not(any(unix, windows)))]
pub const BASE_ENV: [&str; 2] = ["HOME", "PATH"];

/// `data.reason` for shell execution outside a workspace on a node that forbids it.
pub const REASON_GLOBAL_SHELL_DISABLED: &str = "global_shell_disabled";
/// `data.reason` for a command this node could not reap.
pub const REASON_WAIT_FAILED: &str = "wait_failed";
/// `data.reason` for a command that outlived its own `timeout_ms`.
pub const REASON_COMMAND_TIMEOUT: &str = "command_timeout";
/// `data.reason` for a command stopped at the output ceiling.
pub const REASON_OUTPUT_TOO_LARGE: &str = "output_too_large";
/// `data.reason` for a shell program this node could not start.
pub const REASON_SPAWN_FAILED: &str = "spawn_failed";

/// The shells this node can actually run, resolved once at startup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Shells {
  bash: Option<PathBuf>,
  sh: Option<PathBuf>,
  zsh: Option<PathBuf>,
  fish: Option<PathBuf>,
  pwsh: Option<PathBuf>,
  cmd: Option<PathBuf>,
  node_cwd: NodeCwd,
}

impl Shells {
  /// Resolve the configured overrides, falling back to the platform defaults.
  ///
  /// A path that is missing or not executable is logged and advertised as
  /// unavailable: an operator typo must not look like a working shell until
  /// the first command fails.
  pub fn resolve(config: &ShellConfig) -> Self {
    Self {
      bash: resolve_one(ShellKind::Bash, config.get(ShellKind::Bash)),
      sh: resolve_one(ShellKind::Sh, config.get(ShellKind::Sh)),
      zsh: resolve_one(ShellKind::Zsh, config.get(ShellKind::Zsh)),
      fish: resolve_one(ShellKind::Fish, config.get(ShellKind::Fish)),
      pwsh: resolve_one(ShellKind::Pwsh, config.get(ShellKind::Pwsh)),
      cmd: resolve_one(ShellKind::Cmd, config.get(ShellKind::Cmd)),
      node_cwd: NodeCwd::detect(config),
    }
  }

  #[cfg(target_os = "linux")]
  pub(crate) fn supports_resident(&self) -> bool {
    resident::supported(self)
  }

  /// The node-scoped default directory policy shared with search.
  pub fn node_cwd(&self) -> &NodeCwd {
    &self.node_cwd
  }

  /// Resolve the platform defaults, without any config overrides.
  #[cfg(test)]
  pub fn detect() -> Self {
    Self::resolve(&ShellConfig::default())
  }

  pub fn path(&self, shell: ShellKind) -> Option<&Path> {
    self.slot(shell).as_deref()
  }

  /// The `hello.shells` map: every shell this protocol knows, with its state.
  pub fn info(&self) -> BTreeMap<String, ShellInfo> {
    ShellKind::ALL
      .iter()
      .map(|shell| {
        let path = self.path(*shell);
        (
          shell.as_str().to_string(),
          ShellInfo {
            available: path.is_some(),
            path: path.map(|path| path.display().to_string()),
          },
        )
      })
      .collect()
  }

  /// Names of the shells a caller may use, in emitted order.
  pub fn available(&self) -> Vec<String> {
    ShellKind::ALL
      .iter()
      .filter(|shell| self.path(**shell).is_some())
      .map(|shell| shell.as_str().to_string())
      .collect()
  }

  fn slot(&self, shell: ShellKind) -> &Option<PathBuf> {
    match shell {
      ShellKind::Bash => &self.bash,
      ShellKind::Sh => &self.sh,
      ShellKind::Zsh => &self.zsh,
      ShellKind::Fish => &self.fish,
      ShellKind::Pwsh => &self.pwsh,
      ShellKind::Cmd => &self.cmd,
    }
  }
}

/// The shell family a request that omits `shell` runs.
///
/// The node decides this from its own OS: `pwsh` on Windows and `bash`
/// everywhere else. The request is answered with the family it actually used in
/// `resolved_as`, so a caller never has to guess what the omission meant.
pub const fn platform_default() -> ShellKind {
  if cfg!(windows) {
    ShellKind::Pwsh
  } else {
    ShellKind::Bash
  }
}

/// Link-owned authority and the clocks captured when the node received a call.
pub(crate) struct LinkContext {
  pub(crate) channel: Option<CommandChannel>,
  #[cfg(target_os = "linux")]
  pub(crate) sessions: Arc<resident::Sessions>,
  pub(crate) received: Instant,
}

#[cfg(test)]
impl Default for LinkContext {
  fn default() -> Self {
    Self {
      channel: None,
      #[cfg(target_os = "linux")]
      sessions: Arc::default(),
      received: Instant::now(),
    }
  }
}

pub(crate) struct Invocation {
  pub task: StreamTask,
  pub link: LinkContext,
}

/// `shell.run` as the dispatcher's streaming half.
///
/// Everything that can fail before the process starts is answered immediately;
/// once it runs, the terminal frame is built from the exit status and the tail of
/// each channel, after both pipes have been folded into the result.
pub(crate) fn run(
  invocation: Invocation,
  shells: Arc<Shells>,
  workspaces: Arc<Registry>,
  streams: Arc<StreamStore>,
  global_shell: bool,
) -> BoxFuture<'static, Terminal> {
  Box::pin(async move { start(invocation, &shells, &workspaces, &streams, global_shell).await })
}

/// `shell.start` as the dispatcher's streaming half: spawn, register, answer.
///
/// No part of this request waits for the command: its result is the file the job
/// writes, and this future settles as soon as the process exists and the job table
/// knows it. Its cancellation and deadline therefore cover exactly that window;
/// once the id is registered the job runs with no request behind it.
pub(crate) fn start_job(
  invocation: Invocation,
  shells: Arc<Shells>,
  workspaces: Arc<Registry>,
  jobs: Arc<JobManager>,
  streams: Arc<StreamStore>,
  notices: Arc<Notices>,
  global_shell: bool,
) -> BoxFuture<'static, Terminal> {
  Box::pin(async move {
    background(
      invocation,
      &shells,
      &workspaces,
      &jobs,
      &streams,
      &notices,
      global_shell,
    )
    .await
  })
}

async fn background(
  Invocation { task, link }: Invocation,
  shells: &Shells,
  workspaces: &Registry,
  jobs: &JobManager,
  streams: &Arc<StreamStore>,
  notices: &Arc<Notices>,
  global_shell: bool,
) -> Terminal {
  let StreamTask { request, stop, .. } = task;
  let params: ShellStartParams = match decode(&request) {
    Ok(params) => params,
    Err(error) => return Terminal::Err(error),
  };
  let ShellStartParams {
    shell: requested_shell,
    command: command_text,
    workdir: requested_workdir,
    workspace: requested_workspace,
    description,
    max_bytes: requested_max_bytes,
    commands,
  } = params;
  let deadline = Duration::from_millis(request.deadline_ms.max(1));
  let started = Instant::now();
  let launch = match plan::resolve(
    &request,
    requested_shell,
    requested_workspace.as_deref(),
    requested_workdir.as_deref(),
    workspaces,
    shells,
    global_shell,
  ) {
    Ok(launch) => launch,
    Err(error) => return Terminal::Err(error),
  };
  let owner = launch.owner;
  let workspace = launch.workspace;
  let workdir = launch.workdir;
  let environment = launch.environment;
  let shell = launch.shell;
  let program = launch.program;
  // A cancel or a deadline that landed before anything was started must not
  // leave a process behind; the dispatcher has already answered `cancelled`.
  if stop.is_stopped() {
    return Terminal::Err(cancelled("cancelled"));
  }

  let (mut command, bridge) = match command_for(
    &program,
    shell,
    &command_text,
    &workdir,
    &environment,
    commands,
    link.channel,
  ) {
    Ok(prepared) => prepared,
    Err(error) => return Terminal::Err(error),
  };
  // Capacity is decided before anything is started: a start this node is going
  // to refuse must be refused while it still has no side effect, so the answer
  // `overloaded` can never leave a process, a pump, an orphaned group or a
  // result file behind.
  let max_bytes = match result_budget(requested_max_bytes, streams) {
    Ok(value) => value,
    Err(error) => return Terminal::Err(error),
  };
  let reservation = match jobs.reserve(
    shell,
    command_text,
    description,
    Arc::clone(streams),
    owner,
    max_bytes,
  ) {
    Ok(reservation) => reservation,
    Err(error) => return Terminal::Err(error),
  };
  let child = match command.spawn() {
    Ok(child) => child,
    // Dropping the reservation returns the slot, the record it displaced and
    // the result file it created: a failed spawn costs the node nothing.
    Err(error) => return Terminal::Err(spawn_error(&program, &error)),
  };
  let mut child = ChildGuard::new(child);
  let tree = Tree::new(&*child);

  // Commit and attach are one uninterrupted step: a cancel cannot settle the
  // request between them, so an admitted job always has its process, and a kill
  // that lands before the attach is applied by it.
  let job = reservation.commit();
  job.attach_tree(tree, || bridge.map(|bridge| bridge.activate(&*child)));

  let stdout = child.stdout().take().expect("stdout is piped");
  let stderr = child.stderr().take().expect("stderr is piped");
  let pumps = Pumps {
    stdout: tokio::spawn(pump_job(stdout, Arc::clone(&job), Channel::Stdout)),
    stderr: tokio::spawn(pump_job(stderr, Arc::clone(&job), Channel::Stderr)),
  };
  tokio::spawn(supervise(
    child,
    Arc::clone(&job),
    pumps,
    Arc::clone(notices),
    workspace,
  ));

  if stop.is_stopped() {
    // The id never reaches the caller, so the job must not survive the answer.
    let _ = jobs.kill(&JobKillParams {
      id: job.id().to_string(),
      reason: Some("cancelled".to_string()),
    });
    return Terminal::Err(cancelled("cancelled"));
  }
  if started.elapsed() >= deadline {
    // The caller's transport deadline covers spawn and registration only; a
    // start that took longer than that is answered `timeout` and its job is
    // stopped, because the id never reaches anyone.
    let _ = jobs.kill(&JobKillParams {
      id: job.id().to_string(),
      reason: Some("deadline".to_string()),
    });
    return Terminal::Err(deadline_error(deadline));
  }
  Terminal::Ok(json!(ShellStartResult {
    resolved_as: shell,
    id: job.id().to_string(),
    workdir: fs::path::display(&workdir),
  }))
}

/// The command line of one shell invocation: the shell's own flag, the command,
/// the resolved directory, piped output and the documented environment only.
///
/// [`ChildGuard`] ends an abandoned command without making job-object destruction
/// a kill on Windows, and [`configure_tree`] makes the child the leader of its own
/// group (Unix) or the root of a job object (Windows), which is what an explicit
/// stop signals.
fn command_for(
  program: &Path,
  shell: ShellKind,
  command: &str,
  workdir: &Path,
  environment: &std::collections::BTreeMap<String, String>,
  commands: Option<ShellCommands>,
  channel: Option<CommandChannel>,
) -> Result<(CommandWrap, Option<MageHand>), ProtocolError> {
  let base = base_env();
  let bridge = if let Some(commands) = commands {
    let path = environment
      .get("PATH")
      .or_else(|| {
        base
          .iter()
          .find_map(|(name, value)| (name == "PATH").then_some(value))
      })
      .expect("base environment sets PATH");
    MageHand::prepare(commands, channel, path, env!("CARGO_PKG_NAME"))?
  } else {
    None
  };
  let mut wrapped = CommandWrap::with_new(program, |process| {
    process
      .args([shell_flag(shell), command])
      .current_dir(workdir)
      .stdin(Stdio::null())
      .stdout(Stdio::piped())
      .stderr(Stdio::piped());
    process.env_clear();
    for (key, value) in base {
      process.env(key, value);
    }
    for (key, value) in environment {
      process.env(key, value);
    }
    if let Some(bridge) = &bridge {
      bridge.configure(process);
    }
  });
  configure_tree(&mut wrapped, bridge.is_some());
  Ok((wrapped, bridge))
}

/// Own a spawned tree until its leader's outcome is known.
///
/// Unlike `KillOnDrop + JobObject`, dropping this guard after a normal exit does
/// not close a kill-on-close Windows job and kill descendants that may lawfully
/// outlive the leader. Every abnormal or abandoned path stays armed; a path that
/// has either observed a natural exit or already killed the tree disarms it.
struct ChildGuard {
  child: Box<dyn ChildWrapper>,
  armed: bool,
}

impl ChildGuard {
  fn new(child: Box<dyn ChildWrapper>) -> Self {
    Self { child, armed: true }
  }

  fn disarm(&mut self) {
    self.armed = false;
  }

  fn finish(mut self, _natural_exit: bool, _killed: bool) {
    // Unix has already signalled the numeric group through `Tree`; repeating
    // that after reaping would only open a PGID-reuse window. Windows signals
    // the still-owned job object here, then disarms the drop path.
    #[cfg(windows)]
    if !_natural_exit || _killed {
      let _ = self.child.start_kill();
    }
    self.armed = false;
  }
}

impl std::ops::Deref for ChildGuard {
  type Target = dyn ChildWrapper;

  fn deref(&self) -> &Self::Target {
    self.child.as_ref()
  }
}

impl std::ops::DerefMut for ChildGuard {
  fn deref_mut(&mut self) -> &mut Self::Target {
    self.child.as_mut()
  }
}

impl Drop for ChildGuard {
  fn drop(&mut self) {
    if self.armed {
      let _ = self.child.start_kill();
    }
  }
}

/// Wait for the leader of a wrapped command, not for everything it started.
///
/// The wrapper's own `wait` also reaps the command's whole group, which is the
/// wrong question here: a group may lawfully outlive its leader, and a job must
/// report `stopping` the moment the leader is gone instead of waiting for the last
/// writer of its pipes. The group is [`Tree`]'s to clean up, so the leader's own
/// wait is the one to use; tokio keeps its status, so a second call answers the
/// same exit.
async fn wait_leader(child: &mut dyn ChildWrapper) -> io::Result<ExitStatus> {
  child.inner_mut().wait().await
}

/// The supervisor of one background job: reap the leader, clean up the group, and
/// settle the record only after every pipe has reached EOF.
///
/// A job outlives the link that started it, so this task is owned by the runtime,
/// not by a [`crate::exec::Dispatcher`]: dropping the link must not kill it.
///
/// The order at the end is the contract: the result is closed first (its `end`
/// record is what makes the file safe to reap), and only then does the notice go
/// out, so a caller that reacts to `job_finished` cannot read an open file.
async fn supervise(
  mut child: ChildGuard,
  job: Arc<Job>,
  mut pumps: Pumps,
  notices: Arc<Notices>,
  workspace: Option<plan::WorkspaceLabel>,
) {
  let status = wait_leader(&mut *child).await;
  let natural_exit = status.is_ok();
  match &status {
    // The leader is gone but the group is not reclaimed yet: the job is
    // `stopping` for the whole drain window, and the group stays reachable so a
    // kill that lands now still reaches the processes holding the pipes.
    Ok(_) => job.begin_drain(),
    // Reaping itself failed: nothing can be trusted to have exited cleanly.
    Err(_) => job.kill_group(),
  }
  // Every chunk must be in the record before the job is reported terminal.
  // The group is forgotten by `settle`, never here.
  let complete = pumps.drain().await && !job.incomplete();
  let exit_code = status.as_ref().ok().and_then(|status| status.code());
  job.record_exit_code(exit_code);
  match status {
    Ok(status) if status.success() => job.settle(JobStatus::Completed, None),
    Ok(status) => {
      let detail = match (signal_name(&status), status.code()) {
        (Some(signal), _) => format!("ended on {signal}"),
        (_, Some(code)) => format!("exit code {code}"),
        _ => "ended without an exit code".to_string(),
      };
      job.settle(JobStatus::Failed, Some(detail));
    }
    Err(error) => job.settle(
      JobStatus::Failed,
      Some(format!("cannot wait for the command: {error}")),
    ),
  }
  let reason = match job.status() {
    // A command this node cancelled did not reach its own end: the bytes it
    // left are real, the result is not complete.
    JobStatus::Killed => EndReason::Disconnect,
    _ if job.refused() => EndReason::Ceiling,
    // A pipe that could not be read, or that was still open when the drain gave
    // up, is not a source that ended: the result has to say so.
    _ if !complete => EndReason::Disconnect,
    _ => EndReason::SourceEnd,
  };
  let facts = job.close_stream(reason);
  let record = job.snapshot();
  // A result whose close failed is still open; announcing it would claim a
  // completeness the file does not have.
  if job.closed() {
    notices.post_job_finished(
      job.agent_label(),
      workspace
        .as_ref()
        .map(|label| (label.alias.clone(), label.root.clone())),
      workspace.and_then(|label| label.registration),
      &record,
      facts.bytes_kept,
      facts.total_lines,
    );
  }
  child.finish(natural_exit, job.status() == JobStatus::Killed);
}

/// Read one pipe of a background job to EOF, folding it into the job's result.
///
/// A job that reaches the stop threshold is killed here: the stream only reports
/// the ceiling, and the owner of the process is the only thing that can end it.
async fn pump_job<R>(mut reader: R, job: Arc<Job>, channel: Channel)
where
  R: AsyncRead + Unpin,
{
  let mut buffer = vec![0u8; READ_CHUNK];
  loop {
    match reader.read(&mut buffer).await {
      Ok(0) => break,
      Ok(read) => {
        if job.write(channel, &buffer[..read]) == Verdict::Ceiling {
          job.kill_group();
        }
      }
      Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
      Err(error) => {
        // A pipe this reader could not read is lost output, not a source
        // that ended: the supervisor has to see it.
        eprintln!("weaved: cannot read a job pipe: {error}");
        job.note_incomplete();
        break;
      }
    }
  }
}

async fn start(
  invocation: Invocation,
  shells: &Shells,
  workspaces: &Registry,
  streams: &Arc<StreamStore>,
  global_shell: bool,
) -> Terminal {
  let request = &invocation.task.request;
  let params: ShellRunParams = match decode(request) {
    Ok(params) => params,
    Err(error) => return Terminal::Err(error),
  };
  if let Some(submission) = params.result_submission.as_deref()
    && (!sigil_protocol::rpc::result::valid_result_submission(submission)
      || !crate::exec::has_submission_owner(request, params.workspace.as_deref()))
  {
    return Terminal::Err(ProtocolError::new(
      ErrorCode::BadFrame,
      "a result submission requires a valid identifier and a bound Agent",
    ));
  }
  let budget = RunBudget {
    started: invocation.link.received,
    command: Duration::from_millis(params.timeout_ms.max(1)),
    deadline: Duration::from_millis(invocation.task.request.deadline_ms),
  };
  #[cfg(target_os = "linux")]
  if (params.fresh || params.session.is_some())
    && params.shell.unwrap_or_else(platform_default) == ShellKind::Bash
    && shells.supports_resident()
  {
    return resident::run(
      invocation,
      params,
      shells,
      workspaces,
      streams,
      global_shell,
      budget,
    )
    .await;
  }
  let Invocation { task, link } = invocation;
  let StreamTask { request, stop, .. } = task;
  let ShellRunParams {
    shell: requested_shell,
    command: command_text,
    workdir: requested_workdir,
    workspace: requested_workspace,
    max_bytes: requested_max_bytes,
    program_bytes,
    commands,
    result_submission,
    ..
  } = params;
  // The resident path admits work at its queue boundary. One-shot calls have
  // no queue, and hold the ordinary workspace guard through process cleanup.
  let _admitted = if let Some(name) = requested_workspace.as_deref() {
    match crate::exec::bound_registration(&request, name)
      .and_then(|binding| workspaces.begin_work_for(name, binding))
    {
      Ok(admission) => admission,
      Err(error) => return Terminal::Err(error),
    }
  } else {
    None
  };
  let launch = match plan::resolve(
    &request,
    requested_shell,
    requested_workspace.as_deref(),
    requested_workdir.as_deref(),
    workspaces,
    shells,
    global_shell,
  ) {
    Ok(launch) => launch,
    Err(error) => return Terminal::Err(error),
  };
  let owner = launch.owner;
  let workdir = launch.workdir;
  let environment = launch.environment;
  let shell = launch.shell;
  let program = launch.program;

  // Refuse a broken result budget before the shell or bridge can do work.
  let max_bytes = match result_budget(requested_max_bytes, streams) {
    Ok(value) => value,
    Err(error) => return Terminal::Err(error),
  };
  let (mut command, bridge) = match command_for(
    &program,
    shell,
    &command_text,
    &workdir,
    &environment,
    commands,
    link.channel,
  ) {
    Ok(prepared) => prepared,
    Err(error) => return Terminal::Err(error),
  };
  if let Some(end) = budget.expired(&stop) {
    return Terminal::Err(end.refusal(budget));
  }
  let child = match command.spawn() {
    Ok(child) => child,
    Err(error) => return Terminal::Err(spawn_error(&program, &error)),
  };
  let mut child = ChildGuard::new(child);
  let mut tree = Tree::new(&*child);
  let channel = bridge.map(|bridge| bridge.activate(&*child));

  let output = Foreground::new(streams, owner, max_bytes, program_bytes, result_submission);
  let stdout = child.stdout().take().expect("stdout is piped");
  let stderr = child.stderr().take().expect("stderr is piped");
  let mut pumped = output.pump(stdout, stderr);
  let end = wait_for(&mut *child, &stop, budget, &mut pumped.ceiling).await;
  drop(channel);

  match &end {
    // The command exited on its own. A process it started may legitimately
    // outlive it, so the group is left alone.
    End::Exit(Ok(_)) => tree.disarm(),
    // Anything else ends the command: kill the whole group, then reap the
    // leader so nothing is left for init to collect. The group is already gone,
    // so the guard is disarmed rather than sending a second signal.
    _ => {
      let _ = child.start_kill();
      let _ = wait_leader(&mut *child).await;
      tree.disarm();
    }
  }
  child.disarm();
  let clean = pumped.drain().await;
  output.answer(shell, end, clean, budget, None, stop.is_stopped())
}

#[derive(Clone, Copy)]
struct RunBudget {
  started: Instant,
  command: Duration,
  deadline: Duration,
}

impl RunBudget {
  fn expired(self, stop: &StopSignal) -> Option<End> {
    let elapsed = self.started.elapsed();
    if stop.is_stopped() {
      Some(End::Stopped)
    } else if elapsed >= self.deadline && self.deadline <= self.command {
      Some(End::Deadline)
    } else if elapsed >= self.command {
      Some(End::CommandTimeout)
    } else {
      None
    }
  }

  fn remaining(self, budget: Duration) -> Duration {
    budget.saturating_sub(self.started.elapsed())
  }

  #[cfg(target_os = "linux")]
  async fn interrupt(
    self,
    stop: &StopSignal,
    revoked: &tokio_util::sync::CancellationToken,
  ) -> End {
    if let Some(end) = self.expired(stop) {
      return end;
    }
    tokio::select! {
      biased;
      () = stop.stopped() => End::Stopped,
      () = revoked.cancelled() => End::Stopped,
      () = tokio::time::sleep(self.remaining(self.deadline)), if self.deadline <= self.command => End::Deadline,
      () = tokio::time::sleep(self.remaining(self.command)) => End::CommandTimeout,
    }
  }
}

/// Both foreground execution paths use the same result owner, folding, raw
/// capture, truncation and error receipts.
struct Foreground {
  stream: Arc<Stream>,
  capture: Option<Arc<ProgramCapture>>,
}

impl Foreground {
  fn new(
    streams: &Arc<StreamStore>,
    owner: ResultOwner,
    limit: u64,
    raw: Option<u64>,
    submission: Option<String>,
  ) -> Self {
    Self {
      stream: Stream::foreground_submitted(
        Arc::clone(streams),
        Some(owner.key()),
        limit,
        submission,
      ),
      capture: raw.map(ProgramCapture::new),
    }
  }

  fn pump(
    &self,
    stdout: impl AsyncRead + Send + Unpin + 'static,
    stderr: impl AsyncRead + Send + Unpin + 'static,
  ) -> Pumped {
    let (hit, ceiling) = watch::channel(false);
    let lost = Arc::new(AtomicBool::new(false));
    let pumps = Pumps {
      stdout: tokio::spawn(pump(
        stdout,
        Arc::clone(&self.stream),
        Channel::Stdout,
        hit.clone(),
        Arc::clone(&lost),
        self.capture.clone(),
      )),
      stderr: tokio::spawn(pump(
        stderr,
        Arc::clone(&self.stream),
        Channel::Stderr,
        hit,
        Arc::clone(&lost),
        self.capture.clone(),
      )),
    };
    Pumped {
      pumps,
      ceiling,
      lost,
    }
  }

  fn answer(
    &self,
    shell: ShellKind,
    end: End,
    clean: bool,
    budget: RunBudget,
    session: Option<ShellState>,
    withdrawn: bool,
  ) -> Terminal {
    let reason = match &end {
      End::Exit(Ok(_)) if clean => EndReason::SourceEnd,
      End::Ceiling => EndReason::Ceiling,
      _ => EndReason::Disconnect,
    };
    let stream = &self.stream;
    let mut facts = if withdrawn || matches!(&end, End::Stopped | End::Deadline) {
      stream.finish_retained(reason)
    } else {
      stream.finish(reason)
    };
    if !stream.closed() {
      return Terminal::Err(with_session(
        result_unavailable_after_execution(&end, budget.command, budget.deadline),
        session,
      ));
    }
    facts.duration_ms = Some(budget.started.elapsed().as_millis() as u64);
    if let End::Exit(Ok(status)) = end {
      facts.exit_code = status.code();
      facts.signal = signal_name(&status);
      let program = self.capture.as_ref().map(|capture| {
        capture.finish(
          facts.exit_code,
          facts.signal.clone(),
          clean,
          session.as_ref(),
        )
      });
      let Tail {
        stdout,
        stderr,
        body: _,
      } = stream.tail();
      return Terminal::Ok(json!(ShellRunResult {
        resolved_as: shell,
        tail: ShellTail { stdout, stderr },
        id: stream.id(),
        facts,
        program,
        session,
      }));
    }
    let mut error = end.refusal(budget);
    error.data = Some(with_output(
      error.data.take().unwrap_or_else(|| json!({})),
      stream,
      &facts,
    ));
    Terminal::Err(with_session(error, session))
  }
}

fn with_session(mut error: ProtocolError, session: Option<ShellState>) -> ProtocolError {
  if let Some(session) = session {
    error.data.get_or_insert_with(|| json!({}))["session"] = json!(session);
  }
  error
}

struct Pumped {
  pumps: Pumps,
  ceiling: watch::Receiver<bool>,
  lost: Arc<AtomicBool>,
}

impl Pumped {
  async fn drain(mut self) -> bool {
    self.pumps.drain().await && !self.lost.load(Ordering::Relaxed)
  }
}

/// Why the wait ended.
enum End {
  /// The child exited (`Err` when reaping itself failed).
  Exit(io::Result<ExitStatus>),
  /// `timeout_ms` elapsed.
  CommandTimeout,
  /// The caller's transport deadline elapsed.
  Deadline,
  /// The sigil cancelled the request.
  Stopped,
  /// The output crossed the stop threshold, so the command was ended.
  Ceiling,
  #[cfg(target_os = "linux")]
  Directory(PathBuf),
}

impl End {
  fn refusal(self, budget: RunBudget) -> ProtocolError {
    match self {
      End::Exit(Ok(_)) => unreachable!("a process exit is a result, not a refusal"),
      End::Exit(Err(error)) => ProtocolError::upstream(
        REASON_WAIT_FAILED,
        format!("cannot wait for the command: {error}"),
      ),
      End::CommandTimeout => {
        let timeout_ms = budget.command.as_millis() as u64;
        ProtocolError::new(
          ErrorCode::Timeout,
          format!("command exceeded its {timeout_ms} ms budget"),
        )
        .with_data(json!({"reason": REASON_COMMAND_TIMEOUT, "timeout_ms": timeout_ms}))
      }
      End::Deadline => deadline_error(budget.deadline),
      End::Stopped => cancelled("cancelled"),
      End::Ceiling => ProtocolError::upstream(
        REASON_OUTPUT_TOO_LARGE,
        "output too large: the command was stopped",
      ),
      #[cfg(target_os = "linux")]
      End::Directory(path) => fs::path::invalid(
        format!("cannot enter shell workdir: {}", path.display()),
        json!({"reason": "workdir_unavailable", "path": fs::path::display(&path)}),
      ),
    }
  }
}

async fn wait_for(
  child: &mut dyn ChildWrapper,
  stop: &StopSignal,
  budget: RunBudget,
  ceiling: &mut watch::Receiver<bool>,
) -> End {
  tokio::select! {
      biased;
      () = stop.stopped() => End::Stopped,
      () = tokio::time::sleep(budget.remaining(budget.deadline)), if budget.deadline <= budget.command => End::Deadline,
      Ok(_) = ceiling.wait_for(|hit| *hit) => End::Ceiling,
      () = tokio::time::sleep(budget.remaining(budget.command)) => End::CommandTimeout,
      status = wait_leader(child) => End::Exit(status),
  }
}

/// The two reader tasks of one command.
struct Pumps {
  stdout: JoinHandle<()>,
  stderr: JoinHandle<()>,
}

impl Pumps {
  /// Wait for both pipes to reach EOF, but never longer than [`DRAIN_GRACE`].
  ///
  /// Answers whether the drain was complete: a pipe still open when the grace
  /// ran out is a result with output this node never saw.
  async fn drain(&mut self) -> bool {
    let drained = tokio::time::timeout(DRAIN_GRACE, async {
      let _ = (&mut self.stdout).await;
      let _ = (&mut self.stderr).await;
    })
    .await;
    if drained.is_err() {
      // Something outside the process group still holds a pipe. Keep what
      // was already folded instead of waiting for it to close.
      self.stdout.abort();
      self.stderr.abort();
      return false;
    }
    true
  }
}

impl Drop for Pumps {
  fn drop(&mut self) {
    self.stdout.abort();
    self.stderr.abort();
  }
}

/// Read one pipe to EOF, folding each chunk into the result.
///
/// The pipe is decoded by the folder, which keeps an incomplete character at a
/// chunk boundary and counts bytes it cannot decode: this reader never builds a
/// text copy of its own, so a command's output costs exactly one buffer.
async fn pump<R>(
  mut reader: R,
  stream: Arc<Stream>,
  channel: Channel,
  ceiling: watch::Sender<bool>,
  lost_pipe: Arc<std::sync::atomic::AtomicBool>,
  capture: Option<Arc<ProgramCapture>>,
) where
  R: AsyncRead + Unpin,
{
  let mut buffer = vec![0u8; READ_CHUNK];
  loop {
    match reader.read(&mut buffer).await {
      Ok(0) => break,
      Ok(read) => {
        if let Some(capture) = &capture {
          capture.push(channel, &buffer[..read]);
        }
        if stream.write(channel, &buffer[..read]) == Verdict::Ceiling {
          // The stream only says the threshold was crossed; ending the
          // command is the caller's business.
          ceiling.send_replace(true);
        }
      }
      Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
      Err(error) => {
        // Output this node could not read is lost: the terminal frame has to
        // say the result is incomplete instead of claiming a clean end.
        eprintln!("weaved: cannot read a pipe: {error}");
        lost_pipe.store(true, std::sync::atomic::Ordering::Relaxed);
        break;
      }
    }
  }
}

/// The foreground command already ran, but its result could not be stored or
/// sealed. Keep the primary termination facts, publish no result address, and
/// never let the side effect repeat.
fn result_unavailable_after_execution(
  end: &End,
  budget: Duration,
  deadline: Duration,
) -> ProtocolError {
  let (cause, termination) = match end {
    End::Exit(Ok(status)) => {
      let exit_code = status.code();
      let signal = signal_name(status);
      let summary = match (exit_code, signal.as_deref()) {
        (Some(code), _) => format!("the command exited with code {code}"),
        (None, Some(signal)) => format!("the command ended on {signal}"),
        (None, None) => "the command ended without an exit code".to_string(),
      };
      (
        summary,
        json!({
            "reason": "exit",
            "exit_code": exit_code,
            "signal": signal,
        }),
      )
    }
    End::Exit(Err(error)) => (
      format!("cannot wait for the command: {error}"),
      json!({
          "code": "upstream_error",
          "reason": REASON_WAIT_FAILED,
      }),
    ),
    End::CommandTimeout => {
      let timeout_ms = budget.as_millis() as u64;
      (
        format!("the command exceeded its {timeout_ms} ms budget"),
        json!({
            "code": "timeout",
            "reason": REASON_COMMAND_TIMEOUT,
            "timeout_ms": timeout_ms,
        }),
      )
    }
    End::Deadline => {
      let deadline_ms = deadline.as_millis() as u64;
      (
        format!("the request deadline of {deadline_ms} ms was exceeded"),
        json!({
            "code": "timeout",
            "reason": REASON_DEADLINE,
            "deadline_ms": deadline_ms,
        }),
      )
    }
    End::Ceiling => (
      "output too large: the command was stopped".to_string(),
      json!({
          "code": "upstream_error",
          "reason": REASON_OUTPUT_TOO_LARGE,
      }),
    ),
    End::Stopped => (
      "the request was cancelled".to_string(),
      json!({
          "code": "cancelled",
          "reason": "cancelled",
      }),
    ),
    #[cfg(target_os = "linux")]
    End::Directory(path) => (
      format!("could not enter {}", path.display()),
      json!({ "code": "path_invalid", "reason": "workdir_unavailable" }),
    ),
  };
  ProtocolError::new(
    ErrorCode::Gone,
    format!("{cause}, and its result could not be stored; do not repeat the command"),
  )
  .with_data(json!({
      "reason": REASON_RESULT_UNAVAILABLE,
      "execution_completed": true,
      "termination": termination,
  }))
}

/// Merge a failed command's tails and facts into its error's `data`, so a caller
/// that only sees the error still knows what the command printed and whether the
/// result can be read.
fn with_output(data: serde_json::Value, stream: &Stream, facts: &Facts) -> serde_json::Value {
  let mut data = match data {
    serde_json::Value::Object(map) => map,
    _ => serde_json::Map::new(),
  };
  let tail = stream.tail();
  data.insert("stdout".to_string(), json!(tail.stdout));
  data.insert("stderr".to_string(), json!(tail.stderr));
  data.insert(
    "id".to_string(),
    stream
      .id()
      .map_or(serde_json::Value::Null, serde_json::Value::String),
  );
  data.insert(
    "facts".to_string(),
    serde_json::to_value(facts).unwrap_or(serde_json::Value::Null),
  );
  serde_json::Value::Object(data)
}

/// Owns the process group of one command, and kills it when nobody else did.
///
/// The group itself is [`configure_tree`]'s doing; this guard is what signals it
/// after the child is out of reach: `shell.run` holds one for the duration of the
/// call (so a request dropped mid-command still ends the tree), and `shell.start`
/// hands it to the job, where it lives under the same lock as the job's status so a
/// kill and the group it raced cannot miss each other. A stop is two signals:
/// SIGTERM, then SIGKILL once the job's grace has passed. Both name the group, not
/// the leader, so a kill that lands after the leader exited still reaches the
/// processes holding the pipes.
///
/// The child itself belongs to the supervisor, which is waiting on it, so a stop
/// cannot go through the wrapper's `signal`: naming the group is what lets a kill
/// land while nobody can hand over the child.
#[derive(Debug, Default)]
pub(crate) struct Tree {
  #[cfg(unix)]
  group: Option<i32>,
  /// SIGTERM has gone out and the group has not been killed yet.
  #[cfg(unix)]
  terminating: bool,
}

impl Tree {
  pub(crate) fn new(child: &dyn ChildWrapper) -> Self {
    #[cfg(unix)]
    {
      // `ProcessGroup::leader` made the child the leader of its own group on
      // the way to exec, so its pid is the group id `kill(-id)` addresses.
      Self {
        group: child.id().map(|pid| -(pid as i32)),
        terminating: false,
      }
    }
    #[cfg(not(unix))]
    {
      let _ = child;
      // Windows has no numeric group for this guard to retain: ChildGuard
      // keeps the wrapped child and its job object until the outcome decides
      // whether an explicit tree kill is owed.
      Self {}
    }
  }

  /// SIGTERM the whole group, once.
  ///
  /// `true` means the signal went out and a SIGKILL is still owed; `false` means
  /// there is no group to signal, or the request was already made.
  pub(crate) fn terminate(&mut self) -> bool {
    #[cfg(unix)]
    if let Some(group) = self.group
      && !self.terminating
    {
      self.terminating = true;
      // SAFETY: kill(2) with a negative pid addresses a process group and
      // touches no memory of ours.
      unsafe {
        libc::kill(group, libc::SIGTERM);
      }
      return true;
    }
    false
  }

  /// SIGKILL the whole group, once.
  pub(crate) fn kill(&mut self) {
    #[cfg(unix)]
    if let Some(group) = self.group.take() {
      // SAFETY: kill(2) with a negative pid addresses a process group and
      // touches no memory of ours.
      unsafe {
        libc::kill(group, libc::SIGKILL);
      }
    }
    #[cfg(unix)]
    {
      self.terminating = false;
    }
  }

  /// Let the group outlive the request: the command exited by itself, or the job
  /// it belonged to is settled and must not be signalled again.
  pub(crate) fn disarm(&mut self) {
    #[cfg(unix)]
    {
      self.group = None;
      self.terminating = false;
    }
  }
}

#[cfg(unix)]
impl Drop for Tree {
  fn drop(&mut self) {
    self.kill();
  }
}

/// Make the child the root of a process tree a stop can signal as a whole.
///
/// The wrappers do the platform work: `ProcessGroup::leader` starts the child in a
/// new group of its own (`setpgid` before exec, so its pid is the group id), and on
/// Windows the job object owns every process the child starts, so ending the child
/// ends the tree instead of only the leader.
#[cfg(unix)]
fn configure_tree(command: &mut CommandWrap, has_bridge: bool) {
  if has_bridge {
    command.wrap(ProcessSession);
  } else {
    command.wrap(ProcessGroup::leader());
  }
}

#[cfg(windows)]
fn configure_tree(command: &mut CommandWrap, _has_bridge: bool) {
  // The job object replaces the old `CREATE_NEW_PROCESS_GROUP` flag and gives
  // explicit stops one tree-wide `start_kill`. KillOnDrop is deliberately absent:
  // ChildGuard owns that decision, so closing a naturally finished leader does
  // not kill descendants through JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
  command.wrap(JobObject);
}

#[cfg(not(any(unix, windows)))]
fn configure_tree(_command: &mut CommandWrap, _has_bridge: bool) {}

fn shell_flag(shell: ShellKind) -> &'static str {
  match shell {
    ShellKind::Bash | ShellKind::Sh | ShellKind::Zsh | ShellKind::Fish => "-c",
    ShellKind::Pwsh => "-Command",
    ShellKind::Cmd => "/C",
  }
}

/// The environment a command inherits: the documented basics only, read from the
/// daemon's own environment.
fn base_env() -> Vec<(String, String)> {
  let mut env: Vec<(String, String)> = BASE_ENV
    .iter()
    .filter_map(|key| {
      std::env::var(key)
        .ok()
        .filter(|value| !value.is_empty())
        .map(|value| ((*key).to_string(), value))
    })
    .collect();
  // A PATH-less child cannot resolve a command at all, so the documented
  // default stands in rather than leaving the shell to guess.
  if !env.iter().any(|(key, _)| key == "PATH") {
    env.push(("PATH".to_string(), fallback_path().to_string()));
  }
  env
}

#[cfg(unix)]
fn fallback_path() -> &'static str {
  "/usr/local/bin:/usr/bin:/bin"
}

#[cfg(windows)]
fn fallback_path() -> &'static str {
  r"C:\Windows\System32;C:\Windows"
}

#[cfg(not(any(unix, windows)))]
fn fallback_path() -> &'static str {
  "/usr/local/bin:/usr/bin:/bin"
}

fn spawn_error(program: &Path, error: &io::Error) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::UpstreamError,
    format!("cannot start {}: {error}", program.display()),
  )
  .with_data(json!({
      "reason": REASON_SPAWN_FAILED,
      "shell": program.display().to_string(),
      "os_error": error.raw_os_error(),
  }))
}

/// The name of the signal that ended the command, if one did.
#[cfg(unix)]
fn signal_name(status: &ExitStatus) -> Option<String> {
  use std::os::unix::process::ExitStatusExt;
  status.signal().map(|signal| {
    let name = match signal {
      libc::SIGHUP => "SIGHUP",
      libc::SIGINT => "SIGINT",
      libc::SIGQUIT => "SIGQUIT",
      libc::SIGILL => "SIGILL",
      libc::SIGTRAP => "SIGTRAP",
      libc::SIGABRT => "SIGABRT",
      libc::SIGBUS => "SIGBUS",
      libc::SIGFPE => "SIGFPE",
      libc::SIGKILL => "SIGKILL",
      libc::SIGUSR1 => "SIGUSR1",
      libc::SIGSEGV => "SIGSEGV",
      libc::SIGUSR2 => "SIGUSR2",
      libc::SIGPIPE => "SIGPIPE",
      libc::SIGALRM => "SIGALRM",
      libc::SIGTERM => "SIGTERM",
      libc::SIGCHLD => "SIGCHLD",
      libc::SIGCONT => "SIGCONT",
      libc::SIGSTOP => "SIGSTOP",
      libc::SIGTSTP => "SIGTSTP",
      libc::SIGXCPU => "SIGXCPU",
      libc::SIGXFSZ => "SIGXFSZ",
      other => return format!("SIG{other}"),
    };
    name.to_string()
  })
}

#[cfg(not(unix))]
fn signal_name(_status: &ExitStatus) -> Option<String> {
  // Windows exit codes carry no signal.
  None
}

/// The configured path, or the platform default, if it is an executable file.
fn resolve_one(shell: ShellKind, configured: Option<&str>) -> Option<PathBuf> {
  let candidate = match configured {
    Some(raw) => Some(PathBuf::from(raw)),
    None => default_path(shell),
  };
  match candidate {
    Some(path) if executable(&path) => Some(path),
    Some(path) => {
      eprintln!(
        "weaved: {} shell is not executable at {}; advertising it as unavailable",
        shell.as_str(),
        path.display()
      );
      None
    }
    None => None,
  }
}

#[cfg(unix)]
fn default_path(shell: ShellKind) -> Option<PathBuf> {
  let candidates: &[&str] = match shell {
    ShellKind::Bash => &["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash"],
    ShellKind::Sh => &["/bin/sh", "/usr/bin/sh"],
    ShellKind::Zsh => &["/bin/zsh", "/usr/bin/zsh", "/usr/local/bin/zsh"],
    ShellKind::Fish => &["/usr/bin/fish", "/usr/local/bin/fish", "/bin/fish"],
    // A Unix node does not assume Windows shells unless configured.
    ShellKind::Pwsh | ShellKind::Cmd => return None,
  };
  candidates
    .iter()
    .map(PathBuf::from)
    .find(|path| executable(path))
}

#[cfg(windows)]
fn default_path(shell: ShellKind) -> Option<PathBuf> {
  match shell {
    ShellKind::Pwsh => search_path("pwsh.exe"),
    ShellKind::Cmd => search_path("cmd.exe"),
    // A Windows node does not assume a POSIX shell unless it is configured.
    ShellKind::Bash | ShellKind::Sh | ShellKind::Zsh | ShellKind::Fish => None,
  }
}

#[cfg(not(any(unix, windows)))]
fn default_path(_shell: ShellKind) -> Option<PathBuf> {
  None
}

#[cfg(windows)]
fn search_path(name: &str) -> Option<PathBuf> {
  let path = std::env::var_os("PATH")?;
  std::env::split_paths(&path)
    .map(|dir| dir.join(name))
    .find(|candidate| executable(candidate))
}

/// An absolute path we could actually start.
fn executable(path: &Path) -> bool {
  let Ok(metadata) = std::fs::metadata(path) else {
    return false;
  };
  if !metadata.is_file() {
    return false;
  }
  #[cfg(unix)]
  {
    use std::os::unix::fs::PermissionsExt;
    metadata.permissions().mode() & 0o111 != 0
  }
  #[cfg(not(unix))]
  {
    true
  }
}

#[cfg(test)]
mod tests;
