//! `shell.run`: one fresh shell per call, streamed back to the sigil.
//!
//! Four rules shape this module:
//!
//! * **No inherited environment.** The child starts with an empty environment
//!   plus the documented basics ([`BASE_ENV`]); project activation stays the
//!   command's job (`direnv exec`, `nix develop -c`, ...).
//! * **Bounded memory.** Output leaves as `event` frames while it is produced
//!   and only the last [`MAX_TAIL_BYTES`] of each stream is kept for the result,
//!   so a chatty command neither grows the node's memory nor the final frame.
//! * **One process tree.** The child starts a new session, a stop kills the
//!   whole group, and the guard owning the group also kills on drop: a link that
//!   dies mid-command leaves no orphan behind.
//! * **The command budget is not the transport budget.** `timeout_ms` kills the
//!   command and reports what it printed; `request.deadline_ms` is the caller's
//!   backstop and is answered with the plain `timeout` of the dispatcher.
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
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde_json::json;
use sigil_protocol::{
    ErrorCode, Event, ProtocolError, ShellInfo, ShellKind, ShellRunParams, ShellRunResult,
    WeavedToSigil,
};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{Child, Command};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::config::ShellConfig;
use crate::exec::{StopSignal, StreamTask, Terminal, cancelled, deadline_error, decode};
use crate::fs::{self, DenyRoots};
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
    pwsh: Option<PathBuf>,
}

impl Shells {
    /// Resolve the configured overrides, falling back to the platform defaults.
    ///
    /// A path that is missing or not executable is logged and advertised as
    /// unavailable: an operator typo must not look like a working shell until
    /// the first command fails.
    pub fn resolve(config: &ShellConfig) -> Self {
        Self {
            bash: resolve_one(ShellKind::Bash, config.bash.as_deref()),
            pwsh: resolve_one(ShellKind::Pwsh, config.pwsh.as_deref()),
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
            ShellKind::Pwsh => &self.pwsh,
        }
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
) -> BoxFuture<'static, Terminal> {
    Box::pin(async move { start(task, &shells, &deny, &workspaces).await })
}

async fn start(
    task: StreamTask,
    shells: &Shells,
    deny: &DenyRoots,
    workspaces: &Registry,
) -> Terminal {
    let StreamTask { request, out, stop } = task;
    let params: ShellRunParams = match decode(&request) {
        Ok(params) => params,
        Err(error) => return Terminal::Err(error),
    };
    let Some(program) = shells.path(params.shell) else {
        return Terminal::Err(unavailable(params.shell, shells));
    };
    // A named workspace makes `workdir` relative to its registered root; the
    // joined path then goes through exactly the resolution an absolute one does.
    let workdir = match &params.workspace {
        Some(name) => match workspaces.resolve(name, &params.workdir) {
            Ok(path) => fs::path::display(&path),
            Err(error) => return Terminal::Err(error),
        },
        None => params.workdir.clone(),
    };
    let workdir = match directory(&workdir, deny) {
        Ok(workdir) => workdir,
        Err(error) => return Terminal::Err(error),
    };

    let mut command = Command::new(program);
    command
        .arg(shell_flag(params.shell))
        .arg(&params.command)
        .current_dir(&workdir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    command.env_clear();
    for (key, value) in base_env() {
        command.env(key, value);
    }
    configure_tree(&mut command);

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return Terminal::Err(spawn_error(program, &error)),
    };
    let mut tree = Tree::new(&child);

    let stdout = child.stdout.take().expect("stdout is piped");
    let stderr = child.stderr.take().expect("stderr is piped");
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
    let end = wait_for(&mut child, &stop, budget, deadline).await;

    match &end {
        // The command exited on its own. A process it started may legitimately
        // outlive it, so the group is left alone.
        End::Exit(Ok(_)) => tree.disarm(),
        // Anything else ends the command: kill the tree, then reap the leader so
        // nothing is left for init to collect.
        _ => {
            tree.kill();
            let _ = child.wait().await;
        }
    }
    // Every event must be out before the terminal frame, so the readers are
    // drained here rather than left to race the response.
    pumps.drain().await;

    let stdout = snapshot(&stdout_tail);
    let stderr = snapshot(&stderr_tail);
    let output = Output { stdout, stderr };
    match end {
        End::Exit(Ok(status)) => Terminal::Ok(json!(ShellRunResult {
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
    child: &mut Child,
    stop: &StopSignal,
    budget: Duration,
    deadline: Duration,
) -> End {
    tokio::select! {
        biased;
        () = stop.stopped() => End::Stopped,
        () = tokio::time::sleep(deadline) => End::Deadline,
        () = tokio::time::sleep(budget) => End::CommandTimeout,
        status = child.wait() => End::Exit(status),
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
#[derive(Debug)]
struct Tree {
    #[cfg(unix)]
    group: Option<i32>,
}

impl Tree {
    fn new(child: &Child) -> Self {
        #[cfg(unix)]
        {
            // `setsid` made the child a session and group leader: its pid is the
            // group id, which `kill(-id)` addresses.
            Self {
                group: child.id().map(|pid| -(pid as i32)),
            }
        }
        #[cfg(not(unix))]
        {
            let _ = child;
            // Windows has no group kill in this slice; `kill_on_drop` covers the
            // shell itself and the Job Object is M4.
            Self {}
        }
    }

    /// SIGKILL the whole group, once.
    fn kill(&mut self) {
        #[cfg(unix)]
        if let Some(group) = self.group.take() {
            // SAFETY: kill(2) with a negative pid addresses a process group and
            // touches no memory of ours.
            unsafe {
                libc::kill(group, libc::SIGKILL);
            }
        }
    }

    /// Let the group outlive the request: the command exited by itself.
    fn disarm(&mut self) {
        #[cfg(unix)]
        {
            self.group = None;
        }
    }
}

#[cfg(unix)]
impl Drop for Tree {
    fn drop(&mut self) {
        self.kill();
    }
}

#[cfg(unix)]
fn configure_tree(command: &mut Command) {
    // SAFETY: setsid(2) is async-signal-safe and only affects the child between
    // fork and exec.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

#[cfg(windows)]
fn configure_tree(command: &mut Command) {
    // A new process group keeps Ctrl-C out of the daemon's own group. Killing the
    // tree needs a Job Object, which is M4.
    command.creation_flags(0x0000_0200);
}

#[cfg(not(any(unix, windows)))]
fn configure_tree(_command: &mut Command) {}

fn shell_flag(shell: ShellKind) -> &'static str {
    match shell {
        ShellKind::Bash => "-c",
        ShellKind::Pwsh => "-Command",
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
    match shell {
        ShellKind::Bash => ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash"]
            .iter()
            .map(PathBuf::from)
            .find(|path| executable(path)),
        // A Unix node does not assume PowerShell unless it is configured.
        ShellKind::Pwsh => None,
    }
}

#[cfg(windows)]
fn default_path(shell: ShellKind) -> Option<PathBuf> {
    match shell {
        ShellKind::Pwsh => search_path("pwsh.exe"),
        // A Windows node does not assume a POSIX shell unless it is configured.
        ShellKind::Bash => None,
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

    use crate::test_support::temp_dir;

    fn with_bash(path: Option<&Path>) -> ShellConfig {
        ShellConfig {
            bash: path.map(|path| path.to_string_lossy().into_owned()),
            pwsh: None,
        }
    }

    #[test]
    fn both_shells_are_always_described_and_consistently() {
        for shells in [Shells::detect(), Shells::resolve(&ShellConfig::default())] {
            let info = shells.info();
            assert_eq!(
                info.keys().map(String::as_str).collect::<Vec<_>>(),
                ["bash", "pwsh"]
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
        assert_eq!(shells.available(), vec!["bash".to_string()]);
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
}
