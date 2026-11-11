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
    ErrorCode, FormatStatus, FsDeleteParams, FsEditParams, FsListParams, FsReadParams,
    FsStatParams, FsWriteParams, JobGetParams, JobKillParams, JobListParams, LspFormat, LspSync,
    METHOD_FS_DELETE, METHOD_FS_EDIT, METHOD_FS_IMAGE, METHOD_FS_LIST, METHOD_FS_READ,
    METHOD_FS_STAT, METHOD_FS_WRITE, METHOD_JOB_GET, METHOD_JOB_KILL, METHOD_JOB_LIST,
    METHOD_LSP_DEFINITION, METHOD_LSP_DIAGNOSTICS, METHOD_LSP_HOVER, METHOD_LSP_REFERENCES,
    METHOD_MCP_CALL, METHOD_MCP_DESCRIBE, METHOD_MCP_LIST, METHOD_MCP_RESOURCE,
    METHOD_MCP_RESOURCES, METHOD_MCP_RESTART, METHOD_MCP_START, METHOD_MCP_STOP,
    METHOD_NODE_DESCRIBE, METHOD_NODE_PING, METHOD_RESULT_LIST, METHOD_RESULT_READ,
    METHOD_RESULT_RELEASE, METHOD_SEARCH_GLOB, METHOD_SEARCH_GREP, METHOD_SHELL_RUN,
    METHOD_SHELL_START, METHOD_WORKSPACE_CLOSE, METHOD_WORKSPACE_LIST, METHOD_WORKSPACE_OPEN,
    METHOD_WORKSPACE_RELOAD, METHOD_WORKSPACE_STATUS, NodeDescribeParams, NodeDescribeResult,
    ProtocolError, REASON_INVALID_PARAMS, REASON_TASK_FAILED, RESULT_PAGE_BYTES, Request, Response,
    ResultInfo, ResultListParams, ResultListResult, ResultReadParams, ResultReadResult,
    ResultReleaseParams, ResultReleaseResult, WeavedToSigil, WorkspaceInfo, WorkspaceListParams,
    WorkspaceListResult, WorkspaceNameParams, WorkspaceOpenParams,
};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinSet;

use crate::authorize;
use crate::config::EnvironmentConfig;
use crate::fs;
use crate::job::JobManager;
use crate::notices::{Notices, Ready};
use crate::observe::Watch;
use crate::search;
use crate::selection::{
    JOB_LIST, RESULT_LIST, RESULT_READ, Selector, WORKSPACE_LIST, select_items,
};
use crate::session::Surface;
use crate::shell::{self, Shells};
use crate::stream::read;
use crate::stream::store::StreamStore;
use crate::workspace::{self, IdleStop, LspRuntime, McpRuntime, Registry, lsp, mcp};

/// High-level capabilities this build answers, as `hello.capabilities` advertises them.
///
/// `node.ping` and `node.describe` are baseline protocol behavior rather than
/// capabilities, so neither is listed. `fs` covers `fs.list` as well as the
/// per-file methods. `shell` is listed even on a node with no shell installed: the
/// capability exists, and `hello.shells` says which shells can actually run.
/// `workspace` says the `workspace.*` family is answered; it does not promise a
/// running LSP or MCP service. `search` says `search.glob` and `search.grep` are
/// answered against a real tree. `lsp` says `lsp.diagnostics` is answered, which is
/// a promise about the method, not about any workspace having started a server.
/// `image` says `fs.image` streams bytes, which `fs` alone does not promise: the
/// rest of `fs.*` is text. `job` says `shell.start` and the `job.*` family are
/// answered by a job table that outlives a single link. `mcp` says the `mcp.*`
/// family is answered, which is a promise about the methods and not about any
/// workspace having started a server.
pub const CAPABILITIES: [&str; 8] = [
    "fs",
    "image",
    "job",
    "lsp",
    "mcp",
    "search",
    "shell",
    "workspace",
];

/// `data.reason` for an id that names no result this caller holds.
pub const REASON_RESULT_UNAVAILABLE: &str = "result_unavailable";
/// `data.reason` for a result shape this node cannot encode for the wire.
pub const REASON_ENCODE_FAILED: &str = "encode_failed";
/// `data.reason` for a request whose relative deadline elapsed.
pub const REASON_DEADLINE: &str = "deadline";

/// The single terminal outcome of one request.
#[derive(Debug, Clone)]
pub enum Terminal {
    Ok(Value),
    Err(ProtocolError),
}

/// What can answer a request. Blocking by design: the dispatcher runs it on the
/// blocking pool, so an implementation may do real filesystem work.
pub trait Backend: Send + Sync {
    /// Answer one request inline. `watch` is this connection's record of what it
    /// has read, which is what an `Observed` precondition is compared against.
    fn execute(&self, request: &Request, watch: &Watch) -> Terminal;

    /// Long-running methods that stream `event` frames and control their own
    /// cleanup. `None` means [`Backend::execute`] owns the request.
    fn stream(&self, task: StreamTask) -> Option<BoxFuture<'static, Terminal>> {
        let _ = task;
        None
    }

    /// End every MCP server that has gone `idle` without an operation, and report
    /// each one so the serving path can announce it.
    ///
    /// The reclamation policy is the node's (`[mcp] idle_ms`), so the threshold is
    /// passed in rather than baked into the backend. A backend with no MCP services
    /// reclaims nothing, which is the default: the serving path can ask any
    /// backend without knowing what it implements.
    fn reclaim_idle(&self, idle: Duration) -> BoxFuture<'static, Vec<IdleStop>> {
        let _ = idle;
        Box::pin(async { Vec::new() })
    }

    /// Take every notice whose coalescing window has elapsed.
    ///
    /// The serving path polls this on its own clock and sends one `notify` frame
    /// per entry. A backend that produces no notices never answers with one, which
    /// is the default: the loop can poll any backend without knowing what it
    /// implements.
    fn drain_notices(&self) -> Vec<Ready> {
        Vec::new()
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
    /// What this connection has read, so a read that streams also feeds the
    /// predicates a later write relies on.
    pub watch: Arc<Watch>,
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

/// The M1 backend plus the workspace registry, its language-server and MCP
/// services and the process-wide job table: `node.ping`, `fs.*`, `shell.run`,
/// `shell.start`, `job.*`, `workspace.*`, `lsp.diagnostics` and the `mcp.*` family.
#[derive(Debug)]
pub struct NodeBackend {
    /// Every result this process wrote, one JSONL file each.
    streams: Arc<StreamStore>,
    shells: Arc<Shells>,
    /// One job table for the whole process. A new link reuses it, so a job started
    /// before a reconnect is still listed, readable and killable afterwards.
    jobs: Arc<JobManager>,
    /// One registry for the whole process. A new link reuses it, so a workspace
    /// opened before a reconnect is still there afterwards.
    workspaces: Arc<Registry>,
    /// The language servers those workspaces have started, one per workspace,
    /// shared by every agent and every link. They belong to the process, so a link
    /// that drops does not stop them.
    lsp: Arc<LspRuntime>,
    /// The MCP servers those workspaces have started, shared the same way and
    /// ending with the process.
    mcp: Arc<McpRuntime>,
    /// Whether `shell.*` may run outside every open workspace.
    global_shell: bool,
    /// Every notice this process is holding, shared with the runtimes that post.
    notices: Arc<Notices>,
    /// This node's registry name, as `node.describe` must confirm it.
    name: String,
    /// The operator's prose, which `node.describe` returns in full.
    description: String,
}

/// What one landed mutation settles to, once its bytes and its servers agree.
struct Settled {
    /// The bytes the file holds now: what was written, or the formatter's result.
    text: String,
    /// The file version of the final bytes, when a second write replaced them.
    version: Option<String>,
    /// Receipts that describe exactly [`Settled::text`].
    receipts: Vec<LspSync>,
    /// The formatting pass that produced those bytes, when one ran.
    format: Option<LspFormat>,
}

impl NodeBackend {
    /// A backend for tests: no name, no description, no direnv, no shell outside
    /// a workspace, and a result directory of its own.
    #[cfg(test)]
    pub fn new(shells: Arc<Shells>) -> Self {
        let streams = StreamStore::open(
            crate::test_support::temp_dir("backend-streams"),
            crate::stream::store::Limits::default(),
        )
        .expect("a result directory");
        Self::with_config(
            String::new(),
            String::new(),
            shells,
            EnvironmentConfig::default(),
            false,
            streams,
        )
    }

    fn with_config(
        name: String,
        description: String,
        shells: Arc<Shells>,
        environment: EnvironmentConfig,
        global_shell: bool,
        streams: Arc<StreamStore>,
    ) -> Self {
        let notices = Notices::new();
        Self {
            streams,
            shells,
            jobs: Arc::new(JobManager::new()),
            workspaces: Arc::new(Registry::with_environment(environment)),
            lsp: Arc::new(LspRuntime::with_notices(Arc::clone(&notices))),
            mcp: Arc::new(McpRuntime::with_notices(Arc::clone(&notices))),
            global_shell,
            notices,
            name,
            description,
        }
    }

    /// The backend a config resolves to: its identity prose, its shells, its
    /// environment, its shell scope, and the result store the serving path opened.
    pub fn from_config(config: &crate::config::Config, streams: Arc<StreamStore>) -> Self {
        let shells = Arc::new(Shells::resolve(&config.shells));
        Self::with_config(
            config.name.clone(),
            config.description.clone(),
            shells,
            config.environment.clone(),
            config.global_shell,
            streams,
        )
    }

    /// Queue one written document for every language server that handles it.
    ///
    /// `ordered` is the mutation slot the caller still holds, which is what makes the
    /// queue order the disk order. Every receipt names the same document version: the
    /// bytes reached the disk once, and each server was handed that one revision.
    ///
    /// Nothing here can fail the write it describes: a path outside every workspace, a
    /// file type no server handles, a workspace without a startable entry, or a program
    /// that cannot be started all answer an empty list, and the caller then sends no
    /// receipt at all.
    fn synced(
        &self,
        workspace: Option<&str>,
        path: &str,
        text: &str,
        ordered: &fs::mutate::Exclusive,
    ) -> Vec<LspSync> {
        let Some(workspace) = workspace else {
            return Vec::new();
        };
        let Ok(root) = self.workspaces.root(workspace) else {
            return Vec::new();
        };
        let Ok(servers) = self.workspaces.lsp_servers(workspace) else {
            return Vec::new();
        };
        let Ok(environment) = self.workspaces.environment(workspace) else {
            return Vec::new();
        };
        self.lsp.synced(
            workspace,
            &root,
            &servers,
            &environment,
            std::path::Path::new(path),
            text,
            ordered,
        )
    }

    /// Bring one landed mutation to its final state inside the caller's slot.
    ///
    /// The order is fixed by the contract: the bytes the caller wrote are queued for
    /// the workspace's servers, then — only when the caller asked for formatting and
    /// a workspace was associated — one formatter is asked about exactly those bytes,
    /// its result is written over the file, and that final version is queued again.
    /// Holding the mutation slot across all four steps is what makes every version a
    /// server sees describe the bytes that were on disk when it was queued.
    ///
    /// A formatter that is absent, unsupported, slow or broken changes nothing that
    /// already succeeded: the original bytes stay on disk, the original receipts stay
    /// valid for them, and the failure travels in the returned report. A final write
    /// that fails for a filesystem reason is treated the same way — the mutation
    /// already happened, and rewriting the file again is a second operation whose
    /// failure is not the first one's.
    #[allow(clippy::too_many_arguments)]
    fn settle(
        &self,
        workspace: Option<&str>,
        display: &str,
        text: &str,
        wants_format: bool,
        allow_lsp: bool,
        budget: Duration,
        watch: &Watch,
        ordered: &fs::mutate::Exclusive,
    ) -> Settled {
        let mut settled = Settled {
            text: text.to_string(),
            version: None,
            receipts: if allow_lsp {
                self.synced(workspace, display, text, ordered)
            } else {
                Vec::new()
            },
            format: None,
        };
        if !wants_format || !allow_lsp {
            return settled;
        }
        let Some(workspace) = workspace else {
            return settled;
        };
        let Ok(root) = self.workspaces.root(workspace) else {
            return settled;
        };
        let Ok(servers) = self.workspaces.lsp_servers(workspace) else {
            return settled;
        };
        let Ok(environment) = self.workspaces.environment(workspace) else {
            return settled;
        };
        let path = std::path::Path::new(display);
        let outcome = self.lsp.formatted(
            workspace,
            &root,
            &servers,
            &environment,
            lsp::FormatSource { path, text },
            budget,
            ordered,
        );
        if outcome.text == settled.text {
            settled.format = outcome.format;
            return settled;
        }
        let params = FsWriteParams {
            path: display.to_string(),
            content: outcome.text.clone(),
            precondition: None,
            workspace: None,
            format: None,
        };
        match fs::mutate::write_ordered(&params, watch, ordered) {
            Ok(rewritten) => {
                // The formatter's result is the document's final revision, so the
                // receipts are re-queued against it rather than carried over from the
                // version that only ever existed mid-pass.
                settled.receipts = self.synced(Some(workspace), display, &outcome.text, ordered);
                settled.text = outcome.text;
                settled.version = Some(rewritten.version);
                settled.format = outcome.format;
            }
            Err(error) => {
                settled.format = outcome.format.map(|report| LspFormat {
                    status: FormatStatus::Failed,
                    error: Some(error),
                    ..report
                });
            }
        }
        settled
    }

    /// Layer the live service statuses over one workspace record.
    ///
    /// The registry reports what was configured; a server that has been started
    /// since is `running`, one that failed or exited is `degraded`, and the workspace
    /// status is the worst of them. An MCP status is only asked of the registration
    /// this record belongs to: a runtime entry left over from a closed or reloaded
    /// generation describes a workspace that no longer exists.
    fn decorate(&self, mut info: WorkspaceInfo) -> WorkspaceInfo {
        for service in &mut info.lsp {
            service.status = self.lsp.service_status(&info.name, &service.server);
        }
        let registration = self.workspaces.identity(&info.name);
        if let Some(registration) = registration {
            for service in &mut info.mcp {
                service.status = self.mcp.status(&info.name, registration, &service.server);
            }
        }
        info.status = workspace::aggregate(&info.lsp, &info.mcp);
        info
    }

    /// Every workspace, with the same overlay `workspace.status` applies.
    fn decorated_list(
        &self,
        params: &WorkspaceListParams,
    ) -> Result<WorkspaceListResult, ProtocolError> {
        let mut listed = self.workspaces.list();
        let items = std::mem::take(&mut listed.workspaces)
            .into_iter()
            .map(|info| self.decorate(info))
            .collect();
        let page = select_items(
            items,
            params.selector.as_deref().unwrap_or_default(),
            WORKSPACE_LIST,
            WORKSPACE_LIST.default_items as usize,
        )?;
        Ok(WorkspaceListResult {
            workspaces: page.items,
            total: page.total,
            truncated: page.truncated,
            next_selector: page.next_selector,
        })
    }
}

impl Backend for NodeBackend {
    fn execute(&self, request: &Request, watch: &Watch) -> Terminal {
        // The only dispatch decision left: this build answers the method at all.
        if authorize::policy_for(&request.method).is_none() {
            return Terminal::Err(authorize::unknown_method(&request.method));
        }
        match request.method.as_str() {
            METHOD_NODE_PING => Terminal::Ok(serde_json::json!({})),
            // The one place the full description leaves this node. `name` is the
            // alias the caller resolved, and it need not equal the name this
            // config declares, so the field is decoded (a request without one is
            // a bad frame) and then answered with the truth: the result names the
            // node that actually answered, which is how a caller routed to the
            // wrong machine sees the difference.
            METHOD_NODE_DESCRIBE => {
                encode(
                    decode::<NodeDescribeParams>(request).map(|_| NodeDescribeResult {
                        name: self.name.clone(),
                        description: self.description.clone(),
                    }),
                )
            }
            METHOD_FS_STAT => encode(decode::<FsStatParams>(request).and_then(|mut params| {
                let explicit = params.workspace.clone();
                params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
                let mut result = fs::stat(&params)?;
                result.workspace = associated(explicit, &self.workspaces, &result.path);
                Ok(result)
            })),
            METHOD_FS_LIST => encode(decode::<FsListParams>(request).and_then(|mut params| {
                let explicit = params.workspace.clone();
                params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
                fs::list::list(&params)
            })),
            METHOD_FS_READ => encode(decode::<FsReadParams>(request).and_then(|mut params| {
                let explicit = params.workspace.clone();
                params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
                let mut result = fs::read(&params, watch)?;
                result.workspace = associated(explicit, &self.workspaces, &result.path);
                Ok(result)
            })),
            // A write, its language-server sync and its formatter pass are one
            // critical section: the version queued for the server is the version
            // whose bytes this call put on disk, and no later write can slip between
            // them. Neither a receipt nor a formatting outcome can fail a mutation
            // that already landed.
            METHOD_FS_WRITE => encode(decode::<FsWriteParams>(request).and_then(|mut params| {
                let explicit = params.workspace.clone();
                params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
                let wants_format = params.format == Some(true);
                let budget = Duration::from_millis(request.deadline_ms);
                let ordered = fs::mutate::exclusive();
                let mut result = fs::mutate::write_ordered(&params, watch, &ordered)?;
                result.workspace = associated(explicit, &self.workspaces, &result.path);
                let settled = self.settle(
                    result.workspace.as_deref(),
                    &result.path,
                    &result.after,
                    wants_format,
                    true,
                    budget,
                    watch,
                    &ordered,
                );
                if let Some(version) = settled.version {
                    result.version = version;
                }
                result.after = settled.text;
                result.lsp = settled.receipts;
                result.format = settled.format;
                Ok(result)
            })),
            METHOD_FS_EDIT => encode(decode::<FsEditParams>(request).and_then(|mut params| {
                let explicit = params.workspace.clone();
                params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
                let wants_format = params.format == Some(true);
                let budget = Duration::from_millis(request.deadline_ms);
                let ordered = fs::mutate::exclusive();
                let mut result = fs::mutate::edit_ordered(&params, watch, &ordered)?;
                result.workspace = associated(explicit, &self.workspaces, &result.path);
                let settled = self.settle(
                    result.workspace.as_deref(),
                    &result.path,
                    &result.after,
                    wants_format,
                    true,
                    budget,
                    watch,
                    &ordered,
                );
                if let Some(version) = settled.version {
                    result.version = version;
                }
                result.after = settled.text;
                result.lsp = settled.receipts;
                result.format = settled.format;
                Ok(result)
            })),
            METHOD_FS_DELETE => {
                encode(decode::<FsDeleteParams>(request).and_then(|mut params| {
                    let explicit = params.workspace.clone();
                    params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
                    // The tree is enumerated, refused or removed under the same
                    // slot a write holds: no mutation of this process can see it
                    // half gone, and none can recreate an entry mid-walk.
                    let ordered = fs::mutate::exclusive();
                    let mut result = fs::delete::delete_ordered(&params, &ordered)?;
                    result.workspace = associated(explicit, &self.workspaces, &result.path);
                    Ok(result)
                }))
            }
            METHOD_WORKSPACE_OPEN => encode(
                decode::<WorkspaceOpenParams>(request)
                    .and_then(|params| {
                        self.workspaces.open_with_deadline(
                            &params,
                            Some(Duration::from_millis(request.deadline_ms)),
                        )
                    })
                    .map(|info| self.decorate(info)),
            ),
            // A closed or reloaded workspace loses the servers the old
            // configuration started; the next matching operation starts one again.
            METHOD_WORKSPACE_CLOSE => {
                encode(decode::<WorkspaceNameParams>(request).and_then(|params| {
                    let closed = self.workspaces.close(&params)?;
                    self.lsp.stop_workspace(&params.name);
                    // Only the registration that was closed ends its MCP servers; a
                    // close that arrives after the name was reopened leaves the new
                    // one's processes alone.
                    self.mcp.closed(&params.name, closed.id);
                    Ok(closed.info)
                }))
            }
            METHOD_WORKSPACE_RELOAD => {
                encode(decode::<WorkspaceNameParams>(request).and_then(|params| {
                    let reloaded = self.workspaces.reload_with_deadline(
                        &params,
                        Some(Duration::from_millis(request.deadline_ms)),
                    )?;
                    self.lsp.stop_workspace(&params.name);
                    // A reload is a new generation: the processes started from the
                    // configuration it replaced belong to the previous one.
                    self.mcp.reloaded(&params.name, reloaded.id);
                    Ok(self.decorate(reloaded.info))
                }))
            }
            METHOD_WORKSPACE_STATUS => encode(
                decode::<WorkspaceNameParams>(request)
                    .and_then(|params| self.workspaces.status(&params))
                    .map(|info| self.decorate(info)),
            ),
            METHOD_WORKSPACE_LIST => encode(
                decode::<WorkspaceListParams>(request)
                    .and_then(|params| self.decorated_list(&params)),
            ),
            METHOD_JOB_LIST => encode(decode::<JobListParams>(request).and_then(|params| {
                let page = select_items(
                    self.jobs.list(),
                    params.selector.as_deref().unwrap_or_default(),
                    JOB_LIST,
                    JOB_LIST.default_items as usize,
                )?;
                Ok(sigil_protocol::JobListResult {
                    jobs: page.items,
                    total: page.total,
                    truncated: page.truncated,
                    next_selector: page.next_selector,
                })
            })),
            METHOD_JOB_GET => encode(
                decode::<JobGetParams>(request)
                    .and_then(|params| self.jobs.get(&params.id))
                    .map(|job| job.snapshot()),
            ),
            METHOD_JOB_KILL => {
                encode(decode::<JobKillParams>(request).and_then(|params| self.jobs.kill(&params)))
            }
            METHOD_RESULT_READ => self.result_read(request),
            METHOD_RESULT_LIST => self.result_list(request),
            METHOD_RESULT_RELEASE => self.result_release(request),
            other => Terminal::Err(authorize::unknown_method(other)),
        }
    }

    fn stream(&self, task: StreamTask) -> Option<BoxFuture<'static, Terminal>> {
        // Streaming is a property of the method, not of its params: an
        // unregistered method is refused here instead of falling through to
        // `execute`, and a method the table does not mark streaming stays with
        // `execute`, which runs the same decision.
        let Some(method) = authorize::policy_for(&task.request.method) else {
            let error = authorize::unknown_method(&task.request.method);
            return Some(Box::pin(async move { Terminal::Err(error) }));
        };
        if !method.streaming {
            return None;
        }
        match task.request.method.as_str() {
            METHOD_SHELL_RUN => Some(shell::run(
                task,
                Arc::clone(&self.shells),
                Arc::clone(&self.workspaces),
                Arc::clone(&self.streams),
                self.global_shell,
            )),
            // A search streams no events but needs the stop latch and the relative
            // deadline: a tree walk cannot be interrupted from `execute`, which has
            // no way to ask whether the request still matters.
            METHOD_SEARCH_GLOB => Some(search::glob(task, Arc::clone(&self.workspaces))),
            METHOD_SEARCH_GREP => Some(search::grep(task, Arc::clone(&self.workspaces))),
            // Diagnostics stream no events but need the stop latch and the relative
            // deadline: `wait_ms` bounds one server's wait inside a call whose
            // overall budget and cancellation are the request's own.
            METHOD_LSP_DIAGNOSTICS => Some(lsp::diagnostics(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.lsp),
            )),
            // Navigation asks only the servers that already hold the document; it
            // starts nothing, so it needs no registry write and no version queue.
            METHOD_LSP_DEFINITION => Some(lsp::definition(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.lsp),
            )),
            METHOD_LSP_REFERENCES => Some(lsp::references(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.lsp),
            )),
            METHOD_LSP_HOVER => Some(lsp::hover(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.lsp),
            )),
            // A background job is spawned and registered inside this short future;
            // its output is not part of this request, so no events are sent.
            METHOD_SHELL_START => Some(shell::start_job(
                task,
                Arc::clone(&self.shells),
                Arc::clone(&self.workspaces),
                Arc::clone(&self.jobs),
                Arc::clone(&self.streams),
                Arc::clone(&self.notices),
                self.global_shell,
            )),
            // The `mcp.*` family talks to a child process and can wait for a
            // handshake, a pagination walk or a tool: every one of them needs the
            // stop latch and the relative deadline, and a dropped call is what makes
            // the SDK send `notifications/cancelled` upstream.
            METHOD_MCP_START => Some(mcp::start(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.mcp),
            )),
            METHOD_MCP_STOP => Some(mcp::stop(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.mcp),
            )),
            METHOD_MCP_RESTART => Some(mcp::restart(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.mcp),
            )),
            METHOD_MCP_LIST => Some(mcp::list(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.mcp),
            )),
            METHOD_MCP_DESCRIBE => Some(mcp::describe(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.mcp),
            )),
            METHOD_MCP_CALL => Some(mcp::call(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.mcp),
                Arc::clone(&self.streams),
            )),
            // Resource pages and reads are upstream calls like a tool call: bounded
            // by the request's deadline, and dropped when the caller withdraws.
            METHOD_MCP_RESOURCES => Some(mcp::resources(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.mcp),
            )),
            METHOD_MCP_RESOURCE => Some(mcp::resource(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.mcp),
                Arc::clone(&self.streams),
            )),
            // The image bytes are the events, so this request owns its stream, its
            // stop latch and its deadline.
            METHOD_FS_IMAGE => Some(fs::image::image(task, Arc::clone(&self.workspaces))),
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

    fn reclaim_idle(&self, idle: Duration) -> BoxFuture<'static, Vec<IdleStop>> {
        let mcp = Arc::clone(&self.mcp);
        Box::pin(async move { mcp.reclaim(idle).await })
    }

    fn drain_notices(&self) -> Vec<Ready> {
        self.notices.ready(std::time::Instant::now())
    }
}

impl NodeBackend {
    /// `result.read`: one page of one stored result.
    ///
    /// The page is rendered by the node ([`crate::stream::read`]), so the caller
    /// never parses a selector, never slices bytes and never learns where the file
    /// is. A read also slides the result's idle clock: the results someone keeps
    /// reading are the ones that survive the janitor.
    fn result_read(&self, request: &Request) -> Terminal {
        let params: ResultReadParams = match decode(request) {
            Ok(params) => params,
            Err(error) => return Terminal::Err(error),
        };
        let agent = request.agent.as_deref();
        let path = match self.streams.resolve(agent, &params.id) {
            Ok(path) => path,
            Err(_) => return Terminal::Err(result_unavailable(&params.id)),
        };
        let selector = params.selector.unwrap_or_default();
        if let Err(error) = Selector::parse(selector.iter().map(String::as_str), RESULT_READ) {
            return Terminal::Err(error.protocol(RESULT_READ.action));
        }
        let max_bytes =
            usize::try_from(params.max_bytes.unwrap_or(RESULT_PAGE_BYTES)).unwrap_or(usize::MAX);
        match read::page(&self.streams, &path, &selector, max_bytes) {
            Ok(page) => {
                self.streams.touch(&path);
                Terminal::Ok(serde_json::json!(ResultReadResult {
                    facts: page.facts(),
                    text: page.text,
                    first_line: page.first_line,
                    last_line: page.last_line,
                    total_lines: page.total_lines,
                    next_selector: page.next_selector,
                    truncated: page.truncated,
                    closed: page.closed,
                }))
            }
            Err(error) if error.kind() == std::io::ErrorKind::InvalidInput => Terminal::Err(
                ProtocolError::new(ErrorCode::BadFrame, error.to_string()).with_data(
                    serde_json::json!({ "reason": REASON_INVALID_PARAMS, "field": "selector" }),
                ),
            ),
            Err(_) => Terminal::Err(result_unavailable(&params.id)),
        }
    }

    /// `result.list`: the results this caller still has on this node.
    fn result_list(&self, request: &Request) -> Terminal {
        let params: ResultListParams = match decode(request) {
            Ok(params) => params,
            Err(error) => return Terminal::Err(error),
        };
        let agent = request.agent.as_deref();
        let results = self.streams.list(agent).unwrap_or_default();
        let items: Vec<ResultInfo> = results
            .into_iter()
            .map(|file| ResultInfo {
                id: file.id,
                bytes: file.bytes,
                lines: file.lines,
                created_s: file.created_s,
                last_read_s: file
                    .modified
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|elapsed| elapsed.as_secs() as i64)
                    .unwrap_or(0),
                closed: file.closed,
            })
            .collect();
        match select_items(
            items,
            params.selector.as_deref().unwrap_or_default(),
            RESULT_LIST,
            RESULT_LIST.default_items as usize,
        ) {
            Ok(page) => encode(Ok(ResultListResult {
                results: page.items,
                total: page.total,
                truncated: page.truncated,
                next_selector: page.next_selector,
            })),
            Err(error) => Terminal::Err(error),
        }
    }

    /// `result.release`: delete one result. Releasing twice is not an error.
    fn result_release(&self, request: &Request) -> Terminal {
        let params: ResultReleaseParams = match decode(request) {
            Ok(params) => params,
            Err(error) => return Terminal::Err(error),
        };
        let agent = request.agent.as_deref();
        let Ok(path) = self.streams.resolve(agent, &params.id) else {
            return Terminal::Ok(serde_json::json!(ResultReleaseResult { released: false }));
        };
        match self.streams.remove(&path) {
            Ok(_) => encode(Ok(ResultReleaseResult { released: true })),
            Err(error) => Terminal::Err(
                ProtocolError::new(
                    ErrorCode::UpstreamError,
                    format!("cannot release result {}: {error}", params.id),
                )
                .with_data(
                    serde_json::json!({ "reason": REASON_RESULT_UNAVAILABLE, "id": params.id }),
                ),
            ),
        }
    }
}

/// `result_unavailable`: the id does not name a result this caller holds.
///
/// It names neither the node nor the agent: an id is only unique inside one agent's
/// results, so "wrong agent" and "expired" must look the same from outside.
pub(crate) fn result_unavailable(id: &str) -> ProtocolError {
    ProtocolError::new(ErrorCode::Gone, format!("no result {id} on this node"))
        .with_data(serde_json::json!({ "reason": REASON_RESULT_UNAVAILABLE, "id": id }))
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
                .with_data(serde_json::json!({ "reason": REASON_ENCODE_FAILED })),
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
        .with_data(serde_json::json!({ "reason": REASON_INVALID_PARAMS, "field": "params" }))
    })
}

/// `timeout` for a request whose relative deadline elapsed.
pub fn deadline_error(deadline: Duration) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::Timeout,
        format!("deadline of {} ms exceeded", deadline.as_millis()),
    )
    .with_data(serde_json::json!({
        "reason": REASON_DEADLINE,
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
    /// What this link has read. One dispatcher is one connection, so this is
    /// dropped when the link is, and a reconnect starts with nothing observed.
    watch: Arc<Watch>,
}

impl Dispatcher {
    pub fn new(
        out: mpsc::Sender<WeavedToSigil>,
        backend: Arc<dyn Backend>,
        watch: Arc<Watch>,
    ) -> Self {
        Self {
            out,
            backend,
            slots: Arc::new(Mutex::new(HashMap::new())),
            tasks: JoinSet::new(),
            watch,
        }
    }

    /// Run one request in the background.
    pub fn spawn(&mut self, request: Request) {
        let stop = StopSignal::new();
        lock(&self.slots).insert(request.id.clone(), stop.clone());
        let backend = Arc::clone(&self.backend);
        let out = self.out.clone();
        let slots = Arc::clone(&self.slots);
        let watch = Arc::clone(&self.watch);
        self.tasks
            .spawn(async move { run(request, backend, out, slots, stop, watch).await });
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
    watch: Arc<Watch>,
) {
    let id = request.id.clone();
    let deadline = Duration::from_millis(request.deadline_ms);

    let terminal = match backend.stream(StreamTask {
        request: request.clone(),
        out: out.clone(),
        stop: stop.clone(),
        watch: Arc::clone(&watch),
    }) {
        // A streaming backend owns its events, its deadline and its cleanup: the
        // dispatcher only asks whether this task still owns the slot.
        Some(streaming) => streaming.await,
        None => {
            let work = tokio::task::spawn_blocking(move || backend.execute(&request, &watch));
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
                        .with_data(serde_json::json!({ "reason": REASON_TASK_FAILED })),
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
mod tests;
