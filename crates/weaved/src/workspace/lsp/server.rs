//! One language-server process: the actor that owns its stdin, the documents it
//! has been told about, and the answers it publishes.
//!
//! A workspace has one of these per configured server that may run, created the first
//! time something needs it and shared by every agent that writes there afterwards. The
//! shape is a single actor thread per server, so each server's wire has exactly one
//! writer and exactly one reader:
//!
//! * **Ordered enqueue.** Writers hand `Sync` events to one channel while they hold
//!   the filesystem mutation slot, so the order of events is the order their bytes
//!   landed in. The actor never reorders them, and every server of one workspace is
//!   handed the same document version.
//! * **Non-blocking for writers.** Queueing is a `send`: a write neither waits for
//!   the server to initialise nor for a diagnosis. Only an explicit
//!   `lsp.diagnostics` waits, and it waits on a version, never on a clock.
//! * **Answers, always.** A server that asks the client something — registration,
//!   progress, workspace configuration — gets an answer immediately. A session that
//!   ignored one would stall behind its own request and never publish again.
//! * **One end of life.** A crash, a close and a dropped weaved all take the same
//!   path: the process group is killed, the child reaped, both threads joined, and
//!   every waiter of *this* server answered `lsp_unavailable` instead of hanging;
//!   another server's waiters are untouched.

use std::collections::{HashSet, VecDeque};
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use super::config::LspServer;
use super::docs::Docs;
use super::{REASON_LSP_EXITED, rpc};
use serde_json::{Value, json};
use sigil_protocol::{ErrorCode, ProtocolError};

/// How long a server may take to answer `initialize` before it is given up on.
const INIT_TIMEOUT: Duration = Duration::from_secs(15);

/// How long a server may take to answer `shutdown` before it is killed.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

/// One queued or observed event, in the order the channel received it.
enum Event {
    /// A document version that is already on disk and must be queued.
    Sync {
        uri: String,
        text: String,
        version: u64,
        /// Language id this document is opened with; the id follows the file, so it
        /// travels with the document rather than with the server.
        language_id: String,
    },
    /// Ask the server to format one open document, and answer with its edits.
    Format {
        uri: String,
        options: Value,
        /// Budget for the round trip, measured from the moment the actor reads it.
        timeout: Duration,
        reply: Sender<Result<FormatAnswer, ProtocolError>>,
    },
    /// Stop the process, politely if it is still answering.
    Shutdown,
    /// Stop now: a dropped handle whose process is already being killed.
    Abort,
    /// One decoded message from the server.
    Message(Value),
    /// The server's stdout ended or could not be read.
    Closed,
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
    /// The actor's inbox: one ordered channel, so the order events are sent in is
    /// the order the server sees them. [`Event::Abort`] is how a dropped handle ends
    /// the thread.
    tasks: Sender<Event>,
    /// The child, when this server is a real process rather than a test peer.
    process: Option<Arc<super::process::Process>>,
    docs: Arc<Docs>,
    /// Shared with the actor, which clears it when the session ends.
    alive: Arc<AtomicBool>,
    thread: Mutex<Option<JoinHandle<()>>>,
    /// Set when the actor has ended, so a stop can bound its wait instead of
    /// blocking on a server that never answers.
    finished: Mutex<Receiver<()>>,
}

impl Server {
    /// Start the configured program for one workspace.
    pub fn spawn(
        name: &str,
        root: &Path,
        config: &LspServer,
        docs: Arc<Docs>,
    ) -> io::Result<Arc<Self>> {
        let (process, stdin, stdout) = super::process::start(config.program(), &config.args, root)?;
        let process = Arc::new(process);
        Self::build(
            name,
            root,
            config,
            docs,
            Some(Arc::clone(&process)),
            stdin,
            stdout,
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
        reader: Box<dyn io::Read + Send>,
        writer: Box<dyn io::Write + Send>,
    ) -> io::Result<Arc<Self>> {
        Self::build(name, root, config, docs, None, writer, reader)
    }

    fn build(
        name: &str,
        root: &Path,
        config: &LspServer,
        docs: Arc<Docs>,
        process: Option<Arc<super::process::Process>>,
        writer: Box<dyn io::Write + Send>,
        reader: Box<dyn io::Read + Send>,
    ) -> io::Result<Arc<Self>> {
        let (tasks, inbox) = mpsc::channel();
        let (finished, ended) = mpsc::channel();
        let alive = Arc::new(AtomicBool::new(true));
        let reading = tasks.clone();
        thread::Builder::new()
            .name(format!("lsp-{name}-read"))
            .spawn(move || read_loop(reader, reading))?;
        let session = Session::new(
            name,
            root,
            config,
            docs.clone(),
            inbox,
            writer,
            Arc::clone(&alive),
            process.clone(),
        );
        let thread = thread::Builder::new()
            .name(format!("lsp-{name}"))
            .spawn(move || {
                drive(session);
                let _ = finished.send(());
            })?;
        Ok(Arc::new(Self {
            name: name.to_string(),
            tasks,
            process,
            docs,
            alive,
            thread: Mutex::new(Some(thread)),
            finished: Mutex::new(ended),
        }))
    }

    /// Whether the actor thread is still driving the process.
    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    /// Queue one document version. `false` means nothing was queued, so no
    /// receipt may be reported for it.
    pub fn enqueue(&self, uri: String, text: String, version: u64, language_id: String) -> bool {
        self.tasks
            .send(Event::Sync {
                uri,
                text,
                version,
                language_id,
            })
            .is_ok()
    }

    /// Ask this server to format one document it already holds.
    ///
    /// The caller holds the mutation slot and has just queued the exact version it
    /// wants formatted, so the actor is asked directly rather than through a second
    /// queue. `timeout` bounds the round trip: a formatter that does not answer is
    /// this call's `timeout`, never an open wait. `Ok(FormatAnswer::Unsupported)`
    /// means the server never claimed it could format and nothing was sent.
    pub fn format(
        &self,
        uri: String,
        options: Value,
        timeout: Duration,
    ) -> Result<FormatAnswer, ProtocolError> {
        let (reply, answer) = mpsc::channel();
        if self
            .tasks
            .send(Event::Format {
                uri,
                options,
                timeout,
                reply,
            })
            .is_err()
        {
            return Err(unavailable(&self.name, REASON_LSP_EXITED));
        }
        // The actor answers within `timeout` on every path, so the extra second only
        // covers handing the answer back.
        match answer.recv_timeout(timeout + Duration::from_secs(1)) {
            Ok(outcome) => outcome,
            Err(_) => Err(format_timeout(&self.name, timeout)),
        }
    }

    /// Answer every waiter and stop the process, then wait for the threads.
    ///
    /// The actor sends `shutdown`, then `exit`, then kills whatever is left, so a
    /// server that honours the protocol ends cleanly and one that does not still
    /// ends. Waiting here bounds a reload or a close to about [`SHUTDOWN_TIMEOUT`].
    pub fn shutdown(&self) {
        let _ = self.tasks.send(Event::Shutdown);
        // A server that is still starting never sees the request; killing it is
        // what releases the actor, so the wait here is bounded rather than open.
        let ended = self
            .finished
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .recv_timeout(SHUTDOWN_TIMEOUT);
        if ended.is_err()
            && let Some(process) = &self.process
        {
            process.kill();
        }
        self.join();
        if let Some(process) = &self.process {
            process.kill();
            process.reap();
        }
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
        // Kill first: an actor blocked writing into a pipe that nobody reads is
        // released by the peer's death, not by the closed channel.
        if let Some(process) = &self.process {
            process.kill();
        }
        let _ = self.tasks.send(Event::Abort);
        self.join();
        if let Some(process) = &self.process {
            process.reap();
        }
        // Anything still waiting on this server will never be published for.
        self.docs
            .fail_server(&self.name, &unavailable(&self.name, REASON_LSP_EXITED));
    }
}

/// Read framed messages until the stream ends or the actor is gone.
fn read_loop(mut reader: Box<dyn io::Read + Send>, tasks: Sender<Event>) {
    let mut reader = io::BufReader::new(&mut reader);
    loop {
        match rpc::read_message(&mut reader) {
            Ok(Some(message)) => {
                if tasks.send(Event::Message(message)).is_err() {
                    return;
                }
            }
            // A truncated message and a clean end both mean this server can no
            // longer be spoken to.
            Ok(None) | Err(_) => {
                let _ = tasks.send(Event::Closed);
                return;
            }
        }
    }
}

/// Run the session to its end, whatever that end is.
fn drive(mut session: Session) {
    if session.initialize() {
        loop {
            let event = match session.backlog.pop_front() {
                Some(event) => event,
                None => match session.inbox.recv() {
                    Ok(event) => event,
                    Err(_) => break,
                },
            };
            match event {
                Event::Message(message) => {
                    if session.note(message).is_err() {
                        break;
                    }
                }
                Event::Sync {
                    uri,
                    text,
                    version,
                    language_id,
                } => {
                    if session
                        .synchronize(&uri, &text, version, &language_id)
                        .is_err()
                    {
                        break;
                    }
                }
                // The reply channel is answered on every path, including a session
                // that ends while the request is in flight: a dropped sender is the
                // caller's `unavailable`, never an open wait.
                Event::Format {
                    uri,
                    options,
                    timeout,
                    reply,
                } => {
                    let outcome = session.format(&uri, &options, timeout);
                    let _ = reply.send(outcome);
                }
                Event::Shutdown => {
                    let _ = session.stop_politely();
                    break;
                }
                Event::Abort | Event::Closed => break,
            }
        }
    }
    session.finish();
}

/// One server's conversation: the wire on one side, [`Docs`] on the other.
struct Session {
    name: String,
    root_uri: String,
    folder: String,
    writer: Box<dyn io::Write + Send>,
    inbox: Receiver<Event>,
    /// Events that arrived while the handshake owned the loop.
    backlog: VecDeque<Event>,
    docs: Arc<Docs>,
    next_id: u64,
    opened: HashSet<String>,
    alive: Arc<AtomicBool>,
    process: Option<Arc<super::process::Process>>,
    /// `initializationOptions` from the workspace, or `null` when it wrote none.
    init_options: Value,
    /// Settings pushed after the handshake and served as `workspace/configuration`.
    settings: Option<Value>,
    /// The `capabilities` object the server answered `initialize` with.
    capabilities: Value,
}

impl Session {
    #[allow(clippy::too_many_arguments)]
    fn new(
        name: &str,
        root: &Path,
        config: &LspServer,
        docs: Arc<Docs>,
        inbox: Receiver<Event>,
        writer: Box<dyn io::Write + Send>,
        alive: Arc<AtomicBool>,
        process: Option<Arc<super::process::Process>>,
    ) -> Self {
        let root_uri = super::file_uri(root).unwrap_or_else(|_| String::new());
        let folder = root
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| config.name.clone());
        Self {
            name: name.to_string(),
            root_uri,
            folder,
            writer,
            inbox,
            backlog: VecDeque::new(),
            docs,
            next_id: 0,
            opened: HashSet::new(),
            alive,
            process,
            init_options: config.init_options.clone().unwrap_or(Value::Null),
            settings: config.settings.clone(),
            capabilities: Value::Null,
        }
    }

    fn id(&mut self) -> u64 {
        self.next_id += 1;
        self.next_id
    }

    fn send(&mut self, message: Value) -> io::Result<()> {
        rpc::write_message(&mut self.writer, &message)
    }

    /// The handshake. `true` means the session may serve requests.
    ///
    /// Only document syncs may wait behind an unanswered handshake: a `didOpen`
    /// before `initialized` is not something a server has to accept, so those are
    /// queued for after it. Everything that ends a session ends it here too — a peer
    /// that closed its stream will never answer, and a close or a reload told this
    /// actor to stop — because sitting out the rest of [`INIT_TIMEOUT`] would hold a
    /// workspace close, a reload or a reconnect for a server that never started.
    fn initialize(&mut self) -> bool {
        let id = self.id();
        let params = json!({
            "processId": null,
            "clientInfo": { "name": "weaved", "version": env!("CARGO_PKG_VERSION") },
            "rootUri": self.root_uri,
            "workspaceFolders": [{ "uri": self.root_uri, "name": self.folder }],
            "capabilities": capabilities(),
            "initializationOptions": self.init_options,
        });
        if self.send(rpc::request(id, "initialize", params)).is_err() {
            return false;
        }
        let deadline = Instant::now() + INIT_TIMEOUT;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return false;
            }
            match self.inbox.recv_timeout(left) {
                Ok(Event::Message(message)) => {
                    if rpc::answers(&message, id) {
                        if message.get("error").is_some() {
                            return false;
                        }
                        // What this server says it can do decides whether a
                        // format-on-write has a formatter at all.
                        self.capabilities = message
                            .get("result")
                            .and_then(|result| result.get("capabilities"))
                            .cloned()
                            .unwrap_or(Value::Null);
                        break;
                    }
                    if self.note(message).is_err() {
                        return false;
                    }
                }
                // Documents and formatting requests queued while the server was
                // starting wait their turn: a `didOpen` before `initialized` is not
                // something a server has to accept.
                Ok(event @ (Event::Sync { .. } | Event::Format { .. })) => {
                    self.backlog.push_back(event)
                }
                // A peer that stopped producing messages, and a caller that asked
                // this session to stop, both mean no handshake answer is coming.
                Ok(Event::Closed | Event::Shutdown | Event::Abort) => return false,
                // The channel is empty for longer than the handshake may take, or
                // nobody can send into it any more.
                Err(_) => return false,
            }
        }
        if self
            .send(rpc::notification("initialized", json!({})))
            .is_err()
        {
            return false;
        }
        // The workspace's declaration reaches a server that pulls configuration and
        // one that waits to be pushed through the same object.
        match &self.settings {
            Some(settings) => self
                .send(rpc::notification(
                    "workspace/didChangeConfiguration",
                    json!({ "settings": settings }),
                ))
                .is_ok(),
            None => true,
        }
    }

    /// Whether this server advertised a document formatter.
    ///
    /// `documentFormattingProvider` is either a boolean or an options object; either
    /// is a yes. Anything else — including a server that never answered a handshake —
    /// is a no, and the caller moves on to the next entry rather than asking.
    fn supports_formatting(&self) -> bool {
        matches!(
            self.capabilities.get("documentFormattingProvider"),
            Some(Value::Bool(true)) | Some(Value::Object(_))
        )
    }

    /// Ask this server to format one document it has been given.
    ///
    /// The document must already be open: the caller queued the version it wants
    /// formatted before it asked, so the server is looking at exactly those bytes.
    /// Publishes and server-initiated requests that arrive during the wait are handled
    /// as usual — a session that ignored them would stall behind its own question.
    fn format(
        &mut self,
        uri: &str,
        options: &Value,
        timeout: Duration,
    ) -> Result<FormatAnswer, ProtocolError> {
        if !self.supports_formatting() {
            return Ok(FormatAnswer::Unsupported);
        }
        if !self.opened.contains(uri) {
            return Err(ProtocolError::new(
                ErrorCode::LspUnavailable,
                format!(
                    "language server {} has not been given this document",
                    self.name
                ),
            )
            .with_data(json!({
                "reason": super::REASON_LSP_EXITED,
                "server": self.name,
                "uri": uri,
            })));
        }
        let id = self.id();
        let request = rpc::request(
            id,
            "textDocument/formatting",
            json!({ "textDocument": { "uri": uri }, "options": options }),
        );
        if self.send(request).is_err() {
            return Err(unavailable(&self.name, REASON_LSP_EXITED));
        }
        let deadline = Instant::now() + timeout;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(format_timeout(&self.name, timeout));
            }
            match self.inbox.recv_timeout(left) {
                Ok(Event::Message(message)) => {
                    if rpc::answers(&message, id) {
                        return match message.get("error") {
                            Some(error) => Err(format_error(&self.name, error)),
                            None => Ok(FormatAnswer::Edits(
                                message.get("result").cloned().unwrap_or(Value::Null),
                            )),
                        };
                    }
                    if self.note(message).is_err() {
                        return Err(unavailable(&self.name, REASON_LSP_EXITED));
                    }
                }
                // Anything else queued for this server arrived after the version
                // being formatted and has to be handled in order once the answer is
                // in hand; the loop above drains the backlog first.
                Ok(event @ (Event::Sync { .. } | Event::Format { .. })) => {
                    self.backlog.push_back(event)
                }
                Ok(Event::Closed | Event::Abort) => {
                    return Err(unavailable(&self.name, REASON_LSP_EXITED));
                }
                // A stop is not this request's answer, but nothing will answer it.
                Ok(Event::Shutdown) => {
                    self.backlog.push_back(Event::Shutdown);
                    return Err(unavailable(&self.name, REASON_LSP_EXITED));
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    return Err(format_timeout(&self.name, timeout));
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(unavailable(&self.name, REASON_LSP_EXITED));
                }
            }
        }
    }

    /// One message from the server.
    fn note(&mut self, message: Value) -> io::Result<()> {
        let method = message
            .get("method")
            .and_then(Value::as_str)
            .map(str::to_string);
        let Some(method) = method else {
            // A response to something this session sent. The handshake, the polite
            // stop and a formatting request each wait for theirs in their own loop.
            return Ok(());
        };
        if let Some(id) = message.get("id").cloned() {
            // A request from the server. Answering is not optional: the server
            // blocks on it, and so would every publish behind it.
            let params = message.get("params").cloned().unwrap_or(Value::Null);
            let result = answer(
                &method,
                &params,
                &self.root_uri,
                &self.folder,
                self.settings.as_ref(),
            );
            return self.send(rpc::response(id, result));
        }
        if method == "textDocument/publishDiagnostics"
            && let Some(params) = message.get("params")
        {
            self.publish(params);
        }
        Ok(())
    }

    /// Record one published snapshot, per document version.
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

    /// Queue one document version: `didOpen` the first time this process sees it,
    /// `didChange` with the whole text afterwards, then `didSave`.
    fn synchronize(
        &mut self,
        uri: &str,
        text: &str,
        version: u64,
        language_id: &str,
    ) -> io::Result<()> {
        let first = self.opened.insert(uri.to_string());
        if first {
            self.send(rpc::notification(
                "textDocument/didOpen",
                json!({
                    "textDocument": {
                        "uri": uri,
                        "languageId": language_id,
                        "version": version,
                        "text": text,
                    }
                }),
            ))?;
        } else {
            self.send(rpc::notification(
                "textDocument/didChange",
                json!({
                    "textDocument": { "uri": uri, "version": version },
                    // Full sync: one change carrying the whole document.
                    "contentChanges": [{ "text": text }],
                }),
            ))?;
        }
        self.send(rpc::notification(
            "textDocument/didSave",
            json!({ "textDocument": { "uri": uri } }),
        ))
    }

    /// Ask the server to shut down, then tell it to exit. A server that stops
    /// answering is simply killed by the caller.
    fn stop_politely(&mut self) -> bool {
        let id = self.id();
        if self
            .send(rpc::request(id, "shutdown", Value::Null))
            .is_err()
        {
            return false;
        }
        let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
        let mut exit_sent = false;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return false;
            }
            match self.inbox.recv_timeout(left) {
                Ok(Event::Message(message)) => {
                    if rpc::answers(&message, id) {
                        if self.send(rpc::notification("exit", Value::Null)).is_err() {
                            return false;
                        }
                        // Do not kill the child before it has had a chance to read
                        // the notification. stdout closing is its observable EOF;
                        // the same deadline still bounds a peer that ignores exit.
                        exit_sent = true;
                        continue;
                    }
                    let _ = self.note(message);
                }
                // Documents, formatting requests and repeated stops queued for a
                // server that is going away are dropped; a formatting caller's reply
                // channel closes with them and becomes `lsp_unavailable`.
                Ok(Event::Sync { .. } | Event::Format { .. } | Event::Shutdown) => {}
                // Once exit was sent, EOF proves the peer read it and ended. Before
                // that point it only proves the peer can no longer answer shutdown.
                Ok(Event::Closed | Event::Abort) => return exit_sent,
                Err(_) => return false,
            }
        }
    }

    /// End of life for every exit: no waiter may outlive the server that answers
    /// it, and no child process may outlive this one.
    fn finish(&mut self) {
        // Only this server's waiters end: another server in the same workspace is
        // still free to answer its own.
        self.docs
            .fail_server(&self.name, &unavailable(&self.name, REASON_LSP_EXITED));
        if let Some(process) = &self.process {
            process.kill();
            process.reap();
        }
        self.alive.store(false, Ordering::SeqCst);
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
fn capabilities() -> Value {
    json!({
        "general": { "positionEncodings": ["utf-16"] },
        "workspace": { "workspaceFolders": true },
        "window": { "workDoneProgress": true },
        "textDocument": {
            "synchronization": {
                "dynamicRegistration": false,
                "didSave": true,
                "willSave": false
            },
            // Formatting is requested per mutation, never registered dynamically;
            // saying so is what makes a server include it in its capabilities.
            "formatting": {
                "dynamicRegistration": false
            },
            "publishDiagnostics": {
                "relatedInformation": true,
                "versionSupport": true,
                "codeDescriptionSupport": true,
                "dataSupport": true,
                "tagSupport": { "valueSet": [1, 2] }
            }
        }
    })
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
pub(crate) fn format_error(server: &str, error: &Value) -> ProtocolError {
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("the formatter answered an error");
    let mut failed = ProtocolError::new(
        ErrorCode::UpstreamError,
        format!("language server {server} could not format this document: {message}"),
    );
    let mut data = json!({
        "reason": super::format::REASON_LSP_FORMAT_FAILED,
        "server": server,
    });
    if let Some(code) = error.get("code") {
        data["code"] = code.clone();
    }
    failed.data = Some(data);
    failed
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::time::Instant;

    use crate::workspace::lsp::{docs::Wait, test_server::Peer};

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

    fn attach(
        root: &Path,
        hands: crate::workspace::lsp::test_server::Hands,
    ) -> (Arc<Docs>, Arc<Server>) {
        let docs = Arc::new(Docs::new());
        let server = Server::attach(
            "rust-analyzer",
            root,
            &config(),
            Arc::clone(&docs),
            hands.reader,
            hands.writer,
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
    case $body in
        *'"method":"initialize"'*)
            printf 'initialize\n' >> "$log"
            send '{"jsonrpc":"2.0","id":1,"result":{"capabilities":{}}}'
            ;;
        *'"method":"initialized"'*)
            printf 'initialized\n' >> "$log"
            ;;
        *'"method":"shutdown"'*)
            printf 'shutdown\n' >> "$log"
            send '{"jsonrpc":"2.0","id":2,"result":null}'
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
        let server = Server::spawn("rust-analyzer", &root, &config, docs).expect("spawn helper");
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
            // was in the channel before any of these questions.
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
        let error = tokio::time::timeout(std::time::Duration::from_secs(2), receiver)
            .await
            .expect("a closed peer must not wait out the handshake")
            .expect("waiter")
            .expect_err("no server");
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
        assert_eq!(error.code, ErrorCode::LspUnavailable);
        assert_eq!(error.data.expect("data")["reason"], REASON_LSP_EXITED);

        let ended = Instant::now();
        while server.is_alive() {
            assert!(
                ended.elapsed() < std::time::Duration::from_secs(5),
                "the actor ends with its stream"
            );
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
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
            started.elapsed() < std::time::Duration::from_secs(2),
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
            started.elapsed() < std::time::Duration::from_secs(2),
            "a dropped handle must not sit out the handshake it started"
        );
        let error = receiver.await.expect("waiter").expect_err("no server");
        assert_eq!(error.code, ErrorCode::LspUnavailable);
        assert_eq!(error.data.expect("data")["reason"], REASON_LSP_EXITED);
        drop(peer);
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
                    .format(uri, options, std::time::Duration::from_secs(5))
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
}
