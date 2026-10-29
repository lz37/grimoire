//! Request execution: one backend call per request, off the socket loop, with a
//! relative deadline and a cancellable slot.
//!
//! The socket loop must keep reading (and answering heartbeats) while a file is
//! being scanned or a command is running, so every request is handed to a task
//! and every answer comes back through one channel. A task owns exactly one
//! terminal frame: it sends only if its slot is still present, and a cancel
//! removes the slot before the loop writes `cancelled`. Whichever of the two
//! removes the slot is the only one that answers, so a request is settled
//! exactly once.
//!
//! Two shapes of work meet here. Filesystem calls are blocking and finish in
//! their own time; [`Backend::execute`] runs them on the blocking pool and the
//! dispatcher answers `timeout` when their deadline elapses. Commands stream,
//! so [`Backend::stream`] hands back a future that owns its events, its exit
//! status and its cleanup; the dispatcher then only decides whether that future
//! still owns the slot.
//!
//! Nothing is replayed. When a link ends the dispatcher is dropped, its tasks
//! are aborted, and the next link starts with no memory of them.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde::de::DeserializeOwned;
use serde_json::Value;
use sigil_protocol::{
    ErrorCode, FsEditParams, FsReadParams, FsStatParams, FsWriteParams, METHOD_FS_EDIT,
    METHOD_FS_READ, METHOD_FS_STAT, METHOD_FS_WRITE, METHOD_NODE_PING, METHOD_SEARCH_GLOB,
    METHOD_SEARCH_GREP, METHOD_SHELL_RUN, METHOD_WORKSPACE_CLOSE, METHOD_WORKSPACE_LIST,
    METHOD_WORKSPACE_OPEN, METHOD_WORKSPACE_RELOAD, METHOD_WORKSPACE_STATUS, ProtocolError,
    REASON_METHOD_UNKNOWN, Request, Response, WeavedToSigil, WorkspaceNameParams,
    WorkspaceOpenParams,
};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinSet;

use crate::fs::{self, DenyRoots};
use crate::search;
use crate::session::Surface;
use crate::shell::{self, Shells};
use crate::workspace::Registry;

/// High-level capabilities this build answers, as `hello.capabilities` advertises them.
///
/// `node.ping` is baseline protocol behavior rather than a capability, so it is
/// not listed. `shell` is listed even on a node with no shell installed: the
/// capability exists, and `hello.shells` says which shells can actually run.
/// `workspace` says the `workspace.*` family is answered; it does not promise a
/// running LSP or MCP service. `search` says `search.glob` and `search.grep` are
/// answered against a real tree.
pub const CAPABILITIES: [&str; 4] = ["fs", "search", "shell", "workspace"];

/// The single terminal outcome of one request.
#[derive(Debug, Clone)]
pub enum Terminal {
    Ok(Value),
    Err(ProtocolError),
}

/// What can answer a request. Blocking by design: the dispatcher runs it on the
/// blocking pool, so an implementation may do real filesystem work.
pub trait Backend: Send + Sync {
    fn execute(&self, request: &Request) -> Terminal;

    /// Long-running methods that stream `event` frames and control their own
    /// cleanup. `None` means [`Backend::execute`] owns the request.
    fn stream(&self, task: StreamTask) -> Option<BoxFuture<'static, Terminal>> {
        let _ = task;
        None
    }

    /// What `hello` advertises beyond the node identity.
    fn surface(&self) -> Surface {
        Surface::default()
    }
}

/// One streaming request handed to a [`Backend`].
pub struct StreamTask {
    /// The request as it arrived; the future reads `params`, `id` and the
    /// relative deadline from it.
    pub request: Request,
    /// Where `event` frames go. The terminal frame is the dispatcher's job.
    pub out: mpsc::Sender<WeavedToSigil>,
    /// Set when the loop cancelled the request or the link is gone.
    pub stop: StopSignal,
}

/// One request's stop signal.
///
/// It is a latch, not a message: a cancellation that lands before the task
/// starts polling is still observed, and setting it twice is harmless.
#[derive(Debug, Clone)]
pub struct StopSignal {
    stop: Arc<watch::Sender<bool>>,
}

impl StopSignal {
    pub fn new() -> Self {
        Self {
            stop: Arc::new(watch::channel(false).0),
        }
    }

    /// Latch the signal. Later callers have nothing left to do.
    pub fn stop(&self) {
        self.stop.send_replace(true);
    }

    /// Resolve when the signal is latched, or when the dispatcher is gone.
    pub async fn stopped(&self) {
        let mut state = self.stop.subscribe();
        loop {
            if *state.borrow_and_update() {
                return;
            }
            if state.changed().await.is_err() {
                // Nobody can signal any more: the link that owned this request
                // is gone, which stops the work just as surely.
                return;
            }
        }
    }

    /// True when the signal is already latched.
    ///
    /// A blocking worker cannot await [`StopSignal::stopped`], so a traversal asks
    /// this between entries and between read chunks: a cancel or the caller's
    /// deadline ends the work instead of running it to completion for an answer
    /// nobody will read.
    pub fn is_stopped(&self) -> bool {
        *self.stop.borrow()
    }
}

impl Default for StopSignal {
    fn default() -> Self {
        Self::new()
    }
}

/// The M1 backend plus the M2a workspace registry: `node.ping`, `fs.*`,
/// `shell.run` and `workspace.*`.
#[derive(Debug)]
pub struct NodeBackend {
    deny: Arc<DenyRoots>,
    shells: Arc<Shells>,
    /// One registry for the whole process. A new link reuses it, so a workspace
    /// opened before a reconnect is still there afterwards.
    workspaces: Arc<Registry>,
}

impl NodeBackend {
    pub fn new(deny: DenyRoots, shells: Arc<Shells>) -> Self {
        Self {
            deny: Arc::new(deny),
            shells,
            workspaces: Arc::new(Registry::new()),
        }
    }

    /// The backend a config resolves to: its deny roots and its shells.
    pub fn from_config(config: &crate::config::Config) -> Self {
        Self::new(
            DenyRoots::new(config.deny_roots.clone()),
            Arc::new(Shells::resolve(&config.shells)),
        )
    }
}

impl Backend for NodeBackend {
    fn execute(&self, request: &Request) -> Terminal {
        match request.method.as_str() {
            METHOD_NODE_PING => Terminal::Ok(serde_json::json!({})),
            METHOD_FS_STAT => encode(decode::<FsStatParams>(request).and_then(|mut params| {
                let explicit = params.workspace.clone();
                params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
                let mut result = fs::stat(&params, &self.deny)?;
                result.workspace = associated(explicit, &self.workspaces, &result.path);
                Ok(result)
            })),
            METHOD_FS_READ => encode(decode::<FsReadParams>(request).and_then(|mut params| {
                let explicit = params.workspace.clone();
                params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
                let mut result = fs::read(&params, &self.deny)?;
                result.workspace = associated(explicit, &self.workspaces, &result.path);
                Ok(result)
            })),
            METHOD_FS_WRITE => encode(decode::<FsWriteParams>(request).and_then(|mut params| {
                let explicit = params.workspace.clone();
                params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
                let mut result = fs::write(&params, &self.deny)?;
                result.workspace = associated(explicit, &self.workspaces, &result.path);
                Ok(result)
            })),
            METHOD_FS_EDIT => encode(decode::<FsEditParams>(request).and_then(|mut params| {
                let explicit = params.workspace.clone();
                params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
                let mut result = fs::edit(&params, &self.deny)?;
                result.workspace = associated(explicit, &self.workspaces, &result.path);
                Ok(result)
            })),
            METHOD_WORKSPACE_OPEN => encode(
                decode::<WorkspaceOpenParams>(request)
                    .and_then(|params| self.workspaces.open(&params, &self.deny)),
            ),
            METHOD_WORKSPACE_CLOSE => encode(
                decode::<WorkspaceNameParams>(request)
                    .and_then(|params| self.workspaces.close(&params)),
            ),
            METHOD_WORKSPACE_RELOAD => encode(
                decode::<WorkspaceNameParams>(request)
                    .and_then(|params| self.workspaces.reload(&params, &self.deny)),
            ),
            METHOD_WORKSPACE_STATUS => encode(
                decode::<WorkspaceNameParams>(request)
                    .and_then(|params| self.workspaces.status(&params)),
            ),
            METHOD_WORKSPACE_LIST => encode(Ok(self.workspaces.list())),
            other => Terminal::Err(unknown_method(other)),
        }
    }

    fn stream(&self, task: StreamTask) -> Option<BoxFuture<'static, Terminal>> {
        match task.request.method.as_str() {
            METHOD_SHELL_RUN => Some(shell::run(
                task,
                Arc::clone(&self.shells),
                Arc::clone(&self.deny),
                Arc::clone(&self.workspaces),
            )),
            // A search streams no events but needs the stop latch and the relative
            // deadline: a tree walk cannot be interrupted from `execute`, which has
            // no way to ask whether the request still matters.
            METHOD_SEARCH_GLOB => Some(search::glob(
                task,
                Arc::clone(&self.deny),
                Arc::clone(&self.workspaces),
            )),
            METHOD_SEARCH_GREP => Some(search::grep(
                task,
                Arc::clone(&self.deny),
                Arc::clone(&self.workspaces),
            )),
            _ => None,
        }
    }

    fn surface(&self) -> Surface {
        Surface {
            shells: self.shells.info(),
            capabilities: CAPABILITIES
                .iter()
                .map(|capability| (*capability).to_string())
                .collect(),
        }
    }
}

/// The target-native path a `fs.*` request names.
///
/// A `workspace` makes `raw` relative to that registered root; without one the
/// M1 absolute-path semantics apply unchanged, which is why the string is handed
/// back untouched rather than validated twice.
pub(crate) fn routed_path(
    registry: &Registry,
    workspace: &Option<String>,
    raw: &str,
) -> Result<String, ProtocolError> {
    match workspace {
        Some(name) => registry
            .resolve(name, raw)
            .map(|path| fs::path::display(&path)),
        None => Ok(raw.to_string()),
    }
}

/// Which workspace a successful result belongs to.
///
/// An explicit name wins and is never re-derived: `ws/` does not switch to a
/// deeper nested workspace. An absolute request is associated with the deepest
/// registered root that contains the path the operation actually produced, or
/// with none — association observes, it never registers.
pub(crate) fn associated(
    explicit: Option<String>,
    registry: &Registry,
    path: &str,
) -> Option<String> {
    explicit.or_else(|| registry.attribute(path))
}

/// Serialize a result for the wire. A shape that cannot be encoded is a local
/// bug, and it must not take the link down.
pub(crate) fn encode<T: serde::Serialize>(result: Result<T, ProtocolError>) -> Terminal {
    match result {
        Ok(value) => match serde_json::to_value(value) {
            Ok(value) => Terminal::Ok(value),
            Err(error) => Terminal::Err(
                ProtocolError::new(
                    ErrorCode::UpstreamError,
                    format!("cannot encode result: {error}"),
                )
                .with_data(serde_json::json!({ "reason": "encode_failed" })),
            ),
        },
        Err(error) => Terminal::Err(error),
    }
}

/// Decode `params` into the frozen shape. A wire-shape mismatch is a broken
/// request, not an operation outcome.
pub(crate) fn decode<T: DeserializeOwned>(request: &Request) -> Result<T, ProtocolError> {
    serde_json::from_value(request.params.clone()).map_err(|error| {
        ProtocolError::new(
            ErrorCode::BadFrame,
            format!("invalid params for {}: {error}", request.method),
        )
        .with_data(serde_json::json!({ "reason": "invalid_params", "field": "params" }))
    })
}

fn unknown_method(method: &str) -> ProtocolError {
    ProtocolError::upstream(REASON_METHOD_UNKNOWN, format!("unknown method: {method}"))
}

/// `timeout` for a request whose relative deadline elapsed.
pub fn deadline_error(deadline: Duration) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::Timeout,
        format!("deadline of {} ms exceeded", deadline.as_millis()),
    )
    .with_data(serde_json::json!({
        "reason": "deadline",
        "deadline_ms": deadline.as_millis() as u64,
    }))
}

/// `cancelled` for a request the sigil withdrew, carrying its reason.
pub fn cancelled(reason: &str) -> ProtocolError {
    ProtocolError::new(ErrorCode::Cancelled, "request cancelled")
        .with_data(serde_json::json!({ "reason": reason }))
}

type Slots = Mutex<HashMap<String, StopSignal>>;

/// Owns the in-flight requests of one link.
pub struct Dispatcher {
    out: mpsc::Sender<WeavedToSigil>,
    backend: Arc<dyn Backend>,
    slots: Arc<Slots>,
    tasks: JoinSet<()>,
}

impl Dispatcher {
    pub fn new(out: mpsc::Sender<WeavedToSigil>, backend: Arc<dyn Backend>) -> Self {
        Self {
            out,
            backend,
            slots: Arc::new(Mutex::new(HashMap::new())),
            tasks: JoinSet::new(),
        }
    }

    /// Run one request in the background.
    pub fn spawn(&mut self, request: Request) {
        let stop = StopSignal::new();
        lock(&self.slots).insert(request.id.clone(), stop.clone());
        let backend = Arc::clone(&self.backend);
        let out = self.out.clone();
        let slots = Arc::clone(&self.slots);
        self.tasks
            .spawn(async move { run(request, backend, out, slots, stop).await });
    }

    /// Take a live request's slot. `Some` means this cancel is the one that
    /// answers; `None` means the request already settled (or never existed), so
    /// the caller must stay quiet. The returned signal stops the work itself.
    pub fn cancel(&mut self, id: &str) -> Option<StopSignal> {
        lock(&self.slots).remove(id)
    }

    /// Abort every task and forget every slot: a lost link answers nothing.
    ///
    /// Each in-flight request is told to stop first. Aborting a task drops its
    /// future, but work already handed to the blocking pool cannot be aborted, so
    /// a tree search would otherwise keep walking a tree nobody can receive an
    /// answer about; the latch is what ends it at its next entry.
    pub fn abort_all(&mut self) {
        {
            let slots = lock(&self.slots);
            for stop in slots.values() {
                stop.stop();
            }
        }
        self.tasks.abort_all();
        lock(&self.slots).clear();
    }
}

impl Drop for Dispatcher {
    fn drop(&mut self) {
        self.abort_all();
    }
}

async fn run(
    request: Request,
    backend: Arc<dyn Backend>,
    out: mpsc::Sender<WeavedToSigil>,
    slots: Arc<Slots>,
    stop: StopSignal,
) {
    let id = request.id.clone();
    let deadline = Duration::from_millis(request.deadline_ms);

    let terminal = match backend.stream(StreamTask {
        request: request.clone(),
        out: out.clone(),
        stop: stop.clone(),
    }) {
        // A streaming backend owns its events, its deadline and its cleanup: the
        // dispatcher only asks whether this task still owns the slot.
        Some(streaming) => streaming.await,
        None => {
            let work = tokio::task::spawn_blocking(move || backend.execute(&request));
            tokio::select! {
                biased;
                // The loop already answered `cancelled`; this task only stops.
                () = stop.stopped() => return,
                () = tokio::time::sleep(deadline) => Terminal::Err(deadline_error(deadline)),
                joined = work => match joined {
                    Ok(terminal) => terminal,
                    Err(error) => Terminal::Err(
                        ProtocolError::new(
                            ErrorCode::UpstreamError,
                            format!("request task failed: {error}"),
                        )
                        .with_data(serde_json::json!({ "reason": "task_failed" })),
                    ),
                },
            }
        }
    };

    // Losing the race to a cancel means the loop already settled this id.
    if lock(&slots).remove(&id).is_none() {
        return;
    }
    let response = match terminal {
        Terminal::Ok(result) => Response::ok(id, result),
        Terminal::Err(error) => Response::err(id, error),
    };
    let _ = out.send(WeavedToSigil::Response(response)).await;
}

/// A poisoned slot map still holds valid data; recovering it is better than
/// failing a request because another task panicked.
fn lock(slots: &Slots) -> MutexGuard<'_, HashMap<String, StopSignal>> {
    slots
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::path::PathBuf;

    use sigil_protocol::{FsReadResult, WorkspaceInfo, WorkspaceListResult};
    use tokio::time::timeout;

    use crate::fs::DenyRoots;
    use crate::test_support::temp_dir;

    fn request(id: &str, method: &str, params: Value, deadline_ms: u64) -> Request {
        Request {
            id: id.to_string(),
            method: method.to_string(),
            params,
            agent: None,
            session: None,
            deadline_ms,
        }
    }

    fn sample_file() -> PathBuf {
        let dir = temp_dir("exec-read");
        let path = dir.join("a.ts");
        std::fs::write(&path, "one\ntwo\nthree\n").expect("write sample");
        path
    }

    fn response(frame: WeavedToSigil) -> Response {
        match frame {
            WeavedToSigil::Response(response) => response,
            other => panic!("expected a response, got {other:?}"),
        }
    }

    /// A backend that answers with a fixed outcome after a delay, so cancel and
    /// deadline behaviour is tested without a slow filesystem.
    struct Slow {
        delay: Duration,
        terminal: Terminal,
    }

    impl Backend for Slow {
        fn execute(&self, _request: &Request) -> Terminal {
            if !self.delay.is_zero() {
                std::thread::sleep(self.delay);
            }
            self.terminal.clone()
        }
    }

    #[test]
    fn ping_succeeds_and_unknown_methods_are_upstream_errors() {
        let backend = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));
        assert!(matches!(
            backend.execute(&request(
                "1",
                METHOD_NODE_PING,
                serde_json::json!({}),
                5_000
            )),
            Terminal::Ok(_)
        ));

        let Terminal::Err(error) =
            backend.execute(&request("2", "fs.list", serde_json::json!({}), 5_000))
        else {
            panic!("unimplemented methods must fail");
        };
        assert_eq!(error.code.as_str(), "upstream_error");
        assert_eq!(error.reason(), Some(REASON_METHOD_UNKNOWN));
    }

    #[test]
    fn fs_stat_and_fs_read_decode_the_frozen_params() {
        let path = sample_file();
        let backend = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));

        let Terminal::Ok(value) = backend.execute(&request(
            "1",
            METHOD_FS_STAT,
            serde_json::json!({ "path": path.to_string_lossy() }),
            5_000,
        )) else {
            panic!("stat must succeed");
        };
        let stat: sigil_protocol::FsStatResult =
            serde_json::from_value(value).expect("stat result shape");
        assert_eq!(stat.kind, sigil_protocol::EntryKind::File);

        let Terminal::Ok(value) = backend.execute(&request(
            "2",
            METHOD_FS_READ,
            serde_json::json!({
                "path": path.to_string_lossy(),
                "selectorFallback": ":2-3",
                "offset": 1,
                "limit": 2000,
            }),
            5_000,
        )) else {
            panic!("read must succeed");
        };
        let read: FsReadResult = serde_json::from_value(value).expect("read result shape");
        assert_eq!(read.lines.len(), 2);
        assert_eq!(read.total_lines, 3);
    }

    #[test]
    fn malformed_params_fail_without_touching_the_filesystem() {
        let backend = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));
        let Terminal::Err(error) = backend.execute(&request(
            "1",
            METHOD_FS_READ,
            serde_json::json!({ "offset": 1, "limit": 10 }),
            5_000,
        )) else {
            panic!("missing path must fail");
        };
        assert_eq!(error.code.as_str(), "bad_frame");
        assert_eq!(error.reason(), Some("invalid_params"));
    }

    #[tokio::test]
    async fn a_finished_request_is_answered_once() {
        let (out, mut answers) = mpsc::channel(8);
        let backend = Arc::new(Slow {
            delay: Duration::ZERO,
            terminal: Terminal::Ok(serde_json::json!({ "ok": true })),
        });
        let mut dispatcher = Dispatcher::new(out, backend);
        dispatcher.spawn(request("a", METHOD_NODE_PING, serde_json::json!({}), 5_000));

        let frame = timeout(Duration::from_secs(5), answers.recv())
            .await
            .expect("answer")
            .expect("frame");
        let Response::Ok { id, result } = response(frame) else {
            panic!("ping must succeed");
        };
        assert_eq!(id, "a");
        assert_eq!(result["ok"], true);

        // The slot is gone, so a late cancel is quiet and cannot double-answer.
        assert!(dispatcher.cancel("a").is_none());
    }

    #[tokio::test]
    async fn a_cancelled_request_is_answered_by_the_caller_only() {
        let (out, mut answers) = mpsc::channel(8);
        let backend = Arc::new(Slow {
            delay: Duration::from_millis(100),
            terminal: Terminal::Ok(serde_json::json!({})),
        });
        let mut dispatcher = Dispatcher::new(out, backend);
        dispatcher.spawn(request("a", METHOD_NODE_PING, serde_json::json!({}), 5_000));

        let stop = dispatcher.cancel("a").expect("a live request");
        // The caller (the connection loop) owns the `cancelled` response.
        assert!(dispatcher.cancel("a").is_none(), "a repeat is quiet");
        assert!(dispatcher.cancel("never-sent").is_none());
        stop.stop();

        // The task must not answer after losing its slot.
        assert!(
            timeout(Duration::from_millis(400), answers.recv())
                .await
                .is_err(),
            "a cancelled request must not also answer with its own result"
        );
    }

    #[tokio::test]
    async fn a_cancel_that_arrives_before_the_task_starts_is_still_quiet() {
        let (out, mut answers) = mpsc::channel(8);
        let backend = Arc::new(Slow {
            delay: Duration::ZERO,
            terminal: Terminal::Ok(serde_json::json!({})),
        });
        let mut dispatcher = Dispatcher::new(out, backend);
        dispatcher.spawn(request("a", METHOD_NODE_PING, serde_json::json!({}), 5_000));

        // No yield: the cancel wins the race and the task must stay silent.
        let stop = dispatcher.cancel("a").expect("a live request");
        drop(stop);
        assert!(
            timeout(Duration::from_millis(200), answers.recv())
                .await
                .is_err(),
            "the removed slot is the only terminal"
        );
    }

    #[tokio::test]
    async fn the_relative_deadline_answers_timeout_exactly_once() {
        let (out, mut answers) = mpsc::channel(8);
        let backend = Arc::new(Slow {
            delay: Duration::from_millis(200),
            terminal: Terminal::Ok(serde_json::json!({})),
        });
        let mut dispatcher = Dispatcher::new(out, backend);
        dispatcher.spawn(request("a", METHOD_NODE_PING, serde_json::json!({}), 20));

        let frame = timeout(Duration::from_secs(5), answers.recv())
            .await
            .expect("answer")
            .expect("frame");
        let Response::Err { id, error } = response(frame) else {
            panic!("a late request must time out");
        };
        assert_eq!(id, "a");
        assert_eq!(error.code.as_str(), "timeout");

        assert!(
            timeout(Duration::from_millis(400), answers.recv())
                .await
                .is_err(),
            "the backend result must be discarded after the timeout"
        );
        assert!(dispatcher.cancel("a").is_none());
    }

    /// A write and an edit through the real dispatcher: both are handed to the
    /// blocking pool, answer once, and the second one presents the version the
    /// first one returned.
    #[tokio::test]
    async fn a_write_and_an_edit_are_answered_once_each() {
        let path = temp_dir("exec-write").join("a.ts");
        let served = path.to_string_lossy().into_owned();
        let (out, mut answers) = mpsc::channel(8);
        let mut dispatcher = Dispatcher::new(
            out,
            Arc::new(NodeBackend::new(
                DenyRoots::default(),
                Arc::new(Shells::detect()),
            )),
        );

        dispatcher.spawn(request(
            "w",
            METHOD_FS_WRITE,
            serde_json::json!({
                "path": served,
                "content": "one\ntwo\n",
                "precondition": { "kind": "absent" },
            }),
            10_000,
        ));
        let frame = timeout(Duration::from_secs(5), answers.recv())
            .await
            .expect("write answer")
            .expect("frame");
        let Response::Ok { id, result } = response(frame) else {
            panic!("the write must succeed");
        };
        assert_eq!(id, "w");
        let written: sigil_protocol::FsWriteResult =
            serde_json::from_value(result).expect("write result shape");
        assert_eq!(written.operation, sigil_protocol::WriteOperation::Created);
        assert_eq!(written.before, None);

        dispatcher.spawn(request(
            "e",
            METHOD_FS_EDIT,
            serde_json::json!({
                "path": served,
                "old_string": "two",
                "new_string": "TWO",
                "replace_all": false,
                "precondition": { "kind": "version", "version": written.version },
            }),
            10_000,
        ));
        let frame = timeout(Duration::from_secs(5), answers.recv())
            .await
            .expect("edit answer")
            .expect("frame");
        let Response::Ok { id, result } = response(frame) else {
            panic!("the edit must succeed");
        };
        assert_eq!(id, "e");
        let edited: sigil_protocol::FsEditResult =
            serde_json::from_value(result).expect("edit result shape");
        assert_eq!(edited.replacements, 1);
        assert_eq!(
            std::fs::read_to_string(&path).expect("read file"),
            "one\nTWO\n"
        );
        assert!(dispatcher.cancel("e").is_none(), "both slots are settled");
    }

    /// Cancelling a real write settles it with the cancel only: the blocking
    /// work may still finish, but it must not answer as well.
    #[tokio::test]
    async fn a_cancelled_write_is_answered_by_the_cancel_only() {
        struct Delayed {
            inner: NodeBackend,
            delay: Duration,
        }

        impl Backend for Delayed {
            fn execute(&self, request: &Request) -> Terminal {
                std::thread::sleep(self.delay);
                self.inner.execute(request)
            }
        }

        let path = temp_dir("exec-write-cancel").join("a.ts");
        let served = path.to_string_lossy().into_owned();
        let (out, mut answers) = mpsc::channel(8);
        let backend: Arc<dyn Backend> = Arc::new(Delayed {
            inner: NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect())),
            delay: Duration::from_millis(100),
        });
        let mut dispatcher = Dispatcher::new(out, backend);
        dispatcher.spawn(request(
            "w",
            METHOD_FS_WRITE,
            serde_json::json!({ "path": served, "content": "one\n" }),
            10_000,
        ));

        let stop = dispatcher.cancel("w").expect("a live request");
        stop.stop();
        assert!(dispatcher.cancel("w").is_none(), "a repeat is quiet");
        assert!(
            timeout(Duration::from_millis(400), answers.recv())
                .await
                .is_err(),
            "a cancelled write must not also answer with its own result"
        );
    }

    #[tokio::test]
    async fn file_work_does_not_serialize_other_requests() {
        let (out, mut answers) = mpsc::channel(8);
        let mut dispatcher = Dispatcher::new(
            out,
            Arc::new(NodeBackend::new(
                DenyRoots::default(),
                Arc::new(Shells::detect()),
            )),
        );

        // A scan of a large file and a ping: the ping must not wait for it.
        let content = "0123456789\n".repeat(1_000_000);
        let big = temp_dir("exec-big").join("big.txt");
        std::fs::write(&big, content).expect("write big");

        dispatcher.spawn(request(
            "read",
            METHOD_FS_READ,
            serde_json::json!({
                "path": big.to_string_lossy(),
                "offset": 1,
                "limit": 1,
            }),
            60_000,
        ));
        dispatcher.spawn(request(
            "ping",
            METHOD_NODE_PING,
            serde_json::json!({}),
            5_000,
        ));

        let first = timeout(Duration::from_secs(5), answers.recv())
            .await
            .expect("first answer")
            .expect("frame");
        assert_eq!(
            response(first).id(),
            "ping",
            "the ping must not queue behind the read"
        );

        let second = timeout(Duration::from_secs(60), answers.recv())
            .await
            .expect("second answer")
            .expect("frame");
        let Response::Ok { id, result } = response(second) else {
            panic!("the read must succeed");
        };
        assert_eq!(id, "read");
        let read: FsReadResult = serde_json::from_value(result).expect("read result");
        assert_eq!(read.total_lines, 1_000_000);
    }

    #[tokio::test]
    async fn aborting_forgets_every_slot() {
        let (out, mut answers) = mpsc::channel(8);
        let backend = Arc::new(Slow {
            delay: Duration::from_millis(100),
            terminal: Terminal::Ok(serde_json::json!({})),
        });
        let mut dispatcher = Dispatcher::new(out, backend);
        dispatcher.spawn(request("a", METHOD_NODE_PING, serde_json::json!({}), 5_000));
        dispatcher.abort_all();
        assert!(dispatcher.cancel("a").is_none());
        assert!(
            timeout(Duration::from_millis(300), answers.recv())
                .await
                .is_err(),
            "a lost link answers nothing"
        );
    }

    /// A lost link must also end the work behind an in-flight request: the future
    /// is dropped, but a blocking walk cannot be, so the latch is what stops it.
    #[tokio::test]
    async fn aborting_latches_every_in_flight_signal() {
        struct Capture {
            seen: Arc<Mutex<Option<StopSignal>>>,
        }

        impl Backend for Capture {
            fn execute(&self, _request: &Request) -> Terminal {
                Terminal::Ok(serde_json::json!({}))
            }

            fn stream(
                &self,
                task: StreamTask,
            ) -> Option<futures_util::future::BoxFuture<'static, Terminal>> {
                *self.seen.lock().unwrap() = Some(task.stop.clone());
                Some(Box::pin(async move {
                    // A stream that only ends when its latch is set, like a search
                    // that would otherwise keep walking.
                    task.stop.stopped().await;
                    Terminal::Err(cancelled("cancelled"))
                }))
            }
        }

        let seen = Arc::new(Mutex::new(None));
        let (out, mut answers) = mpsc::channel(4);
        let mut dispatcher = Dispatcher::new(
            out,
            Arc::new(Capture {
                seen: Arc::clone(&seen),
            }),
        );
        dispatcher.spawn(request(
            "s",
            METHOD_SEARCH_GLOB,
            serde_json::json!({}),
            30_000,
        ));
        let stop = timeout(Duration::from_secs(5), async {
            loop {
                if let Some(stop) = seen.lock().unwrap().clone() {
                    break stop;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the stream task must start");

        dispatcher.abort_all();
        assert!(
            stop.is_stopped(),
            "a lost link must stop the work behind the request"
        );
        assert!(
            timeout(Duration::from_millis(300), answers.recv())
                .await
                .is_err(),
            "a lost link answers nothing"
        );
    }

    /// The registry lives in the backend, not in a link: a second request on the
    /// same backend still sees a workspace opened by the first (that is what a
    /// reconnect is), and a rebuilt backend starts empty (that is a restart).
    #[test]
    fn a_workspace_outlives_the_link_but_not_the_backend() {
        let dir = temp_dir("exec-workspaces");
        let canonical = std::fs::canonicalize(&dir).expect("canonical temp dir");
        let backend = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));

        let opened = backend.execute(&request(
            "o1",
            METHOD_WORKSPACE_OPEN,
            serde_json::json!({ "path": dir.to_string_lossy() }),
            5_000,
        ));
        let Terminal::Ok(result) = opened else {
            panic!("opening the temp directory must succeed: {opened:?}");
        };
        let info: WorkspaceInfo = serde_json::from_value(result).expect("workspace shape");
        assert_eq!(info.path, canonical.to_string_lossy().into_owned());

        let Terminal::Ok(result) = backend.execute(&request(
            "l1",
            METHOD_WORKSPACE_LIST,
            serde_json::json!({}),
            5_000,
        )) else {
            panic!("list must succeed");
        };
        let listed: WorkspaceListResult = serde_json::from_value(result).expect("list shape");
        assert_eq!(listed.workspaces, vec![info]);

        let rebuilt = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));
        let Terminal::Ok(result) = rebuilt.execute(&request(
            "l2",
            METHOD_WORKSPACE_LIST,
            serde_json::json!({}),
            5_000,
        )) else {
            panic!("list must succeed");
        };
        let listed: WorkspaceListResult = serde_json::from_value(result).expect("list shape");
        assert!(
            listed.workspaces.is_empty(),
            "a new backend is a new process and knows no workspace"
        );
    }
}
