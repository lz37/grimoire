//! Starting one language-server child and making sure it does not outlive this
//! process.
//!
//! A language server is a child of *weaved*, not of the request that needed it, so
//! nothing about a request's end can be what reaps it. The rules:
//!
//! * **Its own group.** `process-wrap` starts the child as the leader of a new
//!   process group on Unix and inside its own Job Object on Windows, so the servers
//!   a language server starts for itself — `rust-analyzer` runs a proc-macro server
//!   — end with it: one `killpg` here, one job termination there. The guard also
//!   kills on drop, so a weaved that exits normally leaves nothing behind.
//! * **Pipes, no shell.** The program is a path or a bare `PATH` name; arguments
//!   travel as an argument vector, so a workspace path with a space or a quote in
//!   it cannot become a second command.
//! * **No inherited stderr.** A language server logs generously; its stderr goes
//!   to the null device so a full pipe cannot block it.
//!
//! The child belongs to whoever takes it ([`Process::take`]) and stays killable
//! from any thread without a runtime ([`Process::kill`]), so a dropped handle can
//! always end the tree even while the session's own thread is blocked on the wire.

use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, MutexGuard};

use futures_util::io::{AsyncRead, AsyncWrite};
#[cfg(windows)]
use process_wrap::tokio::JobObject;
#[cfg(unix)]
use process_wrap::tokio::ProcessGroup;
use process_wrap::tokio::{ChildWrapper, CommandWrap, KillOnDrop};
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};

/// A started child, killable from any thread and reaped by whoever takes it.
#[derive(Debug)]
pub(crate) struct Process {
    /// The handle to reap, taken out once, at end of life.
    child: Mutex<Option<Box<dyn ChildWrapper>>>,
}

impl Process {
    fn new(child: Box<dyn ChildWrapper>) -> Self {
        Self {
            child: Mutex::new(Some(child)),
        }
    }

    /// End the whole tree, once. Harmless once the child was taken to be reaped.
    pub fn kill(&self) {
        if let Some(child) = self.lock().as_mut() {
            // An already-empty group is an error we ignore on purpose: the child is
            // either gone or was never spawned.
            let _ = child.start_kill();
        }
    }

    /// Take the child so its owner can kill and reap it.
    pub fn take(&self) -> Option<Box<dyn ChildWrapper>> {
        self.lock().take()
    }

    fn lock(&self) -> MutexGuard<'_, Option<Box<dyn ChildWrapper>>> {
        self.child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        self.kill();
    }
}

/// The program a configured command names.
///
/// A bare name is a `PATH` lookup, exactly as a shell would do it; anything with
/// a separator is a file, and a relative one is below the workspace root. Nothing
/// is ever resolved through a shell, and nothing is downloaded.
pub(crate) fn program(command: &str, root: &Path) -> PathBuf {
    let named = Path::new(command);
    if named.is_absolute() {
        return named.to_path_buf();
    }
    if command.contains('/') || command.contains('\\') {
        return root.join(named);
    }
    named.to_path_buf()
}

/// The process guard and the two pipes its session consumes.
pub(crate) type ProcessPipes = (
    Process,
    Box<dyn AsyncWrite + Send + Unpin>,
    Box<dyn AsyncRead + Send + Unpin>,
);

/// Start `command` with `args` in `root`, returning the process guard, its stdin
/// and its stdout. The caller owns the pipes and the guard.
///
/// This must run inside the runtime that will drive the pipes: a child's ends are
/// registered with that runtime's reactor, so a caller with no runtime could not
/// poll them.
pub(crate) fn start(
    command: &str,
    args: &[String],
    root: &Path,
    sandbox: &crate::sandbox::Sandbox,
) -> io::Result<ProcessPipes> {
    let configured = program(command, root);
    let env = sandbox.env.clone();
    let (program, args) = sandbox
        .command_with_env(&configured, args, root, &env)
        .map_err(|error| {
            io::Error::other(format!("cannot confine the server: {}", error.message))
        })?;
    let process_env = !sandbox.is_bwrap();
    let mut wrap = CommandWrap::with_new(&program, |spawned| {
        spawned
            .args(args)
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if process_env {
            for (key, value) in &env {
                spawned.env(key, value);
            }
        }
    });
    configure_tree(&mut wrap);
    wrap.wrap(KillOnDrop);
    let mut child = wrap.spawn().map_err(|error| {
        io::Error::new(
            error.kind(),
            format!(
                "cannot start {} in {}: {error}",
                program.display(),
                root.display()
            ),
        )
    })?;
    let stdin = child.stdin().take().expect("stdin is piped");
    let stdout = child.stdout().take().expect("stdout is piped");
    Ok((
        Process::new(child),
        Box::new(stdin.compat_write()),
        Box::new(stdout.compat()),
    ))
}

/// Make the child the leader of a new process group, so its subtree can be ended
/// with one signal.
#[cfg(unix)]
fn configure_tree(wrap: &mut CommandWrap) {
    wrap.wrap(ProcessGroup::leader());
}

/// Give the child its own Job Object, which owns its whole subtree: terminating the
/// job ends everything the language server started.
///
/// No creation flags are added on top: the job's own ones are what make the job
/// assignable, and nothing here needs the daemon's Ctrl-C kept out of the child.
#[cfg(windows)]
fn configure_tree(wrap: &mut CommandWrap) {
    wrap.wrap(JobObject);
}

#[cfg(not(any(unix, windows)))]
fn configure_tree(_wrap: &mut CommandWrap) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bare_name_stays_a_path_lookup_and_a_relative_one_is_the_workspace_root() {
        let root = Path::new("/work/proj");
        assert_eq!(
            program("rust-analyzer", root),
            PathBuf::from("rust-analyzer")
        );
        assert_eq!(
            program("bin/rust-analyzer", root),
            root.join("bin").join("rust-analyzer")
        );
        assert_eq!(
            program("./rust-analyzer", root),
            root.join(".").join("rust-analyzer")
        );
        assert_eq!(
            program("/opt/ra/rust-analyzer", root),
            PathBuf::from("/opt/ra/rust-analyzer")
        );
    }

    /// A child that ignores its stdin must still die when the guard ends it, and its
    /// reaping must not hang.
    #[cfg(unix)]
    #[test]
    fn a_killed_child_is_reapable_and_leaves_nothing_behind() {
        let dir = crate::test_support::temp_dir("lsp-process");
        // A child's pipes belong to a reactor, so the session's own runtime is what
        // starts it — exactly as the session thread does it.
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("a runtime to start and reap the child in");
        runtime.block_on(async {
            let (process, _stdin, _stdout) = start(
                "sleep",
                &["30".to_string()],
                &dir,
                &crate::sandbox::Sandbox::none(),
            )
            .expect("start sleep");
            process.kill();
            let mut child = process.take().expect("the child is still owned here");
            // A group that already died reports an error from `start_kill`; asking
            // for the wait directly is what reaps it either way.
            let _ = child.start_kill();
            let status = child.wait().await.expect("reap");
            assert!(!status.success(), "the guard killed it: {status:?}");
            assert!(
                process.take().is_none(),
                "the child was already taken to be reaped"
            );
            process.kill();
        });
    }
}
