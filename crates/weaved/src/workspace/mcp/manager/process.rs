//! One configured server's process: the state a slot remembers, the claim an
//! operation holds on the instance, and the supervisor that ends a child whose
//! connection ended on its own.
//!
//! The module document of [`super`] explains what the runtime as a whole
//! promises; this file is the per-server half of it.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use process_wrap::tokio::ChildWrapper;
use rmcp::service::{Peer, RoleClient};
use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::mcp::McpServerState;
use sigil_protocol::rpc::workspace::WorkspaceStatus;
use tokio::sync::{Notify, watch};

use super::{Absent, CLOSE_TIMEOUT, state};
use crate::workspace::mcp::REASON_MCP_STOP_INCOMPLETE;
use crate::workspace::mcp::catalog::{Catalog, Resources};
use crate::workspace::mcp::client::{self, Started, TransportKind};
use crate::workspace::mcp::tap::Tap;

/// One operation's claim on a running server.
///
/// While it exists the idle ticker skips the server, so an operation that has an
/// instance always keeps it for as long as it needs it. Dropping the claim ends
/// the operation: the idle clock restarts and the server becomes reclaimable.
pub(super) struct Active {
  slot: Arc<Slot>,
  instance: Arc<Instance>,
}

impl Active {
  pub(super) fn instance(&self) -> &Arc<Instance> {
    &self.instance
  }
}

impl Drop for Active {
  fn drop(&mut self) {
    // The slot count is updated before the instance clock is touched, so a
    // concurrent claim either sees this operation or this drop, and neither lock
    // is held while the other is taken.
    let mut state = self.slot.lock();
    state.in_flight = state.in_flight.saturating_sub(1);
    let idle = state.in_flight == 0;
    drop(state);
    // The server was used until this instant, whatever the operation's
    // duration: the idle window starts when the last use ends.
    self.instance.touch();
    if idle {
      // A graceful close waits on this count; a stored permit covers a drain
      // that is about to check the same number.
      self.slot.drained.notify_one();
    }
  }
}

/// Resolve when a workspace generation ends.
pub(super) async fn wait_closed(state: &mut watch::Receiver<bool>) {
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
pub(super) struct Slot {
  /// Serializes start, stop and restart for this one name. Held across the
  /// handshake, so two concurrent starts cannot leave two processes behind.
  pub(super) transition: tokio::sync::Mutex<()>,
  /// Signalled when the in-flight count reaches zero, so a graceful close can
  /// wait for the operations a caller is still expecting.
  drained: Notify,
  state: Mutex<SlotState>,
}

#[derive(Default)]
pub(super) struct SlotState {
  pub(super) state: State,
  /// Operations running through the current instance. A server with one is
  /// never reclaimed: its caller is still waiting for an answer.
  in_flight: usize,
  /// Latched by a graceful close: no later operation may claim this slot, so a
  /// request that read the workspace before the close cannot start work the
  /// drain already passed.
  closed: bool,
}

#[derive(Default)]
pub(super) enum State {
  #[default]
  Empty,
  IdleStopped,
  Failed {
    /// Why the last start failed. The state itself is what a caller reads
    /// (`degraded`, and `idle_stopped` for the absence), so the reason travels
    /// with the slot without being answered with again.
    #[allow(dead_code)]
    error: ProtocolError,
    idle_stopped: bool,
  },
  Running {
    instance: Arc<Instance>,
  },
}

impl Slot {
  pub(super) fn lock(&self) -> MutexGuard<'_, SlotState> {
    self
      .state
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
  }

  pub(super) fn status(&self) -> WorkspaceStatus {
    match &self.lock().state {
      State::Running { instance } if instance.is_alive() => WorkspaceStatus::Running,
      State::Running { .. } | State::Failed { .. } => WorkspaceStatus::Degraded,
      State::Empty | State::IdleStopped => WorkspaceStatus::Stopped,
    }
  }

  pub(super) fn running(&self) -> Option<Arc<Instance>> {
    match &self.lock().state {
      State::Running { instance } if instance.is_alive() => Some(Arc::clone(instance)),
      _ => None,
    }
  }

  pub(super) fn install(&self, instance: Arc<Instance>) {
    self.lock().state = State::Running { instance };
  }

  pub(super) fn clear(&self) {
    self.lock().state = State::Empty;
  }

  pub(super) fn take(&self) -> Option<Arc<Instance>> {
    let mut state = self.lock();
    match std::mem::take(&mut state.state) {
      State::Running { instance } => Some(instance),
      other => {
        state.state = other;
        None
      }
    }
  }

  /// Record a failed start without losing the idle marker it replaces.
  pub(super) fn fail(&self, error: ProtocolError) {
    let mut state = self.lock();
    let idle_stopped = matches!(
      state.state,
      State::IdleStopped
        | State::Failed {
          idle_stopped: true,
          ..
        }
    );
    state.state = State::Failed {
      error,
      idle_stopped,
    };
  }

  /// Why this slot has no running instance.
  pub(super) fn absent(&self) -> Absent {
    match self.lock().state {
      State::IdleStopped
      | State::Failed {
        idle_stopped: true, ..
      } => Absent::IdleStopped,
      _ => Absent::Stopped,
    }
  }

  /// The reason this slot's last start failed, if it did.
  ///
  /// A failure is retained for status and query refusals until the next start.
  pub(super) fn failure(&self) -> Option<ProtocolError> {
    match &self.lock().state {
      State::Failed { error, .. } => Some(error.clone()),
      _ => None,
    }
  }

  /// Wait until the operations in flight on this slot have ended.
  ///
  /// `deadline` bounds the wait: a call a caller is still expecting is drained,
  /// but a call that never ends cannot hold the close forever. The permit stored
  /// by [`Active`]'s drop covers the drop that lands between the check and the
  /// wait, so a drain never sleeps through a completion it could have seen.
  pub(super) async fn drain(&self, deadline: tokio::time::Instant) {
    loop {
      {
        let state = self.lock();
        if state.in_flight == 0 {
          return;
        }
      }
      let left = deadline.saturating_duration_since(tokio::time::Instant::now());
      if left.is_zero() {
        return;
      }
      tokio::select! {
          () = tokio::time::sleep(left) => return,
          () = self.drained.notified() => {}
      }
    }
  }

  /// Refuse every later operation on this slot.
  ///
  /// The check and a claim share the slot lock, so an operation either claims
  /// before the close latches this and is drained, or arrives after and is
  /// refused instead of running under a process the close is ending.
  pub(super) fn close_admission(&self) {
    self.lock().closed = true;
  }

  /// End this slot's process as part of a graceful close.
  ///
  /// The instance is taken before anything awaits, so a concurrent close finds
  /// nothing to end. A process this close ended reports `stopped`; a cleanup that
  /// did not confirm reports `degraded` with the reason and leaves that reason in
  /// the slot, so a retry can see it. A slot that was already failed reports its
  /// retained reason without pretending a process ended.
  pub(super) async fn close_gracefully(&self, server: &str) -> (McpServerState, bool) {
    let previous = self.take();
    match previous {
      Some(instance) => {
        // A connection that already ended has no cleanup left to confirm; the
        // close still reaps whatever the process left behind, but it is not a
        // failure to report.
        let alive = instance.is_alive();
        match instance.close().await {
          None => {
            self.clear();
            (state(server, WorkspaceStatus::Stopped, None), true)
          }
          Some(_) if !alive => {
            self.clear();
            (state(server, WorkspaceStatus::Stopped, None), true)
          }
          Some(error) => {
            self.fail(error.clone());
            (state(server, WorkspaceStatus::Degraded, Some(error)), false)
          }
        }
      }
      None => {
        let failure = self.failure();
        let status = if failure.is_some() {
          WorkspaceStatus::Degraded
        } else {
          WorkspaceStatus::Stopped
        };
        (state(server, status, failure), true)
      }
    }
  }

  /// Begin one operation on this slot's running instance.
  ///
  /// Returning `None` means the server is not running; the caller reports the
  /// reason from [`Slot::absent`]. The claim increments the in-flight count and
  /// touches the idle clock under one lock, so a concurrent reclaim either sees
  /// the operation and skips the server, or took the instance first and this
  /// claim finds nothing.
  pub(super) fn enter(slot: &Arc<Slot>) -> Option<Active> {
    let mut state = slot.lock();
    if state.closed {
      return None;
    }
    let instance = match &state.state {
      State::Running { instance } if instance.is_alive() => Arc::clone(instance),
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
  pub(super) async fn reclaim(
    &self,
    idle: Duration,
    now: tokio::time::Instant,
  ) -> Option<Duration> {
    let _transition = self.transition.lock().await;
    let (instance, unused) = {
      let mut state = self.lock();
      let instance = match &state.state {
        State::Running { instance } if instance.is_alive() => Arc::clone(instance),
        _ => return None,
      };
      if state.in_flight > 0 || instance.dependents.is_held() {
        return None;
      }
      let unused = instance.idle_for(now);
      if unused < idle {
        return None;
      }
      state.state = State::IdleStopped;
      (instance, unused)
    };
    // The stop every other stop takes. A cleanup that does not confirm is not
    // an answer to anybody: this reclaim reports itself, not its cleanup.
    instance.close().await;
    Some(unused)
  }

  /// Stop one server, if this slot has one.
  ///
  /// A deliberate stop is the end of whatever this slot remembered: the slot is
  /// `Empty` afterwards, so the next answer is the plain `stopped` of a server
  /// nobody started and not the idle mark or the failure of the process that was
  /// stopped.
  pub(super) async fn stop(&self, server: &str, on_remove: impl FnOnce()) -> McpServerState {
    let _transition = self.transition.lock().await;
    let previous = self.take();
    self.clear();
    let error = match previous {
      Some(instance) => {
        on_remove();
        instance.close().await
      }
      None => None,
    };
    state(server, WorkspaceStatus::Stopped, error)
  }
}

/// One running connection, with process ownership only for stdio.
pub(super) struct Instance {
  pub(super) id: u64,
  pub(super) stateful: bool,
  pub(super) dependents: crate::workspace::usage::Dependents,
  pub(super) catalog: Arc<Catalog>,
  /// What this connection declared about resources, and its catalog generation.
  pub(super) resources: Arc<Resources>,
  pub(super) tap: Arc<Tap>,
  pub(super) peer: Peer<RoleClient>,
  /// The kind of transport this connection actually started on, without the
  /// endpoint or its headers. Query errors use this rather than a caller's
  /// configuration snapshot, which can be stale across a reload.
  pub(super) transport: TransportKind,
  /// When an operation last started or ended on this instance. The idle ticker
  /// compares it with `[mcp] idle_ms`; a start sets it.
  touched: Mutex<tokio::time::Instant>,
  /// One catalog walk at a time: a second concurrent walk would only interleave
  /// two enumerations of the same list.
  pub(super) walk: tokio::sync::Mutex<()>,
  /// Take the SDK service and its optional network bridge together on close.
  connection: Mutex<Option<Started>>,
  /// Only a local child needs a supervisor. Exactly one of close and the
  /// supervisor takes it from the slot and reaps the process tree.
  child: Option<ChildSlot>,
}

impl Instance {
  pub(super) fn new(
    mut started: Started,
    catalog: Arc<Catalog>,
    resources: Arc<Resources>,
    tap: Arc<Tap>,
    transport: TransportKind,
  ) -> Self {
    let peer = started.service.peer().clone();
    Self {
      id: crate::workspace::usage::instance_id(),
      stateful: started.stateful,
      dependents: Default::default(),
      catalog,
      resources,
      tap,
      peer,
      transport,
      touched: Mutex::new(tokio::time::Instant::now()),
      walk: tokio::sync::Mutex::new(()),
      child: started
        .child
        .take()
        .map(|child| Arc::new(Mutex::new(Some(child)))),
      connection: Mutex::new(Some(started)),
    }
  }

  pub(super) fn supervise(&self) {
    if let Some(child) = &self.child {
      let tap = Arc::clone(&self.tap);
      let child = Arc::clone(child);
      tokio::spawn(async move {
        tap.ended().await;
        client::end_child(&child, CLOSE_TIMEOUT).await;
      });
    }
  }

  /// Record that the server was used just now.
  ///
  /// Every `mcp.*` operation that reaches an instance touches it, and so does a
  /// duplicate `mcp.start`/`mcp.restart` of one that is already up: the point of
  /// the clock is "when did a caller last ask for this server", not "when did the
  /// process last do a byte of work".
  pub(super) fn touch(&self) {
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
  pub(super) fn is_alive(&self) -> bool {
    !self.peer.is_transport_closed() && self.lock().is_some()
  }

  /// Ask the process to end, waiting a bounded time for its cleanup.
  ///
  /// The child is taken out first — before the halt that wakes a supervisor — so
  /// this close owns it: a connection that ended on its own lets its supervisor
  /// find nothing to reap, and the supervisor cannot kill a process this close is
  /// still ending gracefully. The service is taken out before anything awaits, so
  /// a second close finds nothing to do instead of closing twice.
  pub(super) async fn close(&self) -> Option<ProtocolError> {
    let child = self.take_child();
    self.catalog.invalidate();
    self.tap.halt();
    let mut error = None;
    let connection = self.lock().take();
    if let Some(mut connection) = connection {
      error = match connection.service.close_with_timeout(CLOSE_TIMEOUT).await {
        Ok(Some(_reason)) => None,
        Ok(None) => Some(stop_incomplete()),
        Err(_) => Some(stop_incomplete_with("the close task failed")),
      };
      // Closing the SDK only closes its pipe. Keep the slot's transition lock
      // until the bridge has finished DELETE for the old authenticated session.
      drop(connection.service);
      if let Some(mut bridge) = connection.bridge {
        match tokio::time::timeout(CLOSE_TIMEOUT, &mut bridge).await {
          Ok(Ok(())) => {}
          Ok(Err(_)) => error = Some(stop_incomplete_with("the network bridge failed")),
          Err(_) => {
            bridge.abort();
            error = Some(stop_incomplete());
          }
        }
      }
    }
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
  pub(super) fn cancel(&self) {
    let child = self.take_child();
    self.catalog.invalidate();
    self.tap.halt();
    if let Some(connection) = self.lock().take() {
      // Detach the bridge on nonblocking cancellation; SDK EOF still drives
      // bounded remote teardown, even though this caller cannot await it.
      connection.service.cancellation_token().cancel();
    }
    if let Some(mut child) = child {
      let _ = child.start_kill();
    }
  }

  /// Take the child out of the slot, for whichever path ends this instance.
  fn take_child(&self) -> Option<Box<dyn ChildWrapper>> {
    self
      .child
      .as_ref()?
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
      .take()
  }

  fn lock(&self) -> MutexGuard<'_, Option<Started>> {
    self
      .connection
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
  }
}

type ChildSlot = Arc<Mutex<Option<Box<dyn ChildWrapper>>>>;

fn stop_incomplete() -> ProtocolError {
  stop_incomplete_with("the server did not finish its cleanup in time")
}

fn stop_incomplete_with(detail: &str) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::UpstreamError,
    format!("MCP server was cancelled, but its cleanup did not confirm: {detail}"),
  )
  .with_data(json!({ "reason": REASON_MCP_STOP_INCOMPLETE }))
}
