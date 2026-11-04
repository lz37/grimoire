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
    ErrorCode, FormatStatus, FsDeleteParams, FsEditParams, FsReadParams, FsStatParams,
    FsWriteParams, JobGetParams, JobKillParams, LspFormat, LspSync, METHOD_FS_DELETE,
    METHOD_FS_EDIT, METHOD_FS_IMAGE, METHOD_FS_READ, METHOD_FS_STAT, METHOD_FS_WRITE,
    METHOD_JOB_GET, METHOD_JOB_KILL, METHOD_JOB_LIST, METHOD_JOB_OUTPUT, METHOD_LSP_DIAGNOSTICS,
    METHOD_MCP_CALL, METHOD_MCP_DESCRIBE, METHOD_MCP_LIST, METHOD_MCP_RESTART, METHOD_MCP_START,
    METHOD_MCP_STOP, METHOD_NODE_PING, METHOD_SEARCH_GLOB, METHOD_SEARCH_GREP, METHOD_SHELL_RUN,
    METHOD_SHELL_START, METHOD_WORKSPACE_CLOSE, METHOD_WORKSPACE_LIST, METHOD_WORKSPACE_OPEN,
    METHOD_WORKSPACE_RELOAD, METHOD_WORKSPACE_STATUS, ProcessCapability, ProtocolError, Request,
    Response, ShellKind, WeavedToSigil, WorkspaceInfo, WorkspaceNameParams, WorkspaceOpenParams,
};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinSet;

use crate::authorize;
use crate::fs::{self, DenyRoots};
use crate::job::{self, JobManager};
use crate::sandbox::NodePolicy;
use crate::search;
use crate::session::Surface;
use crate::shell::{self, Shells};
use crate::workspace::{self, IdleStop, LspRuntime, McpRuntime, Registry, lsp, mcp};

/// High-level capabilities this build answers, as `hello.capabilities` advertises them.
///
/// `node.ping` is baseline protocol behavior rather than a capability, so it is
/// not listed. `shell` is listed even on a node with no shell installed: the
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

/// The M1 backend plus the workspace registry, its language-server and MCP
/// services and the process-wide job table: `node.ping`, `fs.*`, `shell.run`,
/// `shell.start`, `job.*`, `workspace.*`, `lsp.diagnostics` and the `mcp.*` family.
#[derive(Debug)]
pub struct NodeBackend {
    deny: Arc<DenyRoots>,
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
    /// The node ceiling child processes run under.
    policy: Arc<NodePolicy>,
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
    #[cfg(test)]
    pub fn new(deny: DenyRoots, shells: Arc<Shells>) -> Self {
        Self::with_policy(deny, shells, NodePolicy::default())
    }

    pub fn with_policy(deny: DenyRoots, shells: Arc<Shells>, policy: NodePolicy) -> Self {
        Self {
            deny: Arc::new(deny),
            shells,
            jobs: Arc::new(JobManager::new()),
            workspaces: Arc::new(Registry::with_policy(policy.clone())),
            lsp: Arc::new(LspRuntime::new()),
            mcp: Arc::new(McpRuntime::new()),
            policy: Arc::new(policy),
        }
    }

    /// The backend a config resolves to: its deny roots, its shells and its
    /// execution policy.
    pub fn from_config(config: &crate::config::Config) -> Self {
        let shells = Arc::new(Shells::resolve(&config.shells));
        let available: Vec<_> = ShellKind::ALL
            .into_iter()
            .filter(|shell| shells.path(*shell).is_some())
            .collect();
        let policy = NodePolicy::new(
            config.sandbox.clone(),
            available,
            crate::shell::platform_default(),
        )
        .with_environment(config.environment.clone());
        Self::with_policy(
            DenyRoots::new(config.deny_roots.clone()),
            Arc::clone(&shells),
            policy,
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
        let Ok(access) = self.workspaces.access(workspace) else {
            return Vec::new();
        };
        self.lsp.synced(
            workspace,
            &root,
            &servers,
            &access,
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
    ///
    /// The final write carries the caller's `approval` unchanged: the pass rewrites
    /// the same path the caller just mutated, so a target that was protected and
    /// approved once must not be refused the second time.
    #[allow(clippy::too_many_arguments)]
    fn settle(
        &self,
        workspace: Option<&str>,
        display: &str,
        text: &str,
        wants_format: bool,
        allow_lsp: bool,
        budget: Duration,
        approval: Option<&str>,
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
        let Ok(access) = self.workspaces.access(workspace) else {
            return settled;
        };
        let path = std::path::Path::new(display);
        let outcome = self.lsp.formatted(
            workspace,
            &root,
            &servers,
            &access,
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
            approval: approval.map(str::to_string),
        };
        match fs::mutate::write_ordered(&params, &self.deny, ordered) {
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
    fn decorated_list(&self) -> sigil_protocol::WorkspaceListResult {
        let mut listed = self.workspaces.list();
        listed.workspaces = listed
            .workspaces
            .into_iter()
            .map(|info| self.decorate(info))
            .collect();
        listed
    }
}

impl Backend for NodeBackend {
    fn execute(&self, request: &Request) -> Terminal {
        // One decision, before any handler: the method must be registered, the
        // process capability must be granted, and every path it spells must lie
        // under a root this call declared. The handlers then run under exactly
        // that policy instead of recomputing it.
        let authorized = match authorize::authorize(request, &self.deny) {
            Ok(authorized) => authorized,
            Err(error) => return Terminal::Err(error),
        };
        let policy = &authorized.policy;
        match request.method.as_str() {
            METHOD_NODE_PING => Terminal::Ok(serde_json::json!({})),
            METHOD_FS_STAT => encode(decode::<FsStatParams>(request).and_then(|mut params| {
                let explicit = params.workspace.clone();
                params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
                let mut result = fs::stat(&params, policy)?;
                result.workspace = associated(explicit, &self.workspaces, &result.path);
                Ok(result)
            })),
            METHOD_FS_READ => encode(decode::<FsReadParams>(request).and_then(|mut params| {
                let explicit = params.workspace.clone();
                params.path = routed_path(&self.workspaces, &explicit, &params.path)?;
                let mut result = fs::read(&params, policy)?;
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
                let allow_lsp =
                    authorize::require_capability(request, ProcessCapability::Lsp).is_ok();
                let budget = Duration::from_millis(request.deadline_ms);
                let ordered = fs::mutate::exclusive();
                let mut result = fs::mutate::write_ordered(&params, policy, &ordered)?;
                result.workspace = associated(explicit, &self.workspaces, &result.path);
                let settled = self.settle(
                    result.workspace.as_deref(),
                    &result.path,
                    &result.after,
                    wants_format,
                    allow_lsp,
                    budget,
                    params.approval.as_deref(),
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
                let allow_lsp =
                    authorize::require_capability(request, ProcessCapability::Lsp).is_ok();
                let budget = Duration::from_millis(request.deadline_ms);
                let ordered = fs::mutate::exclusive();
                let mut result = fs::mutate::edit_ordered(&params, policy, &ordered)?;
                result.workspace = associated(explicit, &self.workspaces, &result.path);
                let settled = self.settle(
                    result.workspace.as_deref(),
                    &result.path,
                    &result.after,
                    wants_format,
                    allow_lsp,
                    budget,
                    params.approval.as_deref(),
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
                    let mut result = fs::delete::delete_ordered(&params, policy, &ordered)?;
                    result.workspace = associated(explicit, &self.workspaces, &result.path);
                    Ok(result)
                }))
            }
            METHOD_WORKSPACE_OPEN => encode(
                decode::<WorkspaceOpenParams>(request)
                    .and_then(|params| {
                        self.workspaces.open_with_deadline(
                            &params,
                            policy,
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
                        policy,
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
            METHOD_WORKSPACE_LIST => encode(Ok(self.decorated_list())),
            METHOD_JOB_LIST => encode(Ok(self.jobs.list())),
            METHOD_JOB_GET => encode(
                decode::<JobGetParams>(request)
                    .and_then(|params| self.jobs.get(&params.job_id))
                    .map(|job| job.snapshot()),
            ),
            METHOD_JOB_KILL => {
                encode(decode::<JobKillParams>(request).and_then(|params| self.jobs.kill(&params)))
            }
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
        let policy = match authorize::authorize(&task.request, &self.deny) {
            Ok(authorized) => Arc::new(authorized.policy),
            Err(error) => return Some(Box::pin(async move { Terminal::Err(error) })),
        };
        match task.request.method.as_str() {
            METHOD_SHELL_RUN => Some(shell::run(
                task,
                Arc::clone(&self.shells),
                policy,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.policy),
            )),
            // A search streams no events but needs the stop latch and the relative
            // deadline: a tree walk cannot be interrupted from `execute`, which has
            // no way to ask whether the request still matters.
            METHOD_SEARCH_GLOB => Some(search::glob(task, policy, Arc::clone(&self.workspaces))),
            METHOD_SEARCH_GREP => Some(search::grep(task, policy, Arc::clone(&self.workspaces))),
            // Diagnostics stream no events but need the stop latch and the relative
            // deadline: `wait_ms` bounds one server's wait inside a call whose
            // overall budget and cancellation are the request's own.
            METHOD_LSP_DIAGNOSTICS => Some(lsp::diagnostics(
                task,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.lsp),
                policy,
            )),
            // A background job is spawned and registered inside this short future;
            // its output is not part of this request, so no events are sent.
            METHOD_SHELL_START => Some(shell::start_job(
                task,
                Arc::clone(&self.shells),
                policy,
                Arc::clone(&self.workspaces),
                Arc::clone(&self.jobs),
                Arc::clone(&self.policy),
            )),
            // Output is a read with an optional wait: no events, but the stop latch
            // and the relative deadline both apply.
            METHOD_JOB_OUTPUT => Some(job::output(task, Arc::clone(&self.jobs))),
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
            )),
            // The image bytes are the events, so this request owns its stream, its
            // stop latch and its deadline.
            METHOD_FS_IMAGE => Some(fs::image::image(task, policy, Arc::clone(&self.workspaces))),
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

    use std::path::{Path, PathBuf};

    use sigil_protocol::{FsReadResult, REASON_METHOD_UNKNOWN, WorkspaceInfo, WorkspaceListResult};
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
            grant_roots: Some(vec![std::env::temp_dir().to_string_lossy().into_owned()]),
            grant_capabilities: Some(sigil_protocol::ProcessCapability::ALL.to_vec()),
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

    #[tokio::test]
    async fn ping_succeeds_and_unknown_methods_are_upstream_errors() {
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

        // The streaming entry refuses an unregistered method itself instead of
        // falling through to `execute`.
        let streamed = backend
            .stream(StreamTask {
                request: request("3", "fs.list", serde_json::json!({}), 5_000),
                out: mpsc::channel(4).0,
                stop: StopSignal::new(),
            })
            .expect("an unknown method is answered, not owned by execute");
        let Terminal::Err(error) = streamed.await else {
            panic!("an unknown method must fail");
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
    fn a_request_scopes_fs_to_its_grant_roots() {
        let dir = temp_dir("exec-grant");
        let allowed = dir.join("allowed");
        std::fs::create_dir_all(&allowed).expect("mkdir");
        let inside = allowed.join("a.ts");
        std::fs::write(&inside, "one\n").expect("write");
        let outside = dir.join("b.ts");
        std::fs::write(&outside, "two\n").expect("write");
        let backend = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));

        let mut scoped = request(
            "1",
            METHOD_FS_STAT,
            serde_json::json!({ "path": inside.to_string_lossy() }),
            5_000,
        );
        scoped.grant_roots = Some(vec![allowed.to_string_lossy().into_owned()]);
        assert!(matches!(backend.execute(&scoped), Terminal::Ok(_)));

        scoped.id = "2".to_string();
        scoped.params = serde_json::json!({ "path": outside.to_string_lossy() });
        let Terminal::Err(error) = backend.execute(&scoped) else {
            panic!("a path outside every grant root must fail");
        };
        assert_eq!(error.code.as_str(), "grant_denied");
        assert_eq!(error.reason(), Some("grant_root"));

        // A path-bearing request that forgets its grants is confined to nothing;
        // it must not fall back to the node's configured policy.
        let mut missing = request(
            "3",
            METHOD_FS_STAT,
            serde_json::json!({ "path": outside.to_string_lossy() }),
            5_000,
        );
        missing.grant_roots = None;
        let Terminal::Err(error) = backend.execute(&missing) else {
            panic!("an omitted grant list must deny every target");
        };
        assert_eq!(error.code.as_str(), "grant_denied");

        // An explicitly empty list grants nothing, even for a path the previous
        // request was allowed to see.
        let mut empty = request(
            "4",
            METHOD_FS_STAT,
            serde_json::json!({ "path": inside.to_string_lossy() }),
            5_000,
        );
        empty.grant_roots = Some(Vec::new());
        let Terminal::Err(error) = backend.execute(&empty) else {
            panic!("an empty grant list must deny every target");
        };
        assert_eq!(error.code.as_str(), "grant_denied");
    }

    #[test]
    fn a_request_scopes_workspace_registration_to_its_grant_roots() {
        let dir = temp_dir("exec-grant-workspace");
        let allowed = dir.join("allowed");
        std::fs::create_dir_all(&allowed).expect("mkdir allowed");
        let outside = dir.join("outside");
        std::fs::create_dir_all(&outside).expect("mkdir outside");
        let backend = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));

        let mut open = request(
            "1",
            METHOD_WORKSPACE_OPEN,
            serde_json::json!({ "name": "proj", "path": outside.to_string_lossy() }),
            5_000,
        );
        open.grant_roots = Some(vec![allowed.to_string_lossy().into_owned()]);
        let Terminal::Err(error) = backend.execute(&open) else {
            panic!("a root outside every grant must not open");
        };
        assert_eq!(error.code.as_str(), "grant_denied");
        assert!(
            backend.workspaces.list().workspaces.is_empty(),
            "a refused open must not register the workspace"
        );

        open.params = serde_json::json!({ "name": "proj", "path": allowed.to_string_lossy() });
        let Terminal::Ok(value) = backend.execute(&open) else {
            panic!("a granted root must open");
        };
        let info: WorkspaceInfo = serde_json::from_value(value).expect("workspace shape");
        assert_eq!(info.name, "proj");
        assert_eq!(backend.workspaces.list().workspaces.len(), 1);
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

    /// Every process-start method is refused before its work starts when the call
    /// did not carry the capability — and nothing it would have run has run.
    #[cfg(unix)]
    #[tokio::test]
    async fn process_starts_require_their_process_capabilities() {
        let dir = temp_dir("exec-capability");
        let marker = dir.join("started");
        let touch = format!("touch {}", marker.display());
        let backend = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));
        for (method, params) in [
            (
                METHOD_SHELL_RUN,
                serde_json::json!({
                    "shell": "bash",
                    "command": touch,
                    "workdir": dir.to_string_lossy(),
                    "timeout_ms": 5_000,
                }),
            ),
            (
                METHOD_SHELL_START,
                serde_json::json!({
                    "shell": "bash",
                    "command": touch,
                    "workdir": dir.to_string_lossy(),
                }),
            ),
            (
                METHOD_LSP_DIAGNOSTICS,
                serde_json::json!({ "path": "/tmp/does-not-matter.rs" }),
            ),
            (METHOD_MCP_START, serde_json::json!({ "workspace": "proj" })),
            (
                METHOD_MCP_CALL,
                serde_json::json!({ "workspace": "proj", "server": "srv", "tool": "t" }),
            ),
        ] {
            let mut request = request(method, method, params, 5_000);
            request.grant_capabilities = None;
            let terminal = backend
                .stream(StreamTask {
                    request,
                    out: mpsc::channel(4).0,
                    stop: StopSignal::new(),
                })
                .expect("streams")
                .await;
            let Terminal::Err(error) = terminal else {
                panic!("{method} without its capability must be refused");
            };
            assert_eq!(error.code, ErrorCode::GrantDenied, "{method}");
            assert_eq!(error.reason(), Some("process_not_granted"), "{method}");
        }
        std::thread::sleep(Duration::from_millis(50));
        assert!(!marker.exists(), "a refused call must start nothing");
    }

    /// The table's `streaming` flag is the dispatch contract: exactly those
    /// methods are answered by the stream entry, and each of them is authorized
    /// there before its handler runs.
    #[tokio::test]
    async fn the_streaming_flag_matches_the_stream_entry() {
        let backend = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));
        for (method, policy) in authorize::POLICIES {
            let request = authorize::representative(method);
            authorize::authorize(&request, &backend.deny)
                .unwrap_or_else(|error| panic!("{method} must be admitted: {error:?}"));
            let streaming = backend
                .stream(StreamTask {
                    request,
                    out: mpsc::channel(4).0,
                    stop: StopSignal::new(),
                })
                .is_some();
            assert_eq!(streaming, policy.streaming, "{method} streams");
        }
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

    /// The approval travels through the real dispatcher: a protected write is
    /// refused without it, lands with it, and the result echoes it under the
    /// field name `fs.delete` already uses.
    #[tokio::test]
    async fn a_protected_write_needs_the_approval_the_result_echoes() {
        let dir = temp_dir("exec-approval");
        let path = dir.join("AGENTS.md");
        std::fs::write(&path, "rules\n").expect("seed");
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
            "denied",
            METHOD_FS_WRITE,
            serde_json::json!({ "path": served, "content": "hijacked\n" }),
            10_000,
        ));
        let frame = timeout(Duration::from_secs(5), answers.recv())
            .await
            .expect("refusal answer")
            .expect("frame");
        let Response::Err { id, error } = response(frame) else {
            panic!("an unapproved protected write must be refused");
        };
        assert_eq!(id, "denied");
        assert_eq!(error.code.as_str(), "path_denied");
        assert_eq!(
            std::fs::read_to_string(&path).expect("read file"),
            "rules\n"
        );

        dispatcher.spawn(request(
            "approved",
            METHOD_FS_WRITE,
            serde_json::json!({
                "path": served,
                "content": "approved rules\n",
                "approval": "req-9",
            }),
            10_000,
        ));
        let frame = timeout(Duration::from_secs(5), answers.recv())
            .await
            .expect("approved answer")
            .expect("frame");
        let Response::Ok { id, result } = response(frame) else {
            panic!("an approved protected write must land");
        };
        assert_eq!(id, "approved");
        let written: sigil_protocol::FsWriteResult =
            serde_json::from_value(result).expect("write result shape");
        assert_eq!(written.approved_by.as_deref(), Some("req-9"));
        assert_eq!(
            std::fs::read_to_string(&path).expect("read file"),
            "approved rules\n"
        );
        assert!(
            dispatcher.cancel("approved").is_none(),
            "the slot is settled"
        );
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

    /// A project directory whose `.lsp.json` declares the given server entries.
    ///
    /// The node has no built-in server table, so a fixture that expects a file to be
    /// queued must declare `fileTypes` on the entry it writes; nothing supplies them.
    fn lsp_project(label: &str, servers: serde_json::Value) -> PathBuf {
        let dir = temp_dir(label);
        std::fs::create_dir_all(dir.join("src")).expect("create");
        std::fs::write(
            dir.join(".lsp.json"),
            serde_json::json!({ "servers": servers }).to_string(),
        )
        .expect("write lsp config");
        dir
    }

    fn opened(backend: &NodeBackend, dir: &Path) -> WorkspaceInfo {
        let Terminal::Ok(result) = backend.execute(&request(
            "o",
            METHOD_WORKSPACE_OPEN,
            serde_json::json!({ "path": dir.to_string_lossy() }),
            5_000,
        )) else {
            panic!("open must succeed");
        };
        serde_json::from_value(result).expect("workspace shape")
    }

    /// Run one streaming request to its terminal frame; `lsp.diagnostics` sends no
    /// events, so only the answer matters.
    async fn streamed(backend: &NodeBackend, request: Request) -> Terminal {
        let (out, _events) = mpsc::channel(8);
        backend
            .stream(StreamTask {
                request,
                out,
                stop: StopSignal::new(),
            })
            .expect("a streaming method")
            .await
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn opening_reading_and_running_commands_never_start_a_server() {
        let dir = temp_dir("exec-lsp-noexec");
        std::fs::create_dir_all(dir.join("src")).expect("create");
        std::fs::write(dir.join("src").join("a.rs"), "fn main() {}\n").expect("write");
        let marker = dir.join("started");
        let config = serde_json::json!({
            "rust-analyzer": {
                "command": "sh",
                "args": ["-c", format!("touch {}", marker.display())],
            }
        });
        std::fs::write(
            dir.join(".lsp.json"),
            serde_json::json!({ "servers": config }).to_string(),
        )
        .expect("write lsp config");
        std::fs::write(
            dir.join(".weaved.toml"),
            "version = 1\n[sandbox]\nread = [\".\"]\nwrite = [\".\"]\nshell = \"bash\"\n",
        )
        .expect("write workspace policy");

        let backend = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));
        let info = opened(&backend, &dir);
        assert_eq!(info.lsp[0].server, "rust-analyzer");
        assert_eq!(
            info.lsp[0].status,
            sigil_protocol::WorkspaceStatus::Stopped,
            "opening names the server and starts nothing"
        );

        let served = std::fs::canonicalize(&dir)
            .expect("canonical")
            .join("src")
            .join("a.rs")
            .to_string_lossy()
            .into_owned();
        for (id, method, params) in [
            ("s1", METHOD_FS_STAT, serde_json::json!({ "path": served })),
            (
                "r1",
                METHOD_FS_READ,
                serde_json::json!({ "path": served, "offset": 1, "limit": 10 }),
            ),
            (
                "g1",
                METHOD_SEARCH_GREP,
                serde_json::json!({ "pattern": "fn", "path": served }),
            ),
            (
                "w1",
                METHOD_WORKSPACE_STATUS,
                serde_json::json!({ "name": info.name }),
            ),
        ] {
            assert!(
                matches!(
                    backend.execute(&request(id, method, params, 5_000)),
                    Terminal::Ok(_) | Terminal::Err(_)
                ),
                "{method} answers"
            );
        }
        // A command that really runs does not start a language server either.
        let terminal = backend
            .stream(StreamTask {
                request: request(
                    "c1",
                    METHOD_SHELL_RUN,
                    serde_json::json!({
                        "shell": "bash",
                        "command": "true",
                        "workdir": dir.to_string_lossy(),
                        "timeout_ms": 5_000,
                    }),
                    10_000,
                ),
                out: mpsc::channel(8).0,
                stop: StopSignal::new(),
            })
            .expect("shell.run streams")
            .await;
        assert!(matches!(terminal, Terminal::Ok(_)), "{terminal:?}");

        std::thread::sleep(Duration::from_millis(150));
        assert!(
            !marker.exists(),
            "nothing opened, read or run may execute the configured command"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_successful_write_queues_one_version_per_tracked_file() {
        let dir = lsp_project(
            "exec-lsp-receipt",
            serde_json::json!({ "rust-analyzer": {
                "command": "sleep",
                "args": ["30"],
                "fileTypes": [".rs"],
            } }),
        );
        let backend = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));
        let info = opened(&backend, &dir);

        let mut versions = Vec::new();
        for id in ["w1", "w2"] {
            let Terminal::Ok(result) = backend.execute(&request(
                id,
                METHOD_FS_WRITE,
                serde_json::json!({
                    "path": "src/a.rs",
                    "content": "fn main() {}\n",
                    "workspace": info.name,
                }),
                5_000,
            )) else {
                panic!("a write inside a workspace must succeed");
            };
            let written: sigil_protocol::FsWriteResult =
                serde_json::from_value(result).expect("write shape");
            assert_eq!(written.lsp.len(), 1, "one server handles this file");
            let receipt = &written.lsp[0];
            assert_eq!(receipt.server, "rust-analyzer");
            versions.push(receipt.version);
        }
        assert_eq!(versions, vec![1, 2], "versions are monotonic per document");

        // A write call without the LSP capability still lands but starts no
        // language server: the process gate is not implied by a path grant.
        let marker = dir.join("lsp-started");
        let no_lsp = lsp_project(
            "exec-lsp-no-capability",
            serde_json::json!({ "rust-analyzer": {
                "command": "sh",
                "args": ["-c", format!("touch {}", marker.display())],
                "fileTypes": [".rs"],
            } }),
        );
        let no_lsp = opened(&backend, &no_lsp);
        let mut write = request(
            "w-nocap",
            METHOD_FS_WRITE,
            serde_json::json!({
                "path": "src/a.rs",
                "content": "fn main() {}\n",
                "workspace": no_lsp.name,
            }),
            5_000,
        );
        write.grant_capabilities = None;
        let Terminal::Ok(result) = backend.execute(&write) else {
            panic!("the write itself must still succeed");
        };
        let written: sigil_protocol::FsWriteResult =
            serde_json::from_value(result).expect("write shape");
        assert!(written.lsp.is_empty());
        std::thread::sleep(Duration::from_millis(150));
        assert!(
            !marker.exists(),
            "a path grant cannot start a language server"
        );

        // A file no configured server handles is written and not queued.
        let Terminal::Ok(result) = backend.execute(&request(
            "w3",
            METHOD_FS_WRITE,
            serde_json::json!({
                "path": "notes.txt",
                "content": "text\n",
                "workspace": info.name,
            }),
            5_000,
        )) else {
            panic!("the write must succeed");
        };
        let written: sigil_protocol::FsWriteResult =
            serde_json::from_value(result).expect("write shape");
        assert!(written.lsp.is_empty(), "no server handles .txt");

        // An absolute path outside every workspace is written and not queued.
        let outside = temp_dir("exec-lsp-outside").join("a.rs");
        let Terminal::Ok(result) = backend.execute(&request(
            "w4",
            METHOD_FS_WRITE,
            serde_json::json!({ "path": outside.to_string_lossy(), "content": "fn x() {}\n" }),
            5_000,
        )) else {
            panic!("the write must succeed");
        };
        let written: sigil_protocol::FsWriteResult =
            serde_json::from_value(result).expect("write shape");
        assert_eq!(written.workspace, None);
        assert!(written.lsp.is_empty(), "no workspace, no queue");

        // The status is the live one: one server, shared by both writes.
        let Terminal::Ok(result) = backend.execute(&request(
            "s1",
            METHOD_WORKSPACE_STATUS,
            serde_json::json!({ "name": info.name }),
            5_000,
        )) else {
            panic!("status must answer");
        };
        let status: WorkspaceInfo = serde_json::from_value(result).expect("workspace shape");
        assert_eq!(
            status.lsp[0].status,
            sigil_protocol::WorkspaceStatus::Running
        );
        assert_eq!(status.status, sigil_protocol::WorkspaceStatus::Running);
        assert_eq!(
            backend.lsp.service_status(&info.name, "typescript"),
            sigil_protocol::WorkspaceStatus::Stopped,
            "a server this node does not run is never started"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_write_or_edit_starts_nothing() {
        let dir = temp_dir("exec-lsp-failed");
        std::fs::create_dir_all(dir.join("src")).expect("create");
        let marker = dir.join("started");
        std::fs::write(
            dir.join(".lsp.json"),
            serde_json::json!({
                "servers": {
                    "rust-analyzer": {
                        "command": "sh",
                        "args": ["-c", format!("touch {}", marker.display())],
                    }
                }
            })
            .to_string(),
        )
        .expect("write lsp config");
        let file = dir.join("src").join("a.rs");
        std::fs::write(&file, "one\n").expect("write");

        let backend = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));
        let info = opened(&backend, &dir);

        // A precondition that cannot hold, and an edit that matches nothing, are
        // both failures before anything could be queued.
        for (id, method, params) in [
            (
                "w1",
                METHOD_FS_WRITE,
                serde_json::json!({
                    "path": "src/a.rs",
                    "content": "two\n",
                    "precondition": { "kind": "absent" },
                    "workspace": info.name,
                }),
            ),
            (
                "e1",
                METHOD_FS_EDIT,
                serde_json::json!({
                    "path": "src/a.rs",
                    "old_string": "absent",
                    "new_string": "present",
                    "replace_all": false,
                    "workspace": info.name,
                }),
            ),
        ] {
            assert!(
                matches!(
                    backend.execute(&request(id, method, params, 5_000)),
                    Terminal::Err(_)
                ),
                "{method} must fail"
            );
        }
        std::thread::sleep(Duration::from_millis(150));
        assert!(!marker.exists(), "a failed mutation queues nothing");
        assert_eq!(
            backend.lsp.service_status(&info.name, "rust-analyzer"),
            sigil_protocol::WorkspaceStatus::Stopped
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_missing_server_binary_leaves_the_write_successful_and_reports_degraded() {
        let dir = temp_dir("exec-lsp-missing");
        std::fs::create_dir_all(dir.join("src")).expect("create");
        let program = dir.join("bin").join("rust-analyzer");
        std::fs::write(
            dir.join(".lsp.json"),
            serde_json::json!({
                "servers": { "rust-analyzer": {
                    "command": program.to_string_lossy(),
                    "fileTypes": [".rs"],
                } }
            })
            .to_string(),
        )
        .expect("write lsp config");
        let backend = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));
        let info = opened(&backend, &dir);

        let Terminal::Ok(result) = backend.execute(&request(
            "w1",
            METHOD_FS_WRITE,
            serde_json::json!({
                "path": "src/a.rs",
                "content": "fn main() {}\n",
                "workspace": info.name,
            }),
            5_000,
        )) else {
            panic!("the bytes are on disk whether or not a server can run");
        };
        let written: sigil_protocol::FsWriteResult =
            serde_json::from_value(result).expect("write shape");
        assert!(
            written.lsp.is_empty(),
            "nothing was queued, so there is no receipt"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("src").join("a.rs")).expect("read"),
            "fn main() {}\n"
        );

        let Terminal::Ok(result) = backend.execute(&request(
            "s1",
            METHOD_WORKSPACE_STATUS,
            serde_json::json!({ "name": info.name }),
            5_000,
        )) else {
            panic!("status must answer");
        };
        let status: WorkspaceInfo = serde_json::from_value(result).expect("workspace shape");
        assert_eq!(
            status.lsp[0].status,
            sigil_protocol::WorkspaceStatus::Degraded
        );
        assert_eq!(status.status, sigil_protocol::WorkspaceStatus::Degraded);

        let terminal = streamed(
            &backend,
            request(
                "d1",
                METHOD_LSP_DIAGNOSTICS,
                serde_json::json!({ "path": "src/a.rs", "workspace": info.name }),
                10_000,
            ),
        )
        .await;
        // A server that cannot start is that entry's failure: the call still answers,
        // naming the server and the reason, with no diagnostics for it.
        let Terminal::Ok(result) = terminal else {
            panic!("a whole-call failure would hide the other servers' answers");
        };
        let answer: sigil_protocol::LspDiagnosticsResult =
            serde_json::from_value(result).expect("diagnostics shape");
        assert_eq!(answer.workspace, info.name);
        assert_eq!(answer.servers.len(), 1);
        assert_eq!(answer.servers[0].server, "rust-analyzer");
        assert!(answer.servers[0].diagnostics.is_empty());
        let error = answer.servers[0].error.as_ref().expect("the start failure");
        assert_eq!(error.code, ErrorCode::LspUnavailable);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_close_and_a_reload_stop_the_server_and_a_new_use_starts_another() {
        let dir = lsp_project(
            "exec-lsp-stop",
            serde_json::json!({ "rust-analyzer": {
                "command": "sleep",
                "args": ["30"],
                "fileTypes": [".rs"],
            } }),
        );
        let backend = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));
        let info = opened(&backend, &dir);
        let write = |id: &str| {
            backend.execute(&request(
                id,
                METHOD_FS_WRITE,
                serde_json::json!({
                    "path": "src/a.rs",
                    "content": "fn main() {}\n",
                    "workspace": info.name,
                }),
                5_000,
            ))
        };
        assert!(matches!(write("w1"), Terminal::Ok(_)));
        assert_eq!(
            backend.lsp.service_status(&info.name, "rust-analyzer"),
            sigil_protocol::WorkspaceStatus::Running
        );

        // A reload that takes effect stops the old process; the answer says so.
        let Terminal::Ok(result) = backend.execute(&request(
            "g1",
            METHOD_WORKSPACE_RELOAD,
            serde_json::json!({ "name": info.name }),
            10_000,
        )) else {
            panic!("reload must succeed");
        };
        let reloaded: WorkspaceInfo = serde_json::from_value(result).expect("workspace shape");
        assert_eq!(
            reloaded.lsp[0].status,
            sigil_protocol::WorkspaceStatus::Stopped
        );
        assert_eq!(reloaded.status, sigil_protocol::WorkspaceStatus::Stopped);

        // The next matching write starts one again, from the same configuration.
        assert!(matches!(write("w2"), Terminal::Ok(_)));
        assert_eq!(
            backend.lsp.service_status(&info.name, "rust-analyzer"),
            sigil_protocol::WorkspaceStatus::Running
        );

        // A close stops it too, and the name is gone.
        let Terminal::Ok(_) = backend.execute(&request(
            "c1",
            METHOD_WORKSPACE_CLOSE,
            serde_json::json!({ "name": info.name }),
            10_000,
        )) else {
            panic!("close must succeed");
        };
        assert_eq!(
            backend.lsp.service_status(&info.name, "rust-analyzer"),
            sigil_protocol::WorkspaceStatus::Stopped
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_second_server_runs_for_its_own_file_types_and_a_disabled_one_never_does() {
        let dir = temp_dir("exec-lsp-second");
        std::fs::create_dir_all(dir.join("src")).expect("create");
        let started = dir.join("typescript-started");
        let forbidden = dir.join("disabled-started");
        std::fs::write(
            dir.join(".lsp.json"),
            serde_json::json!({
                "servers": {
                    "typescript": {
                        "command": "sh",
                        "args": [
                            "-c",
                            format!("touch {}; exec sleep 30", started.display()),
                        ],
                        "fileTypes": [".ts"],
                        "languageId": "typescript",
                    },
                    "off": {
                        "disabled": true,
                        "command": "sh",
                        "args": ["-c", format!("touch {}", forbidden.display())],
                        "fileTypes": [".ts"],
                    },
                }
            })
            .to_string(),
        )
        .expect("write lsp config");
        let backend = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));
        let info = opened(&backend, &dir);

        // Any enabled entry whose file types match starts: it is not a built-in table.
        let Terminal::Ok(result) = backend.execute(&request(
            "w1",
            METHOD_FS_WRITE,
            serde_json::json!({
                "path": "src/a.ts",
                "content": "export const a = 1\n",
                "workspace": info.name,
            }),
            5_000,
        )) else {
            panic!("the write must succeed");
        };
        let written: sigil_protocol::FsWriteResult =
            serde_json::from_value(result).expect("write shape");
        assert_eq!(written.lsp.len(), 1, "the matching server queued a version");
        assert_eq!(written.lsp[0].server, "typescript");

        let began = std::time::Instant::now();
        while !started.exists() {
            assert!(
                began.elapsed() < Duration::from_secs(5),
                "the configured command runs for its own file type"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(
            !forbidden.exists(),
            "a disabled entry is not a startable server, whatever its command"
        );
        assert_eq!(
            backend.lsp.service_status(&info.name, "typescript"),
            sigil_protocol::WorkspaceStatus::Running
        );
    }

    /// A server that never answers its handshake, so a query for its document can
    /// only end on the controls the request itself carries.
    #[cfg(unix)]
    fn silent_lsp_project(label: &str) -> PathBuf {
        let dir = lsp_project(
            label,
            serde_json::json!({ "rust-analyzer": {
                "command": "sleep",
                "args": ["30"],
                "fileTypes": [".rs"],
            } }),
        );
        std::fs::write(dir.join("src").join("a.rs"), "fn main() {}\n").expect("write a.rs");
        dir
    }

    /// `wait_ms` bounds one server's wait; the request's own relative deadline
    /// bounds the whole call, so a long wait under a short deadline answers
    /// `timeout` at the deadline instead of outliving it.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_diagnostics_wait_is_bounded_by_the_request_deadline() {
        let dir = silent_lsp_project("exec-lsp-deadline");
        let backend = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));
        let info = opened(&backend, &dir);
        let began = std::time::Instant::now();
        let terminal = streamed(
            &backend,
            request(
                "d1",
                METHOD_LSP_DIAGNOSTICS,
                serde_json::json!({
                    "path": "src/a.rs",
                    "workspace": info.name,
                    "wait_ms": 5_000,
                }),
                150,
            ),
        )
        .await;
        assert!(
            began.elapsed() < Duration::from_secs(2),
            "the deadline bounds the whole call; wait_ms only bounds one wait"
        );
        let Terminal::Err(error) = terminal else {
            panic!("a missed deadline must not answer diagnostics");
        };
        assert_eq!(error.code, ErrorCode::Timeout);
        assert_eq!(error.reason(), Some("deadline"));
        assert_eq!(error.data.expect("data")["deadline_ms"], 150);
    }

    /// A withdrawn query stops waiting at once and keeps quiet: the loop that
    /// cancelled it owns the one `cancelled` frame.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_cancelled_diagnostics_request_is_answered_by_the_cancel_only() {
        let dir = silent_lsp_project("exec-lsp-cancel");
        let backend = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));
        let info = opened(&backend, &dir);
        let (out, mut answers) = mpsc::channel(8);
        let mut dispatcher = Dispatcher::new(out, Arc::new(backend));
        dispatcher.spawn(request(
            "d1",
            METHOD_LSP_DIAGNOSTICS,
            serde_json::json!({
                "path": "src/a.rs",
                "workspace": info.name,
                "wait_ms": 30_000,
            }),
            30_000,
        ));

        // Let the call reach its wait, then withdraw it the way the loop does.
        tokio::time::sleep(Duration::from_millis(100)).await;
        let began = std::time::Instant::now();
        let stop = dispatcher.cancel("d1").expect("a live request");
        stop.stop();
        assert!(
            timeout(Duration::from_millis(600), answers.recv())
                .await
                .is_err(),
            "a cancelled query must not also answer with its own result"
        );
        assert!(
            began.elapsed() < Duration::from_secs(2),
            "a cancel ends the wait instead of running it out"
        );
        assert!(dispatcher.cancel("d1").is_none(), "settled exactly once");
    }

    /// The `mcp.*` family is answered by the streaming path, names the configured
    /// servers, and starts nothing by itself.
    #[cfg(unix)]
    #[tokio::test]
    async fn mcp_methods_are_streamed_and_start_nothing_on_their_own() {
        let dir = temp_dir("exec-mcp");
        let marker = dir.join("started");
        std::fs::write(
            dir.join(".mcp.json"),
            serde_json::json!({
                "mcpServers": {
                    "filesystem": {
                        "command": "sh",
                        "args": ["-c", format!("touch {}", marker.display())],
                    }
                }
            })
            .to_string(),
        )
        .expect("write mcp config");

        let backend = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));
        let info = opened(&backend, &dir);
        assert_eq!(info.mcp[0].server, "filesystem");
        assert_eq!(
            info.mcp[0].status,
            sigil_protocol::WorkspaceStatus::Stopped,
            "opening names the server and starts nothing"
        );
        assert_eq!(info.status, sigil_protocol::WorkspaceStatus::Stopped);

        // Listing a configured but stopped server is `mcp_unavailable`: the method
        // never starts one.
        let terminal = streamed(
            &backend,
            request(
                "l1",
                METHOD_MCP_LIST,
                serde_json::json!({ "workspace": info.name }),
                5_000,
            ),
        )
        .await;
        let Terminal::Err(error) = terminal else {
            panic!("listing a stopped server must fail: {terminal:?}");
        };
        assert_eq!(error.code.as_str(), "mcp_unavailable");

        // An unknown selection is a broken request naming the servers that exist.
        let terminal = streamed(
            &backend,
            request(
                "s1",
                METHOD_MCP_START,
                serde_json::json!({ "workspace": info.name, "servers": ["nope"] }),
                5_000,
            ),
        )
        .await;
        let Terminal::Err(error) = terminal else {
            panic!("an unknown server must fail: {terminal:?}");
        };
        assert_eq!(error.code.as_str(), "bad_frame");
        assert_eq!(
            error.data.expect("structured data")["known"],
            serde_json::json!(["filesystem"])
        );

        // Stopping what is not running is the state the caller asked for.
        let Terminal::Ok(value) = streamed(
            &backend,
            request(
                "s2",
                METHOD_MCP_STOP,
                serde_json::json!({ "workspace": info.name }),
                5_000,
            ),
        )
        .await
        else {
            panic!("an idempotent stop must succeed");
        };
        let stopped: sigil_protocol::McpLifecycleResult =
            serde_json::from_value(value).expect("lifecycle shape");
        assert_eq!(
            stopped.servers[0].status,
            sigil_protocol::WorkspaceStatus::Stopped
        );

        assert!(
            !marker.exists(),
            "no mcp method may run a configured command without a start"
        );

        // Closing the workspace forgets the name; the registry has no live state
        // left to describe.
        assert!(matches!(
            backend.execute(&request(
                "w1",
                METHOD_WORKSPACE_CLOSE,
                serde_json::json!({ "name": info.name }),
                5_000,
            )),
            Terminal::Ok(_)
        ));
        assert!(backend.workspaces.identity(&info.name).is_none());
    }

    /// A real child process is started by `mcp.start`, and one that cannot speak
    /// the protocol is reported per server instead of failing the call.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_real_child_that_cannot_handshake_is_one_servers_failure() {
        let dir = temp_dir("exec-mcp-real");
        std::fs::write(
            dir.join(".mcp.json"),
            serde_json::json!({
                "mcpServers": {
                    "broken": { "command": "sh", "args": ["-c", "exit 1"] }
                }
            })
            .to_string(),
        )
        .expect("write mcp config");

        let backend = NodeBackend::new(DenyRoots::default(), Arc::new(Shells::detect()));
        let info = opened(&backend, &dir);
        let Terminal::Ok(value) = streamed(
            &backend,
            request(
                "s1",
                METHOD_MCP_START,
                serde_json::json!({ "workspace": info.name }),
                5_000,
            ),
        )
        .await
        else {
            panic!("starting a broken server is a per-server outcome");
        };
        let started: sigil_protocol::McpLifecycleResult =
            serde_json::from_value(value).expect("lifecycle shape");
        assert_eq!(
            started.servers[0].status,
            sigil_protocol::WorkspaceStatus::Degraded
        );
        assert_eq!(
            started.servers[0]
                .error
                .as_ref()
                .and_then(sigil_protocol::ProtocolError::reason),
            Some("mcp_start_failed")
        );

        let Terminal::Ok(value) = backend.execute(&request(
            "w1",
            METHOD_WORKSPACE_STATUS,
            serde_json::json!({ "name": info.name }),
            5_000,
        )) else {
            panic!("status must succeed");
        };
        let status: WorkspaceInfo = serde_json::from_value(value).expect("workspace shape");
        assert_eq!(
            status.mcp[0].status,
            sigil_protocol::WorkspaceStatus::Degraded,
            "the workspace reports the failure it owns"
        );
        assert_eq!(status.status, sigil_protocol::WorkspaceStatus::Degraded);
    }
}
