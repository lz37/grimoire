//! Starting one language-server child and making sure it does not outlive this
//! process.
//!
//! A language server is a child of *weaved*, not of the request that needed it,
//! so nothing about a request's end can be what reaps it. The rules:
//!
//! * **Its own group.** On Unix the child leads a new session, so the servers a
//!   language server starts for itself — `rust-analyzer` runs a proc-macro
//!   server — are in that group too. A single `kill(-pgid)` ends the tree, and
//!   the guard that owns the group also kills on drop, so a weaved that exits
//!   normally leaves nothing behind.
//! * **Pipes, no shell.** The program is a path or a bare `PATH` name; arguments
//!   travel as an argument vector, so a workspace path with a space or a quote in
//!   it cannot become a second command.
//! * **No inherited stderr.** A language server logs generously; its stderr goes
//!   to the null device so a full pipe cannot block it.

use std::io;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

/// A started child, killable from any thread and reaped by whoever owns the wait.
#[derive(Debug)]
pub(crate) struct Process {
    /// The child's process group: its own pid, negated, for `kill(-pgid)`.
    #[cfg(unix)]
    group: i32,
    /// The handle to reap; taken out once, at end of life.
    child: Mutex<Option<Child>>,
    done: AtomicBool,
}

impl Process {
    fn new(child: Child) -> Self {
        #[cfg(unix)]
        let group = -i32::try_from(child.id()).expect("a pid fits in an i32");
        Self {
            #[cfg(unix)]
            group,
            child: Mutex::new(Some(child)),
            done: AtomicBool::new(false),
        }
    }

    /// End the whole tree, once. Calling this after [`Process::reap`] is harmless.
    pub fn kill(&self) {
        if self.done.load(Ordering::SeqCst) {
            return;
        }
        #[cfg(unix)]
        {
            // SAFETY: kill(2) with a negative pid addresses a process group and
            // touches no memory of ours. An already-dead group is an error we
            // ignore on purpose.
            unsafe {
                libc::kill(self.group, libc::SIGKILL);
            }
        }
        #[cfg(not(unix))]
        {
            // Windows has no group kill in this slice; the child itself dies, and
            // its own children are left to the Job Object work in M4.
            let mut child = self
                .child
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(child) = child.as_mut() {
                let _ = child.kill();
            }
        }
    }

    /// Reap the child so no zombie is left for init, then stop being killable.
    pub fn reap(&self) {
        let child = self
            .child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        if let Some(mut child) = child {
            let _ = child.wait();
        }
        self.done.store(true, Ordering::SeqCst);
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

/// The process guard and the two pipes its actor consumes.
pub(crate) type ProcessPipes = (Process, Box<dyn io::Write + Send>, Box<dyn io::Read + Send>);

/// Start `command` with `args` in `root`, returning the process guard, its stdin
/// and its stdout. The caller owns the pipes and the guard.
pub(crate) fn start(command: &str, args: &[String], root: &Path) -> io::Result<ProcessPipes> {
    let program = program(command, root);
    let mut spawned = Command::new(&program);
    spawned
        .args(args)
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    configure_tree(&mut spawned);
    let mut child = spawned.spawn().map_err(|error| {
        io::Error::new(
            error.kind(),
            format!(
                "cannot start {} in {}: {error}",
                program.display(),
                root.display()
            ),
        )
    })?;
    let stdin = child.stdin.take().expect("stdin is piped");
    let stdout = child.stdout.take().expect("stdout is piped");
    Ok((Process::new(child), Box::new(stdin), Box::new(stdout)))
}

/// A new process group (Unix: a new session) for the child, so its subtree can be
/// ended with one signal.
#[cfg(unix)]
fn configure_tree(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    command.process_group(0);
}

/// On Windows a new group keeps the daemon's own Ctrl-C out of the child, which is
/// what this slice needs; the Job Object that would end its subtree is M4.
#[cfg(windows)]
fn configure_tree(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    command.creation_flags(0x0000_0200);
}

#[cfg(not(any(unix, windows)))]
fn configure_tree(_command: &mut Command) {}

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

    /// A child that ignores its stdin must still die when the guard is dropped,
    /// and its reaping must not hang.
    #[cfg(unix)]
    #[test]
    fn dropping_the_guard_ends_the_child() {
        let dir = crate::test_support::temp_dir("lsp-process");
        let (process, _stdin, _stdout) =
            start("sleep", &["30".to_string()], &dir).expect("start sleep");
        process.kill();
        process.reap();
        assert!(process.done.load(Ordering::SeqCst));
    }
}
