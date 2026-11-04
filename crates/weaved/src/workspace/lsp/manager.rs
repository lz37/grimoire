//! The process-wide language-server services, one actor per (workspace, server),
//! and the two operations other code has on them: queue a written version, and
//! answer an explicit query.
//!
//! A workspace may configure several servers, and several of them may analyse the
//! same file — `typescript`, `eslint` and `oxlint` over a `.ts`. The shape is
//! therefore a workspace manager over one actor per server, never one server per
//! workspace:
//!
//! * **One version, many servers.** A write assigns the document's next version once
//!   and queues it for every server whose entry handles the file, so all of them
//!   describe the same bytes. Versions are per `(workspace, path)`; publishes are
//!   per `(server, version)`.
//! * **Independent answers.** A server that cannot start, or that publishes nothing,
//!   ends its own entry with `error` and no diagnostics. One failing server never
//!   clears another's answer, and never fails the whole call.
//! * **Queue order is disk order.** [`LspRuntime::synced`] is called with the
//!   filesystem mutation slot still held, so no other write can land between this
//!   document's bytes and the versions queued for it.
//! * **A query waits on a version, never on a clock.** A versionless query reads the
//!   file, queues it as a new version and waits for exactly that version on every
//!   server; an exact query waits for the version a receipt named without queueing
//!   anything. `wait_ms` only bounds the wait, and an entry whose wait expires carries
//!   `timeout` rather than another version's diagnostics. The clocks that do bound the
//!   call belong to the request, not to a server: its relative deadline answers
//!   `timeout` at the deadline whatever `wait_ms` said, and a withdrawn request stops
//!   waiting at once instead of running its waits out for nobody.
//!
//! Which servers may execute is decided by the configuration module: every enabled
//! entry with a `command` whose file types match. An entry with neither is listed and
//! never run.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use serde_json::Value;
use sigil_protocol::{
    ErrorCode, FormatStatus, LspDiagnosticsParams, LspDiagnosticsResult, LspFormat,
    LspServerDiagnostics, LspSync, ProtocolError, WorkspaceStatus,
};

use crate::exec::{StreamTask, Terminal, cancelled, deadline_error, decode, encode};
use crate::fs::ensure_allowed;
use crate::fs::mutate::Exclusive;
use crate::fs::path::{self, DenyRoots};
use crate::sandbox::WorkspaceAccess;
use crate::workspace::Registry;

use super::config::LspServer;
use super::docs::{Docs, VersionState, Wait};
use super::file_uri;
use super::server::{self, Server};

/// How long a query waits for a publish when it names no `wait_ms`.
pub const DEFAULT_WAIT_MS: u64 = 1_000;

/// The longest a query may ask to wait. Beyond this the caller's own deadline is
/// the honest bound, not a number in a request body.
pub const MAX_WAIT_MS: u64 = 30_000;

/// `data.reason` for a server that exited while something was waiting on it.
pub const REASON_LSP_EXITED: &str = "lsp_exited";

/// `data.reason` for a query whose wait expired with nothing published.
pub const REASON_LSP_WAIT_EXPIRED: &str = "lsp_wait_expired";

/// `data.reason` for a workspace this node holds no startable server for.
pub const REASON_LSP_UNCONFIGURED: &str = "lsp_unconfigured";

/// `data.reason` for a server that does not handle the queried file type.
pub const REASON_LSP_FILE_TYPE: &str = "lsp_file_type";

/// One document version and every server's answer for it.
#[derive(Debug, Clone, PartialEq)]
pub struct Answer {
    /// Version every entry describes.
    pub version: u64,
    /// One entry per server that was asked, in the workspace's declared order.
    pub servers: Vec<ServerAnswer>,
}

/// One server's answer: diagnostics, or the reason it has none.
#[derive(Debug, Clone, PartialEq)]
pub struct ServerAnswer {
    pub server: String,
    pub diagnostics: Vec<Value>,
    pub error: Option<ProtocolError>,
}

/// What one format-on-write pass produced.
///
/// `text` is the bytes the file should hold after the pass: the input when no server
/// could format it, otherwise the formatter's result. `format` is the report the wire
/// carries, and it is `None` exactly when no server advertised a formatter — a
/// workspace with no formatter has no pass to describe.
#[derive(Debug, Clone, PartialEq)]
pub struct Formatted {
    pub text: String,
    pub format: Option<LspFormat>,
}

/// The path and bytes one formatter pass is asked about.
#[derive(Debug, Clone, Copy)]
pub struct FormatSource<'a> {
    pub path: &'a Path,
    pub text: &'a str,
}

/// Every workspace's language-server services, keyed by workspace name.
#[derive(Default)]
pub struct LspRuntime {
    workspaces: Mutex<BTreeMap<String, Arc<WorkspaceLsp>>>,
}

impl std::fmt::Debug for LspRuntime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LspRuntime")
            .field("workspaces", &self.lock().keys().collect::<Vec<_>>())
            .finish()
    }
}

impl LspRuntime {
    /// A process with no server started.
    pub fn new() -> Self {
        Self::default()
    }

    /// Queue `text`, which is already on disk at `path`, for every server that
    /// handles it.
    ///
    /// `_ordered` is the mutation slot the caller still holds: holding it is what
    /// makes the queue order the disk order. One version is assigned for the whole
    /// fan-out, so every receipt names the same revision. An empty answer means
    /// nothing was queued — no entry handles the path, or no process could be started
    /// — and the caller then sends no receipt: the write itself already succeeded and
    /// must not fail because a language server did not.
    #[allow(clippy::too_many_arguments)]
    pub fn synced(
        &self,
        workspace: &str,
        root: &Path,
        servers: &[LspServer],
        access: &WorkspaceAccess,
        path: &Path,
        text: &str,
        _ordered: &Exclusive,
    ) -> Vec<LspSync> {
        let matching: Vec<&LspServer> = servers
            .iter()
            .filter(|server| server.is_startable() && server.handles(path))
            .collect();
        if matching.is_empty() {
            return Vec::new();
        }
        let Ok(uri) = file_uri(path) else {
            return Vec::new();
        };
        let service = self.workspace(workspace, root, access);
        let mut live = Vec::with_capacity(matching.len());
        for config in matching {
            // A server that cannot start queues nothing; the others still do.
            if let Ok(server) = service.ensure(config) {
                live.push((config, server));
            }
        }
        if live.is_empty() {
            return Vec::new();
        }
        let display = path::display(path);
        let version = service.docs.begin(&uri, &display);
        let mut receipts = Vec::with_capacity(live.len());
        for (config, server) in live {
            let language_id = config.language_id(path);
            if server.enqueue(uri.clone(), text.to_string(), version, language_id) {
                receipts.push(LspSync {
                    server: config.name.clone(),
                    version,
                });
            }
        }
        receipts
    }

    /// Format `text`, which the caller has just put on disk and queued for `servers`.
    ///
    /// The pass happens inside the caller's mutation slot: the version the formatter
    /// sees is the bytes that just landed, and no other write can slip between the
    /// request, the final write and the final queue. Exactly one server performs it —
    /// the first entry, in declared order, that handles the path and advertised
    /// `documentFormattingProvider`. A server that does not advertise it is skipped,
    /// because asking would only buy an error; the first server that does advertise it
    /// owns the outcome, so a workspace never has two formatters fighting over one
    /// file.
    ///
    /// Nothing here can fail the mutation. The returned `text` is what the file
    /// should hold — the input unchanged when no server could format it — and the
    /// returned report is present only when a server actually performed a pass.
    #[allow(clippy::too_many_arguments)]
    pub fn formatted(
        &self,
        workspace: &str,
        root: &Path,
        servers: &[LspServer],
        access: &WorkspaceAccess,
        source: FormatSource<'_>,
        budget: Duration,
        _ordered: &Exclusive,
    ) -> Formatted {
        let FormatSource { path, text } = source;
        let unchanged = |text: &str| Formatted {
            text: text.to_string(),
            format: None,
        };
        let matching: Vec<&LspServer> = servers
            .iter()
            .filter(|server| server.is_startable() && server.handles(path))
            .collect();
        if matching.is_empty() {
            return unchanged(text);
        }
        let Ok(uri) = file_uri(path) else {
            return unchanged(text);
        };
        let service = self.workspace(workspace, root, access);
        let options = super::format::options_for(root, path, text).to_json();
        let deadline = Instant::now() + budget;
        for config in matching {
            // A server that cannot start is not this document's formatter; the next
            // entry still may be.
            let Ok(server) = service.ensure(config) else {
                continue;
            };
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Formatted {
                    text: text.to_string(),
                    format: Some(LspFormat {
                        server: config.name.clone(),
                        status: FormatStatus::Failed,
                        error: Some(server::format_timeout(&config.name, budget)),
                    }),
                };
            }
            let failure = |error: ProtocolError| Formatted {
                text: text.to_string(),
                format: Some(LspFormat {
                    server: config.name.clone(),
                    status: FormatStatus::Failed,
                    error: Some(error),
                }),
            };
            match server.format(uri.clone(), options.clone(), remaining) {
                Ok(server::FormatAnswer::Unsupported) => continue,
                Ok(server::FormatAnswer::Edits(result)) => {
                    let edits = match super::format::parse_edits(&config.name, &result) {
                        Ok(edits) => edits,
                        Err(error) => return failure(error),
                    };
                    let formatted = match super::format::apply_edits(&config.name, text, &edits) {
                        Ok(formatted) => formatted,
                        Err(error) => return failure(error),
                    };
                    let status = if formatted == text {
                        FormatStatus::Unchanged
                    } else {
                        FormatStatus::Formatted
                    };
                    return Formatted {
                        text: formatted,
                        format: Some(LspFormat {
                            server: config.name.clone(),
                            status,
                            error: None,
                        }),
                    };
                }
                Err(error) => return failure(error),
            }
        }
        unchanged(text)
    }

    /// Stop every server of this workspace.
    ///
    /// Called by a close and by a reload that took effect: the configuration a
    /// running process was started from no longer describes the workspace. The next
    /// matching operation starts fresh processes lazily.
    pub fn stop_workspace(&self, workspace: &str) {
        if let Some(service) = self.take(workspace) {
            service.stop();
        }
    }

    /// The live status of one configured server, for the workspace wire shape.
    ///
    /// A server this runtime has never started is `stopped`; one whose process is
    /// still driving documents is `running`; one that failed to start or exited on
    /// its own is `degraded`.
    pub fn service_status(&self, workspace: &str, server: &str) -> WorkspaceStatus {
        let service = {
            let services = self.lock();
            services.get(workspace).map(Arc::clone)
        };
        match service {
            Some(service) => service.status(server),
            None => WorkspaceStatus::Stopped,
        }
    }

    /// Answer one explicit query, one entry per matching server.
    ///
    /// `servers` are the workspace's configured entries, in declared order; the ones
    /// that may run and that handle the path are asked. A versionless query assigns
    /// the document's next version once and queues it for all of them; an exact query
    /// waits for the version a receipt named without queueing anything. Only two
    /// things fail the whole call: no server may serve the path (`lsp_unavailable`),
    /// and a version that was superseded or never queued (`gone`).
    #[allow(clippy::too_many_arguments)]
    pub async fn diagnostics(
        &self,
        workspace: &str,
        root: &Path,
        servers: &[LspServer],
        access: &WorkspaceAccess,
        path: &Path,
        version: Option<u64>,
        wait: Duration,
    ) -> Result<Answer, ProtocolError> {
        let matching: Vec<LspServer> = servers
            .iter()
            .filter(|server| server.is_startable() && server.handles(path))
            .cloned()
            .collect();
        if matching.is_empty() {
            return Err(unavailable_for(workspace, servers, path, None));
        }
        let uri = file_uri(path)?;
        let display = path::display(path);
        let service = self.workspace(workspace, root, access);

        // Start what can start, and queue one version for all of them.
        let prepared = {
            let service = Arc::clone(&service);
            let uri = uri.clone();
            let display = display.clone();
            let path = path.to_path_buf();
            tokio::task::spawn_blocking(move || {
                service.prepare(&matching, &uri, &display, &path, version)
            })
            .await
            .map_err(task_failed)?
        };
        let prepared = prepared?;

        // Every server then answers on its own, on the same version.
        let waits: Vec<_> = prepared
            .entries
            .into_iter()
            .map(|entry| {
                let service = Arc::clone(&service);
                let uri = uri.clone();
                let display = display.clone();
                async move {
                    service
                        .ask(&entry, &uri, &display, prepared.version, wait)
                        .await
                }
            })
            .collect();
        let mut answers = Vec::with_capacity(waits.len());
        for outcome in join_all(waits).await {
            // The only whole-call failure left: the version stopped being current
            // while this call was starting.
            answers.push(outcome?);
        }
        Ok(Answer {
            version: prepared.version,
            servers: answers,
        })
    }

    fn workspace(&self, name: &str, root: &Path, access: &WorkspaceAccess) -> Arc<WorkspaceLsp> {
        let mut services = self.lock();
        Arc::clone(
            services
                .entry(name.to_string())
                .or_insert_with(|| Arc::new(WorkspaceLsp::new(name, root, access.clone()))),
        )
    }

    fn take(&self, name: &str) -> Option<Arc<WorkspaceLsp>> {
        self.lock().remove(name)
    }

    fn lock(&self) -> MutexGuard<'_, BTreeMap<String, Arc<WorkspaceLsp>>> {
        self.workspaces
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Drop for LspRuntime {
    fn drop(&mut self) {
        let services = std::mem::take(&mut *self.lock());
        for (_, service) in services {
            service.stop();
        }
    }
}

/// One workspace's servers and documents.
struct WorkspaceLsp {
    name: String,
    root: PathBuf,
    access: WorkspaceAccess,
    docs: Arc<Docs>,
    servers: Mutex<BTreeMap<String, Slot>>,
}

/// One configured server in one workspace.
#[derive(Default)]
struct Slot {
    server: Option<Arc<Server>>,
    /// Why the last start failed, cleared by the next attempt that works.
    failure: Option<String>,
}

/// One configured server and whether it may answer.
struct Entry {
    config: LspServer,
    /// The live actor, or why there is none.
    server: Result<Arc<Server>, ProtocolError>,
}

/// Everything a query needs before it can wait: the document version it is about,
/// and one entry per server that was asked.
struct Prepared {
    version: u64,
    entries: Vec<Entry>,
}

impl WorkspaceLsp {
    fn new(name: &str, root: &Path, access: WorkspaceAccess) -> Self {
        Self {
            name: name.to_string(),
            root: root.to_path_buf(),
            access,
            docs: Arc::new(Docs::new()),
            servers: Mutex::new(BTreeMap::new()),
        }
    }

    fn status(&self, server: &str) -> WorkspaceStatus {
        let servers = self.lock();
        let Some(slot) = servers.get(server) else {
            return WorkspaceStatus::Stopped;
        };
        match &slot.server {
            Some(server) if server.is_alive() => WorkspaceStatus::Running,
            // A process that exited on its own is degraded until something asks for
            // it again and a fresh one starts.
            Some(_) => WorkspaceStatus::Degraded,
            None if slot.failure.is_some() => WorkspaceStatus::Degraded,
            None => WorkspaceStatus::Stopped,
        }
    }

    /// The live server for one configured entry, started on first use.
    ///
    /// A server that died is replaced here, which is why a later operation after a
    /// crash — or after a missing binary was installed — works again without any
    /// explicit start.
    fn ensure(&self, config: &LspServer) -> Result<Arc<Server>, ProtocolError> {
        let mut servers = self.lock();
        let slot = servers.entry(config.name.clone()).or_default();
        if let Some(server) = &slot.server
            && server.is_alive()
        {
            return Ok(Arc::clone(server));
        }
        slot.server = None;
        // The actor carries the *server's* name, not the workspace's: publishes,
        // waiter failures and error bodies are all keyed by it.
        match Server::spawn(
            &config.name,
            &self.root,
            config,
            Arc::clone(&self.docs),
            &self.access,
        ) {
            Ok(server) => {
                slot.failure = None;
                slot.server = Some(Arc::clone(&server));
                Ok(server)
            }
            Err(error) => {
                let detail = error.to_string();
                slot.failure = Some(detail.clone());
                Err(ProtocolError::new(
                    ErrorCode::LspUnavailable,
                    format!(
                        "language server {} cannot be started: {detail}",
                        config.name
                    ),
                )
                .with_data(serde_json::json!({
                    "reason": REASON_LSP_UNCONFIGURED,
                    "server": config.name,
                    "command": config.program(),
                    "root": path::display(&self.root),
                })))
            }
        }
    }

    /// Start the servers that may answer and, for a versionless query, queue the
    /// document as its next version for all of them.
    fn prepare(
        &self,
        configs: &[LspServer],
        uri: &str,
        display: &str,
        path: &Path,
        version: Option<u64>,
    ) -> Result<Prepared, ProtocolError> {
        let entries: Vec<Entry> = configs
            .iter()
            .map(|config| Entry {
                config: config.clone(),
                server: self.ensure(config),
            })
            .collect();
        let Some(version) = version else {
            if entries.iter().all(|entry| entry.server.is_err()) {
                // Nothing can be asked, so nothing is queued; the answer still names
                // the version the document is at, so a caller can see what was asked
                // about.
                return Ok(Prepared {
                    version: self.docs.current(uri).unwrap_or(0),
                    entries,
                });
            }
            // Read and queue under the mutation slot: the version this query waits for
            // has to describe the bytes on disk, and no write may slip between the read
            // and the queue.
            let ordered = crate::fs::mutate::exclusive();
            let text = read_text(path, display)?;
            let version = self.docs.begin(uri, display);
            for entry in &entries {
                if let Ok(server) = &entry.server {
                    let language_id = entry.config.language_id(path);
                    server.enqueue(uri.to_string(), text.clone(), version, language_id);
                }
            }
            drop(ordered);
            return Ok(Prepared { version, entries });
        };
        match self.docs.state(uri, version) {
            VersionState::Current => Ok(Prepared { version, entries }),
            VersionState::Superseded { current } => {
                Err(super::docs::stale(None, display, version, current))
            }
            VersionState::Unknown => Err(unknown_version(None, display, version)),
        }
    }

    /// Ask one server for one version.
    ///
    /// A server that cannot start, or whose wait expires, answers with `error` and no
    /// diagnostics: an absent answer from one server is not a reason to fail the
    /// others. Only a document version that moved on is a whole-call `gone`.
    async fn ask(
        &self,
        entry: &Entry,
        uri: &str,
        display: &str,
        version: u64,
        wait: Duration,
    ) -> Result<ServerAnswer, ProtocolError> {
        let name = &entry.config.name;
        if let Err(error) = &entry.server {
            // A server that could not start has nothing to wait for; it is reported
            // as that one entry's failure.
            return Ok(ServerAnswer {
                server: name.clone(),
                diagnostics: Vec::new(),
                error: Some(error.clone()),
            });
        }
        let diagnostics = match self.docs.wait(uri, name, version) {
            Wait::Ready { diagnostics, .. } => Ok((*diagnostics).clone()),
            // A server that never names a version answers through a settled publish.
            // It is the best this node can know and the entry carries no error, but it
            // is not proof that the diagnostics describe this version: see the `docs`
            // module for what only a versioning server can establish.
            Wait::Settled { diagnostics } => Ok((*diagnostics).clone()),
            Wait::Pending { receiver, .. } => match tokio::time::timeout(wait, receiver).await {
                Ok(Ok(Ok(diagnostics))) => Ok((*diagnostics).clone()),
                Ok(Ok(Err(error))) => Err(error),
                Ok(Err(_)) => Err(server::unavailable(name, REASON_LSP_EXITED)),
                Err(_) => Err(ProtocolError::new(
                    ErrorCode::Timeout,
                    format!(
                        "no diagnostics for {display} arrived within {} ms",
                        wait.as_millis()
                    ),
                )
                .with_data(serde_json::json!({
                    "reason": REASON_LSP_WAIT_EXPIRED,
                    "server": name,
                    "path": display,
                    "version": version,
                    "wait_ms": wait.as_millis() as u64,
                }))),
            },
            Wait::Stale { current } => {
                return Err(super::docs::stale(None, display, version, current));
            }
            Wait::Unknown => return Err(unknown_version(None, display, version)),
        };
        match diagnostics {
            Ok(diagnostics) => Ok(ServerAnswer {
                server: name.clone(),
                diagnostics,
                error: None,
            }),
            Err(error) => Ok(ServerAnswer {
                server: name.clone(),
                diagnostics: Vec::new(),
                error: Some(error),
            }),
        }
    }

    /// Stop every server, answer every waiter, and forget the failures.
    fn stop(&self) {
        let slots: Vec<Slot> = {
            let mut servers = self.lock();
            std::mem::take(&mut *servers).into_values().collect()
        };
        for slot in slots {
            if let Some(server) = slot.server {
                server.shutdown();
            }
        }
        self.docs.fail_all(
            &ProtocolError::new(
                ErrorCode::LspUnavailable,
                format!("workspace {:?} stopped its language servers", self.name),
            )
            .with_data(serde_json::json!({ "reason": REASON_LSP_EXITED })),
        );
    }

    fn lock(&self) -> MutexGuard<'_, BTreeMap<String, Slot>> {
        self.servers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Install a controlled peer as one server's process.
    #[cfg(test)]
    fn attach(
        &self,
        config: &LspServer,
        reader: Box<dyn futures_util::io::AsyncRead + Send + Unpin>,
        writer: Box<dyn futures_util::io::AsyncWrite + Send + Unpin>,
    ) -> std::io::Result<()> {
        let server = Server::attach(
            &config.name,
            &self.root,
            config,
            Arc::clone(&self.docs),
            reader,
            writer,
        )?;
        self.lock().entry(config.name.clone()).or_default().server = Some(server);
        Ok(())
    }
}

/// A blocking task that could not even run is an upstream failure, not a diagnosis.
fn task_failed(error: tokio::task::JoinError) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::UpstreamError,
        format!("the language-server query task failed: {error}"),
    )
    .with_data(serde_json::json!({ "reason": "task_failed" }))
}

/// One `lsp.diagnostics` request, answered without events.
///
/// It lives on the streaming side because it needs the two controls only a stream
/// receives: the request's relative `deadline_ms`, which bounds the whole call — the
/// cold start, the version queue and every server's wait — and the `stop` latch,
/// which ends the call when the sigil withdraws it. `wait_ms` only bounds one
/// server's wait *inside* that budget, so a caller that asked for a long wait under
/// a short deadline is answered `timeout` at the deadline rather than held until the
/// wait expires.
pub fn diagnostics(
    task: StreamTask,
    registry: Arc<Registry>,
    services: Arc<LspRuntime>,
    deny: Arc<DenyRoots>,
) -> futures_util::future::BoxFuture<'static, Terminal> {
    Box::pin(async move { answer(task, &registry, &services, &deny).await })
}

async fn answer(
    task: StreamTask,
    registry: &Registry,
    services: &LspRuntime,
    deny: &DenyRoots,
) -> Terminal {
    let StreamTask {
        request,
        out: _out,
        stop,
    } = task;
    let params: LspDiagnosticsParams = match decode(&request) {
        Ok(params) => params,
        Err(error) => return Terminal::Err(error),
    };
    if let Err(error) =
        crate::exec::require_capability(&request, sigil_protocol::ProcessCapability::Lsp)
    {
        return Terminal::Err(error);
    }
    // A request withdrawn before this task started must not start a server or
    // queue a document version: the loop that withdrew it already answered
    // `cancelled`, and a version queued for nobody would only age a receipt.
    if stop.is_stopped() {
        return Terminal::Err(cancelled("cancelled"));
    }
    let deadline = Duration::from_millis(request.deadline_ms);
    tokio::select! {
        biased;
        // The loop already answered `cancelled`; this task only drops its waiters.
        () = stop.stopped() => Terminal::Err(cancelled("cancelled")),
        // The answer is decided at the deadline: the waits that were still pending
        // are dropped with the future, so no receiver outlives this call.
        () = tokio::time::sleep(deadline) => Terminal::Err(deadline_error(deadline)),
        outcome = query(&params, registry, services, deny) => match outcome {
            Ok(result) => encode(Ok::<_, ProtocolError>(result)),
            Err(error) => Terminal::Err(error),
        },
    }
}

async fn query(
    params: &LspDiagnosticsParams,
    registry: &Registry,
    services: &LspRuntime,
    deny: &DenyRoots,
) -> Result<LspDiagnosticsResult, ProtocolError> {
    let wait = Duration::from_millis(params.wait_ms.unwrap_or(DEFAULT_WAIT_MS).min(MAX_WAIT_MS));
    let (workspace, path) = target(params, registry, deny)?;
    let root = registry.root(&workspace)?;
    let servers = configured(registry, &workspace, &path, params.server.as_deref())?;
    let access = registry.access(&workspace)?;
    let answer = services
        .diagnostics(
            &workspace,
            &root,
            &servers,
            &access,
            &path,
            params.version,
            wait,
        )
        .await?;
    Ok(LspDiagnosticsResult {
        workspace,
        path: path::display(&path),
        version: answer.version,
        servers: answer
            .servers
            .into_iter()
            .map(|answer| LspServerDiagnostics {
                server: answer.server,
                diagnostics: answer.diagnostics,
                error: answer.error,
            })
            .collect(),
    })
}

/// The workspace and the canonical file a query names.
///
/// A named workspace makes `path` relative to its root; a bare path must be absolute
/// and is associated with the deepest open root that contains it. Either way the file
/// must exist and be inside the roots this node may serve.
fn target(
    params: &LspDiagnosticsParams,
    registry: &Registry,
    deny: &DenyRoots,
) -> Result<(String, PathBuf), ProtocolError> {
    let joined = match &params.workspace {
        Some(name) => registry.resolve(name, &params.path)?,
        None => {
            path::validate(&params.path)?;
            PathBuf::from(&params.path)
        }
    };
    let canonical = std::fs::canonicalize(&joined)
        .map_err(|error| path::from_io(&params.path, "resolve", &error))?;
    ensure_allowed(&canonical, deny)?;
    let workspace = match &params.workspace {
        Some(name) => name.clone(),
        None => registry
            .attribute(&path::display(&canonical))
            .ok_or_else(|| unassociated(&params.path, registry))?,
    };
    Ok((workspace, canonical))
}

/// The servers that may answer for `path` in `workspace`, in declared order.
///
/// A named server narrows the answer to that entry alone; an unnamed query takes
/// every entry. The returned list keeps the configuration's order so an aggregate can
/// be compared with what the workspace declares. Nothing here starts a process or
/// drops an entry: an entry that may not run is reported by
/// [`LspRuntime::diagnostics`].
fn configured(
    registry: &Registry,
    workspace: &str,
    path: &Path,
    requested: Option<&str>,
) -> Result<Vec<LspServer>, ProtocolError> {
    let servers = registry.lsp_servers(workspace)?;
    if servers.is_empty() {
        return Err(unavailable_for(workspace, &servers, path, requested));
    }
    match requested {
        Some(name) => {
            if !servers.iter().any(|server| server.name == name) {
                return Err(unavailable_for(workspace, &servers, path, requested));
            }
            Ok(servers
                .into_iter()
                .filter(|server| server.name == name)
                .collect())
        }
        None => Ok(servers),
    }
}

/// `lsp_unavailable` for a workspace that configures nothing this node can ask.
fn unavailable_for(
    workspace: &str,
    servers: &[LspServer],
    path: &Path,
    requested: Option<&str>,
) -> ProtocolError {
    // A workspace that declares a server this node runs, but for other file types,
    // is a file-type answer; one that declares none is a configuration answer.
    let reason = if servers.iter().any(LspServer::is_startable) {
        REASON_LSP_FILE_TYPE
    } else {
        REASON_LSP_UNCONFIGURED
    };
    ProtocolError::new(
        ErrorCode::LspUnavailable,
        format!(
            "workspace {workspace:?} configures no language server this node can ask about {}",
            path::display(path)
        ),
    )
    .with_data(serde_json::json!({
        "reason": reason,
        "workspace": workspace,
        "path": path::display(path),
        "server": requested,
        "configured": servers
            .iter()
            .map(|server| server.name.as_str())
            .collect::<Vec<_>>(),
    }))
}

/// `ws_unknown` for an absolute path no open workspace contains.
fn unassociated(raw: &str, registry: &Registry) -> ProtocolError {
    let known: Vec<String> = registry
        .list()
        .workspaces
        .into_iter()
        .map(|workspace| workspace.name)
        .collect();
    ProtocolError::new(
        ErrorCode::WsUnknown,
        format!("no open workspace on this node contains {raw}"),
    )
    .with_data(serde_json::json!({
        "reason": "unknown_workspace",
        "path": raw,
        "known": known,
    }))
}

/// The whole file a version is built from, or why it cannot be one.
fn read_text(path: &Path, display: &str) -> Result<String, ProtocolError> {
    let bytes = std::fs::read(path).map_err(|error| path::from_io(display, "read", &error))?;
    String::from_utf8(bytes).map_err(|error| {
        path::invalid(
            format!("{display} is not UTF-8 text"),
            serde_json::json!({
                "reason": path::REASON_ILLEGAL_ON_TARGET,
                "detail": "not_utf8",
                "path": display,
                "byte_offset": error.utf8_error().valid_up_to(),
            }),
        )
    })
}

/// `gone`/`stale_lsp_version` for a version this node never queued.
pub(crate) fn unknown_version(server: Option<&str>, display: &str, version: u64) -> ProtocolError {
    let mut data = serde_json::json!({
        "reason": super::REASON_STALE_LSP_VERSION,
        "path": display,
        "version": version,
    });
    if let Some(server) = server {
        data["server"] = serde_json::Value::from(server);
    }
    ProtocolError::new(
        ErrorCode::Gone,
        format!("version {version} of {display} was never queued on this node"),
    )
    .with_data(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::time::Instant;

    use serde_json::json;

    use crate::exec::StopSignal;
    use crate::workspace::lsp::REASON_STALE_LSP_VERSION;
    use crate::workspace::lsp::format::REASON_LSP_FORMAT_FAILED;
    use crate::workspace::lsp::test_server::{Hands, Peer};

    const SERVER: &str = "rust-analyzer";
    const OTHER: &str = "eslint";

    fn access() -> WorkspaceAccess {
        WorkspaceAccess::unrestricted()
    }

    /// One configured entry. Attached peers never run this program; the restart test
    /// does, and a path that cannot exist keeps that test the same on a machine
    /// where rust-analyzer is installed.
    fn config() -> LspServer {
        LspServer {
            name: SERVER.to_string(),
            command: Some("/nonexistent/rust-analyzer".to_string()),
            args: Vec::new(),
            file_types: vec![".rs".to_string()],
            language_id: None,
            root_markers: Vec::new(),
            init_options: None,
            settings: None,
        }
    }

    fn second() -> LspServer {
        LspServer {
            name: OTHER.to_string(),
            command: Some("/nonexistent/eslint".to_string()),
            args: Vec::new(),
            file_types: vec![".rs".to_string()],
            language_id: None,
            root_markers: Vec::new(),
            init_options: None,
            settings: None,
        }
    }

    /// A workspace with one file the configured server handles.
    fn project(label: &str) -> (PathBuf, PathBuf) {
        let root = crate::test_support::temp_dir(label);
        std::fs::create_dir_all(root.join("src")).expect("create");
        let file = root.join("src").join("main.rs");
        std::fs::write(&file, "fn main() {}\n").expect("write");
        (root, file)
    }

    /// Install a controlled peer as one server's process.
    fn attach(
        services: &LspRuntime,
        root: &Path,
        config: &LspServer,
        hands: Hands,
    ) -> Arc<WorkspaceLsp> {
        let service = services.workspace("proj", root, &access());
        service
            .attach(config, hands.reader, hands.writer)
            .expect("attach the peer");
        service
    }

    /// Write through the same path the backend uses: one mutation slot, one receipt.
    fn synced(services: &LspRuntime, root: &Path, file: &Path) -> Vec<LspSync> {
        services.synced(
            "proj",
            root,
            &[config()],
            &access(),
            file,
            "fn main() {}\n",
            &crate::fs::mutate::exclusive(),
        )
    }

    /// Answer the handshake, then expect one document sync; returns its version.
    fn expect_sync(peer: &mut Peer, method: &str) -> u64 {
        let message = peer.expect(method);
        let version = message["params"]["textDocument"]["version"]
            .as_u64()
            .expect("a version");
        if method == "textDocument/didOpen" {
            assert_eq!(message["params"]["textDocument"]["text"], "fn main() {}\n");
            assert_eq!(message["params"]["textDocument"]["languageId"], "rust");
        } else {
            assert_eq!(
                message["params"]["contentChanges"][0]["text"], "fn main() {}\n",
                "full sync carries the whole document"
            );
        }
        peer.expect("textDocument/didSave");
        version
    }

    #[tokio::test]
    async fn a_versionless_query_cold_starts_the_server_and_answers_its_version() {
        let (root, file) = project("lsp-query-cold");
        let uri = file_uri(&file).expect("file uri");
        let root_uri = file_uri(&root).expect("root uri");
        let (hands, peer) = Peer::pair();
        let services = LspRuntime::new();
        let service = attach(&services, &root, &config(), hands);
        assert_eq!(service.status(SERVER), WorkspaceStatus::Running);
        let peer_uri = uri.clone();
        let driven = std::thread::spawn(move || {
            let mut peer = peer;
            let request = peer.expect("initialize");
            assert_eq!(request["params"]["rootUri"], root_uri);
            assert_eq!(request["params"]["workspaceFolders"][0]["uri"], root_uri);
            assert_eq!(
                request["params"]["capabilities"]["textDocument"]["publishDiagnostics"]["versionSupport"],
                true,
                "a server publishes versions only to a client that says it understands them"
            );
            let id = request["id"].clone();
            peer.send(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "capabilities": {} },
            }));
            peer.expect("initialized");
            let version = expect_sync(&mut peer, "textDocument/didOpen");
            peer.publish(
                &peer_uri,
                Some(version),
                json!([{
                    "range": {
                        "start": { "line": 0, "character": 0 },
                        "end": { "line": 0, "character": 2 }
                    },
                    "message": "unused",
                    "severity": 2,
                }]),
            );
            peer
        });

        let answer = services
            .diagnostics(
                "proj",
                &root,
                &[config()],
                &access(),
                &file,
                None,
                Duration::from_millis(5_000),
            )
            .await
            .expect("diagnostics");
        assert_eq!(answer.version, 1);
        assert_eq!(answer.servers.len(), 1);
        let entry = &answer.servers[0];
        assert_eq!(entry.server, SERVER);
        assert_eq!(entry.error, None);
        assert_eq!(entry.diagnostics.len(), 1);
        assert_eq!(entry.diagnostics[0]["message"], "unused");
        drop(driven.join().expect("peer"));
        drop(service);
    }

    #[tokio::test]
    async fn a_write_queues_a_version_without_waiting_and_its_receipt_finds_the_answer() {
        let (root, file) = project("lsp-query-exact");
        let uri = file_uri(&file).expect("file uri");
        let (hands, peer) = Peer::pair();
        let services = LspRuntime::new();
        let service = attach(&services, &root, &config(), hands);
        let peer_uri = uri.clone();
        let driven = std::thread::spawn(move || {
            let mut peer = peer;
            peer.expect_initialize();
            peer.expect("initialized");
            assert_eq!(expect_sync(&mut peer, "textDocument/didOpen"), 1);
            peer.publish(&peer_uri, Some(1), json!([]));
            assert_eq!(expect_sync(&mut peer, "textDocument/didChange"), 2);
            peer
        });

        let receipts = synced(&services, &root, &file);
        assert_eq!(receipts.len(), 1);
        assert_eq!(receipts[0].server, SERVER);
        assert_eq!(receipts[0].version, 1);
        let exact = services
            .diagnostics(
                "proj",
                &root,
                &[config()],
                &access(),
                &file,
                Some(1),
                Duration::from_millis(5_000),
            )
            .await
            .expect("diagnostics");
        assert_eq!(exact.version, 1);
        assert_eq!(exact.servers.len(), 1);
        assert_eq!(exact.servers[0].error, None);
        assert!(
            exact.servers[0].diagnostics.is_empty(),
            "an empty publish is a valid terminal answer"
        );

        let second_write = synced(&services, &root, &file);
        assert_eq!(
            second_write[0].version, 2,
            "versions are monotonic per document"
        );
        drop(driven.join().expect("peer"));
        drop(service);
    }

    /// The server's own capabilities as a formatter.
    fn formats() -> serde_json::Value {
        json!({ "documentFormattingProvider": true })
    }

    #[tokio::test]
    async fn a_format_pass_asks_the_server_about_the_queued_version_and_applies_its_edits() {
        let (root, file) = project("lsp-format-apply");
        let uri = file_uri(&file).expect("file uri");
        let (hands, peer) = Peer::pair();
        let services = LspRuntime::new();
        let service = attach(&services, &root, &config(), hands);
        let peer_uri = uri.clone();
        let driven = std::thread::spawn(move || {
            let mut peer = peer;
            let request = peer.expect_initialize_with(formats());
            assert_eq!(
                request["params"]["capabilities"]["textDocument"]["formatting"]["dynamicRegistration"],
                false,
                "this client formats on request, never through registration"
            );
            peer.expect("initialized");
            let opened = peer.expect("textDocument/didOpen");
            assert_eq!(
                opened["params"]["textDocument"]["text"], "fn main(){}\n",
                "the formatter is asked about the bytes that were just written"
            );
            peer.expect("textDocument/didSave");
            let request = peer.answer_formatting(json!([{
                "range": {
                    "start": { "line": 0, "character": 9 },
                    "end": { "line": 0, "character": 9 }
                },
                "newText": " "
            }]));
            assert_eq!(
                request["params"]["textDocument"]["uri"],
                json!(peer_uri),
                "the request names the document the version was queued for"
            );
            assert_eq!(
                request["params"]["options"]["tabSize"],
                json!(2),
                "the fallback indent width is the 2-space convention"
            );
            assert_eq!(request["params"]["options"]["trimTrailingWhitespace"], true);
            peer
        });

        let ordered = crate::fs::mutate::exclusive();
        let receipts = services.synced(
            "proj",
            &root,
            &[config()],
            &access(),
            &file,
            "fn main(){}\n",
            &ordered,
        );
        assert_eq!(receipts.len(), 1);
        let outcome = services.formatted(
            "proj",
            &root,
            &[config()],
            &access(),
            FormatSource {
                path: &file,
                text: "fn main(){}\n",
            },
            Duration::from_millis(5_000),
            &ordered,
        );
        drop(ordered);
        assert_eq!(
            outcome.text, "fn main() {}\n",
            "the edit is applied to the text the server was shown"
        );
        let report = outcome.format.expect("a formatter ran");
        assert_eq!(report.server, SERVER);
        assert_eq!(report.status, FormatStatus::Formatted);
        assert_eq!(report.error, None);

        drop(driven.join().expect("peer"));
        drop(service);
    }

    #[tokio::test]
    async fn a_formatter_that_changes_nothing_reports_unchanged_and_keeps_the_bytes() {
        let (root, file) = project("lsp-format-unchanged");
        let (hands, peer) = Peer::pair();
        let services = LspRuntime::new();
        let service = attach(&services, &root, &config(), hands);
        let driven = std::thread::spawn(move || {
            let mut peer = peer;
            peer.expect_initialize_with(formats());
            peer.expect("initialized");
            peer.expect("textDocument/didOpen");
            peer.expect("textDocument/didSave");
            peer.answer_formatting(serde_json::Value::Null);
            peer
        });

        let ordered = crate::fs::mutate::exclusive();
        services.synced(
            "proj",
            &root,
            &[config()],
            &access(),
            &file,
            "fn main(){}\n",
            &ordered,
        );
        let outcome = services.formatted(
            "proj",
            &root,
            &[config()],
            &access(),
            FormatSource {
                path: &file,
                text: "fn main(){}\n",
            },
            Duration::from_millis(5_000),
            &ordered,
        );
        drop(ordered);
        assert_eq!(
            outcome.text, "fn main(){}\n",
            "a null answer leaves the document exactly as written"
        );
        assert_eq!(
            outcome.format.expect("a formatter ran").status,
            FormatStatus::Unchanged
        );

        drop(driven.join().expect("peer"));
        drop(service);
    }

    #[tokio::test]
    async fn a_formatter_error_is_reported_and_leaves_the_written_bytes_alone() {
        let (root, file) = project("lsp-format-failed");
        let (hands, peer) = Peer::pair();
        let services = LspRuntime::new();
        let service = attach(&services, &root, &config(), hands);
        let driven = std::thread::spawn(move || {
            let mut peer = peer;
            peer.expect_initialize_with(formats());
            peer.expect("initialized");
            peer.expect("textDocument/didOpen");
            peer.expect("textDocument/didSave");
            peer.refuse_formatting(-32603, "the formatter crashed");
            peer
        });

        let ordered = crate::fs::mutate::exclusive();
        services.synced(
            "proj",
            &root,
            &[config()],
            &access(),
            &file,
            "fn main(){}\n",
            &ordered,
        );
        let outcome = services.formatted(
            "proj",
            &root,
            &[config()],
            &access(),
            FormatSource {
                path: &file,
                text: "fn main(){}\n",
            },
            Duration::from_millis(5_000),
            &ordered,
        );
        drop(ordered);
        assert_eq!(outcome.text, "fn main(){}\n", "the write is not reversed");
        let report = outcome.format.expect("the failing server is named");
        assert_eq!(report.server, SERVER);
        assert_eq!(report.status, FormatStatus::Failed);
        let error = report.error.expect("a failure carries its cause");
        assert_eq!(error.code, ErrorCode::UpstreamError);
        assert_eq!(error.reason(), Some(REASON_LSP_FORMAT_FAILED));
        assert!(error.message.contains("the formatter crashed"), "{error:?}");

        drop(driven.join().expect("peer"));
        drop(service);
    }

    #[tokio::test]
    async fn a_server_without_a_formatter_is_not_asked_and_reports_no_pass() {
        let (root, file) = project("lsp-format-unsupported");
        let (hands, peer) = Peer::pair();
        let services = LspRuntime::new();
        let service = attach(&services, &root, &config(), hands);
        let driven = std::thread::spawn(move || {
            let mut peer = peer;
            // No `documentFormattingProvider`: the client must not spend a round
            // trip finding that out.
            peer.expect_initialize_with(json!({ "textDocumentSync": 1 }));
            peer.expect("initialized");
            peer.expect("textDocument/didOpen");
            peer.expect("textDocument/didSave");
            peer
        });

        let ordered = crate::fs::mutate::exclusive();
        services.synced(
            "proj",
            &root,
            &[config()],
            &access(),
            &file,
            "fn main(){}\n",
            &ordered,
        );
        let outcome = services.formatted(
            "proj",
            &root,
            &[config()],
            &access(),
            FormatSource {
                path: &file,
                text: "fn main(){}\n",
            },
            Duration::from_millis(5_000),
            &ordered,
        );
        drop(ordered);
        assert_eq!(outcome.text, "fn main(){}\n");
        assert_eq!(
            outcome.format, None,
            "no formatter means no report at all, not an empty one"
        );

        drop(driven.join().expect("peer"));
        drop(service);
    }

    #[tokio::test]
    async fn the_first_advertising_server_formats_and_the_next_is_not_asked() {
        let (root, file) = project("lsp-format-order");
        let (silent_hands, silent) = Peer::pair();
        let (formatter_hands, formatter) = Peer::pair();
        let services = LspRuntime::new();
        let _silent = attach(&services, &root, &config(), silent_hands);
        let second_config = second();
        let _service = attach(&services, &root, &second_config, formatter_hands);

        let silent_thread = std::thread::spawn(move || {
            let mut peer = silent;
            peer.expect_initialize_with(serde_json::json!({}));
            peer.expect("initialized");
            peer.expect("textDocument/didOpen");
            peer.expect("textDocument/didSave");
            peer
        });
        let formatter_thread = std::thread::spawn(move || {
            let mut peer = formatter;
            peer.expect_initialize_with(formats());
            peer.expect("initialized");
            peer.expect("textDocument/didOpen");
            peer.expect("textDocument/didSave");
            peer.answer_formatting(json!([{
                "range": {
                    "start": { "line": 0, "character": 0 },
                    "end": { "line": 0, "character": 10 }
                },
                "newText": ""
            }]));
            peer
        });

        let ordered = crate::fs::mutate::exclusive();
        let servers = [config(), second_config];
        services.synced(
            "proj",
            &root,
            &servers,
            &access(),
            &file,
            "fn main(){}\n",
            &ordered,
        );
        let outcome = services.formatted(
            "proj",
            &root,
            &servers,
            &access(),
            FormatSource {
                path: &file,
                text: "fn main(){}\n",
            },
            Duration::from_millis(5_000),
            &ordered,
        );
        drop(ordered);
        assert_eq!(outcome.text, "}\n");
        assert_eq!(
            outcome.format.expect("one formatter").server,
            OTHER,
            "the first server that advertises a formatter owns the pass"
        );

        drop(silent_thread.join().expect("peer"));
        drop(formatter_thread.join().expect("peer"));
    }

    #[tokio::test]
    async fn a_query_for_a_version_that_was_never_queued_is_gone() {
        let (root, file) = project("lsp-query-unknown");
        let (hands, peer) = Peer::pair();
        let services = LspRuntime::new();
        let service = attach(&services, &root, &config(), hands);
        let driven = std::thread::spawn(move || {
            let mut peer = peer;
            peer.expect_initialize();
            peer.expect("initialized");
            assert_eq!(expect_sync(&mut peer, "textDocument/didOpen"), 1);
            peer
        });
        assert_eq!(synced(&services, &root, &file)[0].version, 1);

        // A receipt from before a restart, or a forged one, names a version nothing
        // here queued; waiting for it would wait forever.
        let error = services
            .diagnostics(
                "proj",
                &root,
                &[config()],
                &access(),
                &file,
                Some(9),
                Duration::from_millis(50),
            )
            .await
            .expect_err("unknown version");
        assert_eq!(error.code, ErrorCode::Gone);
        assert_eq!(error.reason(), Some(REASON_STALE_LSP_VERSION));
        drop(driven.join().expect("peer"));
        drop(service);
    }

    #[tokio::test]
    async fn a_superseded_version_is_gone_rather_than_answered_with_a_newer_snapshot() {
        let (root, file) = project("lsp-query-stale");
        let (hands, peer) = Peer::pair();
        let services = LspRuntime::new();
        let service = attach(&services, &root, &config(), hands);
        let driven = std::thread::spawn(move || {
            let mut peer = peer;
            peer.expect_initialize();
            peer.expect("initialized");
            assert_eq!(expect_sync(&mut peer, "textDocument/didOpen"), 1);
            assert_eq!(expect_sync(&mut peer, "textDocument/didChange"), 2);
            peer
        });
        let receipt = synced(&services, &root, &file)[0].clone();
        let newer = synced(&services, &root, &file)[0].clone();
        assert!(newer.version > receipt.version);

        let error = services
            .diagnostics(
                "proj",
                &root,
                &[config()],
                &access(),
                &file,
                Some(receipt.version),
                Duration::from_millis(5_000),
            )
            .await
            .expect_err("superseded");
        assert_eq!(error.code, ErrorCode::Gone);
        assert_eq!(error.reason(), Some(REASON_STALE_LSP_VERSION));
        let data = error.data.expect("structured data");
        assert_eq!(data["version"], receipt.version);
        assert_eq!(data["current"], newer.version);
        drop(driven.join().expect("peer"));
        drop(service);
    }

    #[tokio::test]
    async fn one_version_is_queued_for_every_server_and_each_answers_alone() {
        let (root, file) = project("lsp-fanout");
        let uri = file_uri(&file).expect("file uri");
        let display = path::display(&file);
        let (hands, first) = Peer::pair();
        let (other_hands, other) = Peer::pair();
        let services = LspRuntime::new();
        let _first_service = attach(&services, &root, &config(), hands);
        let second_config = second();
        let service = attach(&services, &root, &second_config, other_hands);

        // The second server answers with its own empty publish; the first says
        // nothing at all.
        let other_uri = uri.clone();
        let driven = std::thread::spawn(move || {
            let mut peer = other;
            peer.expect_initialize();
            peer.expect("initialized");
            let version = expect_sync(&mut peer, "textDocument/didOpen");
            assert_eq!(version, 1, "both servers are handed the same version");
            peer.publish(&other_uri, Some(version), json!([]));
            peer
        });
        let first_thread = std::thread::spawn(move || {
            let mut peer = first;
            peer.expect_initialize();
            peer.expect("initialized");
            let version = expect_sync(&mut peer, "textDocument/didOpen");
            assert_eq!(version, 1);
            peer
        });

        let prepared = service
            .prepare(
                &[config(), second_config.clone()],
                &uri,
                &display,
                &file,
                None,
            )
            .expect("prepare");
        assert_eq!(prepared.version, 1);
        assert_eq!(prepared.entries.len(), 2);

        // The server that published answers with an empty list and no error...
        let answered = service
            .ask(
                &prepared.entries[1],
                &uri,
                &display,
                prepared.version,
                Duration::from_millis(5_000),
            )
            .await
            .expect("an answer");
        assert_eq!(answered.server, OTHER);
        assert_eq!(answered.error, None);
        assert!(answered.diagnostics.is_empty());

        // ...and the one that said nothing carries `timeout` without hiding it.
        let silent = service
            .ask(
                &prepared.entries[0],
                &uri,
                &display,
                prepared.version,
                Duration::from_millis(50),
            )
            .await
            .expect("an entry, not a failed call");
        assert_eq!(silent.server, SERVER);
        assert_eq!(
            silent.error.as_ref().expect("an error").code,
            ErrorCode::Timeout
        );
        assert_eq!(
            silent.error.as_ref().unwrap().reason(),
            Some(REASON_LSP_WAIT_EXPIRED)
        );
        assert!(silent.diagnostics.is_empty());
        drop(driven.join().expect("peer"));
        drop(first_thread.join().expect("peer"));
    }

    #[tokio::test]
    async fn a_pending_query_is_answered_when_the_workspace_stops() {
        let (root, file) = project("lsp-query-stop");
        let uri = file_uri(&file).expect("file uri");
        let (hands, peer) = Peer::pair();
        let services = Arc::new(LspRuntime::new());
        let service = attach(&services, &root, &config(), hands);
        let (ready_send, ready_receive) = std::sync::mpsc::channel();
        let peer_uri = uri.clone();
        let driven = std::thread::spawn(move || {
            let mut peer = peer;
            peer.expect_initialize();
            peer.expect("initialized");
            let version = expect_sync(&mut peer, "textDocument/didOpen");
            peer.publish(&peer_uri, Some(version), json!([]));
            assert_eq!(expect_sync(&mut peer, "textDocument/didChange"), 2);
            ready_send
                .send(())
                .expect("test waits for the ready server");
            // The stop is a polite one: the server is asked, then told to exit.
            let shutdown = peer.expect("shutdown");
            let id = shutdown["id"].clone();
            peer.send(json!({ "jsonrpc": "2.0", "id": id, "result": null }));
            peer.expect("exit");
            peer
        });

        let written = synced(&services, &root, &file);
        let unpublished = synced(&services, &root, &file);
        assert!(unpublished[0].version > written[0].version);
        let waiting = {
            let services = Arc::clone(&services);
            let root = root.clone();
            let file = file.clone();
            tokio::spawn(async move {
                services
                    .diagnostics(
                        "proj",
                        &root,
                        &[config()],
                        &access(),
                        &file,
                        Some(2),
                        Duration::from_secs(10),
                    )
                    .await
            })
        };
        let started = Instant::now();
        while !service.docs.is_waiting(&uri) {
            assert!(
                started.elapsed() < Duration::from_secs(5),
                "the query registers a waiter"
            );
            tokio::task::yield_now().await;
        }
        ready_receive
            .recv_timeout(Duration::from_secs(5))
            .expect("the server initialized and synchronized both versions");
        services.stop_workspace("proj");
        let answer = waiting.await.expect("task").expect("an answer");
        assert_eq!(answer.version, 2);
        assert_eq!(
            answer.servers[0]
                .error
                .as_ref()
                .expect("the stopped server has no diagnostics")
                .code,
            ErrorCode::LspUnavailable
        );
        assert!(answer.servers[0].diagnostics.is_empty());
        assert_eq!(
            services.service_status("proj", SERVER),
            WorkspaceStatus::Stopped
        );
        drop(driven.join().expect("peer"));
        drop(service);
    }

    #[tokio::test]
    async fn a_dead_peer_is_degraded_and_the_next_query_tries_to_start_again() {
        let (root, file) = project("lsp-query-restart");
        let (hands, peer) = Peer::pair();
        let services = LspRuntime::new();
        let service = attach(&services, &root, &config(), hands);
        assert_eq!(service.status(SERVER), WorkspaceStatus::Running);
        drop(peer);

        let started = Instant::now();
        while service.status(SERVER) != WorkspaceStatus::Degraded {
            assert!(
                started.elapsed() < Duration::from_secs(5),
                "a closed peer degrades the service"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(
            services.service_status("proj", SERVER),
            WorkspaceStatus::Degraded
        );
        assert_eq!(
            services.service_status("proj", OTHER),
            WorkspaceStatus::Stopped
        );

        // The configured program is not installed here, so the retry answers with an
        // entry error instead of hanging or pretending a version was queued.
        let answer = services
            .diagnostics(
                "proj",
                &root,
                &[config()],
                &access(),
                &file,
                None,
                Duration::from_millis(50),
            )
            .await
            .expect("an answer with an entry error");
        assert_eq!(answer.servers.len(), 1);
        assert_eq!(
            answer.servers[0].error.as_ref().expect("an error").code,
            ErrorCode::LspUnavailable
        );
        assert!(answer.servers[0].diagnostics.is_empty());
        assert_eq!(service.status(SERVER), WorkspaceStatus::Degraded);
    }

    #[tokio::test]
    async fn nothing_startable_means_no_receipt_and_no_answer() {
        let (root, file) = project("lsp-query-other");
        let services = LspRuntime::new();
        let mut other = config();
        other.name = OTHER.to_string();
        // An entry with no command is configuration this node lists and never runs.
        other.command = None;
        assert!(
            services
                .synced(
                    "proj",
                    &root,
                    &[other.clone()],
                    &access(),
                    &file,
                    "fn main() {}\n",
                    &crate::fs::mutate::exclusive(),
                )
                .is_empty(),
            "an entry this node does not run is never queued"
        );
        assert_eq!(
            services.service_status("proj", OTHER),
            WorkspaceStatus::Stopped
        );
        let error = services
            .diagnostics(
                "proj",
                &root,
                &[other],
                &access(),
                &file,
                None,
                Duration::from_millis(50),
            )
            .await
            .expect_err("no startable server");
        assert_eq!(error.code, ErrorCode::LspUnavailable);
    }

    #[test]
    fn one_workspace_keeps_one_service_and_versions_only_grow() {
        let (root, file) = project("lsp-version-order");
        let services = LspRuntime::new();
        let service = services.workspace("proj", &root, &access());
        let uri = file_uri(&file).expect("uri");
        let display = path::display(&file);
        let mut last = 0;
        for _ in 0..3 {
            let version = service.docs.begin(&uri, &display);
            assert!(version > last, "versions never go backwards");
            last = version;
        }
        assert!(Arc::ptr_eq(
            &service,
            &services.workspace("proj", &root, &access())
        ));
        assert_eq!(service.status(SERVER), WorkspaceStatus::Stopped);
    }

    #[test]
    fn a_file_the_server_does_not_handle_earns_no_receipt() {
        let (root, _) = project("lsp-extension");
        let services = LspRuntime::new();
        let notes = root.join("notes.txt");
        std::fs::write(&notes, "text\n").expect("write");
        assert!(
            services
                .synced(
                    "proj",
                    &root,
                    &[config()],
                    &access(),
                    &notes,
                    "text\n",
                    &crate::fs::mutate::exclusive(),
                )
                .is_empty()
        );
    }

    #[test]
    fn concurrent_writes_queue_versions_in_the_order_their_bytes_landed() {
        let (root, file) = project("lsp-order");
        let uri = file_uri(&file).expect("file uri");
        let (hands, peer) = Peer::pair();
        let services = Arc::new(LspRuntime::new());
        let service = attach(&services, &root, &config(), hands);
        let peer_uri = uri.clone();
        let driven = std::thread::spawn(move || {
            let mut peer = peer;
            peer.expect_initialize();
            peer.expect("initialized");
            let mut seen = Vec::new();
            for index in 0..6 {
                let method = if index == 0 {
                    "textDocument/didOpen"
                } else {
                    "textDocument/didChange"
                };
                let message = peer.expect(method);
                let version = message["params"]["textDocument"]["version"]
                    .as_u64()
                    .expect("a version");
                let text = if index == 0 {
                    message["params"]["textDocument"]["text"]
                        .as_str()
                        .expect("the first text")
                        .to_string()
                } else {
                    message["params"]["contentChanges"][0]["text"]
                        .as_str()
                        .expect("the changed text")
                        .to_string()
                };
                peer.expect("textDocument/didSave");
                seen.push((version, text));
            }
            let _ = peer_uri;
            (seen, peer)
        });

        // Writers take the mutation slot, write their bytes, and queue exactly what
        // is on disk while they still hold it. Nothing else may write in between.
        let mut landed: Vec<(u64, String)> = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..6)
                .map(|index| {
                    let services = Arc::clone(&services);
                    let root = root.clone();
                    let file = file.clone();
                    scope.spawn(move || {
                        let ordered = crate::fs::mutate::exclusive();
                        let text = format!("// writer {index}\n");
                        std::fs::write(&file, &text).expect("write");
                        let on_disk = std::fs::read_to_string(&file).expect("read");
                        let receipts = services.synced(
                            "proj",
                            &root,
                            &[config()],
                            &access(),
                            &file,
                            &on_disk,
                            &ordered,
                        );
                        drop(ordered);
                        (receipts[0].version, on_disk)
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|handle| handle.join().expect("writer"))
                .collect()
        });
        landed.sort();
        let (seen, peer) = driven.join().expect("peer");
        assert_eq!(
            seen.iter()
                .map(|(version, text)| (*version, text.clone()))
                .collect::<Vec<_>>(),
            landed,
            "the order documents are queued in is the order their bytes landed in"
        );
        drop(peer);
        drop(service);
    }

    #[tokio::test]
    async fn a_write_queues_one_version_for_two_servers_which_answer_separately() {
        let (root, file) = project("lsp-two-servers");
        let uri = file_uri(&file).expect("file uri");
        let typescript = LspServer {
            name: "typescript".to_string(),
            command: Some("/nonexistent/typescript-language-server".to_string()),
            args: vec!["--stdio".to_string()],
            file_types: vec![".rs".to_string()],
            language_id: None,
            root_markers: Vec::new(),
            init_options: None,
            settings: None,
        };
        let eslint = LspServer {
            name: OTHER.to_string(),
            ..typescript.clone()
        };
        let (hands, publishing) = Peer::pair();
        let (other_hands, silent) = Peer::pair();
        let services = LspRuntime::new();
        let service = services.workspace("proj", &root, &access());
        service
            .attach(&typescript, hands.reader, hands.writer)
            .expect("attach typescript");
        service
            .attach(&eslint, other_hands.reader, other_hands.writer)
            .expect("attach eslint");

        let receipts = services.synced(
            "proj",
            &root,
            &[typescript.clone(), eslint.clone()],
            &access(),
            &file,
            "fn main() {}\n",
            &crate::fs::mutate::exclusive(),
        );
        assert_eq!(receipts.len(), 2, "both matching servers were queued for");
        assert_eq!(receipts[0].server, "typescript");
        assert_eq!(receipts[1].server, OTHER);
        assert_eq!(
            receipts[0].version, receipts[1].version,
            "one document version is shared by every server"
        );
        let version = receipts[0].version;

        let published_uri = uri.clone();
        let driven = std::thread::spawn(move || {
            let mut peer = publishing;
            peer.expect_initialize();
            peer.expect("initialized");
            assert_eq!(expect_sync(&mut peer, "textDocument/didOpen"), version);
            peer.publish(
                &published_uri,
                Some(version),
                json!([{
                    "range": {
                        "start": { "line": 0, "character": 0 },
                        "end": { "line": 0, "character": 2 }
                    },
                    "message": "from typescript",
                }]),
            );
            peer
        });
        let quiet = std::thread::spawn(move || {
            let mut peer = silent;
            peer.expect_initialize();
            peer.expect("initialized");
            assert_eq!(expect_sync(&mut peer, "textDocument/didOpen"), version);
            // Never publishes: the answer must still name this server.
            peer
        });

        let answer = services
            .diagnostics(
                "proj",
                &root,
                &[typescript.clone(), eslint.clone()],
                &access(),
                &file,
                Some(version),
                Duration::from_millis(200),
            )
            .await
            .expect("both servers are asked");
        assert_eq!(answer.version, version);
        assert_eq!(answer.servers.len(), 2, "declared order is kept");
        assert_eq!(answer.servers[0].server, "typescript");
        assert_eq!(answer.servers[0].error, None);
        assert_eq!(
            answer.servers[0].diagnostics[0]["message"],
            "from typescript"
        );
        assert_eq!(answer.servers[1].server, OTHER);
        assert_eq!(
            answer.servers[1].error.as_ref().expect("no publish").code,
            ErrorCode::Timeout,
            "one silent server is that entry's failure, not the call's"
        );
        assert!(answer.servers[1].diagnostics.is_empty());
        drop(driven.join().expect("peer"));
        drop(quiet.join().expect("peer"));
    }

    /// One `lsp.diagnostics` request as the dispatcher hands it to the streaming
    /// half: a relative deadline and a stop latch, and no events.
    fn diagnostics_task(
        id: &str,
        params: serde_json::Value,
        deadline_ms: u64,
        stop: StopSignal,
    ) -> StreamTask {
        let (out, _events) = tokio::sync::mpsc::channel(8);
        StreamTask {
            request: sigil_protocol::Request {
                id: id.to_string(),
                method: sigil_protocol::METHOD_LSP_DIAGNOSTICS.to_string(),
                params,
                agent: None,
                session: None,
                grant_roots: Some(vec![std::env::temp_dir().to_string_lossy().into_owned()]),
                grant_capabilities: Some(sigil_protocol::ProcessCapability::ALL.to_vec()),
                deadline_ms,
            },
            out,
            stop,
        }
    }

    /// A registered workspace whose configured server is a controlled peer, so the
    /// streaming entry can be driven end to end through the registry.
    fn served(label: &str) -> (PathBuf, Arc<LspRuntime>, Arc<Registry>, Peer) {
        let (root, _file) = project(label);
        std::fs::write(
            root.join(".lsp.json"),
            json!({ "servers": { SERVER: {
                "command": "/nonexistent/rust-analyzer",
                "fileTypes": [".rs"],
            } } })
            .to_string(),
        )
        .expect("write the workspace configuration");
        let registry = Registry::new();
        registry
            .open(
                &sigil_protocol::WorkspaceOpenParams {
                    path: path::display(&root),
                    name: Some("proj".to_string()),
                    direnv: None,
                    timeout_ms: None,
                },
                &DenyRoots::default(),
            )
            .expect("open the workspace");
        let services = Arc::new(LspRuntime::new());
        let (hands, peer) = Peer::pair();
        services
            .workspace("proj", &root, &access())
            .attach(&config(), hands.reader, hands.writer)
            .expect("attach the peer");
        (root, services, Arc::new(registry), peer)
    }

    #[tokio::test]
    async fn the_streaming_entry_answers_a_publish_within_its_deadline() {
        let (root, services, registry, peer) = served("lsp-entry-answer");
        let uri = file_uri(&root.join("src").join("main.rs")).expect("file uri");
        let driven = std::thread::spawn(move || {
            let mut peer = peer;
            peer.expect_initialize();
            peer.expect("initialized");
            let version = expect_sync(&mut peer, "textDocument/didOpen");
            peer.publish(
                &uri,
                Some(version),
                json!([{ "message": "unused", "severity": 2 }]),
            );
            peer
        });
        let task = diagnostics_task(
            "d1",
            json!({ "workspace": "proj", "path": "src/main.rs", "wait_ms": 5_000 }),
            5_000,
            StopSignal::new(),
        );
        let terminal = tokio::time::timeout(
            Duration::from_secs(5),
            super::diagnostics(
                task,
                Arc::clone(&registry),
                Arc::clone(&services),
                Arc::new(DenyRoots::default()),
            ),
        )
        .await
        .expect("the call answers");
        let Terminal::Ok(result) = terminal else {
            panic!("a publish is a successful answer");
        };
        let answer: sigil_protocol::LspDiagnosticsResult =
            serde_json::from_value(result).expect("diagnostics shape");
        assert_eq!(answer.version, 1);
        assert_eq!(answer.servers.len(), 1);
        assert_eq!(answer.servers[0].error, None);
        assert_eq!(answer.servers[0].diagnostics[0]["message"], "unused");
        drop(driven.join().expect("peer"));
        services.stop_workspace("proj");
    }

    #[tokio::test]
    async fn a_long_wait_is_answered_timeout_at_the_request_deadline() {
        // The peer never answers the handshake, so nothing will ever publish: the
        // five-second `wait_ms` must not outlive the request's own 200 ms budget.
        let (_root, services, registry, peer) = served("lsp-entry-deadline");
        let task = diagnostics_task(
            "d1",
            json!({ "workspace": "proj", "path": "src/main.rs", "wait_ms": 5_000 }),
            200,
            StopSignal::new(),
        );
        let started = Instant::now();
        let terminal = tokio::time::timeout(
            Duration::from_secs(2),
            super::diagnostics(
                task,
                Arc::clone(&registry),
                Arc::clone(&services),
                Arc::new(DenyRoots::default()),
            ),
        )
        .await
        .expect("the request deadline is what bounds the call");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "a short deadline must not wait out the longer `wait_ms`"
        );
        let Terminal::Err(error) = terminal else {
            panic!("a missed deadline must not answer diagnostics");
        };
        assert_eq!(error.code, ErrorCode::Timeout);
        assert_eq!(error.reason(), Some("deadline"));
        assert_eq!(error.data.expect("structured data")["deadline_ms"], 200);
        drop(peer);
        services.stop_workspace("proj");
    }

    #[tokio::test]
    async fn a_cancelled_query_answers_cancelled_without_waiting_for_a_publish() {
        let (_root, services, registry, peer) = served("lsp-entry-cancel");
        let stop = StopSignal::new();
        let task = diagnostics_task(
            "d1",
            json!({ "workspace": "proj", "path": "src/main.rs", "wait_ms": 30_000 }),
            30_000,
            stop.clone(),
        );
        let pending = tokio::spawn(super::diagnostics(
            task,
            Arc::clone(&registry),
            Arc::clone(&services),
            Arc::new(DenyRoots::default()),
        ));
        // Let the call reach its wait, then withdraw it the way the loop does.
        tokio::time::sleep(Duration::from_millis(50)).await;
        let started = Instant::now();
        stop.stop();
        let terminal = tokio::time::timeout(Duration::from_secs(2), pending)
            .await
            .expect("a cancel ends the wait")
            .expect("the task finishes");
        assert!(started.elapsed() < Duration::from_secs(2));
        let Terminal::Err(error) = terminal else {
            panic!("a cancelled query answers no diagnostics");
        };
        assert_eq!(error.code, ErrorCode::Cancelled);
        assert_eq!(error.reason(), Some("cancelled"));
        drop(peer);
        services.stop_workspace("proj");
    }

    #[tokio::test]
    async fn a_query_cancelled_before_it_starts_queues_nothing() {
        let (root, services, registry, _peer) = served("lsp-entry-cancel-early");
        let uri = file_uri(&root.join("src").join("main.rs")).expect("file uri");
        let stop = StopSignal::new();
        stop.stop();
        let task = diagnostics_task(
            "d1",
            json!({ "workspace": "proj", "path": "src/main.rs" }),
            5_000,
            stop,
        );
        let terminal = super::diagnostics(
            task,
            Arc::clone(&registry),
            Arc::clone(&services),
            Arc::new(DenyRoots::default()),
        )
        .await;
        let Terminal::Err(error) = terminal else {
            panic!("a withdrawn request answers nothing");
        };
        assert_eq!(error.code, ErrorCode::Cancelled);
        // Nothing was read or queued for a request that never had a caller: no
        // document version, and so no waiter that could outlive it.
        let service = services.workspace("proj", &root, &access());
        assert!(
            service.docs.current(&uri).is_none(),
            "a withdrawn request queues no document version"
        );
        services.stop_workspace("proj");
    }
}
