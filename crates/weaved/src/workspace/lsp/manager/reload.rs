//! `lsp.reload`: one accepted reconcile per workspace and server.
//!
//! A reload re-reads `.lsp.json`, stops the selected entries and starts them again
//! from the configuration that is now on disk. Three properties make it safe to
//! expose to a model:
//!
//! * **One accepted operation per key.** A second caller for the same workspace and
//!   server joins the reload that is already running instead of stopping the
//!   server it is starting; the map in [`LspRuntime`] is the whole bookkeeping, and
//!   an entry disappears when its reload finishes.
//! * **The caller's budget is a wait, not a cancel.** The work runs on its own
//!   thread and finishes whatever the caller does. Expiry is answered as `timeout`
//!   with `lsp_reload_in_progress`, and the model observes the result through
//!   `lsp_stat` afterwards — the accepted restart is never lost to a slow caller.
//! * **Never a resurrected registration.** The work is bound to the registration it
//!   was accepted against, and every step revalidates it. A workspace closed,
//!   reopened or reloaded while the job was queued replaces that registration, and
//!   the job then finishes `stopped` without creating an entry or a process: a
//!   closed workspace is never started again by work it accepted before it closed.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::lsp::LspReloadServer;
use sigil_protocol::rpc::workspace::WorkspaceStatus;
use tokio::sync::watch;

use super::{Lease, LspRuntime, REASON_LSP_UNCONFIGURED};
use crate::workspace::lsp::LspServer;
use crate::workspace::{Environment, Registry};

/// `data.reason` for a reload whose caller wait expired while it continues.
pub const REASON_LSP_RELOAD_IN_PROGRESS: &str = "lsp_reload_in_progress";

/// Everything one accepted reload was accepted against.
///
/// The configuration is the snapshot the caller's accept read, so the job never
/// re-reads a file the acceptance already described. The identity and the lease
/// are the registration that snapshot belongs to: a close, a reopen or a workspace
/// reload replaces both, and a job that finds either gone must not start anything.
pub(crate) struct Accepted {
  /// Workspace the reload was accepted for.
  pub workspace: String,
  /// Registry identity of the registration it was accepted against.
  pub identity: u64,
  /// Root and environment of that registration.
  pub root: PathBuf,
  pub access: Environment,
  /// The entry the new configuration gives this server, or `None` when the
  /// configuration no longer lists it and the process is only stopped.
  pub config: Option<LspServer>,
  /// The runtime lifetime of the registration above.
  pub lease: Arc<Lease>,
  pub confirm_ready: bool,
}

impl Accepted {
  /// Whether this job still describes the workspace's registration.
  ///
  /// The registry identity covers a close and a reopen under the same name; the
  /// runtime lease covers the entry a close or a workspace reload ended. A job
  /// needs both, because either one changing means the configuration it holds is
  /// not the workspace's any more.
  fn current(&self, registry: &Registry, runtime: &LspRuntime) -> bool {
    registry
      .read()
      .get(&self.workspace)
      .is_some_and(|workspace| {
        workspace.registration == self.identity
          && matches!(
            workspace.state,
            crate::workspace::WorkspaceState::Open { .. }
          )
      })
      && runtime.leased(&self.workspace, &self.lease)
  }
}

/// One accepted reload of one server, awaited by every caller that asked for it.
pub(crate) struct ReloadJob {
  accepted: Accepted,
  next: Mutex<Option<Arc<Self>>>,
  outcome: watch::Sender<Option<LspReloadServer>>,
}

impl ReloadJob {
  fn new(accepted: Accepted) -> Self {
    Self {
      accepted,
      next: Mutex::new(None),
      outcome: watch::channel(None).0,
    }
  }

  /// Publish the outcome and wake every waiter.
  fn finish(&self, outcome: LspReloadServer) {
    self.outcome.send_replace(Some(outcome));
  }

  /// Wait for the accepted reload, at most `budget`.
  ///
  /// `None` means the reload is still running: the caller is answered `timeout`
  /// while the work continues, which is exactly what the contract says a caller's
  /// budget bounds.
  pub(crate) async fn wait(&self, budget: Duration) -> Option<LspReloadServer> {
    tokio::time::timeout(budget, self.join()).await.ok()
  }

  pub(crate) async fn join(&self) -> LspReloadServer {
    let mut outcome = self.outcome.subscribe();
    loop {
      if let Some(outcome) = outcome.borrow_and_update().clone() {
        return outcome;
      }
      outcome
        .changed()
        .await
        .expect("the job still holds the outcome sender");
    }
  }
}

pub(crate) struct ReloadTarget {
  pub(crate) name: String,
  pub(crate) registration: u64,
  pub(crate) root: PathBuf,
  pub(crate) environment: Arc<Environment>,
  pub(crate) entries: Vec<(String, Option<LspServer>)>,
}

impl LspRuntime {
  pub(crate) fn accept_selected(
    self: &Arc<Self>,
    registry: Arc<Registry>,
    target: ReloadTarget,
  ) -> Vec<Arc<ReloadJob>> {
    if target.entries.is_empty() {
      return Vec::new();
    }
    let lease = self.lease(&target.name);
    target
      .entries
      .into_iter()
      .map(|(server, config)| {
        self.begin_reload(
          Arc::clone(&registry),
          &server,
          Accepted {
            workspace: target.name.clone(),
            identity: target.registration,
            root: target.root.clone(),
            access: target.environment.as_ref().clone(),
            config,
            lease: Arc::clone(&lease),
            confirm_ready: true,
          },
        )
      })
      .collect()
  }

  /// Join the reload already running for this key, or accept a new one.
  ///
  /// Equal declarations within a registration share one job. A newer
  /// declaration waits its turn on the existing worker, not a new thread.
  /// Whatever the caller accepted travels with the job, which is how work that
  /// outlives the caller still knows what it was accepted against.
  pub(crate) fn begin_reload(
    self: &Arc<Self>,
    registry: Arc<Registry>,
    server: &str,
    accepted: Accepted,
  ) -> Arc<ReloadJob> {
    let key = (accepted.workspace.clone(), server.to_string());
    let mut jobs = self
      .reloads
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(tail) = jobs.get_mut(&key)
      && tail.accepted.identity == accepted.identity
    {
      if tail.accepted.config == accepted.config {
        return Arc::clone(tail);
      }
      let job = Arc::new(ReloadJob::new(accepted));
      *crate::sync::lock(&tail.next) = Some(Arc::clone(&job));
      *tail = Arc::clone(&job);
      return job;
    }
    let job = Arc::new(ReloadJob::new(accepted));
    let runtime = Arc::clone(self);
    let mut worker = Arc::clone(&job);
    let worker_key = key.clone();
    let spawned = std::thread::Builder::new()
      .name(format!("lsp-reload-{server}"))
      .spawn(move || {
        loop {
          let outcome = runtime.reload_one(&registry, &worker_key.1, &worker.accepted);
          // Appending, advancing and retiring a queue all happen under one lock.
          // A reopened name can replace the tail without inheriting its work.
          let mut jobs = crate::sync::lock(&runtime.reloads);
          let next = crate::sync::lock(&worker.next).take();
          worker.finish(outcome);
          if let Some(next) = next {
            worker = next;
          } else {
            if jobs
              .get(&worker_key)
              .is_some_and(|tail| Arc::ptr_eq(tail, &worker))
            {
              jobs.remove(&worker_key);
            }
            break;
          }
        }
      });
    if let Err(error) = spawned {
      job.finish(failed(
        server,
        ProtocolError::new(
          ErrorCode::UpstreamError,
          format!("cannot start a reload thread: {error}"),
        ),
      ));
    } else {
      jobs.insert(key, Arc::clone(&job));
    }
    job
  }

  /// Bring one server to the state the accepted configuration describes.
  ///
  /// A server the new configuration no longer lists, or one it disables, is
  /// stopped and reported `stopped`. Otherwise the old process is ended and a
  /// fresh one is started from the new entry: `down -> start`, `running ->
  /// restart`.
  ///
  /// Every step revalidates the accepted registration. A workspace that closed,
  /// reopened or reloaded in the meantime answers `stopped` without touching the
  /// runtime, and a process this job had already begun to start is ended again
  /// rather than left behind: stale accepted work never recreates runtime state.
  fn reload_one(&self, registry: &Registry, server: &str, accepted: &Accepted) -> LspReloadServer {
    let outcome = (|| -> Result<WorkspaceStatus, ProtocolError> {
      if !accepted.current(registry, self) {
        return Ok(WorkspaceStatus::Stopped);
      }
      // The process this workspace runs for that name belongs to the previous
      // configuration, so it ends before the new one is started — and only the
      // process of the registration this job was accepted against ends.
      if !self.fenced_stop(&accepted.workspace, &accepted.lease, server) {
        return Ok(WorkspaceStatus::Stopped);
      }
      let Some(config) = &accepted.config else {
        return Ok(WorkspaceStatus::Stopped);
      };
      if !accepted.current(registry, self) {
        return Ok(WorkspaceStatus::Stopped);
      }
      if !config.is_startable() {
        return Err(
          ProtocolError::new(
            ErrorCode::LspUnavailable,
            format!("language server {server} has no command this node can run"),
          )
          .with_data(json!({
              "reason": REASON_LSP_UNCONFIGURED,
              "server": server,
              "workspace": accepted.workspace,
          })),
        );
      }
      self.fenced_start(
        &accepted.workspace,
        &accepted.root,
        &accepted.access,
        &accepted.lease,
        config,
        accepted.confirm_ready,
      )
    })();
    reload_server(server, outcome)
  }
}

/// One server's wire row: the state it was brought to, or why it was not.
///
/// A reload that ends in an error still names the server and a status, because the
/// caller has to see which entry failed while the others may have succeeded.
fn reload_server(server: &str, outcome: Result<WorkspaceStatus, ProtocolError>) -> LspReloadServer {
  match outcome {
    Ok(status) => LspReloadServer {
      server: server.to_string(),
      status,
      error: None,
    },
    Err(error) => failed(server, error),
  }
}

/// One failed reload's wire entry.
fn failed(server: &str, error: ProtocolError) -> LspReloadServer {
  LspReloadServer {
    server: server.to_string(),
    status: WorkspaceStatus::Degraded,
    error: Some(error),
  }
}
