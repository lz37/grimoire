//! One language-server process: the session that owns its wire, the documents it
//! has been told about, and the answers it publishes.
//!
//! A workspace has one of these per configured server that may run, created the
//! first time something needs it and shared by every agent that writes there
//! afterwards. The transport is [`async_lsp`]: its [`MainLoop`] frames the messages,
//! matches every answer to the request that asked, answers what the server asks back
//! and keeps exactly one writer on the pipe. What stays here is what a library
//! cannot decide for us — when a document may be sent (never before the handshake),
//! what a published snapshot means for [`Docs`], and how a session ends:
//!
//! * **Ordered enqueue.** Writers hand one document version to one mutex while they
//!   hold the filesystem mutation slot, so the order of events is the order their
//!   bytes landed in. The gate never reorders them, and every server of one
//!   workspace is handed the same version.
//! * **Non-blocking for writers.** Queueing is a `send` into the loop's own queue: a
//!   write neither waits for the server to initialise nor for a diagnosis. Only an
//!   explicit `lsp.diagnostics` waits, and it waits on a version, never on a clock.
//! * **Answers, always.** A server that asks the client something — registration,
//!   progress, workspace configuration — gets an answer immediately. A session that
//!   ignored one would stall behind its own request and never publish again.
//! * **One end of life.** A crash, a close, a dropped weaved and a formatting request
//!   that timed out all take the same path: the process group is killed, the child
//!   reaped, the session ended, and every waiter of *this* server answered
//!   `lsp_unavailable` instead of hanging; another server's waiters are untouched.
//!   A timed-out request is ended here because the main loop would otherwise hold it
//!   until a response that is never coming.
//!
//! The façade is synchronous because its callers are: the filesystem side queues a
//! version while holding the mutation slot, so nothing on that path may await. Each
//! server therefore owns one runtime and one thread for its main loop, and the
//! façade waits on plain channels — every call that returns is bounded by its own
//! budget, and none of them needs a runtime.

use std::collections::{HashSet, VecDeque};
use std::future::ready;
use std::io;
use std::ops::ControlFlow;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use async_lsp::lsp_types as lsp;
use async_lsp::router::Router;
use async_lsp::{
    AnyNotification, AnyRequest, Error as LspError, MainLoop, ResponseError, ServerSocket,
};
use futures_util::io::{AsyncRead, AsyncWrite, BufReader, BufWriter};
use serde_json::{Value, json};
use sigil_protocol::{ErrorCode, ProtocolError};
use tokio::runtime::{Builder as RuntimeBuilder, Handle};
use tokio::sync::Notify;

use super::config::LspServer;
use super::docs::Docs;
use super::frame::Guarded;
use super::{
    REASON_LSP_EXITED, REASON_LSP_NAVIGATION_FAILED, REASON_LSP_NAVIGATION_TIMEOUT,
    REASON_LSP_NOT_TRACKING, REASON_LSP_SESSION_EXITED, REASON_LSP_SESSION_FAILED,
    REASON_LSP_SESSION_STOPPED, process,
};

/// How long a server may take to answer `initialize` before it is given up on.
const INIT_TIMEOUT: Duration = Duration::from_secs(15);

/// How long a server may take to answer `shutdown` before it is killed, and how long
/// the session is given to end after `exit` inside the same budget.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

/// Slack for handing an answer back over a channel, on top of a request's own budget.
const HANDOVER: Duration = Duration::from_secs(1);

// The three requests and six notifications this client sends. Their parameters stay
// JSON objects rather than `lsp-types` structs on purpose: a document version is a
// `u64` here and `lsp-types` would truncate it to an `i32`, and the handshake has to
// keep carrying the `rootUri` that `lsp-types` deprecates. The capability tree, which
// is the part worth typing, is [`lsp::ClientCapabilities`]. The empty enums are the
// marker types these traits are implemented on; nothing is ever constructed.

/// This client's `initialize`.
enum Initialize {}
impl lsp::request::Request for Initialize {
    type Params = Value;
    type Result = Value;
    const METHOD: &'static str = "initialize";
}

/// This client's `textDocument/formatting`; the edits stay raw for the caller to
/// parse, so a server's unusual answer is reported by this node's own parser.
enum Formatting {}
impl lsp::request::Request for Formatting {
    type Params = Value;
    type Result = Value;
    const METHOD: &'static str = "textDocument/formatting";
}

/// This client's `textDocument/definition`; the answer stays raw, because a
/// server may spell it `Location`, `LocationLink`, an array of either, or `null`,
/// and this crate is the only place that decides what a caller sees.
enum Definition {}
impl lsp::request::Request for Definition {
    type Params = Value;
    type Result = Value;
    const METHOD: &'static str = "textDocument/definition";
}

/// This client's `textDocument/references`, raw for the same reason.
enum References {}
impl lsp::request::Request for References {
    type Params = Value;
    type Result = Value;
    const METHOD: &'static str = "textDocument/references";
}

/// This client's `textDocument/hover`, raw for the same reason.
enum Hover {}
impl lsp::request::Request for Hover {
    type Params = Value;
    type Result = Value;
    const METHOD: &'static str = "textDocument/hover";
}

/// Which navigation a caller is asking one server for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Navigation {
    Definition,
    References,
    Hover,
}

impl Navigation {
    /// The LSP method name, taken from the request type so it is spelled once.
    pub(crate) fn method(self) -> &'static str {
        match self {
            Self::Definition => <Definition as lsp::request::Request>::METHOD,
            Self::References => <References as lsp::request::Request>::METHOD,
            Self::Hover => <Hover as lsp::request::Request>::METHOD,
        }
    }
}

/// The polite stop.
enum Shutdown {}
impl lsp::request::Request for Shutdown {
    type Params = Value;
    type Result = Value;
    const METHOD: &'static str = "shutdown";
}

enum Initialized {}
impl lsp::notification::Notification for Initialized {
    type Params = Value;
    const METHOD: &'static str = "initialized";
}

enum DidOpenTextDocument {}
impl lsp::notification::Notification for DidOpenTextDocument {
    type Params = Value;
    const METHOD: &'static str = "textDocument/didOpen";
}

enum DidChangeTextDocument {}
impl lsp::notification::Notification for DidChangeTextDocument {
    type Params = Value;
    const METHOD: &'static str = "textDocument/didChange";
}

enum DidSaveTextDocument {}
impl lsp::notification::Notification for DidSaveTextDocument {
    type Params = Value;
    const METHOD: &'static str = "textDocument/didSave";
}

enum DidChangeConfiguration {}
impl lsp::notification::Notification for DidChangeConfiguration {
    type Params = Value;
    const METHOD: &'static str = "workspace/didChangeConfiguration";
}

/// `textDocument/publishDiagnostics`, whose parameters stay raw JSON on purpose.
///
/// `lsp-types`' own `PublishDiagnosticsParams` types `version` as `Option<i32>`, and a
/// document version here is a `u64`: decoding through it would reject a version above
/// `i32::MAX` — and a decode failure inside the router ends the session — while a
/// version that survived as a signed number would read back as "no version", which
/// attaches one write's diagnostics to another. Typing the payload would also make a
/// server's unexpected diagnostic shape a session-ending error, where this client has
/// always dropped what it does not understand. [`Client::publish`] is therefore the
/// only decoder: it reads `uri` and `version` (as `u64`) and hands the diagnostics
/// through unchanged.
enum PublishDiagnostics {}
impl lsp::notification::Notification for PublishDiagnostics {
    type Params = Value;
    const METHOD: &'static str = "textDocument/publishDiagnostics";
}

enum Exit {}
impl lsp::notification::Notification for Exit {
    type Params = Value;
    const METHOD: &'static str = "exit";
}

/// What one formatting round trip came to.
///
/// `Unsupported` is not a failure: it is a server that did not advertise
/// `documentFormattingProvider`, and the caller may ask the next one. Every `Err`
/// means this server was the one that would have formatted the document and did
/// not, so the selection stops there.
pub(crate) enum FormatAnswer {
    Unsupported,
    /// The server's `textDocument/formatting` result: `null`, or an array of edits.
    Edits(Value),
}

/// A running (or starting) language server for one workspace.
pub(crate) struct Server {
    name: String,
    /// Where this session's requests and notifications go; queuing into it never
    /// waits for the wire.
    socket: ServerSocket,
    /// The runtime the main loop runs on, for the work that has to happen there.
    handle: Handle,
    /// The handshake gate: what may be sent, and what is queued until then.
    gate: Arc<Gate>,
    /// The child, when this server is a real process rather than a test peer.
    process: Option<Arc<process::Process>>,
    docs: Arc<Docs>,
    /// Cleared when the session ends, so a status read needs no lock on the wire.
    alive: Arc<AtomicBool>,
    /// Ends the main loop without waiting for the child to speak again.
    stop: Arc<Notify>,
    thread: Mutex<Option<JoinHandle<()>>>,
    /// Signalled once, when the session ended and its child was reaped.
    finished: Mutex<Receiver<()>>,
}

/// Where a session's two pipes come from.
///
/// A child's pipes are registered with a reactor, so they can only be created
/// inside the session's own runtime — never on the thread that asks for a server,
/// which may be a plain blocking caller with no runtime at all.
enum Pipes {
    /// The configured program, started by the session itself.
    Spawn {
        command: String,
        args: Vec<String>,
        root: PathBuf,
        environment: crate::workspace::Environment,
    },
    /// Two ends a test already holds.
    #[cfg(test)]
    Given {
        reader: Box<dyn AsyncRead + Send + Unpin>,
        writer: Box<dyn AsyncWrite + Send + Unpin>,
    },
}

/// A session's open ends: the child when there is one, its stdout and its stdin.
type Ends = (
    Option<Arc<process::Process>>,
    Box<dyn AsyncRead + Send + Unpin>,
    Box<dyn AsyncWrite + Send + Unpin>,
);

impl Pipes {
    /// Open the session's ends, in the session's runtime.
    fn open(self) -> io::Result<Ends> {
        match self {
            Pipes::Spawn {
                command,
                args,
                root,
                environment,
            } => {
                let (process, writer, reader) =
                    process::start(&command, &args, &root, &environment.env)?;
                Ok((Some(Arc::new(process)), reader, writer))
            }
            #[cfg(test)]
            Pipes::Given { reader, writer } => Ok((None, reader, writer)),
        }
    }
}

/// What the session thread hands back once the pipes it owns are open.
struct Started {
    handle: Handle,
    process: Option<Arc<process::Process>>,
}

impl Server {
    /// Start the configured program for one workspace.
    ///
    /// The program is spawned by the session's own runtime, so a caller needs no
    /// runtime of its own, and a program that cannot be started is this call's error
    /// rather than a later write's.
    pub fn spawn(
        name: &str,
        root: &Path,
        config: &LspServer,
        docs: Arc<Docs>,
        access: &crate::workspace::Environment,
        notice: crate::notices::NoticeContext,
    ) -> io::Result<Arc<Self>> {
        Self::build(
            name,
            root,
            config,
            docs,
            notice,
            Pipes::Spawn {
                command: config.program().to_string(),
                args: config.args.clone(),
                root: root.to_path_buf(),
                environment: access.clone(),
            },
        )
    }

    /// Start driving `reader`/`writer` instead of a child process.
    ///
    /// This is the seam the tests use: the wire protocol is exercised end to end
    /// with a controlled peer, and the real spawn path is only responsible for
    /// handing over the same two pipes.
    #[cfg(test)]
    pub fn attach(
        name: &str,
        root: &Path,
        config: &LspServer,
        docs: Arc<Docs>,
        reader: Box<dyn AsyncRead + Send + Unpin>,
        writer: Box<dyn AsyncWrite + Send + Unpin>,
        notice: crate::notices::NoticeContext,
    ) -> io::Result<Arc<Self>> {
        Self::build(
            name,
            root,
            config,
            docs,
            notice,
            Pipes::Given { reader, writer },
        )
    }

    fn build(
        name: &str,
        root: &Path,
        config: &LspServer,
        docs: Arc<Docs>,
        notice: crate::notices::NoticeContext,
        pipes: Pipes,
    ) -> io::Result<Arc<Self>> {
        let root_uri = super::file_uri(root).unwrap_or_default();
        let folder = root
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| config.name.clone());
        let gate = Arc::new(Gate::new());
        let alive = Arc::new(AtomicBool::new(true));
        let stop = Arc::new(Notify::new());
        let (main_loop, socket) = client_loop(name, &root_uri, &folder, config, Arc::clone(&docs));

        let (finished, ended) = mpsc::channel();
        let (started, handle) = mpsc::channel();
        let session = Session {
            name: name.to_string(),
            notice: notice.clone(),
            root_uri: root_uri.clone(),
            folder: folder.clone(),
            init_options: config.init_options.clone().unwrap_or(Value::Null),
            settings: config.settings.clone(),
            docs: Arc::clone(&docs),
            socket: socket.clone(),
            gate: Arc::clone(&gate),
            alive: Arc::clone(&alive),
            stop: Arc::clone(&stop),
            pipes: Some(pipes),
            process: None,
            finished,
        };
        let thread = thread::Builder::new()
            .name(format!("lsp-{name}"))
            .spawn(move || session.serve(main_loop, started))?;
        // A program that cannot be started is reported by `spawn`, not by a session
        // that would fail later on the write that needed it.
        let Started { handle, process } = match handle.recv() {
            Ok(Ok(started)) => started,
            Ok(Err(error)) => {
                let _ = thread.join();
                return Err(error);
            }
            Err(_) => {
                let _ = thread.join();
                return Err(io::Error::other(format!(
                    "language server {name} ended before it started"
                )));
            }
        };
        Ok(Arc::new(Self {
            name: name.to_string(),
            socket,
            handle,
            gate,
            process,
            docs,
            alive,
            stop,
            thread: Mutex::new(Some(thread)),
            finished: Mutex::new(ended),
        }))
    }

    /// Whether the session is still driving the process.
    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    /// Queue one document version. `false` means nothing was queued, so no
    /// receipt may be reported for it.
    pub fn enqueue(&self, uri: String, text: String, version: u64, language_id: String) -> bool {
        self.gate.enqueue(
            &self.socket,
            Document {
                uri,
                text,
                version,
                language_id,
            },
        )
    }

    /// Whether this session is up and was handed `uri`.
    ///
    /// A navigation asks only servers for which this is true: a query never starts
    /// a process, so a document no write has queued yet has no server to ask.
    pub fn tracks(&self, uri: &str) -> bool {
        self.is_alive() && self.ready() && self.gate.opened(uri)
    }

    /// Ask this server one navigation question about a document it already holds.
    ///
    /// `position` is the LSP position object (UTF-16, 0-based), `extra` is merged
    /// into the request's parameters (`references` carries its `context` there),
    /// and the raw result is handed back for this crate to project.
    ///
    /// Nothing is sent to a server that is not ready or does not hold the document:
    /// the answer is `lsp_unavailable` with `reason: "not_tracking"` instead, so a
    /// caller can tell "nothing is running" from "nothing was found". A request that
    /// is not answered inside `timeout` costs the session — the main loop keeps
    /// every sent request until its response arrives — so the timeout ends it here,
    /// exactly as a timed-out formatting pass does.
    pub fn navigate(
        &self,
        navigation: Navigation,
        uri: &str,
        position: Value,
        extra: Value,
        timeout: Duration,
    ) -> Result<Value, ProtocolError> {
        // A caller with no budget left must not be charged a session: the request
        // below would be sent and abandoned, and this end of life would take the
        // server down for a deadline that had already expired.
        if timeout.is_zero() {
            return Err(navigation_timeout(&self.name, navigation, timeout));
        }
        let deadline = Instant::now() + timeout;
        match self.gate.settle(deadline) {
            None => return Err(navigation_timeout(&self.name, navigation, timeout)),
            Some(None) => return Err(unavailable(&self.name, REASON_LSP_EXITED)),
            Some(Some(_)) => {}
        }
        if !self.gate.opened(uri) {
            return Err(not_tracking(&self.name, uri));
        }
        let mut params = json!({ "textDocument": { "uri": uri }, "position": position });
        if let Value::Object(extra) = extra {
            for (key, value) in extra {
                params[key] = value;
            }
        }
        let budget = deadline.saturating_duration_since(Instant::now());
        let (reply, answer) = mpsc::channel();
        let socket = self.socket.clone();
        let name = self.name.clone();
        self.handle.spawn(async move {
            let requested = async {
                match navigation {
                    Navigation::Definition => socket.request::<Definition>(params).await,
                    Navigation::References => socket.request::<References>(params).await,
                    Navigation::Hover => socket.request::<Hover>(params).await,
                }
            };
            let outcome = tokio::time::timeout(budget, requested).await;
            let _ = reply.send(outcome);
        });
        match answer.recv_timeout(budget + HANDOVER) {
            Ok(Ok(Ok(result))) => Ok(result),
            Ok(Ok(Err(LspError::Response(error)))) => {
                Err(navigation_error(&name, navigation, &error))
            }
            // A request still unanswered costs the session: the loop would keep it
            // until a response that is never coming.
            Ok(Err(_)) | Err(mpsc::RecvTimeoutError::Timeout) => {
                self.end_now();
                Err(navigation_timeout(&name, navigation, timeout))
            }
            Ok(Ok(Err(_))) => Err(unavailable(&name, REASON_LSP_EXITED)),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(unavailable(&name, REASON_LSP_EXITED)),
        }
    }

    /// Ask this server to format one document it already holds.
    ///
    /// The caller holds the mutation slot and has just queued the exact version it
    /// wants formatted, so the request is answered by the same session that received
    /// it. `timeout` bounds the whole round trip, handshake included: a formatter
    /// that does not answer is this call's `timeout`, never an open wait.
    /// `Ok(FormatAnswer::Unsupported)` means the server never claimed it could format
    /// and nothing was sent.
    ///
    /// A timed-out request costs the session: the main loop keeps every request it
    /// sent until its response arrives, so a request this call abandoned would sit in
    /// that map for as long as the session lived. The timeout therefore ends the
    /// session here — killing its child when there is one — while the caller only ever
    /// sees [`format_timeout`], and a later call starts a fresh server lazily.
    pub fn format(
        &self,
        uri: String,
        options: Value,
        timeout: Duration,
    ) -> Result<FormatAnswer, ProtocolError> {
        let deadline = Instant::now() + timeout;
        // Nothing may be sent before the handshake, and whether this server can
        // format at all is only known once it answered.
        match self.gate.settle(deadline) {
            None => return Err(format_timeout(&self.name, timeout)),
            Some(None) => return Err(unavailable(&self.name, REASON_LSP_EXITED)),
            Some(Some(capabilities)) if !supports_formatting(&capabilities) => {
                return Ok(FormatAnswer::Unsupported);
            }
            Some(Some(_)) => {}
        }
        if !self.gate.opened(&uri) {
            return Err(ProtocolError::new(
                ErrorCode::LspUnavailable,
                format!(
                    "language server {} has not been given this document",
                    self.name
                ),
            )
            .with_data(json!({
                "reason": REASON_LSP_EXITED,
                "server": self.name,
                "uri": uri,
            })));
        }
        let params = json!({ "textDocument": { "uri": uri }, "options": options });
        let budget = deadline.saturating_duration_since(Instant::now());
        let (reply, answer) = mpsc::channel();
        let socket = self.socket.clone();
        let name = self.name.clone();
        self.handle.spawn(async move {
            let outcome = tokio::time::timeout(budget, socket.request::<Formatting>(params)).await;
            let _ = reply.send(outcome);
        });
        match answer.recv_timeout(budget + HANDOVER) {
            Ok(Ok(Ok(edits))) => Ok(FormatAnswer::Edits(edits)),
            Ok(Ok(Err(LspError::Response(error)))) => Err(format_error(&name, &error)),
            // The request is still unanswered, either because its own budget expired
            // or because the task that carried it never reported back. The session's
            // loop would keep it, so this end of life takes the request with it.
            Ok(Err(_)) | Err(mpsc::RecvTimeoutError::Timeout) => {
                self.end_now();
                Err(format_timeout(&name, timeout))
            }
            // A session that stopped between the request and its answer.
            Ok(Ok(Err(_))) => Err(unavailable(&name, REASON_LSP_EXITED)),
            // The request task was dropped with its runtime without answering.
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(unavailable(&name, REASON_LSP_EXITED)),
        }
    }

    /// Answer every waiter and stop the process, then wait for the session.
    ///
    /// A server that finished its handshake is asked to shut down, then told to
    /// exit; one that is still starting has nothing to answer politely, so it is
    /// killed at once instead of holding up the close, the reload or the reconnect
    /// that asked for it. Waiting here is bounded by [`SHUTDOWN_TIMEOUT`].
    pub fn shutdown(&self) {
        if !self.ready() {
            self.end_now();
            self.join();
            return;
        }
        let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
        self.stop_politely(deadline);
        if !self.ended(deadline) {
            self.end_now();
        }
        self.join();
    }

    /// Whether the session got through its handshake.
    fn ready(&self) -> bool {
        matches!(&self.gate.lock().state, WireState::Ready { .. })
    }

    /// Ask the server to shut down, then tell it to exit, inside `deadline`.
    ///
    /// The child still ends itself: `exit` is what makes it close its stdout, and
    /// that end of stream is what ends the main loop.
    fn stop_politely(&self, deadline: Instant) {
        let (asked, answered) = mpsc::channel();
        let socket = self.socket.clone();
        let budget = deadline.saturating_duration_since(Instant::now());
        self.handle.spawn(async move {
            let answered = tokio::time::timeout(budget, socket.request::<Shutdown>(Value::Null));
            if matches!(answered.await, Ok(Ok(_))) {
                let _ = socket.notify::<Exit>(Value::Null);
            }
            let _ = asked.send(());
        });
        let _ =
            answered.recv_timeout(deadline.saturating_duration_since(Instant::now()) + HANDOVER);
    }

    /// Wait, until `deadline`, for the session to end on its own.
    fn ended(&self, deadline: Instant) -> bool {
        self.finished
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .is_ok()
    }

    /// End the session now: kill the tree and wake the main loop.
    fn end_now(&self) {
        if let Some(process) = &self.process {
            process.kill();
        }
        self.stop.notify_one();
    }

    fn join(&self) {
        let thread = self
            .thread
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        if let Some(thread) = thread {
            let _ = thread.join();
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        // Kill first: a session blocked writing into a pipe that nobody reads is
        // released by the peer's death, not by a closed channel.
        self.end_now();
        self.join();
        // Anything still waiting on this server will never be published for.
        self.docs
            .fail_server(&self.name, &unavailable(&self.name, REASON_LSP_EXITED));
    }
}

/// Build the main loop and the socket its client service is reached through.
fn client_loop(
    name: &str,
    root_uri: &str,
    folder: &str,
    config: &LspServer,
    docs: Arc<Docs>,
) -> (MainLoop<Router<Client>>, ServerSocket) {
    let client = Client {
        name: name.to_string(),
        root_uri: root_uri.to_string(),
        folder: folder.to_string(),
        settings: config.settings.clone(),
        docs,
    };
    let mut router = Router::new(client);
    router.notification::<PublishDiagnostics>(|client, params| {
        client.publish(&params);
        ControlFlow::Continue(())
    });
    // Everything a server may ask is answered: a client that ignored a request would
    // stall the session behind it and never see another publish.
    router.unhandled_request(|client, request: AnyRequest| {
        let result = answer(
            &request.method,
            &request.params,
            &client.root_uri,
            &client.folder,
            client.settings.as_ref(),
        );
        ready(Ok(result))
    });
    // A notification this client does not act on — logs, progress, `$/` traffic — is
    // read and dropped rather than treated as a broken session.
    router.unhandled_notification(|_, _: AnyNotification| ControlFlow::Continue(()));
    // Nothing here emits a loopback event, so this only keeps a stray one from
    // ending the session.
    router.unhandled_event(|_, _| ControlFlow::Continue(()));
    MainLoop::new_client(|_server| router)
}

/// One session's whole life: the handshake, the main loop, and its end.
struct Session {
    name: String,
    notice: crate::notices::NoticeContext,
    root_uri: String,
    folder: String,
    init_options: Value,
    settings: Option<Value>,
    docs: Arc<Docs>,
    socket: ServerSocket,
    gate: Arc<Gate>,
    alive: Arc<AtomicBool>,
    stop: Arc<Notify>,
    /// Where this session's two pipes come from, opened inside its own runtime.
    pipes: Option<Pipes>,
    process: Option<Arc<process::Process>>,
    finished: Sender<()>,
}

impl Session {
    /// Run this session on its own runtime, on its own thread.
    fn serve(self, main_loop: MainLoop<Router<Client>>, started: Sender<io::Result<Started>>) {
        let runtime = match RuntimeBuilder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .thread_name(format!("lsp-{}", self.name))
            .build()
        {
            Ok(runtime) => runtime,
            Err(error) => {
                let _ = started.send(Err(io::Error::new(
                    error.kind(),
                    format!("cannot start a runtime for {}: {error}", self.name),
                )));
                // There is no loop to reap with: the tree is ended here and the
                // kill-on-drop wrapper takes the handle with it.
                self.abandon();
                return;
            }
        };
        let handle = runtime.handle().clone();
        runtime.block_on(self.drive(main_loop, started, handle));
    }

    /// Drive the transport and the handshake together, then end the session.
    async fn drive(
        mut self,
        main_loop: MainLoop<Router<Client>>,
        started: Sender<io::Result<Started>>,
        handle: Handle,
    ) {
        let pipes = self
            .pipes
            .take()
            .expect("a session's pipes are opened once");
        let (process, reader, writer) = match pipes.open() {
            Ok(open) => open,
            Err(error) => {
                // The program could not be started at all: the caller is told before
                // any document is queued for it.
                let _ = started.send(Err(error));
                self.abandon();
                return;
            }
        };
        self.process = process;
        // A caller that is already gone waits for nothing; the session still runs to
        // its own end, which kills and reaps the child.
        let _ = started.send(Ok(Started {
            handle,
            process: self.process.clone(),
        }));
        let handshake = Handshake {
            socket: self.socket.clone(),
            gate: Arc::clone(&self.gate),
            stop: Arc::clone(&self.stop),
            root_uri: self.root_uri.clone(),
            folder: self.folder.clone(),
            init_options: self.init_options.clone(),
            settings: self.settings.clone(),
        };
        let handshaking = tokio::spawn(handshake.run());
        let reason = {
            let running =
                main_loop.run(Guarded::new(BufReader::new(reader)), BufWriter::new(writer));
            tokio::pin!(running);
            let stopping = self.stop.notified();
            tokio::pin!(stopping);
            // The loop ends when the child's stdout ends; a stop ends it without
            // waiting for a peer that no longer speaks. Which of the two happened is
            // what the notice reports: a session that ended on its own is a fact a
            // caller wants, and one we ended is the same fact with a reason.
            tokio::select! {
                _ = &mut running => REASON_LSP_SESSION_EXITED,
                () = &mut stopping => REASON_LSP_SESSION_STOPPED,
            }
        };
        // The handshake must not promote a session this end of life has ended.
        handshaking.abort();
        let _ = handshaking.await;
        self.end(reason).await;
    }

    /// End of life for every exit: no waiter may outlive the server that answers it,
    /// no child process may outlive this session, and the link is told that this
    /// server no longer answers.
    async fn end(self, reason: &'static str) {
        if let Some(process) = &self.process
            && let Some(mut child) = process.take()
        {
            // `start_kill` is ignored so a group that already died still reaches
            // `wait`, which is what reaps the whole tree.
            let _ = child.start_kill();
            let _ = child.wait().await;
        }
        self.gate.end();
        // Only this server's waiters end: another server in the same workspace is
        // still free to answer its own.
        self.docs
            .fail_server(&self.name, &unavailable(&self.name, REASON_LSP_EXITED));
        self.alive.store(false, Ordering::SeqCst);
        self.notice
            .post(sigil_protocol::NOTIFY_LSP_EXITED, exited(reason));
        let _ = self.finished.send(());
    }

    /// End a session that never got a runtime to run on.
    fn abandon(self) {
        if let Some(process) = &self.process {
            process.kill();
        }
        self.gate.end();
        self.docs
            .fail_server(&self.name, &unavailable(&self.name, REASON_LSP_EXITED));
        self.alive.store(false, Ordering::SeqCst);
        self.notice.post(
            sigil_protocol::NOTIFY_LSP_EXITED,
            exited(REASON_LSP_SESSION_FAILED),
        );
        let _ = self.finished.send(());
    }
}

/// The handshake: one `initialize`, then what a server expects after it.
struct Handshake {
    socket: ServerSocket,
    gate: Arc<Gate>,
    stop: Arc<Notify>,
    root_uri: String,
    folder: String,
    init_options: Value,
    settings: Option<Value>,
}

impl Handshake {
    /// `initialize`, `initialized`, and the workspace's declaration; afterwards the
    /// documents that were queued meanwhile go out in order.
    async fn run(self) {
        let params = json!({
            "processId": null,
            "clientInfo": { "name": "weaved", "version": env!("CARGO_PKG_VERSION") },
            "rootUri": self.root_uri,
            "workspaceFolders": [{ "uri": self.root_uri, "name": self.folder }],
            "capabilities": serde_json::to_value(capabilities())
                .expect("the client capabilities are serializable"),
            "initializationOptions": self.init_options,
        });
        let answer =
            tokio::time::timeout(INIT_TIMEOUT, self.socket.request::<Initialize>(params)).await;
        let Ok(Ok(result)) = answer else {
            return self.give_up();
        };
        // What this server says it can do decides whether a format-on-write has a
        // formatter at all.
        let capabilities = result.get("capabilities").cloned().unwrap_or(Value::Null);
        if self.socket.notify::<Initialized>(json!({})).is_err() {
            return self.give_up();
        }
        // The workspace's declaration reaches a server that pulls configuration and
        // one that waits to be pushed through the same object.
        if let Some(settings) = &self.settings
            && self
                .socket
                .notify::<DidChangeConfiguration>(json!({ "settings": settings }))
                .is_err()
        {
            return self.give_up();
        }
        self.gate.ready(&self.socket, capabilities);
    }

    /// End a session whose handshake never completed.
    ///
    /// A server that refused, stopped answering or closed its stream has no session
    /// to serve, and one still starting cannot be stopped politely: the loop is told
    /// to end and the session's own end of life kills and reaps the child.
    fn give_up(self) {
        self.stop.notify_one();
    }
}

/// What may be sent, and when.
///
/// A language server must not see a document before its `initialized`, so documents
/// queued during the handshake wait here. Everything the façade needs is decided
/// under this one lock, which is what keeps the order of what was queued the order of
/// what is sent.
struct Gate {
    wire: Mutex<Wire>,
    /// Wakes a caller waiting for the handshake to settle.
    settled: Condvar,
}

struct Wire {
    state: WireState,
    /// Documents queued while the handshake was still running.
    pending: VecDeque<Document>,
    /// Documents this process has been told about.
    opened: HashSet<String>,
}

enum WireState {
    /// The handshake is still running: nothing but the handshake may be sent.
    Starting,
    /// It completed, and this is the `capabilities` the server answered with.
    Ready { capabilities: Value },
    /// The session ended.
    Ended,
}

/// One document version that is already on disk.
struct Document {
    uri: String,
    text: String,
    version: u64,
    /// Language id this document is opened with; the id follows the file, so it
    /// travels with the document rather than with the server.
    language_id: String,
}

impl Gate {
    fn new() -> Self {
        Self {
            wire: Mutex::new(Wire {
                state: WireState::Starting,
                pending: VecDeque::new(),
                opened: HashSet::new(),
            }),
            settled: Condvar::new(),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Wire> {
        self.wire
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Queue one document version, or send it when the handshake is already done.
    fn enqueue(&self, socket: &ServerSocket, document: Document) -> bool {
        let mut wire = self.lock();
        match wire.state {
            WireState::Starting => {
                wire.pending.push_back(document);
                true
            }
            WireState::Ready { .. } => send_document(socket, &mut wire, &document),
            WireState::Ended => false,
        }
    }

    /// Whether this server was given this document.
    fn opened(&self, uri: &str) -> bool {
        self.lock().opened.contains(uri)
    }

    /// The handshake completed: what was queued goes out now, in order.
    fn ready(&self, socket: &ServerSocket, capabilities: Value) {
        let mut wire = self.lock();
        if matches!(wire.state, WireState::Ended) {
            // The session ended while its handshake was finishing.
            return;
        }
        wire.state = WireState::Ready { capabilities };
        while let Some(document) = wire.pending.pop_front() {
            if !send_document(socket, &mut wire, &document) {
                wire.state = WireState::Ended;
                wire.pending.clear();
                break;
            }
        }
        drop(wire);
        self.settled.notify_all();
    }

    /// Wait for the handshake to settle, bounded by `deadline`.
    ///
    /// `None` is a handshake that has not finished by then; `Some(None)` is a session
    /// that ended instead of answering; `Some(Some(..))` carries the server's
    /// `capabilities`.
    fn settle(&self, deadline: Instant) -> Option<Option<Value>> {
        let mut wire = self.lock();
        loop {
            match &wire.state {
                WireState::Starting => {
                    let left = deadline.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        return None;
                    }
                    wire = self
                        .settled
                        .wait_timeout(wire, left)
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .0;
                }
                WireState::Ready { capabilities } => return Some(Some(capabilities.clone())),
                WireState::Ended => return Some(None),
            }
        }
    }

    /// End the gate: nothing else will be sent, and every wait ends.
    fn end(&self) {
        let mut wire = self.lock();
        wire.state = WireState::Ended;
        wire.pending.clear();
        drop(wire);
        self.settled.notify_all();
    }
}

/// Queue one document version: `didOpen` the first time this process sees it,
/// `didChange` with the whole text afterwards, then `didSave`.
fn send_document(socket: &ServerSocket, wire: &mut Wire, document: &Document) -> bool {
    let uri = document.uri.as_str();
    let first = wire.opened.insert(document.uri.clone());
    let opened = if first {
        socket.notify::<DidOpenTextDocument>(json!({
            "textDocument": {
                "uri": uri,
                "languageId": document.language_id,
                "version": document.version,
                "text": document.text,
            }
        }))
    } else {
        socket.notify::<DidChangeTextDocument>(json!({
            "textDocument": { "uri": uri, "version": document.version },
            // Full sync: one change carrying the whole document.
            "contentChanges": [{ "text": document.text }],
        }))
    };
    if opened.is_err() {
        return false;
    }
    socket
        .notify::<DidSaveTextDocument>(json!({ "textDocument": { "uri": uri } }))
        .is_ok()
}

/// Everything a server may ask this client, at the wire's far end.
struct Client {
    name: String,
    root_uri: String,
    folder: String,
    settings: Option<Value>,
    docs: Arc<Docs>,
}

impl Client {
    /// Record one published snapshot, per document version.
    ///
    /// `version` is read as a `u64` from the raw payload, so a version above
    /// `i32::MAX` is filed under exactly the number the server named; `as_u64` is
    /// `None` only for a payload that names no version at all, which is then held and
    /// settled as the guess it is. The diagnostics travel to the caller untouched.
    fn publish(&self, params: &Value) {
        let Some(uri) = params.get("uri").and_then(Value::as_str) else {
            return;
        };
        let version = params.get("version").and_then(Value::as_u64);
        let Some(diagnostics) = params.get("diagnostics").and_then(Value::as_array) else {
            return;
        };
        self.docs
            .publish(uri, &self.name, version, diagnostics.clone());
    }
}

/// The answer to one request the server sent.
///
/// Everything a common server asks for is answered with the least it will accept:
/// progress and registration are acknowledged with `null`, a configuration query is
/// answered with the workspace's own `settings` object (or one `null` per item when
/// it declared none, so the server's defaults then apply), and an edit application is
/// refused, because a language server never rewrites files this node owns.
fn answer(
    method: &str,
    params: &Value,
    root_uri: &str,
    folder: &str,
    settings: Option<&Value>,
) -> Value {
    match method {
        "workspace/configuration" => {
            let items = params
                .get("items")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            match settings {
                // One declaration configures every section the server asks about:
                // the file names a server, not the server's internal section tree.
                Some(settings) => Value::Array(vec![settings.clone(); items]),
                None => Value::Array(vec![Value::Null; items]),
            }
        }
        "workspace/workspaceFolders" => json!([{ "uri": root_uri, "name": folder }]),
        "workspace/applyEdit" => json!({ "applied": false }),
        _ => Value::Null,
    }
}

/// What this client tells a server it can do.
///
/// `versionSupport` is the load-bearing entry: it is what makes a server put the
/// document version into `publishDiagnostics`, and a diagnosis is only attached to
/// a version because of it. Full synchronisation is declared as the static
/// behaviour this session performs.
fn capabilities() -> lsp::ClientCapabilities {
    lsp::ClientCapabilities {
        general: Some(lsp::GeneralClientCapabilities {
            position_encodings: Some(vec![lsp::PositionEncodingKind::UTF16]),
            ..Default::default()
        }),
        workspace: Some(lsp::WorkspaceClientCapabilities {
            workspace_folders: Some(true),
            ..Default::default()
        }),
        window: Some(lsp::WindowClientCapabilities {
            work_done_progress: Some(true),
            ..Default::default()
        }),
        text_document: Some(lsp::TextDocumentClientCapabilities {
            synchronization: Some(lsp::TextDocumentSyncClientCapabilities {
                dynamic_registration: Some(false),
                did_save: Some(true),
                will_save: Some(false),
                ..Default::default()
            }),
            // Formatting is requested per mutation, never registered dynamically;
            // saying so is what makes a server include it in its capabilities.
            formatting: Some(lsp::DocumentFormattingClientCapabilities {
                dynamic_registration: Some(false),
            }),
            publish_diagnostics: Some(lsp::PublishDiagnosticsClientCapabilities {
                related_information: Some(true),
                tag_support: Some(lsp::TagSupport {
                    value_set: vec![
                        lsp::DiagnosticTag::UNNECESSARY,
                        lsp::DiagnosticTag::DEPRECATED,
                    ],
                }),
                version_support: Some(true),
                code_description_support: Some(true),
                data_support: Some(true),
            }),
            ..Default::default()
        }),
        ..Default::default()
    }
}

/// Whether a server's answer advertised a document formatter.
///
/// `documentFormattingProvider` is either a boolean or an options object; either is
/// a yes. Anything else — including a server that never answered a handshake — is a
/// no, and the caller moves on to the next entry rather than asking.
fn supports_formatting(capabilities: &Value) -> bool {
    matches!(
        capabilities.get("documentFormattingProvider"),
        Some(Value::Bool(true)) | Some(Value::Object(_))
    )
}

/// The `lsp_exited` notice payload: why this server no longer answers.
fn exited(reason: &'static str) -> serde_json::Map<String, Value> {
    serde_json::Map::from_iter([("reason".to_string(), Value::String(reason.to_string()))])
}

/// `lsp_unavailable` for a server that is gone.
pub(crate) fn unavailable(server: &str, reason: &str) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::LspUnavailable,
        format!("language server {server} is not available"),
    )
    .with_data(json!({ "reason": reason, "server": server }))
}

/// `timeout` for a formatter that did not answer inside the budget it was given.
///
/// The write itself already landed, so this error travels in the result's `format`
/// field, never as the call's failure.
pub(crate) fn format_timeout(server: &str, timeout: Duration) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::Timeout,
        format!(
            "language server {server} did not answer textDocument/formatting within {} ms",
            timeout.as_millis()
        ),
    )
    .with_data(json!({
        "reason": super::format::REASON_LSP_FORMAT_FAILED,
        "server": server,
        "timeout_ms": timeout.as_millis() as u64,
    }))
}

/// `upstream_error` for a formatter that answered with an error object.
pub(crate) fn format_error(server: &str, error: &ResponseError) -> ProtocolError {
    let mut failed = ProtocolError::new(
        ErrorCode::UpstreamError,
        format!(
            "language server {server} could not format this document: {}",
            error.message
        ),
    );
    let data = json!({
        "reason": super::format::REASON_LSP_FORMAT_FAILED,
        "server": server,
        "code": error.code,
    });
    failed.data = Some(data);
    failed
}

/// `timeout` for a navigation a server did not answer in its budget.
fn navigation_timeout(server: &str, navigation: Navigation, timeout: Duration) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::Timeout,
        format!(
            "language server {server} did not answer {} within {} ms",
            navigation.method(),
            timeout.as_millis()
        ),
    )
    .with_data(json!({
        "reason": REASON_LSP_NAVIGATION_TIMEOUT,
        "server": server,
        "method": navigation.method(),
        "timeout_ms": timeout.as_millis() as u64,
    }))
}

/// `upstream_error` for a navigation a server answered with an error object.
fn navigation_error(server: &str, navigation: Navigation, error: &ResponseError) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::UpstreamError,
        format!(
            "language server {server} refused {}: {}",
            navigation.method(),
            error.message
        ),
    )
    .with_data(json!({
        "reason": REASON_LSP_NAVIGATION_FAILED,
        "server": server,
        "method": navigation.method(),
        "code": error.code,
    }))
}

/// `lsp_unavailable` for a server that was never handed this document.
fn not_tracking(server: &str, uri: &str) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::LspUnavailable,
        format!("language server {server} does not hold this document"),
    )
    .with_data(json!({
        "reason": REASON_LSP_NOT_TRACKING,
        "server": server,
        "uri": uri,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::time::Instant;

    use crate::workspace::Environment;
    use crate::workspace::lsp::docs::Wait;
    use crate::workspace::lsp::test_server::{Hands, Peer};

    const URI: &str = "file:///work/proj/src/main.rs";
    const DISPLAY: &str = "/work/proj/src/main.rs";

    fn config() -> LspServer {
        LspServer {
            name: "rust-analyzer".to_string(),
            command: None,
            args: Vec::new(),
            file_types: vec![".rs".to_string()],
            language_id: None,
            root_markers: Vec::new(),
            init_options: None,
            settings: None,
        }
    }

    fn attach(root: &Path, hands: Hands) -> (Arc<Docs>, Arc<Server>) {
        let docs = Arc::new(Docs::new());
        let server = Server::attach(
            "rust-analyzer",
            root,
            &config(),
            Arc::clone(&docs),
            hands.reader,
            hands.writer,
            crate::notices::NoticeContext::detached("proj", "rust-analyzer"),
        )
        .expect("attach");
        (docs, server)
    }

    #[cfg(unix)]
    #[test]
    fn a_polite_shutdown_lets_the_child_read_exit_before_it_is_reaped() {
        let root = crate::test_support::temp_dir("lsp-graceful-exit");
        let script = root.join("helper.sh");
        let log = root.join("events");
        std::fs::write(
            &script,
            r#"#!/bin/sh
log=$1
cr=$(printf '\r')
send() {
    body=$1
    printf 'Content-Length: %s\r\n\r\n%s' "${#body}" "$body"
}
while IFS= read -r line; do
    line=${line%"$cr"}
    case $line in
        Content-Length:*) length=${line#Content-Length: } ;;
    esac
    if [ -n "$line" ]; then
        continue
    fi
    body=$(dd bs=1 count="$length" 2>/dev/null)
    id=$(printf '%s' "$body" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
    case $body in
        *'"method":"initialize"'*)
            printf 'initialize\n' >> "$log"
            send "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"capabilities\":{}}}"
            ;;
        *'"method":"initialized"'*)
            printf 'initialized\n' >> "$log"
            ;;
        *'"method":"shutdown"'*)
            printf 'shutdown\n' >> "$log"
            send "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":null}"
            # Make an immediate post-exit kill deterministic: the notification
            # remains unread until after this delay.
            sleep 0.1
            ;;
        *'"method":"exit"'*)
            printf 'exit\n' >> "$log"
            exit 0
            ;;
    esac
done
"#,
        )
        .expect("write helper");
        std::fs::write(&log, "").expect("create event log");
        let mut config = config();
        config.command = Some("/bin/sh".to_string());
        config.args = vec![
            script.to_string_lossy().into_owned(),
            log.to_string_lossy().into_owned(),
        ];
        let docs = Arc::new(Docs::new());
        let server = Server::spawn(
            "rust-analyzer",
            &root,
            &config,
            docs,
            &Environment::skipped(),
            crate::notices::NoticeContext::detached("proj", "rust-analyzer"),
        )
        .expect("spawn helper");
        let initialized = (0..200).any(|_| {
            if std::fs::read_to_string(&log)
                .expect("read event log")
                .lines()
                .any(|event| event == "initialized")
            {
                true
            } else {
                std::thread::sleep(Duration::from_millis(10));
                false
            }
        });
        assert!(initialized, "the real helper completed its handshake");

        server.shutdown();

        let events = std::fs::read_to_string(&log).expect("read final event log");
        assert_eq!(
            events.lines().collect::<Vec<_>>(),
            ["initialize", "initialized", "shutdown", "exit"],
            "exit must be consumed before the child is killed and reaped"
        );
    }

    #[tokio::test]
    async fn a_server_request_is_answered_so_the_session_never_stalls() {
        let root = crate::test_support::temp_dir("lsp-request-answer");
        let (hands, peer) = Peer::pair();
        let (docs, server) = attach(&root, hands);
        let driven = std::thread::spawn(move || {
            let mut peer = peer;
            peer.expect_initialize();
            peer.expect("initialized");
            // The document queued while the handshake was running comes first: it
            // was in the gate before any of these questions.
            let open = peer.expect("textDocument/didOpen");
            assert_eq!(open["params"]["textDocument"]["uri"], URI);
            assert_eq!(open["params"]["textDocument"]["version"], 1);
            assert_eq!(open["params"]["textDocument"]["languageId"], "rust");
            assert_eq!(open["params"]["textDocument"]["text"], "fn main() {}\n");
            peer.expect("textDocument/didSave");

            // Every one of these is answered: a request the client ignored would
            // stall the session behind it.
            peer.ask(
                1,
                "client/registerCapability",
                json!({ "registrations": [] }),
            );
            peer.ask(2, "window/workDoneProgress/create", json!({ "token": "x" }));
            peer.ask(3, "workspace/configuration", json!({ "items": [{}, {}] }));
            peer.ask(4, "workspace/applyEdit", json!({ "edit": {} }));
            assert_eq!(peer.expect_response(&json!(1))["result"], Value::Null);
            assert_eq!(peer.expect_response(&json!(2))["result"], Value::Null);
            assert_eq!(
                peer.expect_response(&json!(3))["result"],
                json!([null, null])
            );
            assert_eq!(
                peer.expect_response(&json!(4))["result"],
                json!({ "applied": false })
            );
            peer.publish(URI, Some(1), json!([]));
            peer
        });

        let version = docs.begin(URI, DISPLAY);
        assert!(server.enqueue(
            URI.to_string(),
            "fn main() {}\n".to_string(),
            version,
            "rust".to_string()
        ));
        let Wait::Pending { receiver, .. } = docs.wait(URI, "rust-analyzer", version) else {
            panic!("nothing was published yet");
        };
        let diagnostics = receiver.await.expect("waiter").expect("published");
        assert!(diagnostics.is_empty());
        drop(driven.join().expect("peer"));
        server.shutdown();
        assert!(!server.is_alive());
    }

    #[tokio::test]
    async fn a_publish_for_a_document_this_node_never_opened_is_ignored() {
        let root = crate::test_support::temp_dir("lsp-unknown-publish");
        let (hands, peer) = Peer::pair();
        let (docs, server) = attach(&root, hands);
        let driven = std::thread::spawn(move || {
            let mut peer = peer;
            peer.expect_initialize();
            peer.expect("initialized");
            peer.expect("textDocument/didOpen");
            peer.expect("textDocument/didSave");
            peer.publish(
                "file:///work/proj/src/other.rs",
                Some(7),
                json!([{ "message": "x" }]),
            );
            peer.publish(URI, None, json!([]));
            peer
        });

        let version = docs.begin(URI, DISPLAY);
        assert!(server.enqueue(
            URI.to_string(),
            "fn main() {}\n".to_string(),
            version,
            "rust".to_string()
        ));
        let Wait::Pending { receiver, .. } = docs.wait(URI, "rust-analyzer", version) else {
            panic!("nothing was published yet");
        };
        // A versionless publish settles as the newest queued version once the
        // server goes quiet.
        assert!(
            receiver
                .await
                .expect("waiter")
                .expect("published")
                .is_empty()
        );
        assert!(matches!(
            docs.wait("file:///work/proj/src/other.rs", "rust-analyzer", 1),
            Wait::Unknown
        ));
        drop(driven.join().expect("peer"));
        server.shutdown();
    }

    /// A document version above `i32::MAX` reaches [`Docs`] as exactly the number the
    /// server named.
    ///
    /// The publish payload is decoded here, not by `lsp-types`, whose own
    /// `PublishDiagnosticsParams` types `version` as `Option<i32>`. A version that
    /// were decoded through that — or refused, or truncated to a signed number —
    /// would arrive as "no version", be held as a guess and then settle against the
    /// version that is current, *answering* the waiter below instead of superseding
    /// it. The superseding number in the error is the proof: it is the server's u64.
    #[tokio::test]
    async fn a_publish_version_above_i32_max_reaches_the_documents_as_the_same_u64() {
        // `i32::MAX + 1`: the first version that cannot be a `i32`, and one whose
        // bit pattern would read back as a negative number if it were narrowed.
        const ABOVE: u64 = 2_147_483_648;

        let root = crate::test_support::temp_dir("lsp-u64-version");
        let (hands, peer) = Peer::pair();
        let (docs, server) = attach(&root, hands);
        // The publish must arrive while the waiter below exists: a versioned publish
        // that finds nobody is filed and answers no one.
        let (release, go) = std::sync::mpsc::channel::<()>();
        let driven = std::thread::spawn(move || {
            let mut peer = peer;
            peer.expect_initialize();
            peer.expect("initialized");
            peer.expect("textDocument/didOpen");
            peer.expect("textDocument/didSave");
            go.recv().expect("the test releases the publish");
            peer.publish(URI, Some(ABOVE), json!([{ "message": "boom" }]));
            peer
        });

        let version = docs.begin(URI, DISPLAY);
        assert_eq!(version, 1);
        assert!(server.enqueue(
            URI.to_string(),
            "fn main() {}\n".to_string(),
            version,
            "rust".to_string()
        ));
        let Wait::Pending { receiver, .. } = docs.wait(URI, "rust-analyzer", version) else {
            panic!("nothing was published yet");
        };
        release.send(()).expect("the peer is still reading");

        let error = receiver.await.expect("waiter").expect_err("superseded");
        assert_eq!(error.code, ErrorCode::Gone);
        let data = error.data.expect("data");
        assert_eq!(
            data["reason"],
            crate::workspace::lsp::REASON_STALE_LSP_VERSION
        );
        assert_eq!(data["version"], version, "the waiter asked for version 1");
        assert_eq!(
            data["current"], ABOVE,
            "the exact u64 the server named is what reached the documents"
        );
        // Filed under that number, not a narrowed one: this node never queued it, so
        // it cannot be waited for.
        assert!(matches!(
            docs.wait(URI, "rust-analyzer", ABOVE),
            Wait::Unknown
        ));

        drop(driven.join().expect("peer"));
        server.shutdown();
    }

    #[tokio::test]
    async fn a_stream_that_ends_answers_waiters_and_marks_the_server_dead() {
        let root = crate::test_support::temp_dir("lsp-stream-end");
        let (hands, peer) = Peer::pair();
        let (docs, server) = attach(&root, hands);
        let version = docs.begin(URI, DISPLAY);
        assert!(server.enqueue(
            URI.to_string(),
            "fn main() {}\n".to_string(),
            version,
            "rust".to_string()
        ));
        let Wait::Pending { receiver, .. } = docs.wait(URI, "rust-analyzer", version) else {
            panic!("nothing was published yet");
        };
        // The server dies before it ever answers the handshake.
        drop(peer);
        // A peer that closed its stream will never answer, so the session must end
        // at once instead of sitting out the rest of the handshake timeout.
        let started = Instant::now();
        let error = tokio::time::timeout(Duration::from_secs(2), receiver)
            .await
            .expect("a closed peer must not wait out the handshake")
            .expect("waiter")
            .expect_err("no server");
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(error.code, ErrorCode::LspUnavailable);
        assert_eq!(error.data.expect("data")["reason"], REASON_LSP_EXITED);

        let ended = Instant::now();
        while server.is_alive() {
            assert!(
                ended.elapsed() < Duration::from_secs(5),
                "the session ends with its stream"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        server.shutdown();
    }

    /// A handshake the server never answers must not hold up the close or the
    /// reload that asked this session to stop.
    #[tokio::test]
    async fn a_stop_during_the_handshake_ends_the_session_without_waiting_for_it() {
        let root = crate::test_support::temp_dir("lsp-handshake-stop");
        let (hands, mut peer) = Peer::pair();
        let (docs, server) = attach(&root, hands);
        // The peer accepts the request and never answers it.
        peer.expect("initialize");
        let version = docs.begin(URI, DISPLAY);
        assert!(server.enqueue(
            URI.to_string(),
            "fn main() {}\n".to_string(),
            version,
            "rust".to_string()
        ));
        let Wait::Pending { receiver, .. } = docs.wait(URI, "rust-analyzer", version) else {
            panic!("nothing was published yet");
        };

        let started = Instant::now();
        server.shutdown();
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "a stop must not sit out the handshake of a server that never answered"
        );
        assert!(!server.is_alive());
        // The waiter of a stopped server is answered, never left hanging.
        let error = receiver.await.expect("waiter").expect_err("no server");
        assert_eq!(error.code, ErrorCode::LspUnavailable);
    }

    /// The same for a handle that is dropped: a close that lost its server must not
    /// block for the rest of the handshake timeout.
    #[tokio::test]
    async fn a_dropped_handle_ends_a_handshaking_session_without_waiting_for_it() {
        let root = crate::test_support::temp_dir("lsp-handshake-drop");
        let (hands, mut peer) = Peer::pair();
        let (docs, server) = attach(&root, hands);
        peer.expect("initialize");
        let version = docs.begin(URI, DISPLAY);
        assert!(server.enqueue(
            URI.to_string(),
            "fn main() {}\n".to_string(),
            version,
            "rust".to_string()
        ));
        let Wait::Pending { receiver, .. } = docs.wait(URI, "rust-analyzer", version) else {
            panic!("nothing was published yet");
        };

        let started = Instant::now();
        drop(server);
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "a dropped handle must not sit out the handshake it started"
        );
        let error = receiver.await.expect("waiter").expect_err("no server");
        assert_eq!(error.code, ErrorCode::LspUnavailable);
        assert_eq!(error.data.expect("data")["reason"], REASON_LSP_EXITED);
        drop(peer);
    }

    /// A declared body this node will not buffer is refused before it is allocated:
    /// the peer sends the header block and never the body, and the session still
    /// ends without waiting for it.
    #[tokio::test]
    async fn an_oversized_content_length_ends_the_session_before_the_body() {
        let root = crate::test_support::temp_dir("lsp-oversized");
        let (hands, mut peer) = Peer::pair();
        let (_docs, server) = attach(&root, hands);
        peer.expect("initialize");
        peer.write_raw(b"Content-Length: 33554433\r\n\r\n");

        let started = Instant::now();
        while server.is_alive() {
            assert!(
                started.elapsed() < Duration::from_secs(5),
                "the guard refuses the frame instead of buffering its body"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        server.shutdown();
    }

    /// One workspace declaration reaches the server on every channel it may use.
    #[tokio::test]
    async fn settings_and_initialization_options_reach_the_server_that_asked() {
        let root = crate::test_support::temp_dir("lsp-settings");
        let (hands, mut peer) = Peer::pair();
        let docs = Arc::new(Docs::new());
        let settings = json!({ "format": { "enable": true }, "lint": { "quiet": false } });
        let init_options = json!({ "preferences": { "quotePreference": "single" } });
        let config = LspServer {
            init_options: Some(init_options.clone()),
            settings: Some(settings.clone()),
            ..config()
        };
        let server = Server::attach(
            "rust-analyzer",
            &root,
            &config,
            Arc::clone(&docs),
            hands.reader,
            hands.writer,
            crate::notices::NoticeContext::detached("proj", "rust-analyzer"),
        )
        .expect("attach");

        let version = docs.begin(URI, DISPLAY);
        assert!(server.enqueue(
            URI.to_string(),
            "fn main() {}\n".to_string(),
            version,
            "rust".to_string()
        ));

        let request = peer.expect("initialize");
        assert_eq!(
            request["params"]["initializationOptions"], init_options,
            "the declared initializationOptions are the handshake's own"
        );
        let id = request["id"].clone();
        let capabilities = json!({ "documentFormattingProvider": true });
        peer.send(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "capabilities": capabilities },
        }));
        peer.expect("initialized");
        assert_eq!(
            peer.expect("workspace/didChangeConfiguration")["params"]["settings"],
            settings,
            "a server that waits to be pushed receives the same object"
        );
        peer.expect("textDocument/didOpen");
        peer.expect("textDocument/didSave");

        // A server that pulls per section is answered from the same declaration.
        peer.ask(
            7,
            "workspace/configuration",
            json!({ "items": [{ "section": "format" }, { "section": "lint" }] }),
        );
        let answer = peer.expect_response(&json!(7));
        assert_eq!(answer["result"], json!([settings, settings]));

        // `format` is answered only by a server that advertised the capability, so
        // this one qualifies and the request carries no version: LSP formatting
        // always addresses the open document.
        let edits = json!([{
            "range": { "start": { "line": 0, "character": 0 },
                       "end": { "line": 0, "character": 0 } },
            "newText": "x"
        }]);
        let format_thread = std::thread::spawn({
            let uri = URI.to_string();
            let options = json!({ "tabSize": 2, "insertSpaces": true });
            let server = Arc::clone(&server);
            move || {
                server
                    .format(uri, options, Duration::from_secs(5))
                    .map(|answer| match answer {
                        FormatAnswer::Edits(value) => value,
                        FormatAnswer::Unsupported => panic!("the server advertised formatting"),
                    })
            }
        });
        let request = peer.expect("textDocument/formatting");
        assert_eq!(request["params"]["textDocument"]["uri"], json!(URI));
        let id = request["id"].clone();
        peer.send(json!({ "jsonrpc": "2.0", "id": id, "result": edits }));
        assert_eq!(
            format_thread.join().expect("format thread").expect("edits"),
            edits
        );

        drop(peer);
        drop(server);
    }

    /// A formatter that never answers must cost its session, and only its session.
    ///
    /// The main loop holds every request it sent until the response arrives, so an
    /// abandoned request is only released when the loop itself is. The timeout ends
    /// the session it timed out on — the child with it — instead of leaving the
    /// request behind in a session that keeps serving; the next call starts a fresh
    /// server. The caller still sees the same `timeout`, never a failed write.
    #[tokio::test]
    async fn a_formatting_timeout_ends_the_session_that_holds_the_request() {
        let root = crate::test_support::temp_dir("lsp-format-timeout");
        let (hands, mut peer) = Peer::pair();
        let (docs, server) = attach(&root, hands);
        let version = docs.begin(URI, DISPLAY);
        assert!(server.enqueue(
            URI.to_string(),
            "fn main() {}\n".to_string(),
            version,
            "rust".to_string()
        ));
        // The handshake completes first: a server that may not be asked yet is a
        // different timeout, with nothing sent.
        peer.expect_initialize_with(json!({ "documentFormattingProvider": true }));
        peer.expect("initialized");
        peer.expect("textDocument/didOpen");
        peer.expect("textDocument/didSave");

        // Short enough to keep the test quick, long enough that the request reaches
        // the wire before the budget it is given runs out.
        let timed = Duration::from_secs(1);
        let formatting = std::thread::spawn({
            let server = Arc::clone(&server);
            move || server.format(URI.to_string(), json!({}), timed)
        });
        // The request reaches the wire; the peer takes it and never answers.
        peer.expect("textDocument/formatting");
        let error = formatting
            .join()
            .expect("format thread")
            .err()
            .expect("the formatter never answered");
        assert_eq!(error.code, ErrorCode::Timeout);
        assert_eq!(
            error.reason(),
            Some(crate::workspace::lsp::format::REASON_LSP_FORMAT_FAILED)
        );

        // Session termination is the observable that matters: once the loop is gone,
        // so is the outgoing map that would otherwise hold this request for the whole
        // life of the session.
        assert!(
            server.ended(Instant::now() + Duration::from_secs(5)),
            "a timed-out formatting request must end its session"
        );
        assert!(!server.is_alive());
        server.join();
    }
}
