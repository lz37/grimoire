//! Graceful close of one workspace registration's MCP servers.
//!
//! `workspace.close` awaits this primitive: the workspace lease admits the
//! graceful close, drains its own in-flight requests, then ends the language
//! servers and finally joins [`McpRuntime::begin_close`], which
//!
//! * **stops admission first** — the registration is recorded as ended before any
//!   process is touched, so a new lease, start or operation answers
//!   `stale_registration` from that instant;
//! * **drains in-flight operations** — a call already running keeps its instance
//!   until it answers, up to [`CLOSE_TIMEOUT`]; the idle ticker's claim count is
//!   the same number this waits on;
//! * **closes every process gracefully** — one bounded cleanup per server, with
//!   the child reaped by the same path a deliberate stop uses;
//! * **preserves failures and retryable state** — a cleanup that did not confirm
//!   is reported per server and keeps its slot `degraded` with the reason, and the
//!   runtime entry survives so a second close can finish the job;
//! * **outlives its caller** — the work runs on its own task, so a caller's
//!   timeout or cancellation never cancels it.

use std::sync::Arc;
use std::time::Duration;

use sigil_protocol::rpc::mcp::McpServerState;
use tokio::sync::watch;

use super::process::Slot;
use super::{CLOSE_TIMEOUT, McpRuntime, WorkspaceMcp};
use crate::workspace::mcp::McpWorkspace;

/// What one graceful close ended.
///
/// `servers` names every slot the registration held, in configuration-independent
/// name order, with its final state: `stopped` when the process ended, `degraded`
/// with the retained reason when a cleanup or an earlier start failed. `complete`
/// is true only when every process ended and every cleanup confirmed.
#[derive(Debug, Clone, PartialEq)]
pub struct McpCloseReport {
  pub workspace: String,
  pub registration: u64,
  pub servers: Vec<McpServerState>,
  pub complete: bool,
}

/// One accepted close per (workspace, registration).
type CloseJobs = std::collections::BTreeMap<(super::ScopeKey, u64), Arc<CloseJob>>;

/// One accepted close, awaited by every caller that asked for it.
pub struct CloseJob {
  outcome: watch::Sender<Option<McpCloseReport>>,
}

impl CloseJob {
  fn new() -> Self {
    Self {
      outcome: watch::channel(None).0,
    }
  }

  fn finish(&self, report: McpCloseReport) {
    self.outcome.send_replace(Some(report));
  }

  /// Wait for the accepted close however long it takes.
  ///
  /// `None` means the worker ended without reporting — a cleanup nobody is
  /// waiting on any more — which the caller must treat as a failed close rather
  /// than as success.
  pub async fn join(&self) -> Option<McpCloseReport> {
    let mut outcome = self.outcome.subscribe();
    loop {
      if let Some(report) = outcome.borrow_and_update().clone() {
        return Some(report);
      }
      if outcome.changed().await.is_err() {
        return None;
      }
    }
  }
}

impl McpRuntime {
  /// Accept a graceful close of one registration and return the shared job.
  ///
  /// Admission stops synchronously here: the registration is recorded as ended
  /// before the worker is spawned, so no caller can start or use a server after
  /// the close was accepted. A second close of the same registration joins the
  /// job that is already running.
  pub fn begin_close(self: &Arc<Self>, workspace: &McpWorkspace) -> Arc<CloseJob> {
    let key = (workspace.scope_key(), workspace.registration);
    let job = {
      let mut closes = self.closes();
      if let Some(job) = closes.get(&key) {
        return Arc::clone(job);
      }
      let job = Arc::new(CloseJob::new());
      closes.insert(key.clone(), Arc::clone(&job));
      job
    };
    let entry = {
      let mut book = self.lock();
      let ended = book
        .ended
        .entry(workspace.scope_key())
        .or_insert(workspace.registration);
      *ended = (*ended).max(workspace.registration);
      match book.entries.get(&workspace.scope_key()) {
        Some(entry) if entry.registration == workspace.registration => Some(Arc::clone(entry)),
        // A newer generation under the same name is not this close's to end.
        _ => None,
      }
    };
    let runtime = Arc::clone(self);
    let worker = Arc::clone(&job);
    let workspace = workspace.clone();
    tokio::spawn(async move {
      let report = match entry {
        Some(entry) => runtime.close_entry(&entry, &workspace).await,
        None => McpCloseReport {
          workspace: workspace.name.clone(),
          registration: workspace.registration,
          servers: Vec::new(),
          complete: true,
        },
      };
      if report.complete {
        // Only a close whose processes are all gone removes the entry; a failed
        // cleanup stays visible and retryable.
        let mut book = runtime.lock();
        if book
          .entries
          .get(&workspace.scope_key())
          .is_some_and(|entry| entry.registration == workspace.registration)
        {
          book.entries.remove(&workspace.scope_key());
        }
      }
      worker.finish(report);
      runtime.closes().remove(&key);
    });
    job
  }

  async fn close_entry(
    &self,
    entry: &Arc<WorkspaceMcp>,
    workspace: &McpWorkspace,
  ) -> McpCloseReport {
    let (servers, complete) = entry.close_gracefully(CLOSE_TIMEOUT).await;
    McpCloseReport {
      workspace: workspace.name.clone(),
      registration: workspace.registration,
      servers,
      complete,
    }
  }

  fn closes(&self) -> std::sync::MutexGuard<'_, CloseJobs> {
    self
      .closes
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
  }
}

impl WorkspaceMcp {
  /// Stop admission, drain, and close every process of this generation.
  ///
  /// The in-flight count `Active` maintains is what the drain waits on; the same
  /// `live` latch [`WorkspaceMcp::install`] reads refuses an instance a still
  /// running start might otherwise install. No transition lock is taken, because
  /// the latch already makes a late install end itself, and waiting for a handshake
  /// that may never answer would make the close unbounded.
  async fn close_gracefully(&self, drain: Duration) -> (Vec<McpServerState>, bool) {
    let slots: Vec<(String, Arc<Slot>)> = {
      let mut state = self.state();
      state.live = false;
      self.closing.send_replace(true);
      let slots: Vec<(String, Arc<Slot>)> = state
        .slots
        .iter()
        .map(|(name, slot)| (name.clone(), Arc::clone(slot)))
        .collect();
      // Latch every slot before the state lock is released: a claim either
      // happened before this point and is drained below, or arrives later and
      // is refused.
      for (_, slot) in &slots {
        slot.close_admission();
      }
      slots
    };
    let deadline = tokio::time::Instant::now() + drain;
    for (_, slot) in &slots {
      slot.drain(deadline).await;
    }
    let mut states = Vec::with_capacity(slots.len());
    let mut complete = true;
    for (name, slot) in slots {
      let (state, ended) = slot.close_gracefully(&name).await;
      complete &= ended;
      states.push(state);
    }
    (states, complete)
  }
}
