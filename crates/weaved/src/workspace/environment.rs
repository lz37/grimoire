//! Resolve a workspace's environment with `direnv export json`.
//!
//! direnv runs in the node's own environment: it is the mechanism that produces
//! the workspace environment, so wrapping it would only make toolchain
//! activation lie. The export is parsed as a string map and injected into
//! subsequent shell/LSP/MCP children; explicit tool environment still wins.
//!
//! [`Environment`] is what a workspace keeps after `workspace.open` and
//! `workspace.reload`: the variables, whether direnv produced them, and the
//! status the wire reports. Nothing else about a workspace is a policy; the
//! only remaining node-level rule is `global_shell`.

use std::collections::BTreeMap;
use std::io::Read;
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;
use sigil_protocol::{EnvironmentStatus, ErrorCode, ProtocolError};

use crate::config::{EnvironmentConfig, MAX_ENVIRONMENT_TIMEOUT_MS};

const MAX_EXPORT_BYTES: usize = 4 * 1024 * 1024;
const POLL_INTERVAL: Duration = Duration::from_millis(10);

/// `data.reason` for a node that cannot run direnv at all.
pub const REASON_ENVIRONMENT_UNSUPPORTED: &str = "environment_unsupported";
/// `data.reason` for a direnv run that outlived the request's budget.
pub const REASON_ENVIRONMENT_TIMEOUT: &str = "environment_timeout";
/// `data.reason` for a `.envrc` a human has not approved.
pub const REASON_ENVIRONMENT_UNTRUSTED: &str = "environment_untrusted";
/// `data.reason` for a direnv run that failed or exported unusable values.
pub const REASON_ENVIRONMENT_INVALID: &str = "environment_invalid";

/// What one successful resolution produced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    pub env: BTreeMap<String, String>,
    pub timeout_ms: u64,
}

/// The environment one workspace runs its children with.
///
/// This is the whole of a workspace's remaining runtime policy: variables for
/// every child started in it, and what the wire reports about how they were
/// produced. A workspace without direnv keeps an empty map, which is not the
/// same thing as a failed resolution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Environment {
    /// Variables `direnv export json` produced, already validated.
    pub env: BTreeMap<String, String>,
    /// Whether direnv produced this environment.
    pub direnv: bool,
    /// Whether direnv ran, and why it did not when it did not.
    pub status: EnvironmentStatus,
}

impl Default for Environment {
    fn default() -> Self {
        Self {
            env: BTreeMap::new(),
            direnv: false,
            status: EnvironmentStatus::Skipped,
        }
    }
}

impl Environment {
    /// The environment of a workspace whose activation was skipped.
    pub fn skipped() -> Self {
        Self::default()
    }

    /// Resolve the environment of the workspace rooted at `root`.
    ///
    /// direnv runs only when the node enables it and the open did not opt out.
    /// A node whose `[environment]` disables direnv registers the workspace with
    /// the base environment and reports `skipped`: the open asked for an
    /// environment, not for a promise that the node has one.
    pub fn activate(
        root: &Path,
        config: &EnvironmentConfig,
        open_direnv: Option<bool>,
        requested_timeout: Option<u64>,
        request_deadline: Option<Duration>,
    ) -> Result<Self, ProtocolError> {
        if open_direnv == Some(false) {
            return Ok(Self::skipped());
        }
        if !config.direnv {
            return Ok(Self::skipped());
        }
        let resolved = resolve(root, config, requested_timeout, request_deadline)?;
        Ok(Self {
            env: resolved.env,
            direnv: true,
            status: EnvironmentStatus::Resolved,
        })
    }
}

/// Run `direnv export json` in `root`.
///
/// `requested_timeout` is the open's optional override; it is capped by the
/// node's configured limit. A missing binary, a non-Linux build, a timeout, an
/// unapproved `.envrc`, and malformed output are distinct failures.
pub fn resolve(
    root: &Path,
    config: &EnvironmentConfig,
    requested_timeout: Option<u64>,
    request_deadline: Option<Duration>,
) -> Result<Resolved, ProtocolError> {
    if !cfg!(target_os = "linux") {
        return Err(unsupported(
            "direnv resolution is only implemented on Linux in this build",
        ));
    }
    let caller_budget = request_deadline.map(|deadline| {
        deadline
            .saturating_sub(Duration::from_secs(2))
            .as_millis()
            .max(1) as u64
    });
    let timeout_ms = requested_timeout
        .unwrap_or(config.direnv_timeout_ms)
        .min(config.direnv_timeout_ms)
        .min(caller_budget.unwrap_or(u64::MAX))
        .clamp(1, MAX_ENVIRONMENT_TIMEOUT_MS);
    let bin = match config.direnv_bin.as_deref() {
        Some(path) => path.to_string(),
        None => find_program("direnv")
            .map(|path| path.to_string_lossy().into_owned())
            .ok_or_else(|| unsupported("direnv is enabled but its executable is not on PATH"))?,
    };

    let mut command = Command::new(&bin);
    command
        .arg("export")
        .arg("json")
        .current_dir(root)
        .env("DIRENV_LOG_FORMAT", "")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command.spawn().map_err(|error| {
        unsupported(format!("cannot start direnv at {bin}: {error}")).with_data(serde_json::json!({
            "reason": REASON_ENVIRONMENT_UNSUPPORTED,
            "bin": bin,
            "os_error": error.raw_os_error(),
        }))
    })?;
    let stdout = child.stdout.take().expect("stdout is piped");
    let stderr = child.stderr.take().expect("stderr is piped");
    let stdout_reader = thread::spawn(move || drain(stdout));
    let stderr_reader = thread::spawn(move || drain(stderr));

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() >= deadline => {
                kill_group(&mut child);
                let _ = child.wait();
                let _ = stdout_reader.join();
                let _ = stderr_reader.join();
                return Err(ProtocolError::new(
                    ErrorCode::EnvironmentTimeout,
                    format!("direnv did not finish within {timeout_ms} ms"),
                )
                .with_data(serde_json::json!({
                    "reason": REASON_ENVIRONMENT_TIMEOUT,
                    "timeout_ms": timeout_ms,
                    "root": crate::fs::path::display(root),
                    "hint": "raise open.timeout_ms only up to the node limit",
                })));
            }
            Ok(None) => thread::sleep(POLL_INTERVAL),
            Err(error) => {
                kill_group(&mut child);
                let _ = child.wait();
                let _ = stdout_reader.join();
                let _ = stderr_reader.join();
                return Err(invalid(format!("cannot wait for direnv: {error}")));
            }
        }
    }

    let status = child
        .wait()
        .map_err(|error| invalid(format!("cannot wait for direnv: {error}")))?;
    let (stdout, stdout_too_large) = stdout_reader
        .join()
        .map_err(|_| invalid("the direnv stdout reader panicked"))?
        .map_err(|error| invalid(format!("cannot read direnv stdout: {error}")))?;
    let (stderr, _) = stderr_reader
        .join()
        .map_err(|_| invalid("the direnv stderr reader panicked"))?
        .map_err(|error| invalid(format!("cannot read direnv stderr: {error}")))?;
    if stdout_too_large {
        return Err(invalid(format!(
            "direnv exported more than {MAX_EXPORT_BYTES} bytes"
        )));
    }
    if !status.success() {
        let stderr = String::from_utf8_lossy(&stderr);
        if is_untrusted(&stderr) {
            return Err(ProtocolError::new(
                ErrorCode::EnvironmentUntrusted,
                "the workspace .envrc has not been approved by a human",
            )
            .with_data(serde_json::json!({
                "reason": REASON_ENVIRONMENT_UNTRUSTED,
                "root": crate::fs::path::display(root),
                "prompt": "Read .envrc, explain its commands, network and credential effects to the human, and ask them to approve it. Do not run `direnv allow` yourself.",
                "stderr": stderr.trim(),
            })));
        }
        return Err(
            invalid(format!("direnv failed with {}: {}", status, stderr.trim())).with_data(
                serde_json::json!({
                    "reason": REASON_ENVIRONMENT_INVALID,
                    "root": crate::fs::path::display(root),
                    "exit": status.code(),
                    "stderr": stderr.trim(),
                }),
            ),
        );
    }
    if stdout.len() > MAX_EXPORT_BYTES {
        return Err(invalid(format!(
            "direnv exported more than {MAX_EXPORT_BYTES} bytes"
        )));
    }
    if stdout.iter().all(u8::is_ascii_whitespace) {
        return Ok(Resolved {
            env: BTreeMap::new(),
            timeout_ms,
        });
    }
    let value: Value = serde_json::from_slice(&stdout)
        .map_err(|error| invalid(format!("direnv output is not valid JSON: {error}")))?;
    let Some(object) = value.as_object() else {
        return Err(invalid("direnv output must be a JSON object"));
    };
    let mut env = BTreeMap::new();
    for (key, value) in object {
        // `direnv export json` names unset variables with a null value. Ignoring
        // the entry keeps the export valid; the child's base environment still
        // decides whether the variable exists.
        if value.is_null() {
            continue;
        }
        let Some(value) = value.as_str() else {
            return Err(invalid(format!(
                "direnv exported a non-string value for {key}"
            )));
        };
        if key.contains('\0') || key.contains('=') || key.is_empty() {
            return Err(invalid(format!(
                "direnv exported an invalid variable name {key:?}"
            )));
        }
        env.insert(key.clone(), value.to_string());
    }
    Ok(Resolved { env, timeout_ms })
}

fn is_untrusted(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("blocked")
        || lower.contains("not allowed")
        || lower.contains("direnv allow")
        || lower.contains("is not allowed")
}

/// Drain one pipe while the child runs. Keeping a bounded prefix means a broken
/// direnv cannot grow this process's memory, while the pipe is still read to EOF
/// so the child never blocks on a full pipe.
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

fn kill_group(child: &mut Child) {
    #[cfg(unix)]
    {
        // The child leads its own group, so a `sleep` or toolchain wrapper it
        // spawned dies too; otherwise a descendant holding the pipes turns the
        // timeout into an unbounded join.
        unsafe {
            libc::kill(-(child.id() as i32), libc::SIGKILL);
        }
    }
    let _ = child.kill();
}

fn find_program(name: &str) -> Option<std::path::PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|directory| directory.join(name))
        .find(|candidate| candidate.is_file())
}

fn unsupported(message: impl Into<String>) -> ProtocolError {
    ProtocolError::new(ErrorCode::EnvironmentUnsupported, message)
        .with_data(serde_json::json!({ "reason": REASON_ENVIRONMENT_UNSUPPORTED }))
}

fn invalid(message: impl Into<String>) -> ProtocolError {
    ProtocolError::new(ErrorCode::EnvironmentInvalid, message)
        .with_data(serde_json::json!({ "reason": REASON_ENVIRONMENT_INVALID }))
}
