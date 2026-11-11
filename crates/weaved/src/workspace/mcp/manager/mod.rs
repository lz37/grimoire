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
//!
//! The pieces: `process` holds one server's process and the state a slot
//! remembers, `lifecycle` the transitions, `query` the read and call operations,
//! and `content` the projection of upstream answers. This file owns the registry
//! those operations look a server up through.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use futures_util::future::BoxFuture;
use serde_json::json;
use sigil_protocol::{ErrorCode, McpServerState, ProtocolError, WorkspaceStatus};
use tokio::sync::watch;

use crate::notices::{NoticeContext, Notices};

use self::process::{Instance, Slot};
use super::McpWorkspace;
use super::REASON_STALE_REGISTRATION;
use super::catalog::{Catalog, Resources};
use super::client::{self, Started};
use super::config::McpServer;
use super::tap::Tap;

mod content;
mod lifecycle;
mod process;
mod query;

// The names the tests in `tests` read through `use super::*`. Before the split
// they were plain imports of this file; each part now imports what it needs from
// `crate::workspace::mcp` itself, so only the test build refers to these.
#[cfg(test)]
pub(super) use super::{
    IdleStop, REASON_MCP_FRAME_UNAVAILABLE, REASON_MCP_IDLE_STOPPED, REASON_MCP_NOT_LISTED,
    REASON_MCP_STOPPED, REASON_MCP_UNKNOWN_TOOL,
};
#[cfg(test)]
pub(super) use serde_json::{Map, Value};

/// How long one stop waits for a child to end before it settles for cancellation.
pub const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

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
}

fn state(server: &str, status: WorkspaceStatus, error: Option<ProtocolError>) -> McpServerState {
    McpServerState {
        server: server.to_string(),
        status,
        error,
    }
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

#[cfg(test)]
mod tests;
