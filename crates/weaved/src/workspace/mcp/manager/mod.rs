//! The process-wide MCP server instances, and the six operations `mcp.*` has on
//! them.
//!
//! One runtime for the whole process, one entry per workspace *registration*, and
//! one slot per configured server name:
//!
//! * **Nothing starts by itself.** Opening a workspace reads configuration and
//!   names servers; only `mcp.start` and `mcp.restart` run a program, and only
//!   `mcp.stop` ends one. `mcp.list`, `mcp.describe` and `mcp.call` never start
//!   anything, so a typo in a tool name cannot become a process.
//! * **A catalog belongs to one process.** It is created with the instance and
//!   dropped with it, so a restarted or replaced server cannot answer from the
//!   previous process's enumeration, and `tools/list_changed` clears it.
//! * **Transitions are serialized per server, not globally.** A start holds that
//!   server's transition lock across the handshake and never a map lock, so two
//!   agents starting two different servers in one workspace do not wait for each
//!   other, and a slow handshake cannot block `workspace.list`.
//! * **An entry is bound to one registration, and an ended registration stays
//!   ended.** A close or a reload records the generation it ended; a start that
//!   read the workspace before that can no longer create an entry, and a handshake
//!   still in flight is abandoned rather than installed. Nothing a late request
//!   does can bring back a process that no name addresses.
//!
//! Every operation runs inside the caller's request, so the request's relative
//! deadline and its cancel latch bound a handshake, a pagination walk, a describe
//! and a call alike; a cancelled call is dropped, and the SDK sends
//! `notifications/cancelled` for it without this module composing a frame.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use futures_util::future::BoxFuture;
use process_wrap::tokio::ChildWrapper;
use rmcp::model::{
    CallToolRequest, CallToolRequestParams, CallToolResult, CancelledNotificationParam,
    ClientRequest, ContentBlock, ReadResourceRequestParams, RequestId, ResourceContents,
    ServerResult,
};
use rmcp::service::{
    Peer, PeerRequestOptions, RequestHandle, RoleClient, RunningService, ServiceError,
};
use serde_json::{Map, Value, json};
use sigil_protocol::{
    ErrorCode, FactPartKind, McpResourceContents, McpResourceResult, McpServerResources,
    McpServerState, McpServerTools, McpToolSummary, ProtocolError, REASON_SELECTOR_UNSUPPORTED,
    WorkspaceStatus,
};
use tokio::sync::watch;

use crate::notices::{NoticeContext, Notices};
use crate::selection::{
    MCP_LIST, MCP_RESOURCE_TEXT, MCP_RESOURCES, Selector, TextPage, read_text, select_items,
};
use crate::stream::read::DEFAULT_PAGE_BYTES;

use super::catalog::{Catalog, ResourceSnapshot, Resources};
use super::client::{self, Started, ToolClient};
use super::config::McpServer;
use super::tap::Tap;
use super::{
    Block, CallAnswer, IdleStop, McpWorkspace, REASON_MCP_CALL_FAILED, REASON_MCP_CATALOG_CHANGED,
    REASON_MCP_ENCODE_FAILED, REASON_MCP_FRAME_UNAVAILABLE, REASON_MCP_IDLE_STOPPED,
    REASON_MCP_LIST_FAILED, REASON_MCP_NOT_LISTED, REASON_MCP_RESOURCE_FAILED,
    REASON_MCP_RESOURCES_FAILED, REASON_MCP_STOP_INCOMPLETE, REASON_MCP_STOPPED,
    REASON_MCP_UNKNOWN_TOOL, REASON_MCP_UNSUPPORTED, REASON_STALE_REGISTRATION, ResourceAnswer,
};

/// How long one stop waits for a child to end before it settles for cancellation.
pub const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

/// How many times one enumeration may restart because the upstream kept
/// invalidating its catalog. Beyond this the answer is returned without being
/// published, so a later describe cannot mistake it for current.
const LIST_ATTEMPTS: u32 = 3;

/// The way one server is started.
///
/// Production is [`client::connect`]; the tests substitute a controlled in-process
/// peer, and nothing else about this module changes. The catalog and the tap are
/// created by this module, so a started connection always publishes into the
/// catalog of the instance it belongs to.
pub(crate) type Connect = Arc<
    dyn Fn(
            McpServer,
            PathBuf,
            Arc<Catalog>,
            Arc<Resources>,
            Arc<Tap>,
            NoticeContext,
            BTreeMap<String, String>,
        ) -> BoxFuture<'static, Result<Started, ProtocolError>>
        + Send
        + Sync,
>;

/// Where an `env` placeholder is resolved from.
pub(crate) type Env = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// Every workspace's MCP services, keyed by workspace name.
pub struct McpRuntime {
    book: Mutex<Book>,
    env: Env,
    connect: Connect,
    /// Where a catalog invalidation's notice goes.
    notices: Arc<crate::notices::Notices>,
}

/// The runtime's registry: live entries, and the highest generation it was told to
/// end for each name.
#[derive(Default)]
struct Book {
    entries: BTreeMap<String, Arc<WorkspaceMcp>>,
    /// Registration ids the runtime was told to end. Ids are monotonic per process,
    /// so everything at or below this one is dead for that name.
    ended: BTreeMap<String, u64>,
}

impl std::fmt::Debug for McpRuntime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let book = self.lock();
        f.debug_struct("McpRuntime")
            .field("workspaces", &book.entries.keys().collect::<Vec<_>>())
            .field("ended", &book.ended)
            .finish()
    }
}

impl Default for McpRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl McpRuntime {
    /// A process with no server started, reporting into a hub nobody reads.
    pub fn new() -> Self {
        Self::with_parts(Self::process_connect(), Self::process_env())
    }

    /// A process whose servers report catalog changes into `notices`.
    pub fn with_notices(notices: Arc<crate::notices::Notices>) -> Self {
        Self::with_notices_and_parts(Self::process_connect(), Self::process_env(), notices)
    }

    /// A runtime whose spawner and environment are supplied.
    ///
    /// [`McpRuntime::new`] passes the real ones; the behaviour tests pass a fixture
    /// so a handshake, a pagination walk and a cancel are reproducible without a
    /// child process on the host.
    pub(crate) fn with_parts(connect: Connect, env: Env) -> Self {
        Self::with_notices_and_parts(connect, env, crate::notices::Notices::new())
    }

    /// A runtime whose spawner, environment and notice hub are supplied.
    pub(crate) fn with_notices_and_parts(
        connect: Connect,
        env: Env,
        notices: Arc<crate::notices::Notices>,
    ) -> Self {
        Self {
            book: Mutex::new(Book::default()),
            env,
            connect,
            notices,
        }
    }

    fn process_connect() -> Connect {
        Arc::new(
            |server: McpServer,
             root: PathBuf,
             catalog: Arc<Catalog>,
             resources: Arc<Resources>,
             tap: Arc<Tap>,
             notice: NoticeContext,
             env: BTreeMap<String, String>| {
                Box::pin(async move {
                    client::connect(&server, &root, catalog, resources, tap, notice, &env).await
                })
            },
        )
    }

    fn process_env() -> Env {
        Arc::new(|name: &str| std::env::var(name).ok())
    }

    /// Start every selected server. An already running server is left running.
    ///
    /// A registration a close or a reload ended cannot be started again: the answer
    /// is `ws_unknown`, because the name the caller used no longer describes it.
    pub async fn start(
        &self,
        workspace: &McpWorkspace,
        selected: &[&McpServer],
    ) -> Result<Vec<McpServerState>, ProtocolError> {
        self.lifecycle(workspace, selected, Lifecycle::Start).await
    }

    /// Stop every selected server. A server that is not running stays stopped.
    pub async fn stop(
        &self,
        workspace: &McpWorkspace,
        selected: &[&McpServer],
    ) -> Result<Vec<McpServerState>, ProtocolError> {
        let mut states = Vec::with_capacity(selected.len());
        for config in selected {
            let slot = self.slot_for(workspace, &config.name)?;
            states.push(match slot {
                Some(slot) => slot.stop(config).await,
                // Nothing of this registration is running, which is the state the
                // caller asked for.
                None => state(&config.name, WorkspaceStatus::Stopped, None),
            });
        }
        Ok(states)
    }

    /// Replace every selected server with a fresh process, whatever state it is in.
    pub async fn restart(
        &self,
        workspace: &McpWorkspace,
        selected: &[&McpServer],
    ) -> Result<Vec<McpServerState>, ProtocolError> {
        self.lifecycle(workspace, selected, Lifecycle::Restart)
            .await
    }

    async fn lifecycle(
        &self,
        workspace: &McpWorkspace,
        selected: &[&McpServer],
        which: Lifecycle,
    ) -> Result<Vec<McpServerState>, ProtocolError> {
        // Selecting no server is a successful request that changes nothing, so it
        // does not even create an entry.
        if selected.is_empty() {
            return Ok(Vec::new());
        }
        let (entry, stale) = self.entry(workspace)?;
        if let Some(stale) = stale {
            stale.close_all().await;
        }
        let mut states = Vec::with_capacity(selected.len());
        for config in selected {
            let state = match which {
                Lifecycle::Start => entry.start(config, &*self.env, &self.connect).await?,
                Lifecycle::Restart => entry.restart(config, &*self.env, &self.connect).await?,
            };
            states.push(state);
        }
        Ok(states)
    }

    /// Enumerate every selected server's catalog, requiring all of them to be
    /// running.
    ///
    /// One walk per server at a time: a catalog is one server's answer, and a second
    /// concurrent walk would only interleave two enumerations of the same list.
    pub async fn list(
        &self,
        workspace: &McpWorkspace,
        selected: &[&McpServer],
        selector: Option<&[String]>,
    ) -> Result<Vec<McpServerTools>, ProtocolError> {
        // Every selected server is claimed before the first walk starts, so a
        // server whose answer will be part of this result cannot be reclaimed
        // halfway through producing it.
        let mut claims = Vec::with_capacity(selected.len());
        for config in selected {
            claims.push((*config, self.enter(workspace, config)?));
        }
        let mut servers = Vec::with_capacity(claims.len());
        for (config, active) in claims {
            let _walk = active.instance().walk.lock().await;
            let tools = if selector.is_some() {
                active
                    .instance()
                    .catalog
                    .snapshot()
                    .ok_or_else(|| not_listed(workspace, config))?
            } else {
                enumerate(active.instance(), config).await?
            };
            let page = select_items(
                tools,
                selector.unwrap_or_default(),
                MCP_LIST,
                MCP_LIST.default_items as usize,
            )?;
            servers.push(McpServerTools {
                server: config.name.clone(),
                tools: page
                    .items
                    .into_iter()
                    .map(|tool| tool_summary(&tool))
                    .collect(),
                total: page.total,
                truncated: page.truncated,
                next_selector: page.next_selector,
            });
        }
        Ok(servers)
    }

    /// One tool's own JSON, from the catalog this server last enumerated.
    ///
    /// This does not enumerate: a server that was never listed, or whose
    /// `tools/list_changed` invalidated the catalog, answers `mcp_unavailable`
    /// rather than making this call a hidden `mcp.list`.
    pub async fn describe(
        &self,
        workspace: &McpWorkspace,
        config: &McpServer,
        name: &str,
    ) -> Result<Value, ProtocolError> {
        let active = self.enter(workspace, config)?;
        let instance = active.instance();
        let Some(tools) = instance.catalog.snapshot() else {
            return Err(not_listed(workspace, config));
        };
        let Some(tool) = tools
            .iter()
            .find(|tool| tool.get("name").and_then(Value::as_str) == Some(name))
        else {
            return Err(unknown_tool(workspace, config, name, &tools));
        };
        Ok(tool.clone())
    }

    /// Run one tool and answer with the upstream's own result object.
    ///
    /// No catalog is consulted, so a tool the server added since the last list is
    /// callable. A tool-level `isError` result is a successful call: it is the
    /// upstream's answer, not a transport failure. Input-required and task results
    /// are not driven further; they are reported as unsupported upstream answers.
    ///
    /// The typed result decides that the call completed; the recorded frame decides
    /// what the caller sees, so a field this crate has never heard of — or an
    /// `content` member the server never wrote — reaches the caller exactly as the
    /// server sent it.
    pub async fn call(
        &self,
        workspace: &McpWorkspace,
        config: &McpServer,
        name: &str,
        arguments: Map<String, Value>,
    ) -> Result<CallAnswer, ProtocolError> {
        // The claim is held until the call settles, so a server with a call in
        // flight is never reclaimed and its caller always gets an answer.
        let active = self.enter(workspace, config)?;
        let instance = active.instance();
        let request = ClientRequest::CallToolRequest(CallToolRequest::new(
            CallToolRequestParams::new(name.to_string()).with_arguments(arguments),
        ));
        let handle = instance
            .peer
            .send_cancellable_request(request, PeerRequestOptions::no_options())
            .await
            .map_err(|error| {
                client::service_failure(REASON_MCP_CALL_FAILED, &config.name, &error)
            })?;
        // The SDK's own request id is this call's identity: the recorded answer is
        // looked up by it, never by the tool name or the arguments.
        let id = handle.id.clone();
        let reply = answer(&instance.peer, handle).await.map_err(|error| {
            client::service_failure(REASON_MCP_CALL_FAILED, &config.name, &error)
        })?;
        match reply {
            ServerResult::CallToolResult(result) => {
                let result_frame = recorded_call(&instance.tap, &id, &config.name)?;
                Ok(CallAnswer {
                    result: result_frame,
                    blocks: call_blocks(&result),
                })
            }
            ServerResult::InputRequiredResult(_) => {
                Err(unsupported(workspace, config, name, "input_required"))
            }
            ServerResult::CreateTaskResult(_) => Err(unsupported(workspace, config, name, "task")),
            other => Err(unsupported(
                workspace,
                config,
                name,
                &format!("unrecognized answer {other:?}"),
            )),
        }
    }

    /// The live status of one configured server, for the workspace wire shape.
    ///
    /// A server this runtime has never started is `stopped`; one whose process is
    /// connected is `running`; one that failed to start or exited on its own is
    /// `degraded`.
    pub fn status(&self, workspace: &str, registration: u64, server: &str) -> WorkspaceStatus {
        let entry = self.lock().entries.get(workspace).cloned();
        match entry {
            Some(entry) if entry.registration == registration => entry.status(server),
            _ => WorkspaceStatus::Stopped,
        }
    }

    /// End every running server that has gone `idle` or longer without an
    /// operation, and report each one so the node can announce it.
    ///
    /// The threshold is the caller's, because it is a policy of the process
    /// ([`crate::config::McpConfig`]) rather than of a workspace. A server with an
    /// operation in flight is skipped: its caller is still waiting for an answer.
    /// Registrations that ended concurrently contribute nothing, because ending a
    /// generation already took their instances.
    pub async fn reclaim(&self, idle: Duration) -> Vec<IdleStop> {
        if idle.is_zero() {
            return Vec::new();
        }
        let now = tokio::time::Instant::now();
        // Snapshot the entries and release the map lock: ending a server awaits.
        let entries: Vec<Arc<WorkspaceMcp>> = self.lock().entries.values().cloned().collect();
        let mut stopped = Vec::new();
        for entry in entries {
            stopped.extend(entry.reclaim(idle, now).await);
        }
        stopped
    }

    /// `workspace.close`: the registration that left the registry ends its servers.
    ///
    /// A close that arrives after the same name was reopened ends nothing of the
    /// newer registration, because the name is not the identity; and the closed
    /// generation stays closed, so a start that was already under way cannot
    /// resurrect a process no name addresses.
    pub fn closed(&self, workspace: &str, registration: u64) {
        let entry = {
            let mut book = self.lock();
            let ended = book
                .ended
                .entry(workspace.to_string())
                .or_insert(registration);
            *ended = (*ended).max(registration);
            let matching = book
                .entries
                .get(workspace)
                .is_some_and(|entry| entry.registration == registration);
            if matching {
                book.entries.remove(workspace)
            } else {
                None
            }
        };
        if let Some(entry) = entry {
            entry.cancel_all();
        }
    }

    /// `workspace.reload`: the servers of every older registration end.
    ///
    /// A reload is a new generation with a new configuration; the previous one's
    /// processes were started from entries that no longer describe the workspace.
    /// A newer generation that appeared in the meantime is left alone.
    pub fn reloaded(&self, workspace: &str, registration: u64) {
        // Ids are monotonic, so every id below the new one is dead for this name.
        let ended = registration.saturating_sub(1);
        let entry = {
            let mut book = self.lock();
            let recorded = book.ended.entry(workspace.to_string()).or_insert(ended);
            *recorded = (*recorded).max(ended);
            let stale = book
                .entries
                .get(workspace)
                .is_some_and(|entry| entry.registration < registration);
            if stale {
                book.entries.remove(workspace)
            } else {
                None
            }
        };
        if let Some(entry) = entry {
            entry.cancel_all();
        }
    }

    /// The entry for this registration, created only when the generation is still
    /// current.
    ///
    /// An entry is created for a registration the runtime has never seen (the
    /// first start after an open), but never for one a close or a reload ended: the
    /// record of what ended is what makes that decision, so a request that read the
    /// workspace before the close cannot bring the generation back.
    fn entry(
        &self,
        workspace: &McpWorkspace,
    ) -> Result<(Arc<WorkspaceMcp>, Option<Arc<WorkspaceMcp>>), ProtocolError> {
        let mut book = self.lock();
        if book
            .ended
            .get(&workspace.name)
            .is_some_and(|ended| *ended >= workspace.registration)
        {
            return Err(stale_registration(workspace));
        }
        if let Some(entry) = book.entries.get(&workspace.name) {
            if entry.registration == workspace.registration {
                return Ok((Arc::clone(entry), None));
            }
            if entry.registration > workspace.registration {
                // This request read a generation the runtime has already replaced.
                return Err(stale_registration(workspace));
            }
        }
        let fresh = Arc::new(WorkspaceMcp::new(workspace, Arc::clone(&self.notices)));
        let previous = book
            .entries
            .insert(workspace.name.clone(), Arc::clone(&fresh));
        Ok((fresh, previous))
    }

    /// The entry for this registration, when it is the current one.
    fn current(
        &self,
        workspace: &McpWorkspace,
    ) -> Result<Option<Arc<WorkspaceMcp>>, ProtocolError> {
        let book = self.lock();
        if book
            .ended
            .get(&workspace.name)
            .is_some_and(|ended| *ended >= workspace.registration)
        {
            return Err(stale_registration(workspace));
        }
        match book.entries.get(&workspace.name).cloned() {
            Some(entry) if entry.registration == workspace.registration => Ok(Some(entry)),
            Some(entry) if entry.registration > workspace.registration => {
                Err(stale_registration(workspace))
            }
            // An older registration has nothing running under this one.
            _ => Ok(None),
        }
    }

    /// One slot of this registration, for an operation that must not create an
    /// entry.
    fn slot_for(
        &self,
        workspace: &McpWorkspace,
        server: &str,
    ) -> Result<Option<Arc<Slot>>, ProtocolError> {
        Ok(self
            .current(workspace)?
            .and_then(|entry| entry.slots().slots.get(server).cloned()))
    }

    /// One operation's claim on the running instance of one configured server, or
    /// why there is none.
    ///
    /// The claim is what keeps the idle ticker away: it increments the slot's
    /// in-flight count under the same lock the reclaimer decides with, and touches
    /// the idle clock both when it starts and when it ends.
    fn enter(&self, workspace: &McpWorkspace, config: &McpServer) -> Result<Active, ProtocolError> {
        match self.slot_for(workspace, &config.name)? {
            Some(slot) => {
                let absent = slot.absent();
                Slot::enter(&slot).ok_or_else(|| stopped(workspace, config, absent))
            }
            None => Err(stopped(workspace, config, Absent::Stopped)),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Book> {
        self.book
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Drop for McpRuntime {
    /// A dropped runtime closes every child it still owns.
    ///
    /// The close is a cancellation, not a wait: drop cannot await, so each instance
    /// kills its server's whole tree and leaves the leader's reaping to the
    /// `KillOnDrop` wrapper. Nothing here keeps a child alive past the runtime that
    /// started it.
    fn drop(&mut self) {
        let book = std::mem::take(&mut *self.lock());
        for (_, workspace) in book.entries {
            workspace.cancel_all();
        }
    }
}

/// Which lifecycle operation an entry performs for one server.
#[derive(Clone, Copy)]
enum Lifecycle {
    Start,
    Restart,
}

/// Why a configured server has no running instance to answer an operation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Absent {
    /// Never started, or stopped by an operator.
    Stopped,
    /// Ended by the idle ticker after `[mcp] idle_ms`, and not started since.
    IdleStopped,
}

/// One operation's claim on a running server.
///
/// While it exists the idle ticker skips the server, so an operation that has an
/// instance always keeps it for as long as it needs it. Dropping the claim ends
/// the operation: the idle clock restarts and the server becomes reclaimable.
struct Active {
    slot: Arc<Slot>,
    instance: Arc<Instance>,
}

impl Active {
    fn instance(&self) -> &Arc<Instance> {
        &self.instance
    }
}

impl Drop for Active {
    fn drop(&mut self) {
        // Same order the claim took them (slot, then the instance's clock), so a
        // concurrent claim and a concurrent drop cannot deadlock on each other.
        let mut state = self.slot.lock();
        state.in_flight = state.in_flight.saturating_sub(1);
        // The server was used until this instant, whatever the operation's
        // duration: the idle window starts when the last use ends.
        self.instance.touch();
    }
}

/// One workspace registration's slots, keyed by configured server name.
struct WorkspaceMcp {
    name: String,
    root: PathBuf,
    registration: u64,
    environment: crate::workspace::Environment,
    /// Where this workspace's servers report catalog changes.
    notices: Arc<Notices>,
    state: Mutex<WorkspaceState>,
    /// Latched when the generation ends, so a handshake still in flight is
    /// abandoned instead of installed.
    closing: watch::Sender<bool>,
}

struct WorkspaceState {
    /// False once the generation ended. No instance may be installed after that.
    live: bool,
    slots: BTreeMap<String, Arc<Slot>>,
}

impl WorkspaceMcp {
    fn new(workspace: &McpWorkspace, notices: Arc<Notices>) -> Self {
        Self {
            name: workspace.name.clone(),
            root: workspace.root.clone(),
            registration: workspace.registration,
            environment: workspace.environment.clone(),
            notices,
            state: Mutex::new(WorkspaceState {
                live: true,
                slots: BTreeMap::new(),
            }),
            closing: watch::channel(false).0,
        }
    }

    fn state(&self) -> MutexGuard<'_, WorkspaceState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// One server's slot, created on first use.
    ///
    /// The map lock is held only for the lookup; everything that awaits happens
    /// after it is released.
    fn slot(&self, server: &str) -> Arc<Slot> {
        let mut state = self.state();
        Arc::clone(
            state
                .slots
                .entry(server.to_string())
                .or_insert_with(|| Arc::new(Slot::default())),
        )
    }

    /// The guard holding this generation's slots, for a read that must not create
    /// one.
    fn slots(&self) -> MutexGuard<'_, WorkspaceState> {
        self.state()
    }

    fn live(&self) -> bool {
        self.state().live
    }

    /// A receiver that resolves once this generation ended.
    fn closing(&self) -> watch::Receiver<bool> {
        self.closing.subscribe()
    }

    /// Install a started instance, unless the generation ended while it started.
    ///
    /// This is the moment a pending start becomes a running server, so it is also
    /// the moment the close must win or lose: the check and the store happen under
    /// the same lock [`WorkspaceMcp::end`] takes, so an instance is either installed
    /// before the end (and taken by it) or refused after it.
    fn install(&self, server: &str, instance: Arc<Instance>) -> bool {
        let state = self.state();
        if !state.live {
            return false;
        }
        let Some(slot) = state.slots.get(server) else {
            return false;
        };
        slot.install(instance);
        true
    }

    fn status(&self, server: &str) -> WorkspaceStatus {
        match self.slots().slots.get(server).cloned() {
            Some(slot) => slot.status(),
            None => WorkspaceStatus::Stopped,
        }
    }

    /// Start one server, unless a healthy process is already there.
    ///
    /// A duplicate start is answered from the running process rather than by
    /// starting a second one: the caller asked for the state, not for a process.
    async fn start(
        &self,
        config: &McpServer,
        env: &(dyn Fn(&str) -> Option<String> + Send + Sync),
        connect: &Connect,
    ) -> Result<McpServerState, ProtocolError> {
        let slot = self.slot(&config.name);
        let _transition = slot.transition.lock().await;
        if !self.live() {
            return Err(stale_registration_of(self));
        }
        if let Some(running) = slot.running() {
            // A duplicate start is a use: the caller asked for this server to be
            // up, so the idle clock starts again from here.
            running.touch();
            // A running process answers the request, but only for a generation that
            // still exists.
            if !self.live() {
                return Err(stale_registration_of(self));
            }
            return Ok(state(&config.name, WorkspaceStatus::Running, None));
        }
        // A process that exited on its own is replaced, and the failure it left
        // behind is not this start's answer.
        if let Some(dead) = slot.take() {
            dead.close().await;
        }
        self.launch(&slot, config, env, connect).await
    }

    /// Replace one server's process with a fresh one, whatever state it is in.
    async fn restart(
        &self,
        config: &McpServer,
        env: &(dyn Fn(&str) -> Option<String> + Send + Sync),
        connect: &Connect,
    ) -> Result<McpServerState, ProtocolError> {
        let slot = self.slot(&config.name);
        let _transition = slot.transition.lock().await;
        if !self.live() {
            return Err(stale_registration_of(self));
        }
        if let Some(previous) = slot.take() {
            // A replacement that starts answers the requested state; a lingering
            // old child is not that answer's failure.
            previous.close().await;
        }
        self.launch(&slot, config, env, connect).await
    }

    /// Start a fresh process into `slot`, replacing whatever it remembers.
    ///
    /// The caller holds [`Slot::transition`], so exactly one process is installed
    /// per name. The handshake races this generation's end: a close or a reload
    /// latches `closing`, the connect is dropped, and the answer is `ws_unknown`
    /// rather than a `running` state for a workspace that no longer exists.
    async fn launch(
        &self,
        slot: &Slot,
        config: &McpServer,
        env: &(dyn Fn(&str) -> Option<String> + Send + Sync),
        connect: &Connect,
    ) -> Result<McpServerState, ProtocolError> {
        let resolved = match config.expanded(env) {
            Ok(resolved) => resolved,
            Err(error) => {
                let mut pending = slot.lock();
                pending.instance = None;
                pending.failure = Some(error.clone());
                return Ok(state(&config.name, WorkspaceStatus::Degraded, Some(error)));
            }
        };
        let catalog = Arc::new(Catalog::default());
        let resources = Arc::new(Resources::default());
        let tap = Arc::new(Tap::new());
        let notice = NoticeContext::new(&self.name, &config.name, Arc::clone(&self.notices));
        let mut closing = self.closing();
        let started = tokio::select! {
            biased;
            () = wait_closed(&mut closing) => None,
            started = connect(
                resolved,
                self.root.clone(),
                Arc::clone(&catalog),
                Arc::clone(&resources),
                Arc::clone(&tap),
                notice,
                self.environment.env.clone(),
            ) => Some(started),
        };
        let Some(started) = started else {
            // The generation ended while this server was starting. The dropped
            // future took the child with it, and nothing is installed.
            slot.clear();
            return Err(stale_registration_of(self));
        };
        match started {
            Ok(started) => {
                let instance = Arc::new(Instance::new(started, catalog, resources, tap));
                let supervising = Arc::clone(&instance.child);
                let connection = Arc::clone(&instance.tap);
                if self.install(&config.name, Arc::clone(&instance)) {
                    supervise(connection, supervising, CLOSE_TIMEOUT);
                    Ok(state(&config.name, WorkspaceStatus::Running, None))
                } else {
                    // The close won the install race; end what was just started.
                    instance.close().await;
                    Err(stale_registration_of(self))
                }
            }
            Err(error) => {
                let mut pending = slot.lock();
                pending.instance = None;
                pending.failure = Some(error.clone());
                Ok(state(&config.name, WorkspaceStatus::Degraded, Some(error)))
            }
        }
    }

    /// Reclaim every server of this generation that went idle past `idle`.
    ///
    /// The slot list is cloned under the state lock and the lock released before
    /// anything awaits, so one slow server's stop cannot hold up the scan.
    async fn reclaim(&self, idle: Duration, now: tokio::time::Instant) -> Vec<IdleStop> {
        if !self.live() {
            // A close or reload already took the instances; nothing of this
            // generation is running and nothing about it is worth announcing.
            return Vec::new();
        }
        let slots: Vec<(String, Arc<Slot>)> = self
            .slots()
            .slots
            .iter()
            .map(|(name, slot)| (name.clone(), Arc::clone(slot)))
            .collect();
        let mut stopped = Vec::new();
        for (server, slot) in slots {
            let Some(unused) = slot.reclaim(idle, now).await else {
                continue;
            };
            stopped.push(IdleStop {
                workspace: self.name.clone(),
                server,
                idle_ms: u64::try_from(unused.as_millis()).unwrap_or(u64::MAX),
            });
        }
        stopped
    }

    /// Take every instance out and close them one by one.
    async fn close_all(&self) {
        for instance in self.end() {
            instance.close().await;
        }
    }

    /// End this generation and cancel every instance without waiting.
    fn cancel_all(&self) {
        for instance in self.end() {
            instance.cancel();
        }
    }

    /// End the generation: latch the close, then take what was installed.
    ///
    /// Taking the instances under the same lock [`WorkspaceMcp::install`] uses is
    /// what makes a start that is still handshaking end as an abandoned start
    /// rather than as a running server nobody can address.
    fn end(&self) -> Vec<Arc<Instance>> {
        let mut state = self.state();
        state.live = false;
        self.closing.send_replace(true);
        let mut taken = Vec::new();
        for slot in state.slots.values() {
            if let Some(instance) = slot.take() {
                taken.push(instance);
            }
        }
        taken
    }
}

/// Resolve when a workspace generation ends.
async fn wait_closed(state: &mut watch::Receiver<bool>) {
    loop {
        if *state.borrow_and_update() {
            return;
        }
        if state.changed().await.is_err() {
            // Nobody can signal any more: the workspace this handshake belonged to
            // is gone, which ends it just as surely.
            return;
        }
    }
}

/// One configured server's process and its catalog.
#[derive(Default)]
struct Slot {
    /// Serializes start, stop and restart for this one name. Held across the
    /// handshake, so two concurrent starts cannot leave two processes behind.
    transition: tokio::sync::Mutex<()>,
    state: Mutex<SlotState>,
}

#[derive(Default)]
struct SlotState {
    instance: Option<Arc<Instance>>,
    /// Why the last start failed, cleared by the next stop or successful start.
    failure: Option<ProtocolError>,
    /// Operations running through `instance` right now. A server with one is never
    /// reclaimed: its caller is still waiting for an answer.
    in_flight: usize,
    /// True once the idle ticker ended this slot's server, until something starts
    /// it again. It is what makes the next answer say `idle_stopped` rather than
    /// the plain `mcp_stopped` of a server nobody ever started.
    idle_stopped: bool,
}

impl Slot {
    fn lock(&self) -> MutexGuard<'_, SlotState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn status(&self) -> WorkspaceStatus {
        let state = self.lock();
        match &state.instance {
            Some(instance) if instance.is_alive() => WorkspaceStatus::Running,
            // A process that exited on its own is degraded until something starts
            // it again.
            Some(_) => WorkspaceStatus::Degraded,
            None if state.failure.is_some() => WorkspaceStatus::Degraded,
            None => WorkspaceStatus::Stopped,
        }
    }

    fn running(&self) -> Option<Arc<Instance>> {
        let state = self.lock();
        match &state.instance {
            Some(instance) if instance.is_alive() => Some(Arc::clone(instance)),
            _ => None,
        }
    }

    fn install(&self, instance: Arc<Instance>) {
        let mut state = self.lock();
        state.instance = Some(instance);
        state.failure = None;
        state.idle_stopped = false;
    }

    fn clear(&self) {
        let mut state = self.lock();
        state.instance = None;
        state.failure = None;
        state.idle_stopped = false;
    }

    fn take(&self) -> Option<Arc<Instance>> {
        self.lock().instance.take()
    }

    /// Why this slot has no running instance.
    fn absent(&self) -> Absent {
        if self.lock().idle_stopped {
            Absent::IdleStopped
        } else {
            Absent::Stopped
        }
    }

    /// Begin one operation on this slot's running instance.
    ///
    /// Returning `None` means the server is not running; the caller reports the
    /// reason from [`Slot::absent`]. The claim increments the in-flight count and
    /// touches the idle clock under one lock, so a concurrent reclaim either sees
    /// the operation and skips the server, or took the instance first and this
    /// claim finds nothing.
    fn enter(slot: &Arc<Slot>) -> Option<Active> {
        let mut state = slot.lock();
        let instance = match &state.instance {
            Some(instance) if instance.is_alive() => Arc::clone(instance),
            _ => return None,
        };
        state.in_flight += 1;
        instance.touch();
        Some(Active {
            slot: Arc::clone(slot),
            instance,
        })
    }

    /// End this slot's server when it went `idle` without being used, and report
    /// how long it sat unused.
    ///
    /// The transition lock is the same one start, stop and restart hold, so a
    /// reclaim never races a deliberate lifecycle change. The decision is made
    /// under the state lock the claim path uses, and the instance is taken there,
    /// so an operation either holds its claim already or arrives to find the
    /// server gone.
    async fn reclaim(&self, idle: Duration, now: tokio::time::Instant) -> Option<Duration> {
        let _transition = self.transition.lock().await;
        let (instance, unused) = {
            let mut state = self.lock();
            let instance = state.instance.as_ref()?;
            if !instance.is_alive() || state.in_flight > 0 {
                return None;
            }
            let unused = instance.idle_for(now);
            if unused < idle {
                return None;
            }
            let instance = state.instance.take().expect("checked immediately above");
            state.idle_stopped = true;
            (instance, unused)
        };
        // The stop every other stop takes. A cleanup that does not confirm is not
        // an answer to anybody: this reclaim reports itself, not its cleanup.
        instance.close().await;
        Some(unused)
    }

    /// Stop one server, if this slot has one.
    async fn stop(&self, config: &McpServer) -> McpServerState {
        let _transition = self.transition.lock().await;
        let previous = self.take();
        {
            let mut slot = self.lock();
            slot.failure = None;
            // An operator stop clears the ticker's mark: the next answer describes
            // the stop that actually happened.
            slot.idle_stopped = false;
        }
        let error = match previous {
            Some(instance) => instance.close().await,
            None => None,
        };
        state(&config.name, WorkspaceStatus::Stopped, error)
    }
}

/// One running process: its catalog, the recorded frames of its connection, the
/// peer calls go through, and the child that owns the other end.
struct Instance {
    catalog: Arc<Catalog>,
    /// What this connection declared about resources, and its catalog generation.
    resources: Arc<Resources>,
    tap: Arc<Tap>,
    peer: Peer<RoleClient>,
    /// When an operation last started or ended on this instance. The idle ticker
    /// compares it with `[mcp] idle_ms`; a start sets it.
    touched: Mutex<tokio::time::Instant>,
    /// One catalog walk at a time: a second concurrent walk would only interleave
    /// two enumerations of the same list.
    walk: tokio::sync::Mutex<()>,
    /// The running service, taken exactly once at end of life. `None` means this
    /// instance has already been closed.
    service: Mutex<Option<RunningService<RoleClient, ToolClient>>>,
    /// The child, kept so a stop can let it exit and reap it. `None` when the peer
    /// is in-process. Shared with the supervisor, which ends it when the connection
    /// ends on its own; whoever takes it out first reaps it, so the two paths cannot
    /// race for one process.
    child: Arc<Mutex<Option<Box<dyn ChildWrapper>>>>,
}

impl Instance {
    fn new(
        started: Started,
        catalog: Arc<Catalog>,
        resources: Arc<Resources>,
        tap: Arc<Tap>,
    ) -> Self {
        let peer = started.service.peer().clone();
        Self {
            catalog,
            resources,
            tap,
            peer,
            touched: Mutex::new(tokio::time::Instant::now()),
            walk: tokio::sync::Mutex::new(()),
            service: Mutex::new(Some(started.service)),
            child: Arc::new(Mutex::new(started.child)),
        }
    }

    /// Record that the server was used just now.
    ///
    /// Every `mcp.*` operation that reaches an instance touches it, and so does a
    /// duplicate `mcp.start`/`mcp.restart` of one that is already up: the point of
    /// the clock is "when did a caller last ask for this server", not "when did the
    /// process last do a byte of work".
    fn touch(&self) {
        *self
            .touched
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = tokio::time::Instant::now();
    }

    /// How long this instance has gone without being used, as of `now`.
    fn idle_for(&self, now: tokio::time::Instant) -> Duration {
        let touched = *self
            .touched
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        now.saturating_duration_since(touched)
    }

    /// Whether the process behind this instance is still connected.
    fn is_alive(&self) -> bool {
        !self.peer.is_transport_closed() && self.lock().is_some()
    }

    /// Ask the process to end, waiting a bounded time for its cleanup.
    ///
    /// The child is taken out first — before the halt that wakes a supervisor — so
    /// this close owns it: a connection that ended on its own lets its supervisor
    /// find nothing to reap, and the supervisor cannot kill a process this close is
    /// still ending gracefully. The service is taken out before anything awaits, so
    /// a second close finds nothing to do instead of closing twice.
    async fn close(&self) -> Option<ProtocolError> {
        let child = self.take_child();
        self.catalog.invalidate();
        self.tap.halt();
        let service = self.lock().take();
        let error = match service {
            Some(mut service) => match service.close_with_timeout(CLOSE_TIMEOUT).await {
                Ok(Some(_reason)) => None,
                Ok(None) => Some(stop_incomplete()),
                Err(error) => Some(stop_incomplete_with(format!(
                    "the close task failed: {error}"
                ))),
            },
            None => None,
        };
        if let Some(child) = child {
            client::reap(child, CLOSE_TIMEOUT).await;
        }
        error
    }

    /// End the connection without waiting for the cleanup to finish.
    ///
    /// The tree is killed here rather than left to the drop of the child: dropping
    /// it only reaches the leader, so a helper the server started would outlive the
    /// connection. The drop that follows still collects the leader, so nothing
    /// outlives the connection that owned it.
    fn cancel(&self) {
        let child = self.take_child();
        self.catalog.invalidate();
        self.tap.halt();
        if let Some(service) = self.lock().take() {
            service.cancellation_token().cancel();
        }
        if let Some(mut child) = child {
            let _ = child.start_kill();
        }
    }

    /// Take the child out of the slot, for whichever path ends this instance.
    fn take_child(&self) -> Option<Box<dyn ChildWrapper>> {
        self.child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
    }

    fn lock(&self) -> MutexGuard<'_, Option<RunningService<RoleClient, ToolClient>>> {
        self.service
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// End and reap one child when its connection ends on its own.
///
/// The transport can finish without anybody asking: a server that exits, closes its
/// stdout or faults. Nothing in the SDK reports that back as a call result, so the
/// child is supervised separately — on the connection's end it is given the same
/// bounded chance to exit that a stop would give it, and then killed. An explicit
/// close ends the connection the same way, so both paths take the child out of the
/// same slot and exactly one of them reaps it.
fn supervise(tap: Arc<Tap>, child: Arc<Mutex<Option<Box<dyn ChildWrapper>>>>, patience: Duration) {
    tokio::spawn(async move {
        tap.ended().await;
        client::end_child(&child, patience).await;
    });
}

/// Walk every page of one server's catalog, publishing it only when the upstream
/// did not invalidate it while the walk was running.
///
/// The walk is the SDK's, and it is also the authority on which tools exist. The
/// recorded frames decide how each of those tools is spelled, so an unknown tool
/// field survives. A walk whose pages are not available is an explicit failure, not
/// a fall back to the SDK's normalized models.
async fn enumerate(instance: &Instance, config: &McpServer) -> Result<Vec<Value>, ProtocolError> {
    let mut attempt = 1;
    loop {
        let generation = instance.catalog.generation();
        let mark = instance.tap.mark();
        let listed = instance.peer.list_all_tools().await.map_err(|error| {
            client::service_failure(REASON_MCP_LIST_FAILED, &config.name, &error)
        })?;
        let mut typed = Vec::with_capacity(listed.len());
        for tool in listed {
            typed.push(
                serde_json::to_value(tool).map_err(|error| encode_failure(&config.name, &error))?,
            );
        }
        let tools = native(&instance.tap, mark, &typed, &config.name);
        // The pages were kept for this walk, so they are released whatever its
        // verdict: a walk that cannot build its answer retains nothing for a later
        // caller to mistake for its own.
        instance.tap.release_pages_since(mark);
        let tools = tools?;
        if instance.catalog.publish(generation, &tools) {
            return Ok(tools);
        }
        if attempt == LIST_ATTEMPTS {
            return Err(catalog_changed(&config.name));
        }
        // The catalog kept changing under the walk. Enumerating again is what makes
        // the answer describe the current generation; after the last attempt the
        // caller must ask for a fresh list rather than receive an unpublished one.
        attempt += 1;
    }
}

/// The server's own tool objects for one walk.
///
/// The walk decided which tools exist; the recorded pages decide how they are
/// spelled. When the two do not agree the frames this answer would be built from are
/// not available, and that is reported rather than quietly answered with the SDK's
/// normalized models.
fn native(
    tap: &Tap,
    mark: u64,
    typed: &[Value],
    server: &str,
) -> Result<Vec<Value>, ProtocolError> {
    let pages = tap.tool_pages_since(mark);
    let mut raw = Vec::with_capacity(typed.len());
    for page in pages {
        let Some(tools) = page.as_array() else {
            return Err(frame_unavailable(
                server,
                "a tools/list page the server sent carries no tools array",
            ));
        };
        raw.extend(tools.iter().cloned());
    }
    let agrees = raw.len() == typed.len()
        && raw.iter().zip(typed).all(|(raw, typed)| {
            let name = raw.get("name").and_then(Value::as_str);
            name.is_some() && name == typed.get("name").and_then(Value::as_str)
        });
    if agrees {
        Ok(raw)
    } else {
        Err(frame_unavailable(
            server,
            &format!(
                "the retained pages hold {} tools while the enumeration holds {}",
                raw.len(),
                typed.len()
            ),
        ))
    }
}

/// The server's own result object for one call, by the id the SDK sent it with.
fn recorded_call(tap: &Tap, id: &RequestId, server: &str) -> Result<Value, ProtocolError> {
    let key = serde_json::to_value(id).map_err(|error| {
        frame_unavailable(
            server,
            &format!("its request id cannot be encoded: {error}"),
        )
    })?;
    tap.call_result(&key)
        .ok_or_else(|| frame_unavailable(server, "the tools/call result is no longer retained"))
}

/// Await one request's answer, telling the upstream when the caller stops waiting.
async fn answer(
    peer: &Peer<RoleClient>,
    handle: RequestHandle<RoleClient>,
) -> Result<ServerResult, ServiceError> {
    let mut withdrawn = Withdrawn {
        peer: peer.clone(),
        id: Some(handle.id.clone()),
    };
    let reply = handle.await_response().await;
    withdrawn.disarm();
    reply
}

/// Tells the upstream that a request its caller stopped waiting for no longer
/// matters.
///
/// The SDK's request path arms the same notification for its own helpers; this makes
/// the promise hold for the id-carrying path as well, through the SDK's own
/// notification call rather than a hand-written frame.
struct Withdrawn {
    peer: Peer<RoleClient>,
    id: Option<RequestId>,
}

impl Withdrawn {
    fn disarm(&mut self) {
        self.id = None;
    }
}

impl Drop for Withdrawn {
    fn drop(&mut self) {
        let Some(id) = self.id.take() else {
            return;
        };
        let peer = self.peer.clone();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let _ = peer
                    .notify_cancelled(CancelledNotificationParam::new(
                        Some(id),
                        Some("request abandoned by the caller".to_string()),
                    ))
                    .await;
            });
        }
    }
}

fn state(server: &str, status: WorkspaceStatus, error: Option<ProtocolError>) -> McpServerState {
    McpServerState {
        server: server.to_string(),
        status,
        error,
    }
}

fn stopped(workspace: &McpWorkspace, config: &McpServer, absent: Absent) -> ProtocolError {
    match absent {
        Absent::Stopped => ProtocolError::new(
            ErrorCode::McpUnavailable,
            format!(
                "MCP server {} is not running in workspace {:?}; mcp.list, mcp.describe and mcp.call never start one",
                config.name, workspace.name
            ),
        )
        .with_data(json!({
            "reason": REASON_MCP_STOPPED,
            "workspace": workspace.name,
            "server": config.name,
        })),
        // The server the caller addressed is the right one; it is only gone
        // because the node reclaimed it, and saying so is what tells the caller to
        // start it again instead of looking for a configuration mistake.
        Absent::IdleStopped => ProtocolError::new(
            ErrorCode::McpUnavailable,
            format!(
                "MCP server {} in workspace {:?} was stopped after being idle for longer than the node's [mcp] idle_ms; run mcp.start to start it again",
                config.name, workspace.name
            ),
        )
        .with_data(json!({
            "reason": REASON_MCP_IDLE_STOPPED,
            "workspace": workspace.name,
            "server": config.name,
        })),
    }
}

fn not_listed(workspace: &McpWorkspace, config: &McpServer) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::McpUnavailable,
        format!(
            "MCP server {} in workspace {:?} has no current tool catalog; call mcp.list first",
            config.name, workspace.name
        ),
    )
    .with_data(json!({
        "reason": REASON_MCP_NOT_LISTED,
        "workspace": workspace.name,
        "server": config.name,
    }))
}

fn resources_not_listed(workspace: &McpWorkspace, config: &McpServer) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::McpUnavailable,
        format!(
            "MCP server {} in workspace {:?} has no current resource catalog; call mcp.resources first",
            config.name, workspace.name
        ),
    )
    .with_data(json!({
        "reason": REASON_MCP_NOT_LISTED,
        "workspace": workspace.name,
        "server": config.name,
    }))
}

fn catalog_changed(server: &str) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::McpUnavailable,
        format!(
            "MCP server {server} kept changing its tool catalog while it was being listed; call mcp.list again"
        ),
    )
    .with_data(json!({
        "reason": REASON_MCP_CATALOG_CHANGED,
        "server": server,
    }))
}

fn unknown_tool(
    workspace: &McpWorkspace,
    config: &McpServer,
    name: &str,
    tools: &[Value],
) -> ProtocolError {
    let known: Vec<&str> = tools
        .iter()
        .filter_map(|tool| tool.get("name").and_then(Value::as_str))
        .collect();
    ProtocolError::new(
        ErrorCode::PathInvalid,
        format!(
            "MCP server {} in workspace {:?} lists no tool named {name:?}",
            config.name, workspace.name
        ),
    )
    .with_data(json!({
        "reason": REASON_MCP_UNKNOWN_TOOL,
        "workspace": workspace.name,
        "server": config.name,
        "tool": name,
        "known": known,
    }))
}

fn unsupported(
    workspace: &McpWorkspace,
    config: &McpServer,
    name: &str,
    kind: &str,
) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::UpstreamError,
        format!(
            "MCP server {} in workspace {:?} answered {name} with an unsupported {kind} result",
            config.name, workspace.name
        ),
    )
    .with_data(json!({
        "reason": REASON_MCP_UNSUPPORTED,
        "workspace": workspace.name,
        "server": config.name,
        "tool": name,
        "kind": kind,
    }))
}

fn stale_registration(workspace: &McpWorkspace) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::WsUnknown,
        format!(
            "workspace {:?} was reloaded or closed before this request reached its MCP servers",
            workspace.name
        ),
    )
    .with_data(json!({
        "reason": REASON_STALE_REGISTRATION,
        "workspace": workspace.name,
        "workspace_registration": workspace.registration,
    }))
}

fn stale_registration_of(workspace: &WorkspaceMcp) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::WsUnknown,
        format!(
            "workspace {:?} was reloaded or closed before its MCP server finished starting",
            workspace.name
        ),
    )
    .with_data(json!({
        "reason": REASON_STALE_REGISTRATION,
        "workspace": workspace.name,
        "workspace_registration": workspace.registration,
    }))
}

fn stop_incomplete() -> ProtocolError {
    stop_incomplete_with("the server did not finish its cleanup in time".to_string())
}

fn stop_incomplete_with(detail: String) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::UpstreamError,
        format!("MCP server was cancelled, but its cleanup did not confirm: {detail}"),
    )
    .with_data(json!({ "reason": REASON_MCP_STOP_INCOMPLETE }))
}

/// The server answered, but the frame the native shape would come from is gone.
///
/// This is the one honest answer when retention, not the server, is why the caller
/// cannot have the server's own JSON: an error that says so, never the SDK's
/// normalized model passed off as the server's.
fn frame_unavailable(server: &str, detail: &str) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::UpstreamError,
        format!("MCP server {server} answered, but its own frame is not available: {detail}"),
    )
    .with_data(json!({
        "reason": REASON_MCP_FRAME_UNAVAILABLE,
        "server": server,
        "detail": detail,
    }))
}

impl McpRuntime {
    /// One selector page of every selected server's cached resources and templates.
    ///
    /// The node owns the complete upstream enumeration; a continuation selector
    /// addresses that snapshot and never an upstream pagination token. Templates
    /// appear only in the first batch. A server that is stopped, or that never
    /// declared the `resources` capability, is that entry's error: the other
    /// servers still answer. `mcp_unsupported` is the capability answer, never an
    /// empty list.
    pub async fn resources(
        &self,
        workspace: &McpWorkspace,
        selected: &[&McpServer],
        selector: Option<&[String]>,
    ) -> Result<Vec<McpServerResources>, ProtocolError> {
        let mut pages = Vec::with_capacity(selected.len());
        for config in selected {
            let page = match self.enter(workspace, config) {
                Ok(active) => resource_items(&active, workspace, config, selector).await,
                Err(error) => failed_page(config, error),
            };
            pages.push(page);
        }
        Ok(pages)
    }

    /// Read one resource of one running server.
    ///
    /// Text comes back as the server sent it. A binary part is projected as one
    /// placeholder line naming its type and size, never its base64 bytes: this
    /// protocol carries text, and a payload it cannot carry must not pretend to.
    pub async fn resource(
        &self,
        workspace: &McpWorkspace,
        config: &McpServer,
        uri: &str,
        selector: Option<&[String]>,
    ) -> Result<ResourceAnswer, ProtocolError> {
        let active = self.enter(workspace, config)?;
        let instance = active.instance();
        if instance.resources.capability().is_none() {
            return Err(capability_unsupported(workspace, config));
        }
        let read = instance
            .peer
            .read_resource(ReadResourceRequestParams::new(uri.to_string()))
            .await
            .map_err(|error| {
                client::service_failure(REASON_MCP_RESOURCE_FAILED, &config.name, &error)
            })?;
        let mut contents = Vec::new();
        let mut blocks = Vec::new();
        for content in read.contents {
            if let Some((projected, block)) = content_of(content) {
                contents.push(projected);
                blocks.push(block);
            }
        }
        let mut result = McpResourceResult {
            server: config.name.clone(),
            contents,
            first_line: None,
            last_line: None,
            total_lines: None,
            truncated: false,
            next_selector: None,
        };
        select_resource_text(&mut result, &blocks, selector)?;
        Ok(ResourceAnswer { result, blocks })
    }
}

/// One server's selected resource items, or the reason it has none to give.
async fn resource_items(
    active: &Active,
    workspace: &McpWorkspace,
    config: &McpServer,
    selector: Option<&[String]>,
) -> McpServerResources {
    let instance = active.instance();
    if instance.resources.capability().is_none() {
        return failed_page(config, capability_unsupported(workspace, config));
    }
    let snapshot = match instance.resources.snapshot() {
        Some(snapshot) => snapshot,
        None if selector.is_some() => {
            return failed_page(config, resources_not_listed(workspace, config));
        }
        None => match enumerate_resources(instance, config).await {
            Ok(snapshot) => snapshot,
            Err(error) => return failed_page(config, error),
        },
    };
    let tokens = selector.unwrap_or_default();
    let page = match select_items(
        snapshot.resources,
        tokens,
        MCP_RESOURCES,
        MCP_RESOURCES.default_items as usize,
    ) {
        Ok(page) => page,
        Err(error) => return failed_page(config, error),
    };
    let first_batch = selector.is_none()
        || Selector::parse(tokens.iter().map(String::as_str), MCP_RESOURCES)
            .is_ok_and(|chosen| chosen.holds(1, page.total as u64));
    McpServerResources {
        server: config.name.clone(),
        resources: page.items,
        templates: if first_batch {
            snapshot.templates
        } else {
            Vec::new()
        },
        total: page.total,
        truncated: page.truncated,
        next_selector: page.next_selector,
        error: None,
    }
}

/// Walk every upstream page once, publishing the complete snapshot.
async fn enumerate_resources(
    instance: &Instance,
    config: &McpServer,
) -> Result<ResourceSnapshot, ProtocolError> {
    let mut attempt = 1;
    loop {
        let generation = instance.resources.generation();
        let resources = instance.peer.list_all_resources().await.map_err(|error| {
            client::service_failure(REASON_MCP_RESOURCES_FAILED, &config.name, &error)
        })?;
        let templates = instance
            .peer
            .list_all_resource_templates()
            .await
            .map_err(|error| {
                client::service_failure(REASON_MCP_RESOURCES_FAILED, &config.name, &error)
            })?;
        let snapshot = ResourceSnapshot {
            resources: encoded(&config.name, resources)?,
            templates: encoded(&config.name, templates)?,
        };
        if instance.resources.publish(generation, snapshot.clone()) || attempt == LIST_ATTEMPTS {
            return Ok(snapshot);
        }
        attempt += 1;
    }
}

/// One server's page with nothing in it but a reason.
fn failed_page(config: &McpServer, error: ProtocolError) -> McpServerResources {
    McpServerResources {
        server: config.name.clone(),
        resources: Vec::new(),
        templates: Vec::new(),
        total: 0,
        truncated: false,
        next_selector: None,
        error: Some(error),
    }
}

/// The discovery projection of one upstream tool object.
fn tool_summary(tool: &Value) -> McpToolSummary {
    McpToolSummary {
        name: tool
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        description: tool
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_string),
    }
}

/// The upstream's own objects, as JSON.
fn encoded<T: serde::Serialize>(server: &str, items: Vec<T>) -> Result<Vec<Value>, ProtocolError> {
    items
        .into_iter()
        .map(|item| serde_json::to_value(item).map_err(|error| encode_failure(server, &error)))
        .collect()
}

/// `mcp_unsupported` for a server that never declared the resources capability.
fn capability_unsupported(workspace: &McpWorkspace, config: &McpServer) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::McpUnsupported,
        format!(
            "MCP server {} in workspace {:?} does not declare the resources capability",
            config.name, workspace.name
        ),
    )
    .with_data(json!({
        "reason": REASON_MCP_UNSUPPORTED,
        "server": config.name,
        "workspace": workspace.name,
        "capability": "resources",
    }))
}

/// Page the text of one resource, or reject a selector on a non-text answer.
fn select_resource_text(
    result: &mut McpResourceResult,
    blocks: &[Block],
    selector: Option<&[String]>,
) -> Result<(), ProtocolError> {
    let one_text = result.contents.len() == 1
        && blocks.len() == 1
        && blocks[0].kind == FactPartKind::Text
        && result.contents[0].text.is_some();
    if !one_text {
        if selector.is_some() {
            return Err(ProtocolError::new(
                ErrorCode::BadFrame,
                "mcp.resource selector needs one text resource",
            )
            .with_data(json!({
                "reason": REASON_SELECTOR_UNSUPPORTED,
                "field": "selector",
                "action": MCP_RESOURCE_TEXT.action,
                "accepted": [],
            })));
        }
        return Ok(());
    }
    let text = result.contents[0].text.take().unwrap_or_default();
    let page: TextPage = read_text(
        &text,
        selector.unwrap_or_default(),
        MCP_RESOURCE_TEXT,
        DEFAULT_PAGE_BYTES,
    )
    .map_err(|error| error.protocol(MCP_RESOURCE_TEXT.action))?;
    result.contents[0].text = Some(page.text);
    result.first_line = Some(page.first_line);
    result.last_line = Some(page.last_line);
    result.total_lines = Some(page.total_lines);
    result.truncated = page.truncated;
    result.next_selector = page.next_selector;
    Ok(())
}

/// One part of a `resources/read` answer, projected for this protocol, together
/// with the block the stored body and the facts describe.
///
/// `ResourceContents` is `#[non_exhaustive]`, so a content kind this build has never
/// heard of is possible. It is skipped rather than described: its own `uri` is not
/// reachable through a variant this build does not know, and inventing one would be
/// worse than saying nothing about it.
fn content_of(content: ResourceContents) -> Option<(McpResourceContents, Block)> {
    match content {
        ResourceContents::TextResourceContents {
            uri,
            mime_type,
            text,
            ..
        } => {
            let block = Block {
                kind: FactPartKind::Text,
                mime: mime_type.clone(),
                bytes: text.len() as u64,
                text: Some(text.clone()),
            };
            Some((
                McpResourceContents {
                    uri,
                    mime_type,
                    text: Some(text),
                },
                block,
            ))
        }
        ResourceContents::BlobResourceContents {
            uri,
            mime_type,
            blob,
            ..
        } => {
            // The projection, not the bytes: a caller can tell what it did not get
            // and how large it was without a payload this protocol does not carry.
            let mime = mime_type
                .clone()
                .unwrap_or_else(|| "application/octet-stream".to_string());
            let chars = blob.chars().count();
            let block = Block {
                kind: FactPartKind::Resource,
                mime: mime_type.clone(),
                bytes: base64_bytes(&blob),
                text: None,
            };
            Some((
                McpResourceContents {
                    uri,
                    mime_type,
                    text: Some(format!("[Binary content: {mime}, {chars} base64 chars]")),
                },
                block,
            ))
        }
        _ => None,
    }
}

/// Every block of a call's answer, in response order.
///
/// Only a text block contributes text to the body. An image, an audio payload and
/// an embedded resource are named here and never written to the result, so the
/// stored file cannot hold a payload this protocol does not carry.
fn call_blocks(result: &CallToolResult) -> Vec<Block> {
    let mut blocks = Vec::with_capacity(result.content.len() + 1);
    for block in &result.content {
        blocks.push(match block {
            ContentBlock::Text(text) => Block {
                kind: FactPartKind::Text,
                mime: None,
                bytes: text.text.len() as u64,
                text: Some(text.text.clone()),
            },
            ContentBlock::Image(image) => Block {
                kind: FactPartKind::Image,
                mime: Some(image.mime_type.clone()),
                bytes: base64_bytes(&image.data),
                text: None,
            },
            ContentBlock::Audio(audio) => Block {
                kind: FactPartKind::Audio,
                mime: Some(audio.mime_type.clone()),
                bytes: base64_bytes(&audio.data),
                text: None,
            },
            ContentBlock::Resource(embedded) => match &embedded.resource {
                ResourceContents::TextResourceContents {
                    mime_type, text, ..
                } => Block {
                    kind: FactPartKind::Resource,
                    mime: mime_type.clone(),
                    bytes: text.len() as u64,
                    text: None,
                },
                ResourceContents::BlobResourceContents {
                    mime_type, blob, ..
                } => Block {
                    kind: FactPartKind::Resource,
                    mime: mime_type.clone(),
                    bytes: base64_bytes(blob),
                    text: None,
                },
                _ => Block {
                    kind: FactPartKind::Resource,
                    mime: None,
                    bytes: 0,
                    text: None,
                },
            },
            // A link names a resource; it carries no payload of its own.
            ContentBlock::ResourceLink(resource) => Block {
                kind: FactPartKind::Resource,
                mime: resource.mime_type.clone(),
                bytes: 0,
                text: None,
            },
            // `ContentBlock` is `#[non_exhaustive]`, but an unknown `type` tag makes
            // the SDK fail to decode the whole answer, so no variant reaches here
            // that this build cannot name. It contributes no line and no part.
            _ => continue,
        });
    }
    // The structured half of a modern tool result is JSON text: it is the only
    // non-content member that is stored, so a spilled answer does not lose it.
    if let Some(value) = &result.structured_content
        && let Ok(text) = serde_json::to_string(value)
    {
        blocks.push(Block {
            kind: FactPartKind::Structured,
            mime: Some("application/json".to_string()),
            bytes: text.len() as u64,
            text: Some(text),
        });
    }
    blocks
}

/// Bytes a base64 payload decodes to, without decoding it.
fn base64_bytes(data: &str) -> u64 {
    let length = data
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .count() as u64;
    let padding = data
        .bytes()
        .rev()
        .take_while(|byte| *byte == b'=')
        .count()
        .min(2) as u64;
    (length / 4).saturating_mul(3).saturating_sub(padding)
}

fn encode_failure(server: &str, error: &serde_json::Error) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::UpstreamError,
        format!("MCP server {server} returned an object that cannot be encoded: {error}"),
    )
    .with_data(json!({
        "reason": REASON_MCP_ENCODE_FAILED,
        "server": server,
    }))
}

#[cfg(test)]
mod tests;
