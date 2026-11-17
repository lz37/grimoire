//! `mcp.reload`: one accepted reconcile per workspace and server.
//!
//! A reload re-reads `.mcp.json`, compares it with the configuration the
//! workspace already had, and only touches the servers the comparison names:
//!
//! * **Added** — a name the new configuration declares that the old one did not.
//!   An enabled entry starts from an empty slot; a disabled one stays stopped.
//! * **Changed** — the same name with a different `enabled`, `command`, `args`,
//!   `env` or `cwd`. The previous process ends and the new entry starts.
//! * **Removed or disabled** — the previous process ends gracefully and the entry
//!   is reported `stopped`.
//! * **Unchanged** — nothing runs, nothing stops, and the current state is
//!   reported.
//!
//! Two properties make this safe to expose to a model:
//!
//! * **One accepted operation per key.** A second caller asking for the same
//!   decision joins the newest accepted job instead of stopping the server it is
//!   starting. A caller whose file moved on asks for a *different* decision, and
//!   that job is chained behind the work it superseded, so the configuration the
//!   registry committed last is always reconciled last. The map in [`McpRuntime`]
//!   is the whole bookkeeping: it holds one queue per key, and the queue
//!   disappears when its chain drains.
//! * **The caller's budget is a wait, not a cancel.** The work runs on its own
//!   task and finishes whatever the caller does. Expiry is answered as `timeout`
//!   with `mcp_reload_in_progress`, and the model observes the result through
//!   `ws_stat`/`mcp_ls` afterwards.
//!
//! Every step revalidates the registration the reconcile was accepted against: a
//! workspace closed or reloaded while the job was queued reports `stopped`
//! without touching a process that belongs to a newer generation. A job also
//! re-reads the registry's own entry for its server when it starts, and only
//! applies its decision while that entry still asks for it: work a later commit
//! superseded reports the state the newer accepted reload owns instead of
//! overwriting it.

use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::mcp::McpServerState;
use sigil_protocol::rpc::shared::REASON_INVALID_PARAMS;
use sigil_protocol::rpc::workspace::WorkspaceStatus;
use tokio::sync::watch;

use super::{McpRuntime, state};
use crate::workspace::Registry;
use crate::workspace::mcp::McpWorkspace;
use crate::workspace::mcp::config::McpServer;

/// `data.reason` for a reload whose caller wait expired while it continues.
pub const REASON_MCP_RELOAD_IN_PROGRESS: &str = "mcp_reload_in_progress";

/// One accepted reload chain per (workspace, registration, server). The
/// registration is part of the key so a job accepted against a closed
/// generation is never joined by a caller of the one that replaced it.
type Key = (super::ScopeKey, u64, String);

/// The accepted reloads of one key, keyed by [`Key`].
type Jobs = BTreeMap<Key, Arc<ReloadQueue>>;

/// What reconciling one configured name requires.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Reconcile {
  /// The configuration is identical; the current state is reported, and a
  /// running instance is touched because the reload still asked for it.
  Unchanged,
  /// A name the previous configuration did not declare. An empty slot starts.
  Start(McpServer),
  /// The same name with a different entry: the old process ends, the new starts.
  Restart(McpServer),
  /// Removed or disabled: the process ends gracefully and the entry is stopped.
  Close,
}

impl Reconcile {
  /// Whether the configuration the registry holds now still asks for this.
  ///
  /// A job carries the comparison its caller accepted, but the same server can
  /// have moved on since — by a later commit, or by two commits whose acceptances
  /// arrived out of order. A job that starts after one of those applies its
  /// decision only while the registry still asks for it; otherwise the newer
  /// accepted work owns the server and this job must not overwrite it.
  /// `Unchanged` names no target, so it is always what the registry says.
  fn describes(&self, registered: Option<&McpServer>) -> bool {
    match self {
      Reconcile::Unchanged => true,
      Reconcile::Start(config) | Reconcile::Restart(config) => registered == Some(config),
      Reconcile::Close => registered.is_none_or(|server| !server.enabled),
    }
  }
}

/// One accepted reload of one server, awaited by every caller that asked for it.
pub(crate) struct ReloadJob {
  outcome: watch::Sender<Option<McpServerState>>,
}

impl ReloadJob {
  fn new() -> Self {
    Self {
      outcome: watch::channel(None).0,
    }
  }

  /// Publish the outcome and wake every waiter.
  fn finish(&self, outcome: McpServerState) {
    self.outcome.send_replace(Some(outcome));
  }

  /// Wait for the accepted reload, at most `budget`.
  ///
  /// `None` means the reload is still running: the caller is answered `timeout`
  /// while the work continues, which is exactly what a caller's budget bounds.
  pub(crate) async fn wait(&self, budget: Duration) -> Option<McpServerState> {
    let mut outcome = self.outcome.subscribe();
    let settled = async {
      loop {
        if let Some(state) = outcome.borrow().clone() {
          return Some(state);
        }
        if outcome.changed().await.is_err() {
          // The worker ended without publishing: the job is gone, and the
          // caller has nothing to report but its own timeout.
          return None;
        }
      }
    };
    tokio::time::timeout(budget, settled).await.ok().flatten()
  }
}

/// The accepted reloads of one key, in acceptance order.
///
/// The first acceptance runs; a later one that asks for a different decision is
/// appended behind it, so a configuration committed after the running job is
/// still reconciled after it. One driver drains the queue, which keeps identical
/// callers on one job and bounds the work to one chain per key.
pub(crate) struct ReloadQueue {
  state: Mutex<ReloadQueueState>,
}

/// The queue's own bookkeeping, behind the map lock in [`McpRuntime`].
#[derive(Default)]
struct ReloadQueueState {
  /// Whether a driver task is looping for this queue. It is read and written
  /// under the map lock, so an acceptance can never leave work behind in a queue
  /// whose driver already decided to stop.
  driver: bool,
  /// The job the driver is running now, with the decision it reconciles.
  running: Option<(Arc<ReloadJob>, Reconcile)>,
  /// Accepted but not started yet, in acceptance order.
  pending: VecDeque<AcceptedReload>,
}

/// One accepted decision, with everything the driver needs to run it.
struct AcceptedReload {
  job: Arc<ReloadJob>,
  decision: Reconcile,
  registry: Arc<Registry>,
  workspace: McpWorkspace,
  server: String,
}

impl ReloadQueue {
  fn new() -> Self {
    Self {
      state: Mutex::new(ReloadQueueState::default()),
    }
  }

  fn lock(&self) -> std::sync::MutexGuard<'_, ReloadQueueState> {
    self
      .state
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
  }
}

impl ReloadQueueState {
  /// The newest accepted job and the decision it reconciles.
  ///
  /// Only the tail is joined. A caller asking for a decision some earlier job
  /// already carried is asking for a *newer* acceptance, because the work that
  /// earlier decision describes has since been superseded; appending it keeps
  /// the chain in acceptance order, so the last committed configuration is the
  /// last one reconciled.
  fn tail(&self) -> Option<(&Arc<ReloadJob>, &Reconcile)> {
    self
      .pending
      .back()
      .map(|accepted| (&accepted.job, &accepted.decision))
      .or_else(|| self.running.as_ref().map(|(job, decision)| (job, decision)))
  }
}

impl McpRuntime {
  /// Refuse a selection this reload cannot serve, without accepting anything.
  ///
  /// [`McpRuntime::accept_reload`] answers the same question, but it runs after
  /// the caller installed the re-read configuration in the registry. Validating
  /// first is what keeps an unknown name from committing a table nothing
  /// reconciled: the entries it did not name would otherwise look already
  /// current to the reload that eventually does.
  pub(crate) fn check_reload(
    &self,
    previous: &McpWorkspace,
    current: &McpWorkspace,
    requested: Option<&[String]>,
  ) -> Result<(), ProtocolError> {
    targets(previous, current, requested).map(|_| ())
  }

  /// Reconcile `current` against `previous`, accepting one job per selected
  /// server.
  ///
  /// `previous` is the configuration the workspace had before this reload read
  /// the file; `current` is the same registration's configuration afterwards.
  /// The selection is validated against the union of both, because a server the
  /// new file removed still has to be closed.
  pub(crate) fn accept_reload(
    self: &Arc<Self>,
    registry: Arc<Registry>,
    previous: &McpWorkspace,
    current: &McpWorkspace,
    requested: Option<&[String]>,
  ) -> Result<Vec<Arc<ReloadJob>>, ProtocolError> {
    let targets = targets(previous, current, requested)?;
    Ok(
      targets
        .into_iter()
        .map(|(server, decision)| {
          self.begin_reload(Arc::clone(&registry), current.clone(), server, decision)
        })
        .collect(),
    )
  }

  /// Join the newest accepted reload of this key, or append a new one.
  ///
  /// A caller that asks for the decision at the tail of the chain joins that
  /// job: two callers of the same workspace, server and configuration wait on
  /// the same operation, so the server is stopped and started once. A caller
  /// whose configuration moved on appends a job behind the tail, because the
  /// work the older decision describes is already superseded and the newest
  /// commit has to be reconciled after it.
  ///
  /// The map lock is held while the queue decides: the driver that finds its
  /// queue drained removes the entry under the same lock, so an acceptance can
  /// never leave work in a queue nobody will drain.
  fn begin_reload(
    self: &Arc<Self>,
    registry: Arc<Registry>,
    workspace: McpWorkspace,
    server: String,
    decision: Reconcile,
  ) -> Arc<ReloadJob> {
    let key = (
      workspace.scope_key(),
      workspace.registration,
      server.clone(),
    );
    let mut jobs = self.reloads();
    let queue = Arc::clone(
      jobs
        .entry(key.clone())
        .or_insert_with(|| Arc::new(ReloadQueue::new())),
    );
    let job = {
      let mut state = queue.lock();
      if let Some((tail, accepted)) = state.tail()
        && *accepted == decision
      {
        return Arc::clone(tail);
      }
      let job = Arc::new(ReloadJob::new());
      state.pending.push_back(AcceptedReload {
        job: Arc::clone(&job),
        decision,
        registry,
        workspace,
        server,
      });
      if state.driver {
        return job;
      }
      state.driver = true;
      job
    };
    drop(jobs);
    let runtime = Arc::clone(self);
    tokio::spawn(async move { runtime.drive_reload(key, queue).await });
    job
  }

  /// Run one queue's accepted reloads in acceptance order.
  ///
  /// The loop owns the queue for its whole chain: an acceptance that lands while
  /// a job runs is appended and picked up here. It removes the map entry itself,
  /// under the map lock and only when the entry is still this queue, so a chain
  /// that finished can never delete the queue a newer chain inserted.
  async fn drive_reload(self: Arc<Self>, key: Key, queue: Arc<ReloadQueue>) {
    loop {
      let next = {
        let mut jobs = self.reloads();
        let mut state = queue.lock();
        match state.pending.pop_front() {
          Some(next) => {
            state.running = Some((Arc::clone(&next.job), next.decision.clone()));
            Some(next)
          }
          None => {
            state.running = None;
            state.driver = false;
            if jobs
              .get(&key)
              .is_some_and(|existing| Arc::ptr_eq(existing, &queue))
            {
              jobs.remove(&key);
            }
            None
          }
        }
      };
      let Some(AcceptedReload {
        job,
        decision,
        registry,
        workspace,
        server,
      }) = next
      else {
        return;
      };
      let outcome = self
        .reload_one(&registry, &workspace, &server, decision)
        .await;
      job.finish(outcome);
    }
  }

  fn reloads(&self) -> std::sync::MutexGuard<'_, Jobs> {
    self
      .reloads
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
  }

  /// Bring one server to the state the accepted comparison describes.
  ///
  /// A workspace whose registration changed while the job was queued answers
  /// `stopped` without touching the runtime: the configuration this job holds is
  /// not the workspace's any more, and stale accepted work never recreates
  /// runtime state.
  ///
  /// A job whose decision a later commit superseded answers the state the
  /// runtime already has instead of applying that decision: two commits can be
  /// accepted out of order, and the configuration the registry holds last is the
  /// one the last accepted job has to leave running.
  async fn reload_one(
    &self,
    registry: &Registry,
    workspace: &McpWorkspace,
    server: &str,
    decision: Reconcile,
  ) -> McpServerState {
    // A workspace registration that changed while the job was queued describes a
    // scope that no longer exists. The node scope has no generations, so it is
    // always current.
    if !workspace.is_node() && registry.identity(&workspace.name) != Some(workspace.registration) {
      return state(server, WorkspaceStatus::Stopped, None);
    }
    let registered = registered(registry, workspace, server);
    let decision = if decision.describes(registered.as_ref()) {
      decision
    } else if matches!(&decision, Reconcile::Close)
      && let Some(config) = registered
      && config.enabled
    {
      // A removal that a re-added entry superseded still owns the old process:
      // stop it and start the newest configuration instead of leaving the
      // process the registry no longer describes running behind a `Start`.
      Reconcile::Restart(config)
    } else {
      Reconcile::Unchanged
    };
    let (entry, stale) = match self.entry(workspace) {
      Ok(pair) => pair,
      Err(error) => return state(server, WorkspaceStatus::Degraded, Some(error)),
    };
    if let Some(stale) = stale {
      stale.close_all().await;
    }
    let outcome = match decision {
      Reconcile::Unchanged => {
        // A reload that changes nothing is still a caller asking for this
        // server, so it refreshes the idle clock exactly as a duplicate start
        // does. The node scope is resident: it has no idle policy.
        if !workspace.is_node()
          && let Some(running) = entry.slot(server).running()
        {
          running.touch();
        }
        Ok(state(server, entry.status(server), entry.failure(server)))
      }
      Reconcile::Start(config) => entry.start(&config, &*self.env, &self.connect).await,
      Reconcile::Restart(config) => entry.restart(&config, &*self.env, &self.connect).await,
      Reconcile::Close => Ok(entry.stop_named(server).await),
    };
    match outcome {
      Ok(state) => state,
      Err(error) => state(server, WorkspaceStatus::Degraded, Some(error)),
    }
  }
}

/// The entry the registry holds for `server` right now.
///
/// `None` is the server absent from the applied configuration, which is what a
/// `Close` decision leaves behind. A workspace name whose registration is gone
/// has no entry either, and the caller's registration check answers first.
fn registered(registry: &Registry, workspace: &McpWorkspace, server: &str) -> Option<McpServer> {
  let applied = if workspace.is_node() {
    registry.node_mcp()
  } else {
    registry.mcp(&workspace.name).ok()?
  };
  applied
    .servers
    .into_iter()
    .find(|entry| entry.name == server)
}

/// The selected servers and what each comparison requires, in configuration
/// order.
///
/// Every name the new configuration lists comes first, in its order; a name the
/// new file removed follows, in the old configuration's order. An absent
/// selection names every one of them, and an empty selection names none.
fn targets(
  previous: &McpWorkspace,
  current: &McpWorkspace,
  requested: Option<&[String]>,
) -> Result<Vec<(String, Reconcile)>, ProtocolError> {
  let before: BTreeMap<&str, &McpServer> = previous
    .servers
    .iter()
    .map(|server| (server.name.as_str(), server))
    .collect();
  let after: BTreeMap<&str, &McpServer> = current
    .servers
    .iter()
    .map(|server| (server.name.as_str(), server))
    .collect();

  let mut names: Vec<&str> = current
    .servers
    .iter()
    .map(|server| server.name.as_str())
    .collect();
  for server in &previous.servers {
    if !after.contains_key(server.name.as_str()) {
      names.push(server.name.as_str());
    }
  }

  if let Some(requested) = requested {
    if requested.is_empty() {
      return Ok(Vec::new());
    }
    let mut unknown: Vec<&str> = requested
      .iter()
      .filter(|name| !names.contains(&name.as_str()))
      .map(|name| name.as_str())
      .collect();
    unknown.sort_unstable();
    unknown.dedup();
    if !unknown.is_empty() {
      return Err(unknown_servers(current, &names, &unknown));
    }
    names.retain(|name| {
      requested
        .iter()
        .any(|requested| requested.as_str() == *name)
    });
  }

  Ok(
    names
      .into_iter()
      .map(|name| {
        let decision = match (before.get(name), after.get(name)) {
          (None, Some(config)) => {
            if config.enabled {
              Reconcile::Start((**config).clone())
            } else {
              Reconcile::Close
            }
          }
          (Some(_), None) => Reconcile::Close,
          (Some(config), Some(next)) if config == next => Reconcile::Unchanged,
          (Some(_), Some(next)) => {
            if next.enabled {
              Reconcile::Restart((**next).clone())
            } else {
              Reconcile::Close
            }
          }
          (None, None) => Reconcile::Unchanged,
        };
        (name.to_string(), decision)
      })
      .collect(),
  )
}

/// `bad_frame` for a selected name neither configuration declares.
fn unknown_servers(current: &McpWorkspace, names: &[&str], unknown: &[&str]) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::BadFrame,
    format!(
      "{} configures no MCP server named {}",
      current.described(),
      unknown.join(", ")
    ),
  )
  .with_data(current.error_data(&[
    ("reason", json!(REASON_INVALID_PARAMS)),
    ("field", json!("servers")),
    ("unknown", json!(unknown)),
    ("known", json!(names)),
  ]))
}
