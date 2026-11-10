//! `shell.run` and `shell.start`: one fresh shell per call, streamed back to the
//! sigil, or handed to the node's job table.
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
//! which case it is relative to that registered root. Either way it is resolved
//! before the process starts, and the result carries no workspace field: the
//! shell result describes the process, not the association.

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::future::BoxFuture;
#[cfg(windows)]
use process_wrap::tokio::JobObject;
#[cfg(unix)]
use process_wrap::tokio::ProcessGroup;
use process_wrap::tokio::{ChildWrapper, CommandWrap};
use serde_json::json;
use sigil_protocol::{
    DEFAULT_RESULT_BYTES, ErrorCode, Facts, JobKillParams, JobStatus, ProtocolError,
    REASON_INVALID_PARAMS, ShellInfo, ShellKind, ShellRunParams, ShellRunResult, ShellStartParams,
    ShellStartResult, ShellTail,
};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::config::ShellConfig;
use crate::exec::{StopSignal, StreamTask, Terminal, cancelled, deadline_error, decode};
use crate::fs;
use crate::job::{Job, JobManager};
use crate::notices::Notices;
use crate::stream::store::{Channel, EndReason, StreamStore};
use crate::stream::writer::{Stream, Tail, Verdict, valid_budget};
use crate::workspace::{Environment, Registry};

/// The inline budget a request asked for, or the refusal it earns.
///
/// The node owns the retention rules, so the caller's `max_bytes` has to sit inside
/// them: a budget the node cannot store is a broken request, not something to
/// clamp silently.
fn result_budget(requested: Option<u64>, streams: &StreamStore) -> Result<u64, ProtocolError> {
    match requested {
        None => Ok(DEFAULT_RESULT_BYTES),
        Some(value) if valid_budget(value, streams.limits()) => Ok(value),
        Some(value) => Err(ProtocolError::new(
            ErrorCode::BadFrame,
            format!(
                "max_bytes {value} is outside the retention rules ({}..{})",
                4 * crate::stream::fold::FOLD_WIDTH,
                streams.limits().retain
            ),
        )
        .with_data(json!({
            "reason": REASON_INVALID_PARAMS,
            "field": "max_bytes",
            "max_bytes": streams.limits().retain,
            "min_bytes": 4 * crate::stream::fold::FOLD_WIDTH,
        }))),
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
        }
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

/// `shell.run` as the dispatcher's streaming half.
///
/// Everything that can fail before the process starts is answered immediately;
/// once it runs, the terminal frame is built from the exit status and the tail of
/// each channel, after both pipes have been folded into the result.
pub fn run(
    task: StreamTask,
    shells: Arc<Shells>,
    workspaces: Arc<Registry>,
    streams: Arc<StreamStore>,
    global_shell: bool,
) -> BoxFuture<'static, Terminal> {
    Box::pin(async move { start(task, &shells, &workspaces, &streams, global_shell).await })
}

/// `shell.start` as the dispatcher's streaming half: spawn, register, answer.
///
/// No part of this request waits for the command: its result is the file the job
/// writes, and this future settles as soon as the process exists and the job table
/// knows it. Its cancellation and deadline therefore cover exactly that window;
/// once the id is registered the job runs with no request behind it.
pub(crate) fn start_job(
    task: StreamTask,
    shells: Arc<Shells>,
    workspaces: Arc<Registry>,
    jobs: Arc<JobManager>,
    streams: Arc<StreamStore>,
    notices: Arc<Notices>,
    global_shell: bool,
) -> BoxFuture<'static, Terminal> {
    Box::pin(async move {
        background(
            task,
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
    task: StreamTask,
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
    let deadline = Duration::from_millis(request.deadline_ms.max(1));
    let started = Instant::now();
    let workdir = match resolve_workdir(&params.workdir, params.workspace.as_deref(), workspaces) {
        Ok(workdir) => workdir,
        Err(error) => return Terminal::Err(error),
    };
    let environment = match shell_environment(
        &workdir,
        params.workspace.as_deref(),
        workspaces,
        global_shell,
    ) {
        Ok(environment) => environment,
        Err(error) => return Terminal::Err(error),
    };
    // The node, not the caller, decides an omitted shell: resolve it before the
    // availability check, the reservation and the spawn, so every later answer
    // (error, job kind, result) names the family that actually ran.
    let shell = match select_shell(params.shell, shells) {
        Ok(shell) => shell,
        Err(error) => return Terminal::Err(error),
    };
    let Some(program) = shells.path(shell) else {
        return Terminal::Err(unavailable(shell, shells));
    };
    // A cancel or a deadline that landed before anything was started must not
    // leave a process behind; the dispatcher has already answered `cancelled`.
    if stop.is_stopped() {
        return Terminal::Err(cancelled("cancelled"));
    }

    let mut command = command_for(program, shell, &params.command, &workdir, &environment.env);
    // Capacity is decided before anything is started: a start this node is going
    // to refuse must be refused while it still has no side effect, so the answer
    // `overloaded` can never leave a process, a pump, an orphaned group or a
    // result file behind.
    let max_bytes = match result_budget(params.max_bytes, streams) {
        Ok(value) => value,
        Err(error) => return Terminal::Err(error),
    };
    let reservation = match jobs.reserve(
        shell,
        params.command,
        Arc::clone(streams),
        request.agent.clone(),
        max_bytes,
    ) {
        Ok(reservation) => reservation,
        Err(error) => return Terminal::Err(error),
    };
    let child = match command.spawn() {
        Ok(child) => child,
        // Dropping the reservation returns the slot, the record it displaced and
        // the result file it created: a failed spawn costs the node nothing.
        Err(error) => return Terminal::Err(spawn_error(program, &error)),
    };
    let mut child = ChildGuard::new(child);
    let tree = Tree::new(&*child);

    // Commit and attach are one uninterrupted step: a cancel cannot settle the
    // request between them, so an admitted job always has its process, and a kill
    // that lands before the attach is applied by it.
    let job = reservation.commit();
    job.attach_tree(tree);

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
) -> CommandWrap {
    let args = vec![shell_flag(shell).to_string(), command.to_string()];
    let mut wrapped = CommandWrap::with_new(program, |process| {
        process
            .args(&args)
            .current_dir(workdir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        process.env_clear();
        for (key, value) in base_env() {
            process.env(key, value);
        }
        for (key, value) in environment {
            process.env(key, value);
        }
    });
    configure_tree(&mut wrapped);
    wrapped
}

/// Pick the family a request runs: the one it named, or the node's own default.
fn select_shell(requested: Option<ShellKind>, shells: &Shells) -> Result<ShellKind, ProtocolError> {
    let shell = requested.unwrap_or_else(platform_default);
    if shells.path(shell).is_none() {
        return Err(unavailable(shell, shells));
    }
    Ok(shell)
}

/// The environment a shell runs under: the environment of the workspace the
/// workdir belongs to, when there is one.
///
/// A named workspace is the workspace the caller meant even when the workdir is
/// outside its root. Without one, the deepest open workspace containing the
/// workdir is used, so a shell in a project directory inherits that project's
/// environment. Outside every workspace the node's `global_shell` decides whether
/// the call is allowed at all, and the environment is the bare [`BASE_ENV`].
fn shell_environment(
    workdir: &Path,
    requested: Option<&str>,
    workspaces: &Registry,
    global_shell: bool,
) -> Result<Environment, ProtocolError> {
    if let Some(name) = requested {
        return workspaces.environment(name);
    }
    if let Some((_, environment)) = workspaces.environment_for_path(workdir) {
        return Ok(environment);
    }
    if !global_shell {
        return Err(ProtocolError::new(
            ErrorCode::ShellUnavailable,
            "shell execution outside a workspace is disabled on this node",
        )
        .with_data(json!({
            "reason": REASON_GLOBAL_SHELL_DISABLED,
            "path": fs::path::display(workdir),
        })));
    }
    Ok(Environment::skipped())
}

/// A named workspace makes `workdir` relative to its registered root; the joined
/// path then goes through exactly the resolution an absolute one does.
fn resolve_workdir(
    raw: &str,
    workspace: Option<&str>,
    workspaces: &Registry,
) -> Result<PathBuf, ProtocolError> {
    let workdir = match workspace {
        Some(name) => fs::path::display(&workspaces.resolve(name, raw)?),
        None => raw.to_string(),
    };
    directory(&workdir)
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
async fn supervise(mut child: ChildGuard, job: Arc<Job>, mut pumps: Pumps, notices: Arc<Notices>) {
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
            &record.id,
            record.status,
            exit_code,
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
    task: StreamTask,
    shells: &Shells,
    workspaces: &Registry,
    streams: &Arc<StreamStore>,
    global_shell: bool,
) -> Terminal {
    let StreamTask { request, stop, .. } = task;
    let params: ShellRunParams = match decode(&request) {
        Ok(params) => params,
        Err(error) => return Terminal::Err(error),
    };
    let started = Instant::now();
    let workdir = match resolve_workdir(&params.workdir, params.workspace.as_deref(), workspaces) {
        Ok(workdir) => workdir,
        Err(error) => return Terminal::Err(error),
    };
    let environment = match shell_environment(
        &workdir,
        params.workspace.as_deref(),
        workspaces,
        global_shell,
    ) {
        Ok(environment) => environment,
        Err(error) => return Terminal::Err(error),
    };
    // Same rule as `shell.start`: the node's OS answers an omitted shell, and
    // the answer names it, before anything is checked, spawned or reported.
    let shell = match select_shell(params.shell, shells) {
        Ok(shell) => shell,
        Err(error) => return Terminal::Err(error),
    };
    let Some(program) = shells.path(shell) else {
        return Terminal::Err(unavailable(shell, shells));
    };

    let mut command = command_for(program, shell, &params.command, &workdir, &environment.env);

    let child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return Terminal::Err(spawn_error(program, &error)),
    };
    let mut child = ChildGuard::new(child);
    let mut tree = Tree::new(&*child);

    // A foreground result starts in memory: it only becomes a file if it crosses
    // its inline budget, and then it is the same file `result.read` pages.
    let max_bytes = match result_budget(params.max_bytes, streams) {
        Ok(value) => value,
        Err(error) => return Terminal::Err(error),
    };
    let stream = Stream::foreground(Arc::clone(streams), request.agent.clone(), max_bytes);
    let stdout = child.stdout().take().expect("stdout is piped");
    let stderr = child.stderr().take().expect("stderr is piped");
    // The ceiling is reported by the stream and acted on here: only the owner of
    // the process can end it.
    let (ceiling, mut reached) = watch::channel(false);
    let lost_pipe = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let reader_flag = Arc::clone(&lost_pipe);
    let mut pumps = Pumps {
        stdout: tokio::spawn(pump(
            stdout,
            Arc::clone(&stream),
            Channel::Stdout,
            ceiling.clone(),
            Arc::clone(&lost_pipe),
        )),
        stderr: tokio::spawn(pump(
            stderr,
            Arc::clone(&stream),
            Channel::Stderr,
            ceiling,
            lost_pipe,
        )),
    };

    let budget = Duration::from_millis(params.timeout_ms.max(1));
    let deadline = Duration::from_millis(request.deadline_ms);
    let end = wait_for(&mut *child, &stop, budget, deadline, &mut reached).await;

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
    // Every byte must be folded before the terminal frame, so the readers are
    // drained here rather than left to race the response.
    let drained = pumps.drain().await;
    let clean = drained && !reader_flag.load(std::sync::atomic::Ordering::Relaxed);

    let reason = match &end {
        // A command that exited on its own still produced an incomplete result when
        // a pipe could not be read or was still open after the drain grace.
        End::Exit(Ok(_)) if clean => EndReason::SourceEnd,
        End::Ceiling => EndReason::Ceiling,
        _ => EndReason::Disconnect,
    };
    let mut facts = stream.finish(reason);
    facts.duration_ms = Some(started.elapsed().as_millis() as u64);
    match end {
        End::Exit(Ok(status)) => {
            facts.exit_code = status.code();
            facts.signal = signal_name(&status);
            let Tail {
                stdout,
                stderr,
                body: _,
            } = stream.tail();
            Terminal::Ok(json!(ShellRunResult {
                resolved_as: shell,
                tail: ShellTail { stdout, stderr },
                id: stream.id(),
                facts,
            }))
        }
        End::Exit(Err(error)) => Terminal::Err(
            ProtocolError::new(
                ErrorCode::UpstreamError,
                format!("cannot wait for the command: {error}"),
            )
            .with_data(with_output(
                json!({ "reason": REASON_WAIT_FAILED }),
                &stream,
                &facts,
            )),
        ),
        End::CommandTimeout => Terminal::Err(
            ProtocolError::new(
                ErrorCode::Timeout,
                format!(
                    "command exceeded its {} ms budget",
                    params.timeout_ms.max(1)
                ),
            )
            .with_data(with_output(
                json!({ "reason": REASON_COMMAND_TIMEOUT, "timeout_ms": budget.as_millis() as u64 }),
                &stream,
                &facts,
            )),
        ),
        End::Deadline => {
            let mut error = deadline_error(deadline);
            error.data = Some(with_output(
                error.data.take().unwrap_or_else(|| json!({})),
                &stream,
                &facts,
            ));
            Terminal::Err(error)
        }
        // The loop already answered `cancelled`; this value is dropped.
        End::Stopped => Terminal::Err(cancelled("cancelled")),
        // The command was cancelled because its output crossed the stop threshold.
        End::Ceiling => Terminal::Err(
            ProtocolError::new(
                ErrorCode::UpstreamError,
                "output too large: the command was stopped".to_string(),
            )
            .with_data(with_output(
                json!({ "reason": REASON_OUTPUT_TOO_LARGE }),
                &stream,
                &facts,
            )),
        ),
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
}

async fn wait_for(
    child: &mut dyn ChildWrapper,
    stop: &StopSignal,
    budget: Duration,
    deadline: Duration,
    ceiling: &mut watch::Receiver<bool>,
) -> End {
    tokio::select! {
        biased;
        () = stop.stopped() => End::Stopped,
        () = tokio::time::sleep(deadline) => End::Deadline,
        Ok(_) = ceiling.wait_for(|hit| *hit) => End::Ceiling,
        () = tokio::time::sleep(budget) => End::CommandTimeout,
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
) where
    R: AsyncRead + Unpin,
{
    let mut buffer = vec![0u8; READ_CHUNK];
    loop {
        match reader.read(&mut buffer).await {
            Ok(0) => break,
            Ok(read) => {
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
fn configure_tree(command: &mut CommandWrap) {
    command.wrap(ProcessGroup::leader());
}

#[cfg(windows)]
fn configure_tree(command: &mut CommandWrap) {
    // The job object replaces the old `CREATE_NEW_PROCESS_GROUP` flag and gives
    // explicit stops one tree-wide `start_kill`. KillOnDrop is deliberately absent:
    // ChildGuard owns that decision, so closing a naturally finished leader does
    // not kill descendants through JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
    command.wrap(JobObject);
}

#[cfg(not(any(unix, windows)))]
fn configure_tree(_command: &mut CommandWrap) {}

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

/// Canonical absolute working directory.
fn directory(raw: &str) -> Result<PathBuf, ProtocolError> {
    fs::path::validate(raw)?;
    let canonical =
        std::fs::canonicalize(raw).map_err(|error| fs::path::from_io(raw, "resolve", &error))?;
    if !canonical.is_dir() {
        return Err(fs::path::invalid(
            format!("not a directory on this node: {raw}"),
            json!({ "reason": fs::path::REASON_NOT_A_DIRECTORY, "path": raw }),
        ));
    }
    Ok(canonical)
}

fn unavailable(shell: ShellKind, shells: &Shells) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::ShellUnavailable,
        format!("{} is not available on this node", shell.as_str()),
    )
    .with_data(json!({
        "shell": shell.as_str(),
        "available": shells.available(),
    }))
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
