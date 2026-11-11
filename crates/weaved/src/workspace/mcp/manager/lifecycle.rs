//! The lifecycle transitions of one registration's servers: start, stop and
//! restart, the idle reclaimer, and the two ways a registration ends.
//!
//! Every transition of one server is serialized by `Slot::transition` and never by
//! a map lock, so two servers start independently and a slow handshake blocks
//! nothing but its own name.

use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use sigil_protocol::{ErrorCode, McpServerState, ProtocolError, WorkspaceStatus};

use crate::notices::NoticeContext;
use crate::workspace::mcp::catalog::{Catalog, Resources};
use crate::workspace::mcp::config::McpServer;
use crate::workspace::mcp::tap::Tap;
use crate::workspace::mcp::{IdleStop, REASON_STALE_REGISTRATION};

use super::process::{Instance, Slot, supervise, wait_closed};
use super::{CLOSE_TIMEOUT, Connect, Lifecycle, McpRuntime, McpWorkspace, WorkspaceMcp, state};

impl McpRuntime {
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
}

impl McpRuntime {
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
}

impl WorkspaceMcp {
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
                slot.fail(error.clone());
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
                slot.fail(error.clone());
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
    pub(super) fn cancel_all(&self) {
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
