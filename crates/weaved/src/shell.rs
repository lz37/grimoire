//! `shell.run` and `shell.start`: one fresh shell per call, streamed back to the
//! sigil, or handed to the node's job table.
//!
//! Four rules shape this module:
//!
//! * **No inherited environment.** The child starts with an empty environment
//!   plus the documented basics ([`BASE_ENV`]); project activation stays the
//!   command's job (`direnv exec`, `nix develop -c`, ...).
//! * **Bounded memory.** A `shell.run` sends output as `event` frames while it is
//!   produced and only the last [`MAX_TAIL_BYTES`] of each stream is kept for the
//!   result, so a chatty command neither grows the node's memory nor the final
//!   frame. `shell.start` keeps no tail at all: its output belongs to the job and
//!   is bounded there ([`crate::job`]).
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
//! and checked against `deny_roots` before the process starts, and the result
//! carries no workspace field: the shell result describes the process, not the
//! association.

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use futures_util::future::BoxFuture;
#[cfg(windows)]
use process_wrap::tokio::JobObject;
#[cfg(unix)]
use process_wrap::tokio::ProcessGroup;
use process_wrap::tokio::{ChildWrapper, CommandWrap};
use serde_json::json;
use sigil_protocol::{
    ErrorCode, Event, JobChannel, JobKillParams, JobStatus, ProtocolError, ShellInfo, ShellKind,
    ShellRunParams, ShellRunResult, ShellStartParams, ShellStartResult, WeavedToSigil,
};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::config::ShellConfig;
use crate::exec::{StopSignal, StreamTask, Terminal, cancelled, deadline_error, decode};
use crate::fs::{self, DenyRoots};
use crate::job::{Job, JobManager};
use crate::sandbox::{NodePolicy, WorkspaceAccess};
use crate::workspace::Registry;

/// Bytes of each stream kept for the `shell.run` result.
pub const MAX_TAIL_BYTES: usize = 1024 * 1024;
/// Bytes requested per pipe read.
const READ_CHUNK: usize = 16 * 1024;
/// Trimming slack, so a chatty stream is trimmed in large steps, not per read.
const TAIL_SLACK: usize = 64 * 1024;
/// How long the readers may keep draining after the command ended or was killed.
const DRAIN_GRACE: Duration = Duration::from_secs(2);

/// `event.stream` value for standard output.
pub const STREAM_STDOUT: &str = "stdout";
/// `event.stream` value for standard error.
pub const STREAM_STDERR: &str = "stderr";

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
/// once it runs, the terminal frame is built from the exit status and the two
/// tails, after every event has gone out.
pub fn run(
    task: StreamTask,
    shells: Arc<Shells>,
    deny: Arc<DenyRoots>,
    workspaces: Arc<Registry>,
    policy: Arc<NodePolicy>,
) -> BoxFuture<'static, Terminal> {
    Box::pin(async move { start(task, &shells, &deny, &workspaces, &policy).await })
}

/// `shell.start` as the dispatcher's streaming half: spawn, register, answer.
///
/// No event frames belong to this request — the job's output is read later through
/// `job.output` — so the future settles as soon as the process exists and the job
/// table knows it. Its cancellation and deadline therefore cover exactly that
/// window; once the id is registered the job runs with no request behind it.
pub(crate) fn start_job(
    task: StreamTask,
    shells: Arc<Shells>,
    deny: Arc<DenyRoots>,
    workspaces: Arc<Registry>,
    jobs: Arc<JobManager>,
    policy: Arc<NodePolicy>,
) -> BoxFuture<'static, Terminal> {
    Box::pin(async move { background(task, &shells, &deny, &workspaces, &jobs, &policy).await })
}

async fn background(
    task: StreamTask,
    shells: &Shells,
    deny: &DenyRoots,
    workspaces: &Registry,
    jobs: &JobManager,
    node_policy: &NodePolicy,
) -> Terminal {
    let StreamTask {
        request,
        out: _,
        stop,
    } = task;
    let params: ShellStartParams = match decode(&request) {
        Ok(params) => params,
        Err(error) => return Terminal::Err(error),
    };
    if let Err(error) =
        crate::exec::require_capability(&request, sigil_protocol::ProcessCapability::Shell)
    {
        return Terminal::Err(error);
    }
    let deadline = Duration::from_millis(request.deadline_ms.max(1));
    let started = Instant::now();
    let workdir = match resolve_workdir(
        &params.workdir,
        params.workspace.as_deref(),
        workspaces,
        deny,
    ) {
        Ok(workdir) => workdir,
        Err(error) => return Terminal::Err(error),
    };
    let access = match shell_access(
        &workdir,
        params.workspace.as_deref(),
        workspaces,
        node_policy,
    ) {
        Ok(access) => access,
        Err(error) => return Terminal::Err(error),
    };
    // The node, not the caller, decides an omitted shell: resolve it before the
    // availability check, the reservation and the spawn, so every later answer
    // (error, job kind, result) names the family that actually ran.
    let shell = match select_shell(params.shell, &access, shells) {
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

    let mut command = match command_for(program, shell, &params.command, &workdir, &access) {
        Ok(command) => command,
        Err(error) => return Terminal::Err(error),
    };
    // Capacity is decided before anything is started: a start this node is going
    // to refuse must be refused while it still has no side effect, so the answer
    // `overloaded` can never leave a process, a pump or an orphaned group behind.
    let reservation = match jobs.reserve(shell, params.command) {
        Ok(reservation) => reservation,
        Err(error) => return Terminal::Err(error),
    };
    let child = match command.spawn() {
        Ok(child) => child,
        // Dropping the reservation returns the slot, and the record it displaced
        // with it: a failed spawn costs the node nothing.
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
        stdout: tokio::spawn(pump_job(stdout, Arc::clone(&job), JobChannel::Stdout)),
        stderr: tokio::spawn(pump_job(stderr, Arc::clone(&job), JobChannel::Stderr)),
    };
    tokio::spawn(supervise(child, Arc::clone(&job), pumps));

    if stop.is_stopped() {
        // The id never reaches the caller, so the job must not survive the answer.
        let _ = jobs.kill(&JobKillParams {
            job_id: job.id().to_string(),
            reason: Some("cancelled".to_string()),
        });
        return Terminal::Err(cancelled("cancelled"));
    }
    if started.elapsed() >= deadline {
        // The caller's transport deadline covers spawn and registration only; a
        // start that took longer than that is answered `timeout` and its job is
        // stopped, because the id never reaches anyone.
        let _ = jobs.kill(&JobKillParams {
            job_id: job.id().to_string(),
            reason: Some("deadline".to_string()),
        });
        return Terminal::Err(deadline_error(deadline));
    }
    Terminal::Ok(json!(ShellStartResult {
        resolved_as: shell,
        job_id: job.id().to_string(),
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
    access: &WorkspaceAccess,
) -> Result<CommandWrap, ProtocolError> {
    let args = vec![shell_flag(shell).to_string(), command.to_string()];
    let sandbox = access.sandbox();
    let env = sandbox.env.clone();
    let (program, args) = sandbox.command_with_env(program, &args, workdir, &env)?;
    let process_env = !sandbox.is_bwrap();
    let mut wrapped = CommandWrap::with_new(&program, |process| {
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
        if process_env {
            for (key, value) in &env {
                process.env(key, value);
            }
        }
    });
    configure_tree(&mut wrapped);
    Ok(wrapped)
}

/// Pick the family a request runs, inside the effective workspace policy.
fn select_shell(
    requested: Option<ShellKind>,
    access: &WorkspaceAccess,
    shells: &Shells,
) -> Result<ShellKind, ProtocolError> {
    let shell = requested.unwrap_or_else(platform_default);
    if access.shells.is_empty() {
        return Err(ProtocolError::new(
            ErrorCode::ShellUnavailable,
            "shell execution is not enabled for this workspace",
        )
        .with_data(json!({
            "reason": "workspace_shell_disabled",
            "shell": shell.as_str(),
            "hint": "declare [sandbox].shell in .weaved.toml",
        })));
    }
    if !access.allows_shell(shell) {
        return Err(ProtocolError::new(
            ErrorCode::ShellUnavailable,
            format!("{} is not allowed by this workspace", shell.as_str()),
        )
        .with_data(json!({
            "reason": "workspace_shell_denied",
            "shell": shell.as_str(),
            "allowed": access.shells.iter().map(|shell| shell.as_str()).collect::<Vec<_>>(),
            "available": shells.available(),
        })));
    }
    Ok(shell)
}

/// The policy a shell request runs under: its workspace's effective policy, or
/// the node policy when the workdir is outside every registered workspace.
fn shell_access(
    workdir: &Path,
    requested: Option<&str>,
    workspaces: &Registry,
    node: &NodePolicy,
) -> Result<WorkspaceAccess, ProtocolError> {
    if let Some(name) = requested {
        let access = workspaces.access(name)?;
        if !access.unrestricted && !access.allows_read(workdir) {
            return Err(ProtocolError::new(
                ErrorCode::ShellUnavailable,
                "the shell workdir is outside this workspace's read policy",
            )
            .with_data(json!({
                "reason": "workspace_path_denied",
                "workspace": name,
                "path": fs::path::display(workdir),
            })));
        }
        return Ok(access);
    }
    if let Some((name, access)) = workspaces.access_for_path(workdir) {
        if !access.unrestricted && !access.allows_read(workdir) {
            return Err(ProtocolError::new(
                ErrorCode::ShellUnavailable,
                "the shell workdir is outside this workspace's read policy",
            )
            .with_data(json!({
                "reason": "workspace_path_denied",
                "workspace": name,
                "path": fs::path::display(workdir),
            })));
        }
        return Ok(access);
    }
    if !node.sandbox.global_shell {
        return Err(ProtocolError::new(
            ErrorCode::ShellUnavailable,
            "shell execution outside a workspace is disabled on this node",
        )
        .with_data(json!({
            "reason": "global_shell_disabled",
            "path": fs::path::display(workdir),
        })));
    }
    let sandbox = node.node_sandbox();
    Ok(WorkspaceAccess {
        backend: sandbox.backend,
        read: sandbox.read,
        write: sandbox.write,
        network: sandbox.network,
        shells: node.available_shells.iter().copied().collect(),
        env: std::collections::BTreeMap::new(),
        direnv: false,
        environment: sigil_protocol::EnvironmentStatus::Skipped,
        unrestricted: node.unrestricted,
    })
}

/// A named workspace makes `workdir` relative to its registered root; the joined
/// path then goes through exactly the resolution an absolute one does.
fn resolve_workdir(
    raw: &str,
    workspace: Option<&str>,
    workspaces: &Registry,
    deny: &DenyRoots,
) -> Result<PathBuf, ProtocolError> {
    let workdir = match workspace {
        Some(name) => fs::path::display(&workspaces.resolve(name, raw)?),
        None => raw.to_string(),
    };
    directory(&workdir, deny)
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
async fn supervise(mut child: ChildGuard, job: Arc<Job>, mut pumps: Pumps) {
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
    pumps.drain().await;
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
    child.finish(natural_exit, job.status() == JobStatus::Killed);
}

/// Read one pipe of a background job to EOF, handing each decoded piece to the job.
async fn pump_job<R>(mut reader: R, job: Arc<Job>, channel: JobChannel)
where
    R: AsyncRead + Unpin,
{
    let mut decoder = Utf8Stream::default();
    let mut buffer = vec![0u8; READ_CHUNK];
    loop {
        let read = match reader.read(&mut buffer).await {
            Ok(0) => break,
            Ok(read) => read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        let (text, undecodable) = decoder.push(&buffer[..read]);
        job.append(channel, &text, undecodable);
    }
    // An incomplete sequence at EOF can never be completed; it was dropped.
    let (text, undecodable) = decoder.finish();
    job.append(channel, &text, undecodable);
}

async fn start(
    task: StreamTask,
    shells: &Shells,
    deny: &DenyRoots,
    workspaces: &Registry,
    node_policy: &NodePolicy,
) -> Terminal {
    let StreamTask { request, out, stop } = task;
    let params: ShellRunParams = match decode(&request) {
        Ok(params) => params,
        Err(error) => return Terminal::Err(error),
    };
    if let Err(error) =
        crate::exec::require_capability(&request, sigil_protocol::ProcessCapability::Shell)
    {
        return Terminal::Err(error);
    }
    let workdir = match resolve_workdir(
        &params.workdir,
        params.workspace.as_deref(),
        workspaces,
        deny,
    ) {
        Ok(workdir) => workdir,
        Err(error) => return Terminal::Err(error),
    };
    let access = match shell_access(
        &workdir,
        params.workspace.as_deref(),
        workspaces,
        node_policy,
    ) {
        Ok(access) => access,
        Err(error) => return Terminal::Err(error),
    };
    // Same rule as `shell.start`: the node's OS answers an omitted shell, and
    // the answer names it, before anything is checked, spawned or reported.
    let shell = match select_shell(params.shell, &access, shells) {
        Ok(shell) => shell,
        Err(error) => return Terminal::Err(error),
    };
    let Some(program) = shells.path(shell) else {
        return Terminal::Err(unavailable(shell, shells));
    };

    let mut command = match command_for(program, shell, &params.command, &workdir, &access) {
        Ok(command) => command,
        Err(error) => return Terminal::Err(error),
    };

    let child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return Terminal::Err(spawn_error(program, &error)),
    };
    let mut child = ChildGuard::new(child);
    let mut tree = Tree::new(&*child);

    let stdout = child.stdout().take().expect("stdout is piped");
    let stderr = child.stderr().take().expect("stderr is piped");
    let stdout_tail = Arc::new(Mutex::new(Tail::default()));
    let stderr_tail = Arc::new(Mutex::new(Tail::default()));
    let mut pumps = Pumps {
        stdout: tokio::spawn(pump(
            stdout,
            out.clone(),
            request.id.clone(),
            STREAM_STDOUT,
            Arc::clone(&stdout_tail),
        )),
        stderr: tokio::spawn(pump(
            stderr,
            out,
            request.id.clone(),
            STREAM_STDERR,
            Arc::clone(&stderr_tail),
        )),
    };

    let budget = Duration::from_millis(params.timeout_ms.max(1));
    let deadline = Duration::from_millis(request.deadline_ms);
    let end = wait_for(&mut *child, &stop, budget, deadline).await;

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
    // Every event must be out before the terminal frame, so the readers are
    // drained here rather than left to race the response.
    pumps.drain().await;

    let stdout = snapshot(&stdout_tail);
    let stderr = snapshot(&stderr_tail);
    let output = Output { stdout, stderr };
    match end {
        End::Exit(Ok(status)) => Terminal::Ok(json!(ShellRunResult {
            resolved_as: shell,
            exit_code: status.code(),
            signal: signal_name(&status),
            stdout: output.stdout.text,
            stderr: output.stderr.text,
            stdout_lost: output.stdout.lost,
            stderr_lost: output.stderr.lost,
        })),
        End::Exit(Err(error)) => Terminal::Err(
            ProtocolError::new(
                ErrorCode::UpstreamError,
                format!("cannot wait for the command: {error}"),
            )
            .with_data(with_output(json!({ "reason": "wait_failed" }), &output)),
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
                json!({ "reason": "command_timeout", "timeout_ms": budget.as_millis() as u64 }),
                &output,
            )),
        ),
        End::Deadline => {
            let mut error = deadline_error(deadline);
            error.data = Some(with_output(
                error.data.take().unwrap_or_else(|| json!({})),
                &output,
            ));
            Terminal::Err(error)
        }
        // The loop already answered `cancelled`; this value is dropped.
        End::Stopped => Terminal::Err(cancelled("cancelled")),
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
}

async fn wait_for(
    child: &mut dyn ChildWrapper,
    stop: &StopSignal,
    budget: Duration,
    deadline: Duration,
) -> End {
    tokio::select! {
        biased;
        () = stop.stopped() => End::Stopped,
        () = tokio::time::sleep(deadline) => End::Deadline,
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
    async fn drain(&mut self) {
        let drained = tokio::time::timeout(DRAIN_GRACE, async {
            let _ = (&mut self.stdout).await;
            let _ = (&mut self.stderr).await;
        })
        .await;
        if drained.is_err() {
            // Something outside the process group still holds a pipe. Keep what
            // was already streamed instead of waiting for it to close.
            self.stdout.abort();
            self.stderr.abort();
        }
    }
}

/// Read one pipe to EOF, streaming each chunk and keeping a bounded tail.
async fn pump<R>(
    mut reader: R,
    out: mpsc::Sender<WeavedToSigil>,
    id: String,
    stream: &'static str,
    tail: Arc<Mutex<Tail>>,
) where
    R: AsyncRead + Unpin,
{
    let mut decoder = Utf8Stream::default();
    let mut seq = 0u64;
    let mut buffer = vec![0u8; READ_CHUNK];
    loop {
        let read = match reader.read(&mut buffer).await {
            Ok(0) => break,
            Ok(read) => read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        let (text, undecodable) = decoder.push(&buffer[..read]);
        match emit(&out, &id, stream, seq, &tail, text, undecodable).await {
            Some(next) => seq = next,
            None => return,
        }
    }
    // An incomplete sequence at EOF can never be completed; it was dropped.
    let (text, undecodable) = decoder.finish();
    let _ = emit(&out, &id, stream, seq, &tail, text, undecodable).await;
}

/// Stream one chunk, keeping it in the tail. `None` means the link is gone.
async fn emit(
    out: &mpsc::Sender<WeavedToSigil>,
    id: &str,
    stream: &'static str,
    seq: u64,
    tail: &Mutex<Tail>,
    text: String,
    undecodable: bool,
) -> Option<u64> {
    if text.is_empty() {
        return Some(seq);
    }
    {
        let mut tail = lock(tail);
        tail.push(&text);
        if undecodable {
            tail.lost = true;
        }
    }
    let event = WeavedToSigil::Event(Event {
        id: id.to_string(),
        stream: stream.to_string(),
        seq,
        data: text,
        lost: undecodable.then_some(true),
    });
    out.send(event).await.ok().map(|()| seq + 1)
}

/// The last [`MAX_TAIL_BYTES`] of one stream, and whether anything was dropped.
#[derive(Debug, Default)]
struct Tail {
    text: String,
    lost: bool,
}

impl Tail {
    /// Append, trimming in large steps so a chatty stream costs O(n), not O(n²).
    fn push(&mut self, chunk: &str) {
        self.text.push_str(chunk);
        self.trim(MAX_TAIL_BYTES + TAIL_SLACK);
    }

    /// Cut the front so at most `cap` bytes remain, on a character boundary.
    fn trim(&mut self, cap: usize) {
        if self.text.len() <= cap {
            return;
        }
        let mut cut = self.text.len() - cap;
        while cut < self.text.len() && !self.text.is_char_boundary(cut) {
            cut += 1;
        }
        self.text.drain(..cut);
        self.lost = true;
    }
}

/// One stream as it reaches the wire.
#[derive(Debug)]
struct TailSnapshot {
    text: String,
    lost: bool,
}

struct Output {
    stdout: TailSnapshot,
    stderr: TailSnapshot,
}

/// The wire-visible tail: at most [`MAX_TAIL_BYTES`], whatever the trimming
/// slack left behind while the command was still running.
fn snapshot(tail: &Mutex<Tail>) -> TailSnapshot {
    let mut tail = lock(tail);
    tail.trim(MAX_TAIL_BYTES);
    TailSnapshot {
        text: tail.text.clone(),
        lost: tail.lost,
    }
}

/// Merge the tails into an error's `data`, so a failed command still reports
/// what it printed.
fn with_output(data: serde_json::Value, output: &Output) -> serde_json::Value {
    let mut data = match data {
        serde_json::Value::Object(map) => map,
        _ => serde_json::Map::new(),
    };
    data.insert("stdout".to_string(), json!(output.stdout.text));
    data.insert("stderr".to_string(), json!(output.stderr.text));
    data.insert("stdout_lost".to_string(), json!(output.stdout.lost));
    data.insert("stderr_lost".to_string(), json!(output.stderr.lost));
    serde_json::Value::Object(data)
}

/// A poisoned tail lock still holds valid text; recovering it is better than
/// losing the output because a reader task panicked.
fn lock(tail: &Mutex<Tail>) -> MutexGuard<'_, Tail> {
    tail.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Incremental UTF-8 decoding: a multi-byte character may be split across two
/// pipe reads, and the split is not lost data.
#[derive(Debug, Default)]
struct Utf8Stream {
    pending: Vec<u8>,
}

impl Utf8Stream {
    /// Decode everything decodable. `true` means bytes were replaced.
    fn push(&mut self, chunk: &[u8]) -> (String, bool) {
        self.pending.extend_from_slice(chunk);
        let mut text = String::new();
        let mut lost = false;
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(valid) => {
                    text.push_str(valid);
                    self.pending.clear();
                    return (text, lost);
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    text.push_str(
                        std::str::from_utf8(&self.pending[..valid])
                            .expect("valid_up_to is a valid prefix"),
                    );
                    match error.error_len() {
                        // An incomplete tail: keep it for the next chunk.
                        None => {
                            self.pending.drain(..valid);
                            return (text, lost);
                        }
                        // Illegal bytes: replace them and carry on.
                        Some(len) => {
                            text.push('\u{FFFD}');
                            lost = true;
                            self.pending.drain(..valid + len);
                        }
                    }
                }
            }
        }
    }

    /// End of stream: an incomplete sequence is a replacement character.
    fn finish(&mut self) -> (String, bool) {
        if self.pending.is_empty() {
            return (String::new(), false);
        }
        self.pending.clear();
        ("\u{FFFD}".to_string(), true)
    }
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

/// Canonical absolute working directory, checked against the deny roots before
/// anything is started in it.
fn directory(raw: &str, deny: &DenyRoots) -> Result<PathBuf, ProtocolError> {
    fs::path::validate(raw)?;
    let canonical =
        std::fs::canonicalize(raw).map_err(|error| fs::path::from_io(raw, "resolve", &error))?;
    fs::ensure_allowed(&canonical, deny)?;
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
        "reason": "spawn_failed",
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
mod tests {
    use super::*;

    use sigil_protocol::{JobKillOutcome, JobKillParams, JobOutputParams, Request};

    use crate::job::KILL_GRACE;
    use crate::test_support::temp_dir;

    fn with_bash(path: Option<&Path>) -> ShellConfig {
        ShellConfig {
            bash: path.map(|path| path.to_string_lossy().into_owned()),
            ..ShellConfig::default()
        }
    }

    #[test]
    fn every_shell_family_is_always_described_and_consistently() {
        for shells in [Shells::detect(), Shells::resolve(&ShellConfig::default())] {
            let info = shells.info();
            assert_eq!(
                info.keys().map(String::as_str).collect::<Vec<_>>(),
                ["bash", "cmd", "fish", "pwsh", "sh", "zsh"]
            );
            for (name, shell) in &info {
                assert_eq!(
                    shell.available,
                    shell.path.is_some(),
                    "{name} must not claim a shell it cannot name"
                );
                assert_eq!(
                    shells.available().contains(name),
                    shell.available,
                    "{name} must appear in the available list exactly when it is available"
                );
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_unix_node_defaults_to_bash_and_no_pwsh() {
        let shells = Shells::detect();
        let bash = shells
            .path(ShellKind::Bash)
            .expect("bash is a Unix default");
        assert!(bash.is_absolute(), "{bash:?} must be absolute");
        assert!(executable(bash));
        assert!(shells.path(ShellKind::Pwsh).is_none());
        assert!(shells.path(ShellKind::Cmd).is_none());
        assert!(shells.available().contains(&"bash".to_string()));
    }

    #[test]
    fn a_configured_shell_that_does_not_exist_is_unavailable() {
        let dir = temp_dir("shells-missing");
        let missing = dir.join("bash");
        let shells = Shells::resolve(&with_bash(Some(&missing)));
        assert!(shells.path(ShellKind::Bash).is_none());
        assert!(!shells.info()["bash"].available);
    }

    #[cfg(unix)]
    #[test]
    fn a_configured_shell_must_be_an_executable_file() {
        use std::os::unix::fs::PermissionsExt;

        let dir = temp_dir("shells-mode");
        let script = dir.join("bash");
        std::fs::write(&script, "#!/bin/sh\n").expect("write");

        assert!(
            Shells::resolve(&with_bash(Some(&script)))
                .path(ShellKind::Bash)
                .is_none()
        );
        assert!(
            Shells::resolve(&with_bash(Some(&dir)))
                .path(ShellKind::Bash)
                .is_none(),
            "a directory is not a shell"
        );

        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        let shells = Shells::resolve(&with_bash(Some(&script)));
        assert_eq!(shells.path(ShellKind::Bash), Some(script.as_path()));
        assert_eq!(
            shells.info()["bash"].path.as_deref(),
            Some(script.to_string_lossy().as_ref())
        );
    }

    #[test]
    fn a_split_character_is_not_lost_data() {
        let mut decoder = Utf8Stream::default();
        let bytes = "héllo".as_bytes();
        let (first, lost) = decoder.push(&bytes[..2]);
        assert!(!lost);
        assert_eq!(first, "h");
        let (second, lost) = decoder.push(&bytes[2..]);
        assert!(!lost);
        assert_eq!(second, "éllo");
        assert_eq!(decoder.finish(), (String::new(), false));
    }

    #[test]
    fn illegal_bytes_are_replaced_and_marked_lost() {
        let mut decoder = Utf8Stream::default();
        let (text, lost) = decoder.push(&[b'a', 0xff, b'b']);
        assert!(lost);
        assert_eq!(text, "a\u{FFFD}b");
    }

    #[test]
    fn an_incomplete_sequence_at_eof_is_replaced() {
        let mut decoder = Utf8Stream::default();
        let bytes = "é".as_bytes();
        let (text, lost) = decoder.push(&bytes[..1]);
        assert!(text.is_empty(), "an incomplete character is held back");
        assert!(!lost);
        assert_eq!(decoder.finish(), ("\u{FFFD}".to_string(), true));
        assert_eq!(
            decoder.finish(),
            (String::new(), false),
            "finishing twice is empty"
        );
    }

    #[test]
    fn the_tail_keeps_the_last_mib_and_marks_the_loss() {
        let chunk = "x".repeat(64 * 1024);
        let tail = Mutex::new(Tail::default());
        for _ in 0..40 {
            lock(&tail).push(&chunk);
        }
        // 2.5 MiB written; the result keeps the tail, bounded by the cap.
        let capped = snapshot(&tail);
        assert!(
            capped.text.len() <= MAX_TAIL_BYTES,
            "kept {} bytes",
            capped.text.len()
        );
        assert!(capped.lost);
        assert!(capped.text.bytes().all(|byte| byte == b'x'));
        assert!(capped.text.ends_with("xxxxxxxx"), "the newest bytes win");
    }

    /// Trimming happens in slack-sized steps while the command runs, so a stream
    /// that stops just past the cap must still be cut for the result.
    #[test]
    fn a_stream_that_stops_between_the_cap_and_the_slack_is_still_capped() {
        let tail = Mutex::new(Tail::default());
        lock(&tail).push(&"x".repeat(MAX_TAIL_BYTES + 14_016));
        assert!(
            lock(&tail).text.len() > MAX_TAIL_BYTES,
            "slack is held back"
        );
        let capped = snapshot(&tail);
        assert_eq!(capped.text.len(), MAX_TAIL_BYTES);
        assert!(capped.lost);
    }

    #[test]
    fn a_small_stream_is_kept_whole_and_never_marked_lost() {
        let mut tail = Tail::default();
        tail.push("one\n");
        tail.push("two\n");
        assert_eq!(tail.text, "one\ntwo\n");
        assert!(!tail.lost);
    }

    #[test]
    fn the_tail_cuts_on_a_character_boundary() {
        let tail = Mutex::new(Tail::default());
        lock(&tail).push(&"é".repeat(1024 * 1024)); // 2 MiB of two-byte characters
        let capped = snapshot(&tail);
        assert!(capped.text.len() <= MAX_TAIL_BYTES);
        assert!(capped.text.chars().all(|character| character == 'é'));
    }

    #[test]
    fn the_environment_is_only_the_documented_basics() {
        let env = base_env();
        for (key, _) in &env {
            assert!(
                BASE_ENV.contains(&key.as_str()),
                "{key} is not one of the documented basics"
            );
        }
        assert!(
            env.iter().any(|(key, _)| key == "PATH"),
            "PATH is always injected so a command can resolve its own name"
        );
    }

    #[test]
    fn a_workdir_must_be_an_absolute_existing_directory() {
        let dir = temp_dir("shell-directory");
        let file = dir.join("a.txt");
        std::fs::write(&file, "x\n").expect("write");
        let deny = DenyRoots::default();

        assert!(
            directory(&file.to_string_lossy(), &deny).is_err(),
            "a file is not a directory"
        );
        assert_eq!(
            directory(&file.to_string_lossy(), &deny)
                .expect_err("a file is not a directory")
                .reason(),
            Some(fs::path::REASON_NOT_A_DIRECTORY)
        );
        assert_eq!(
            directory(&dir.join("absent").to_string_lossy(), &deny)
                .expect_err("missing")
                .reason(),
            Some(fs::path::REASON_NOT_FOUND)
        );
        assert_eq!(
            directory("relative/dir", &deny)
                .expect_err("relative")
                .reason(),
            Some(fs::path::REASON_ILLEGAL_ON_TARGET)
        );
        assert_eq!(
            directory(&dir.to_string_lossy(), &deny).expect("the directory resolves"),
            std::fs::canonicalize(&dir).expect("canonical")
        );

        let denied = DenyRoots::new(vec![dir.to_string_lossy().into_owned()]);
        assert_eq!(
            directory(&dir.to_string_lossy(), &denied)
                .expect_err("a denied root")
                .code
                .as_str(),
            "path_denied"
        );
    }

    #[test]
    fn an_absent_shell_names_what_the_node_has() {
        let dir = temp_dir("shells-unavailable");
        let shells = Shells::resolve(&with_bash(None));
        let error = unavailable(ShellKind::Pwsh, &shells);
        assert_eq!(error.code.as_str(), "shell_unavailable");
        let data = error.data.expect("structured data");
        assert_eq!(data["shell"], "pwsh");
        assert_eq!(
            data["available"],
            serde_json::json!(shells.available()),
            "the list is the node's own answer"
        );
        // `with_bash(None)` still resolves the platform default, so the list is
        // whatever this machine really has; the shape is what is under test.
        assert!(dir.is_dir());
    }

    #[test]
    fn each_shell_gets_its_own_command_flag() {
        assert_eq!(shell_flag(ShellKind::Bash), "-c");
        assert_eq!(shell_flag(ShellKind::Pwsh), "-Command");
    }

    // ---- background jobs: admission, the kill races, and the grace ----------

    /// One `shell.start` request as the dispatcher would hand it over. An absent
    /// shell is absent from the JSON, exactly as a caller would omit it.
    fn start_task_with(
        shell: Option<&str>,
        command: &str,
        workdir: &Path,
        stop: StopSignal,
    ) -> (StreamTask, mpsc::Receiver<WeavedToSigil>) {
        let (out, rx) = mpsc::channel(4);
        let mut params = json!({
            "command": command,
            "workdir": workdir.to_string_lossy(),
        });
        if let Some(shell) = shell {
            params["shell"] = json!(shell);
        }
        let task = StreamTask {
            request: Request {
                id: "st1".to_string(),
                method: sigil_protocol::METHOD_SHELL_START.to_string(),
                params,
                agent: None,
                session: None,
                grant_roots: Some(vec![std::env::temp_dir().to_string_lossy().into_owned()]),
                grant_capabilities: Some(sigil_protocol::ProcessCapability::ALL.to_vec()),
                deadline_ms: 5_000,
            },
            out,
            stop,
        };
        (task, rx)
    }

    fn start_task(
        command: &str,
        workdir: &Path,
        stop: StopSignal,
    ) -> (StreamTask, mpsc::Receiver<WeavedToSigil>) {
        start_task_with(Some("bash"), command, workdir, stop)
    }

    /// One `shell.run` request, with the shell omitted from the JSON when `None`.
    fn run_task(
        shell: Option<&str>,
        command: &str,
        workdir: &Path,
    ) -> (StreamTask, mpsc::Receiver<WeavedToSigil>) {
        let (out, rx) = mpsc::channel(16);
        let mut params = json!({
            "command": command,
            "workdir": workdir.to_string_lossy(),
            "timeout_ms": 5_000,
        });
        if let Some(shell) = shell {
            params["shell"] = json!(shell);
        }
        let task = StreamTask {
            request: Request {
                id: "r1".to_string(),
                method: sigil_protocol::METHOD_SHELL_RUN.to_string(),
                params,
                agent: None,
                session: None,
                grant_roots: Some(vec![std::env::temp_dir().to_string_lossy().into_owned()]),
                grant_capabilities: Some(sigil_protocol::ProcessCapability::ALL.to_vec()),
                deadline_ms: 15_000,
            },
            out,
            stop: StopSignal::new(),
        };
        (task, rx)
    }

    /// A workspace without a shell declaration is refused before any process is
    /// started, even when the node has a usable shell.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_workspace_without_shell_is_refused_before_spawn() {
        let dir = temp_dir("shell-workspace-closed");
        std::fs::write(
            dir.join(".weaved.toml"),
            "version = 1\n[sandbox]\nread = [\".\"]\n",
        )
        .expect("policy");
        let root = std::fs::canonicalize(&dir).expect("canonical");
        let node = NodePolicy::new(
            crate::sandbox::SandboxConfig {
                backend: crate::sandbox::SandboxBackend::None,
                network: true,
                global_shell: false,
                read: vec![root.to_string_lossy().into_owned()],
                write: vec![root.to_string_lossy().into_owned()],
                workspaces: Default::default(),
            },
            [ShellKind::Bash],
            ShellKind::Bash,
        );
        let registry = Registry::with_policy(node.clone());
        let info = registry
            .open(
                &sigil_protocol::WorkspaceOpenParams {
                    path: root.to_string_lossy().into_owned(),
                    name: None,
                    direnv: None,
                    timeout_ms: None,
                },
                &DenyRoots::default(),
            )
            .expect("open");
        let (mut task, _rx) = run_task(Some("bash"), "true", &dir);
        task.request.params["workspace"] = json!(info.name);
        task.request.params["workdir"] = json!(".");
        let terminal = start(
            task,
            &Shells::detect(),
            &DenyRoots::default(),
            &registry,
            &node,
        )
        .await;
        let Terminal::Err(error) = terminal else {
            panic!("a closed workspace must not run a shell");
        };
        assert_eq!(error.code, ErrorCode::ShellUnavailable);
        assert_eq!(error.reason(), Some("workspace_shell_disabled"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_shell_outside_every_workspace_needs_global_shell() {
        let dir = temp_dir("shell-global-closed");
        let node = NodePolicy::new(
            crate::sandbox::SandboxConfig {
                backend: crate::sandbox::SandboxBackend::None,
                network: true,
                global_shell: false,
                read: vec![dir.to_string_lossy().into_owned()],
                write: vec![dir.to_string_lossy().into_owned()],
                workspaces: Default::default(),
            },
            [ShellKind::Bash],
            ShellKind::Bash,
        );
        let (task, _rx) = run_task(Some("bash"), "true", &dir);
        let terminal = start(
            task,
            &Shells::detect(),
            &DenyRoots::default(),
            &Registry::with_policy(node.clone()),
            &node,
        )
        .await;
        let Terminal::Err(error) = terminal else {
            panic!("global shell is closed");
        };
        assert_eq!(error.code, ErrorCode::ShellUnavailable);
        assert_eq!(error.reason(), Some("global_shell_disabled"));
    }

    /// A resolved direnv environment reaches the shell child.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_shell_child_receives_the_resolved_direnv_environment() {
        use std::os::unix::fs::PermissionsExt;

        let dir = temp_dir("shell-direnv-env");
        let script = dir.join("fake-direnv");
        std::fs::write(
            &script,
            "#!/bin/sh\nprintf '{\"GRIMOIRE_CHILD_ENV\":\"from-direnv\"}'\n",
        )
        .expect("direnv script");
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        std::fs::write(
            dir.join(".weaved.toml"),
            "version = 1\n[sandbox]\nread = [\".\"]\nwrite = [\".\"]\nshell = \"bash\"\n",
        )
        .expect("policy");
        let root = std::fs::canonicalize(&dir).expect("canonical");
        let node = NodePolicy::new(
            crate::sandbox::SandboxConfig {
                backend: crate::sandbox::SandboxBackend::None,
                network: true,
                global_shell: false,
                read: vec![root.to_string_lossy().into_owned()],
                write: vec![root.to_string_lossy().into_owned()],
                workspaces: Default::default(),
            },
            [ShellKind::Bash],
            ShellKind::Bash,
        )
        .with_environment(crate::sandbox::EnvironmentConfig {
            direnv: true,
            direnv_bin: Some(script.to_string_lossy().into_owned()),
            direnv_timeout_ms: 1_000,
        });
        let registry = Registry::with_policy(node.clone());
        let info = registry
            .open(
                &sigil_protocol::WorkspaceOpenParams {
                    path: root.to_string_lossy().into_owned(),
                    name: None,
                    direnv: None,
                    timeout_ms: None,
                },
                &DenyRoots::default(),
            )
            .expect("open");
        let (mut task, _rx) = run_task(Some("bash"), "printf '%s' \"$GRIMOIRE_CHILD_ENV\"", &dir);
        task.request.params["workspace"] = json!(info.name);
        task.request.params["workdir"] = json!(".");
        let terminal = start(
            task,
            &Shells::detect(),
            &DenyRoots::default(),
            &registry,
            &node,
        )
        .await;
        let Terminal::Ok(value) = terminal else {
            panic!("the shell must run: {terminal:?}");
        };
        let result: sigil_protocol::ShellRunResult =
            serde_json::from_value(value).expect("shell result");
        assert_eq!(result.stdout, "from-direnv");
    }

    /// A grant that can read a path still cannot start a shell unless the
    /// process capability travels with the call.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_shell_without_its_process_capability_is_refused_before_spawn() {
        let dir = temp_dir("shell-capability");
        let (mut task, _rx) = run_task(Some("bash"), "true", &dir);
        task.request.grant_capabilities = None;
        let terminal = start(
            task,
            &Shells::detect(),
            &DenyRoots::default(),
            &Registry::new(),
            &NodePolicy::default(),
        )
        .await;
        let Terminal::Err(error) = terminal else {
            panic!("a missing shell capability must be refused");
        };
        assert_eq!(error.code, ErrorCode::GrantDenied);
        assert_eq!(error.reason(), Some("process_not_granted"));
    }

    /// One `shell.start` against the given shells set.
    async fn start_with(
        shells: &Shells,
        jobs: &JobManager,
        shell: Option<&str>,
        command: &str,
        workdir: &Path,
    ) -> Terminal {
        let (task, _rx) = start_task_with(shell, command, workdir, StopSignal::new());
        background(
            task,
            shells,
            &DenyRoots::default(),
            &Registry::new(),
            jobs,
            &NodePolicy::default(),
        )
        .await
    }

    /// One `shell.run` against the given shells set.
    async fn run_with(
        shells: &Shells,
        shell: Option<&str>,
        command: &str,
        workdir: &Path,
    ) -> Terminal {
        let (task, _rx) = run_task(shell, command, workdir);
        start(
            task,
            shells,
            &DenyRoots::default(),
            &Registry::new(),
            &NodePolicy::default(),
        )
        .await
    }

    /// A `pwsh` stand-in that runs its `-Command` argument through `/bin/sh`, so
    /// a Unix test can prove an explicit shell family reached the spawn.
    #[cfg(unix)]
    fn shells_with_pwsh_stub(dir: &Path) -> Shells {
        use std::os::unix::fs::PermissionsExt;

        let script = dir.join("pwsh");
        std::fs::write(&script, "#!/bin/sh\nshift\nexec /bin/sh -c \"$1\"\n").expect("write");
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        Shells::resolve(&ShellConfig {
            pwsh: Some(script.to_string_lossy().into_owned()),
            ..ShellConfig::default()
        })
    }

    /// An omitted shell is the node's answer, and the foreground result says
    /// which family that answer meant.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_omitted_shell_foreground_resolves_to_the_platform_default() {
        let dir = temp_dir("shell-default-run");
        let terminal = run_with(&Shells::detect(), None, "printf default", &dir).await;
        let Terminal::Ok(result) = terminal else {
            panic!("the command runs: {terminal:?}");
        };
        let result: ShellRunResult = serde_json::from_value(result).expect("shell result");
        assert_eq!(result.resolved_as, platform_default());
        assert_eq!(result.resolved_as, ShellKind::Bash);
        assert_eq!(result.exit_code, Some(0));
        assert_eq!(result.stdout, "default");
    }

    /// The background handle names the same resolution, and the job it admits is
    /// really that family.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_omitted_shell_background_resolves_to_the_platform_default() {
        let dir = temp_dir("shell-default-start");
        let jobs = JobManager::new();
        let terminal = start_with(&Shells::detect(), &jobs, None, "printf background", &dir).await;
        let Terminal::Ok(started) = terminal else {
            panic!("the job starts: {terminal:?}");
        };
        let started: ShellStartResult = serde_json::from_value(started).expect("start result");
        assert_eq!(started.resolved_as, platform_default());
        assert_eq!(started.resolved_as, ShellKind::Bash);

        let job = jobs.get(&started.job_id).expect("admitted");
        assert_eq!(job.snapshot().kind, ShellKind::Bash);
        let settled = jobs
            .output_wait(&JobOutputParams {
                job_id: started.job_id,
                from_seq: 0,
                limit_bytes: None,
                wait_ms: Some(5_000),
            })
            .await
            .expect("settlement");
        let text: String = settled.chunks.into_iter().map(|chunk| chunk.text).collect();
        assert_eq!(text, "background");
    }

    /// An explicit family still wins over the platform default, and both result
    /// paths report the family that actually ran.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_explicit_shell_overrides_the_platform_default_in_both_paths() {
        let dir = temp_dir("shell-explicit");
        let shells = shells_with_pwsh_stub(&dir);

        let terminal = run_with(&shells, Some("pwsh"), "printf explicit", &dir).await;
        let Terminal::Ok(result) = terminal else {
            panic!("the command runs: {terminal:?}");
        };
        let result: ShellRunResult = serde_json::from_value(result).expect("shell result");
        assert_eq!(result.resolved_as, ShellKind::Pwsh);
        assert_eq!(result.stdout, "explicit");

        let jobs = JobManager::new();
        let terminal = start_with(&shells, &jobs, Some("pwsh"), "printf started", &dir).await;
        let Terminal::Ok(started) = terminal else {
            panic!("the job starts: {terminal:?}");
        };
        let started: ShellStartResult = serde_json::from_value(started).expect("start result");
        assert_eq!(started.resolved_as, ShellKind::Pwsh);
        assert_eq!(
            jobs.get(&started.job_id).expect("admitted").snapshot().kind,
            ShellKind::Pwsh
        );
    }

    /// One `shell.start` against a fresh node, answered as the dispatcher sees it.
    async fn start_in(jobs: &JobManager, command: &str, workdir: &Path) -> Terminal {
        let (task, _rx) = start_task(command, workdir, StopSignal::new());
        background(
            task,
            &Shells::detect(),
            &DenyRoots::default(),
            &Registry::new(),
            jobs,
            &NodePolicy::default(),
        )
        .await
    }

    /// Whether a pid of this user's still exists. Signal 0 checks without touching
    /// the process, which is the only portable question here.
    #[cfg(unix)]
    fn alive(pid: i32) -> bool {
        // SAFETY: kill(2) with signal 0 delivers nothing and touches no memory.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    /// The leader and grandchild pids a test command wrote, once the file exists.
    #[cfg(unix)]
    async fn written_pids(path: &Path) -> (i32, i32) {
        for _ in 0..250 {
            if let Ok(text) = std::fs::read_to_string(path) {
                let mut parts = text.split_whitespace();
                if let (Some(leader), Some(child)) = (parts.next(), parts.next())
                    && let (Ok(leader), Ok(child)) = (leader.parse::<i32>(), child.parse::<i32>())
                {
                    return (leader, child);
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the command never wrote its pids");
    }

    /// A start this node has no room for is refused before anything runs: a
    /// command that did run would leave its marker, and a process, behind.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_refused_start_never_runs_the_command() {
        let dir = temp_dir("job-capacity");
        let marker = dir.join("spawned");
        let jobs = JobManager::new();
        // Every slot is live, so nothing can be evicted to make room.
        for _ in 0..sigil_protocol::MAX_RETAINED_JOBS {
            jobs.reserve(ShellKind::Bash, "occupied".to_string())
                .expect("a free slot")
                .commit();
        }
        let command = format!("printf spawned > '{}'; sleep 30", marker.display());

        let terminal = start_in(&jobs, &command, &dir).await;
        let Terminal::Err(error) = terminal else {
            panic!("a full table must refuse the start");
        };
        assert_eq!(error.code.as_str(), "overloaded");
        assert_eq!(error.reason(), Some(sigil_protocol::REASON_JOB_CAPACITY));

        // A wrong implementation spawned first and killed after: the command would
        // have had time to write its marker.
        tokio::time::sleep(Duration::from_millis(250)).await;
        assert!(!marker.exists(), "the refused command must never have run");
        assert_eq!(
            jobs.list().jobs.len(),
            sigil_protocol::MAX_RETAINED_JOBS as usize,
            "a refusal adds no record"
        );
    }

    /// A kill that lands between admission and the attach has no group to signal.
    /// The attach must deliver that stop to the group it creates.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_kill_before_the_group_is_attached_still_reaches_it() {
        let dir = temp_dir("job-attach-race");
        let command = "while :; do sleep 0.05; done".to_string();
        let shells = Shells::detect();
        let program = shells.path(ShellKind::Bash).expect("bash on a Unix node");
        let jobs = JobManager::new();

        let reservation = jobs
            .reserve(ShellKind::Bash, command.clone())
            .expect("a free slot");
        let mut line = command_for(
            program,
            ShellKind::Bash,
            &command,
            &dir,
            &WorkspaceAccess::unrestricted(),
        )
        .expect("a command");
        let mut child = line.spawn().expect("the command starts");
        let tree = Tree::new(&*child);

        // The window under test: the job is registered, the group is not attached.
        let job = reservation.commit();
        let killed = jobs
            .kill(&JobKillParams {
                job_id: job.id().to_string(),
                reason: Some("cancelled".to_string()),
            })
            .expect("kill");
        assert_eq!(killed.outcome, JobKillOutcome::CancellationRequested);
        assert_eq!(job.status(), JobStatus::Stopping);

        job.attach_tree(tree);
        let status = tokio::time::timeout(Duration::from_secs(5), wait_leader(&mut *child))
            .await
            .expect("attach must deliver the stop the kill could not")
            .expect("the leader is reaped");
        assert!(!status.success(), "SIGTERM ended the untrapped shell");
    }

    /// The leader can be gone while the pipes stay open. §4.7 calls that window
    /// `stopping`, and a first kill in it is not a duplicate: it must send SIGTERM
    /// to the group holding the pipes, and the settlement is `killed`.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_kill_after_the_leader_exited_still_reaches_the_draining_group() {
        let dir = temp_dir("job-drain-race");
        let pids = dir.join("pids");
        let marker = dir.join("termed");
        // The leader writes both pids and exits at once. The grandchild keeps the
        // pipes open and records the SIGTERM it traps, so the test can tell a
        // signal that was sent from one that was skipped.
        let command = format!(
            "( trap 'printf term > {marker}; exit 0' TERM; while :; do sleep 0.05; done ) & \
             printf '%s %s\\n' \"$$\" \"$!\" > '{pids}'; exit 0",
            marker = marker.display(),
            pids = pids.display()
        );
        let jobs = JobManager::new();
        let Terminal::Ok(started) = start_in(&jobs, &command, &dir).await else {
            panic!("the job starts");
        };
        let job_id = started["job_id"].as_str().expect("an id").to_string();
        let job = jobs.get(&job_id).expect("admitted");

        let (leader, child) = written_pids(&pids).await;
        // The leader must be reaped *and* the record must already say `stopping`:
        // that is the window §4.7 describes, and it is where the kill lands.
        let mut draining = false;
        for _ in 0..150 {
            if !alive(leader) && job.status() == JobStatus::Stopping {
                draining = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(
            draining,
            "the leader-exited drain window is `stopping`, not `running`"
        );
        assert!(alive(child), "the grandchild holds the pipes open");
        assert!(!marker.exists(), "nothing has signalled the group yet");

        let killed = jobs
            .kill(&JobKillParams {
                job_id: job_id.clone(),
                reason: Some("drain".to_string()),
            })
            .expect("kill");
        assert_eq!(killed.outcome, JobKillOutcome::CancellationRequested);
        assert_eq!(
            killed.job.status,
            JobStatus::Stopping,
            "the kill requests the stop, the settlement reports it"
        );

        for _ in 0..150 {
            if marker.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            marker.exists(),
            "the first kill in the drain window must send SIGTERM"
        );

        let settled = jobs
            .output_wait(&JobOutputParams {
                job_id,
                from_seq: 0,
                limit_bytes: None,
                wait_ms: Some(5_000),
            })
            .await
            .expect("settlement");
        assert_eq!(settled.job.status, JobStatus::Killed);
        assert_eq!(settled.job.detail.as_deref(), Some("killed: drain"));
        // The subshell is reparented when the leader exits, so its exit is reaped
        // by init, not by this process: poll instead of assuming it is already gone.
        for _ in 0..100 {
            if !alive(child) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(
            !alive(child),
            "the group that kept the pipes open must be gone"
        );
    }

    /// A group that ignores SIGTERM must not hold the job in `stopping` forever:
    /// the trap proves SIGTERM arrived, staying alive proves it was not enough,
    /// and the SIGKILL that follows is what settles the job.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_group_that_ignores_sigterm_is_killed_after_the_grace() {
        let dir = temp_dir("job-term-grace");
        let ready = dir.join("ready");
        let marker = dir.join("termed");
        let command = format!(
            "trap 'printf term >> {}' TERM; printf ready > {}; while :; do sleep 0.05; done",
            marker.display(),
            ready.display()
        );
        let jobs = JobManager::new();
        let Terminal::Ok(started) = start_in(&jobs, &command, &dir).await else {
            panic!("the job starts");
        };
        let job_id = started["job_id"].as_str().expect("an id").to_string();
        for _ in 0..150 {
            if ready.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(ready.exists(), "the TERM trap is installed before the kill");

        let began = Instant::now();
        let killed = jobs
            .kill(&JobKillParams {
                job_id: job_id.clone(),
                reason: Some("stubborn".to_string()),
            })
            .expect("kill");
        assert_eq!(killed.outcome, JobKillOutcome::CancellationRequested);
        assert_eq!(
            killed.job.status,
            JobStatus::Stopping,
            "a kill is a request"
        );

        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(marker.exists(), "the group was asked to stop with SIGTERM");
        assert_eq!(
            jobs.get(&job_id).expect("job").status(),
            JobStatus::Stopping,
            "SIGTERM alone must not settle a group that ignores it"
        );
        assert!(began.elapsed() < KILL_GRACE, "the grace is not over yet");

        let settled = jobs
            .output_wait(&JobOutputParams {
                job_id,
                from_seq: 0,
                limit_bytes: None,
                wait_ms: Some(KILL_GRACE.as_millis() as u64 + 3_000),
            })
            .await
            .expect("settlement");
        assert_eq!(settled.job.status, JobStatus::Killed);
        assert!(settled.job.finished_at.is_some());
        assert!(
            began.elapsed() >= KILL_GRACE,
            "the SIGKILL waits for the grace"
        );
    }
}
