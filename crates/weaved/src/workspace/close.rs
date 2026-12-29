//! Graceful close of one workspace registration, and release of one agent's
//! leases.
//!
//! `workspace.close` is the only way a workspace binding ends. It is a lease
//! transition first and a cleanup second:
//!
//! * **Admission is atomic.** The registry checks the other holders and writes
//!   `Closing` under one write lock, so either the close is refused with
//!   `ws_in_use` and nothing was touched, or no new operation can be admitted
//!   from that instant.
//! * **In-flight work drains.** Operations admitted before the transition keep
//!   running; the cleanup waits for the workspaces's activity count to reach
//!   zero before it stops a service, because a request that is still executing
//!   is not exited.
//! * **Services end gracefully.** The language servers get their shutdown, and
//!   the MCP servers go through [`McpRuntime::begin_close`], which stops
//!   admission, drains its own calls and closes every process.
//! * **The caller's budget bounds only its own wait.** `timeout_ms` answers
//!   `timeout` with `ws_close_in_progress` while the cleanup continues on its own
//!   task; a later close joins that job instead of starting a second one.
//! * **Failure is retained.** A cleanup that did not confirm leaves the record
//!   `Closing` with the per-server detail, so the same close can be retried and
//!   a status read still sees the state.
//! * **Success alone removes the binding.** The registry forgets the name only
//!   after every service confirmed, and only for the registration that was
//!   admitted for closing.
//!
//! `workspace.release` uses the same path for the hooks a host calls after
//! disposing an agent: removing the last lease admits the close in the same lock
//! section, so an open workspace with no holders cannot be stranded.

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::workspace::{
  WorkspaceCloseParams, WorkspaceReleaseItem, WorkspaceReleaseOutcome, WorkspaceReleaseParams,
  WorkspaceReleaseResult,
};
use tokio::sync::watch;

use super::{
  CloseAdmission, LspRuntime, McpCloseReport, McpRuntime, REASON_WORKSPACE_CLOSE_FAILED,
  REASON_WS_CLOSE_IN_PROGRESS, Registry, ReleaseItem, caller_agent,
};
use crate::exec::{StreamTask, Terminal, bound_registration, cancelled, decode, encode};

/// What one graceful workspace close ended.
#[derive(Debug, Clone, PartialEq)]
pub struct WorkspaceCloseReport {
  /// Workspace name; the binding that stopped resolving on success.
  pub name: String,
  /// The registration that was ended.
  pub registration: u64,
  /// Per-server MCP outcome, when the workspace configured MCP servers.
  pub mcp: Option<McpCloseReport>,
  /// True only when every service ended and the binding was removed.
  pub complete: bool,
}

/// One accepted close per workspace name, awaited by every caller that joins it.
#[derive(Debug)]
pub struct CloseJob {
  outcome: watch::Sender<Option<WorkspaceCloseReport>>,
}

impl CloseJob {
  pub(super) fn new() -> Self {
    Self {
      outcome: watch::channel(None).0,
    }
  }

  /// Whether the worker for this job is still running.
  pub(super) fn is_pending(&self) -> bool {
    self.outcome.borrow().is_none()
  }

  pub(super) fn finish(&self, report: WorkspaceCloseReport) {
    self.outcome.send_replace(Some(report));
  }

  /// Wait for the accepted close, at most `budget`.
  ///
  /// `None` means the close is still running: the caller is answered `timeout`
  /// while the work continues.
  pub async fn wait(&self, budget: Duration) -> Option<WorkspaceCloseReport> {
    let mut outcome = self.outcome.subscribe();
    let settled = async {
      loop {
        if let Some(report) = outcome.borrow_and_update().clone() {
          return Some(report);
        }
        if outcome.changed().await.is_err() {
          return None;
        }
      }
    };
    tokio::time::timeout(budget, settled).await.ok().flatten()
  }
}

/// `workspace.close`: admit, start or join the cleanup, and wait for it.
///
/// Errors are the three the contract names: `precondition_failed`/`ws_in_use`
/// before anything changes, `timeout`/`ws_close_in_progress` when the caller's
/// budget ends with the cleanup still running, and
/// `upstream_error`/`workspace_close_failed` when a service did not confirm. In
/// the last two the record stays `closing` and is retryable.
pub fn close(
  task: StreamTask,
  registry: Arc<Registry>,
  lsp: Arc<LspRuntime>,
  mcp: Arc<McpRuntime>,
) -> futures_util::future::BoxFuture<'static, Terminal> {
  Box::pin(async move {
    let StreamTask { request, stop, .. } = task;
    let params: WorkspaceCloseParams = match decode(&request) {
      Ok(params) => params,
      Err(error) => return Terminal::Err(error),
    };
    if stop.is_stopped() {
      return Terminal::Err(cancelled("cancelled"));
    }
    let agent = caller_agent(&request).to_string();
    let expected = match bound_registration(&request, &params.name) {
      Ok(expected) => expected,
      Err(error) => return Terminal::Err(error),
    };
    let admission = match registry.begin_close_for(&params.name, &agent, expected) {
      Ok(admission) => admission,
      Err(error) => return Terminal::Err(error),
    };
    // Admission and worker start are one synchronous section: a cancelled
    // caller can never leave a `Closing` record with nobody cleaning it up.
    if admission.start {
      spawn(&registry, &lsp, &mcp, &admission);
    }
    let budget = Duration::from_millis(params.timeout_ms);
    let waited = tokio::select! {
        biased;
        // A cancelled caller stops waiting; the worker it started does not stop.
        () = stop.stopped() => return Terminal::Err(cancelled("cancelled")),
        report = admission.job.wait(budget) => report,
    };
    match waited {
      Some(report) if report.complete => encode(Ok(admission.info)),
      Some(report) => Terminal::Err(close_failed(&report)),
      None => Terminal::Err(close_in_progress(
        &admission.name,
        admission.registration,
        params.timeout_ms,
      )),
    }
  })
}

/// `workspace.release`: drop every lease `params.agent` holds on this node.
///
/// Removing the last lease of a workspace admits its graceful close in the same
/// lock section. Every such close is started before this future can be
/// cancelled, so a disposed agent cannot strand a workspace that nobody holds.
pub fn release(
  task: StreamTask,
  registry: Arc<Registry>,
  lsp: Arc<LspRuntime>,
  mcp: Arc<McpRuntime>,
  users: Arc<super::usage::Consumers>,
) -> futures_util::future::BoxFuture<'static, Terminal> {
  Box::pin(async move {
    let StreamTask { request, stop, .. } = task;
    let params: WorkspaceReleaseParams = match decode(&request) {
      Ok(params) => params,
      Err(error) => return Terminal::Err(error),
    };
    if stop.is_stopped() {
      return Terminal::Err(cancelled("cancelled"));
    }
    let agent = match params.agent {
      Some(agent) => agent,
      None => caller_agent(&request).to_string(),
    };
    users.release(&agent);
    let released = registry.release_agent(&agent);
    // Every admitted close is started before anything can be cancelled: a
    // disposed agent never leaves an open workspace without holders.
    for item in &released {
      if let Some(admission) = &item.admission
        && admission.start
      {
        spawn(&registry, &lsp, &mcp, admission);
      }
    }
    let budget = Duration::from_millis(params.timeout_ms);
    let waiting = async move {
      let deadline = Instant::now() + budget;
      let mut workspaces = Vec::with_capacity(released.len());
      for item in released {
        workspaces.push(settle(&item, deadline).await);
      }
      encode(Ok(WorkspaceReleaseResult { agent, workspaces }))
    };
    tokio::select! {
        biased;
        // A cancelled caller stops waiting; the cleanups it started do not.
        () = stop.stopped() => Terminal::Err(cancelled("cancelled")),
        terminal = waiting => terminal,
    }
  })
}

/// One release item's outcome, waiting at most the caller's remaining budget.
pub(super) async fn settle(item: &ReleaseItem, deadline: Instant) -> WorkspaceReleaseItem {
  let Some(admission) = &item.admission else {
    return WorkspaceReleaseItem {
      name: item.name.clone(),
      outcome: WorkspaceReleaseOutcome::Released,
      holder_count: item.holder_count,
      registration: None,
      reason: None,
    };
  };
  let remaining = deadline.saturating_duration_since(Instant::now());
  match admission.job.wait(remaining).await {
    Some(report) if report.complete => WorkspaceReleaseItem {
      name: item.name.clone(),
      outcome: WorkspaceReleaseOutcome::Closed,
      holder_count: 0,
      registration: admission.info.registration.clone(),
      reason: None,
    },
    Some(_) => WorkspaceReleaseItem {
      name: item.name.clone(),
      outcome: WorkspaceReleaseOutcome::Failed,
      holder_count: 0,
      registration: None,
      reason: Some(REASON_WORKSPACE_CLOSE_FAILED.to_string()),
    },
    None => WorkspaceReleaseItem {
      name: item.name.clone(),
      outcome: WorkspaceReleaseOutcome::Closing,
      holder_count: 0,
      registration: None,
      reason: None,
    },
  }
}

/// Start the cleanup worker for one admission.
///
/// The task is not owned by the caller: it finishes whatever the request, the
/// link or the host does, and it is the only writer of the job's outcome.
fn spawn(
  registry: &Arc<Registry>,
  lsp: &Arc<LspRuntime>,
  mcp: &Arc<McpRuntime>,
  admission: &CloseAdmission,
) {
  let registry = Arc::clone(registry);
  let lsp = Arc::clone(lsp);
  let mcp = Arc::clone(mcp);
  let admission = admission.clone();
  tokio::spawn(async move {
    let report = run(&lsp, &mcp, &admission).await;
    if report.complete {
      // Removal happens before the job wakes its waiters, so an answer that
      // says the workspace closed never races a status read that still finds it.
      registry.finish_close(&report.name, report.registration);
    }
    registry.release_close_job(&report.name, report.registration, &admission.job);
    admission.job.finish(report);
  });
}

/// Drain admitted work, end the services, and report what they said.
async fn run(
  lsp: &Arc<LspRuntime>,
  mcp: &Arc<McpRuntime>,
  admission: &CloseAdmission,
) -> WorkspaceCloseReport {
  // An operation admitted before `Closing` is still a running request; the
  // close waits for it rather than stopping a server under its feet.
  admission.activity.drained().await;
  // Language servers shut down through the same path a reload uses: one
  // graceful stop per running server, and the next operation starts fresh ones.
  // The shutdown blocks on child handshakes and joins, so it must not run on
  // weaved's current-thread runtime: that would starve this caller's timeout
  // and every other request on the node.
  let lsp = Arc::clone(lsp);
  let name = admission.name.clone();
  let _ = tokio::task::spawn_blocking(move || lsp.stop_workspace(&name)).await;
  // A worker that reported nothing is a failure to confirm, not success: the
  // record stays `Closing` and a retry runs the close again.
  let mcp = mcp.begin_close(&admission.mcp).join().await;
  let complete = mcp.as_ref().is_some_and(|report| report.complete);
  WorkspaceCloseReport {
    name: admission.name.clone(),
    registration: admission.registration,
    mcp,
    complete,
  }
}

/// `upstream_error` for a cleanup that did not confirm every service ended.
fn close_failed(report: &WorkspaceCloseReport) -> ProtocolError {
  let servers = report
    .mcp
    .as_ref()
    .map(|mcp| mcp.servers.clone())
    .unwrap_or_default();
  ProtocolError::new(
    ErrorCode::UpstreamError,
    format!(
      "the close of workspace {:?} did not confirm every service ended; it stays closing and can be retried",
      report.name
    ),
  )
  .with_data(json!({
      "reason": REASON_WORKSPACE_CLOSE_FAILED,
      "workspace": report.name,
      "workspace_registration": report.registration,
      "servers": servers,
  }))
}

/// `timeout` for a caller whose wait budget ended while the cleanup continues.
fn close_in_progress(name: &str, registration: u64, timeout_ms: u64) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::Timeout,
    format!("the close of workspace {name:?} is still running after {timeout_ms} ms; it continues"),
  )
  .with_data(json!({
      "reason": REASON_WS_CLOSE_IN_PROGRESS,
      "workspace": name,
      "workspace_registration": registration,
      "timeout_ms": timeout_ms,
  }))
}
