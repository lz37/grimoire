//! The in-process workspace registry: what `workspace.*` answers, and the root
//! a `fs.*` or `shell.run` call carrying a `workspace` argument resolves against.
//!
//! A workspace is a project directory plus the LSP and MCP servers its
//! configuration lists. Opening one reads two files and starts nothing: every
//! service is reported `stopped`, and no `command`, `args` or `url` becomes a
//! process. A language server is started by the first operation that needs one,
//! an MCP server only by `mcp.start`, and neither by opening; their live statuses
//! are layered on top of this registry's record by whoever owns that lifecycle.
//! Each format lives in its own module — `lsp/` and `mcp/` — and this module owns
//! only the registry, the name and root rules, and the file-reading helper they
//! share.
//!
//! State is memory-only and lives as long as the process. A link that drops and
//! comes back finds the same registry; a restarted weaved starts empty, so a
//! workspace name is never promised `gone` — it is simply unknown again.
//!
//! Three rules keep the registry honest:
//!
//! * **Atomic registration.** Conflict checks and the insert happen under one
//!   write lock, so two concurrent opens can never both claim a name or a
//!   canonical root. Listing walks a name-ordered map, so `workspace.list` is
//!   deterministic.
//! * **Roots are canonical.** A root is `std::fs::canonicalize`d once at open, so
//!   a symlinked path and its target are the same workspace, and deepest-root
//!   association compares components of already-resolved paths.
//! * **A name is not a boundary.** A workspace-relative path is joined to the
//!   root and then resolved by the same `fs` code as an absolute one, with the
//!   semantics symlinks already had.
//!
//! A selective reload adds a fourth: **the registry holds what was reconciled.**
//! A scoped MCP reload parses the whole file, but installs only the servers it names, so
//! an entry it did not touch still differs from the file and the reload that names
//! it later can see the change instead of answering `unchanged`.
//!
//! # Leases and graceful close
//!
//! The node is the lease authority. `workspace.open` records the calling
//! `Request.agent` as a distinct holder of the one registration for that
//! canonical root: the same agent's repeat is idempotent, a second agent becomes
//! another holder, and a name or root that maps somewhere else keeps its
//! `ws_name_taken` / `ws_path_taken` refusal. The agent identity is the request
//! label alone — never an alias, a path or a session.
//!
//! `workspace.close` needs no other holder. Admission and the `Open → Closing`
//! transition happen in one write-lock section, so a refused close changed
//! nothing and an accepted one admits no new work from that instant. Operations
//! admitted before it keep running and are drained by [`Activity`]; only then
//! are the language servers and MCP servers ended gracefully, and only a cleanup
//! that confirmed every service removes the binding. A caller's `timeout_ms`
//! bounds its own wait: expiry answers `ws_close_in_progress` while the cleanup
//! continues, a failure answers `workspace_close_failed`, and both leave the
//! record `Closing` and retryable. `workspace.release` drops a disposed agent's
//! leases through the same path and admits the close of a workspace left with no
//! holders in the same lock section.

mod attunement;
pub mod close;
mod config_watch;
mod identity;
pub mod lsp;
pub mod mcp;
pub(crate) mod reload;
#[cfg(any(target_os = "linux", windows))]
mod shell;
pub(crate) mod usage;
use std::collections::{BTreeMap, BTreeSet};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::Duration;

use serde_json::{Value, json};
#[cfg(any(target_os = "linux", windows))]
pub(crate) use shell::{ShellSource, ShellTarget, stale_shell_turn};
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::frame::Request;
use sigil_protocol::node::{NODE_NAME_REGEX, validate_node_name};
use sigil_protocol::rpc::methods::Method;
use sigil_protocol::rpc::shared::{DETAIL_NUL, REASON_INVALID_PARAMS};
use sigil_protocol::rpc::workspace::{
  WorkspaceIdentityResult, WorkspaceInfo, WorkspaceLifecycle, WorkspaceListResult,
  WorkspaceNameParams, WorkspaceOpenParams, WorkspaceService, WorkspaceStatus,
};
use tokio::sync::watch;

pub use self::attunement::Environment;
pub use self::close::{CloseJob, close, release};
#[cfg(all(test, unix))]
pub use self::identity::REASON_DIRECTORY_CHANGED;
pub use self::lsp::{LspRuntime, LspServer};
pub(crate) use self::mcp::McpTransport;
pub use self::mcp::{
  IdleStop, McpCloseReport, McpRuntime, McpScope, McpServer, McpWorkspace, NODE_SCOPE_NAME,
};
use crate::config::EnvironmentConfig;
pub use crate::config::EnvironmentSource;
use crate::fs::path;

/// Observe a directory's physical identity and static Git remote without a
/// registered workspace. The operator-facing CLI uses this same observation as
/// `workspace.identity`, so both report the same sanitized candidate.
pub fn observe_identity_path(root: &Path) -> Result<WorkspaceIdentityResult, ProtocolError> {
  identity::observe(root)
}

/// The agent identity a request that carries no `Request.agent` holds.
///
/// The host normally labels every request with its agent id. A caller that does
/// not is still one distinct holder rather than every anonymous caller sharing
/// no lease at all: "absent" is a node-defined alias, and two such callers count
/// as the same agent exactly as two requests from one labelled agent do.
pub const ANONYMOUS_AGENT: &str = "anonymous";

/// `data.reason` for a close refused because another agent holds a lease.
pub const REASON_WS_IN_USE: &str = "ws_in_use";

/// `data.reason` for work on a workspace that is already closing.
pub const REASON_WS_CLOSING: &str = "ws_closing";

/// `data.reason` for a close whose caller wait expired while it continues.
pub const REASON_WS_CLOSE_IN_PROGRESS: &str = "ws_close_in_progress";

/// `data.reason` for a close whose service cleanup did not confirm.
pub const REASON_WORKSPACE_CLOSE_FAILED: &str = "workspace_close_failed";

/// `data.reason` for a configuration file whose shape this node cannot list.
pub const REASON_CONFIG_INVALID: &str = "config_invalid";

/// `data.reason` for a configuration file that exists but cannot be read.
pub const REASON_CONFIG_UNREADABLE: &str = "config_unreadable";

/// `data.reason` for a workspace-relative path that climbs out with `..`.
pub const REASON_ESCAPES_WORKSPACE: &str = "escapes_workspace";

/// `data.reason` for a root another registration already holds.
pub const REASON_PATH_TAKEN: &str = "path_taken";

/// `data.reason` for a name another registration already holds.
pub const REASON_NAME_TAKEN: &str = "name_taken";

/// `data.reason` for a name no registration on this node holds.
pub const REASON_UNKNOWN_WORKSPACE: &str = "unknown_workspace";

/// `data.reason` for work resolved against a workspace registration that has
/// since been closed, reopened, or reloaded.
pub const REASON_STALE_BINDING: &str = "stale_registration";

/// `data.detail` for a workspace-relative path that is absolute instead.
pub const DETAIL_ABSOLUTE: &str = "absolute";

/// One workspace record and the identity of the registration it describes.
///
/// A close and a reopen of the same name, and a reload, all produce a new
/// identity. That is what lets a service runtime end exactly the servers it
/// started and never a newer registration's: the name is not the identity.
#[derive(Debug, Clone)]
pub struct Registration {
  /// Identity of this registration, distinct from a later one under the name.
  pub id: u64,
  /// The workspace as the registry describes it.
  pub info: WorkspaceInfo,
}

/// One admitted graceful close, as the request that starts or joins it sees it.
///
/// `start` is true exactly once per attempt: the caller that must spawn the
/// cleanup worker. Every later caller (a retry, a release, a second close from
/// another link) gets the same job with `start == false` and waits on it.
#[derive(Debug, Clone)]
pub struct CloseAdmission {
  /// Workspace name; the binding that will stop resolving on success.
  pub name: String,
  /// Registration being ended; exactly this one is removed, never a newer one.
  pub registration: u64,
  /// Wire record at admission: service list, `lifecycle: closing`, 0 holders.
  pub info: WorkspaceInfo,
  /// The MCP servers of this registration, captured before any await.
  pub mcp: McpWorkspace,
  /// In-flight operations the cleanup drains before stopping services.
  pub activity: Arc<Activity>,
  /// Shared outcome every caller waits on.
  pub job: Arc<CloseJob>,
  /// Whether this caller owns spawning the cleanup worker.
  pub start: bool,
}

/// One workspace a lease release touched.
#[derive(Debug, Clone)]
pub struct ReleaseItem {
  pub name: String,
  /// Leases still held after the release; 0 once the workspace is closing.
  pub holder_count: u32,
  /// The close the release admitted because no holder remained.
  pub admission: Option<CloseAdmission>,
}

/// Whether a workspace accepts work or is closing, and who holds it.
///
/// A close has two states only: a removed binding is `unknown` to the registry,
/// not a stored `closed` record. The transition is pure so the admission rule
/// has one definition and tests can drive it without a registry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspaceState {
  /// Accepting work; every distinct agent that opened it holds one lease.
  Open { holders: BTreeSet<String> },
  /// Admitted for graceful close: no new lease and no new workspace-scoped
  /// operation is accepted, and the binding stays until cleanup confirms.
  Closing { owner: String },
}

/// Why [`begin_close`] refused a transition.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseError {
  /// Another agent still holds a lease.
  InUse {
    /// Holders other than the caller; what `ws_in_use` reports.
    other_holders: usize,
    /// Every holder, including the caller's own lease.
    holders: usize,
  },
}

impl WorkspaceState {
  /// Whether `agent` currently holds a lease.
  fn holds(&self, agent: &str) -> bool {
    matches!(self, Self::Open { holders } if holders.contains(agent))
  }

  /// Whether this agent admitted the close that is now running.
  fn owned_by(&self, agent: &str) -> bool {
    matches!(self, Self::Closing { owner } if owner == agent)
  }
}

/// Admit a graceful close of `state` for `caller`.
///
/// A caller that already holds the only lease (or no lease at all) may retry:
/// entering `Closing` again is not a refusal, because the cleanup it asks for is
/// the one that is already running or the one it has to resume after a failure.
/// Another holder is the one refusal: neither the caller's own close nor a
/// different agent's may take a lease away, and the binding, the state and the
/// processes are all left untouched.
pub fn begin_close(state: &mut WorkspaceState, caller: &str) -> Result<(), CloseError> {
  match state {
    WorkspaceState::Open { holders } => {
      let other_holders = holders.iter().filter(|holder| *holder != caller).count();
      if other_holders > 0 {
        return Err(CloseError::InUse {
          other_holders,
          holders: holders.len(),
        });
      }
      *state = WorkspaceState::Closing {
        owner: caller.to_string(),
      };
    }
    // Joining or resuming a close is the same request, not a second authority.
    WorkspaceState::Closing { .. } => {}
  }
  Ok(())
}

/// Counting and waking for the workspace-scoped work admitted against one
/// registration.
///
/// A guard is entered under the registry's read lock, which is the same lock a
/// close takes to write `Closing`: either the guard exists before admission and
/// is drained, or admission happened first and the guard is refused. The atomic
/// count is the truth; the `watch` channel only wakes a waiter so concurrent
/// enter/leave publications cannot decide whether the drain is complete.
#[derive(Debug)]
pub struct Activity {
  in_flight: AtomicUsize,
  changed: watch::Sender<usize>,
}

impl Default for Activity {
  fn default() -> Self {
    Self {
      in_flight: AtomicUsize::new(0),
      changed: watch::channel(0).0,
    }
  }
}

impl Activity {
  fn enter(self: &Arc<Self>) -> WorkGuard {
    let running = self.in_flight.fetch_add(1, Ordering::AcqRel) + 1;
    self.changed.send_replace(running);
    WorkGuard {
      activity: Arc::clone(self),
    }
  }

  fn leave(&self) {
    let running = self.in_flight.fetch_sub(1, Ordering::AcqRel) - 1;
    self.changed.send_replace(running);
  }

  /// Resolve once every admitted operation finished.
  ///
  /// A close waits on this without a budget: an operation that has already
  /// started is not cancelled by a close, and a caller's timeout bounds its own
  /// answer only.
  pub async fn drained(&self) {
    let mut changed = self.changed.subscribe();
    loop {
      // The watch value can be a stale publication from a racing enter/leave;
      // only the atomic count says how many guards are actually alive.
      if self.in_flight.load(Ordering::Acquire) == 0 {
        return;
      }
      if changed.changed().await.is_err() {
        // No sender left means no guard can be alive either.
        return;
      }
    }
  }
}

/// One admitted workspace-scoped operation.
///
/// Held across the whole request, including the blocking and streaming parts,
/// so a close drains what is really running rather than what has not timed out
/// yet. Dropping it is the only way the count falls.
#[derive(Debug)]
pub struct WorkGuard {
  activity: Arc<Activity>,
}

impl Drop for WorkGuard {
  fn drop(&mut self) {
    self.activity.leave();
  }
}

/// Every workspace this process knows, keyed by name.
///
/// The map is the whole state: nothing here is written to disk, and the lock is
/// the only coordination between concurrent requests.
#[derive(Debug)]
pub struct Registry {
  workspaces: RwLock<BTreeMap<String, Workspace>>,
  watches: std::sync::OnceLock<config_watch::WatchSet>,
  /// One accepted graceful close per workspace registration, while it is
  /// running. The registration is part of the key: a name reopened after the
  /// previous generation's binding was removed must not join that generation's
  /// cleanup, which would leave its own `Closing` record with no worker.
  closers: Mutex<BTreeMap<(String, u64), Arc<CloseJob>>>,
  /// The node-resident MCP scope: configured once, re-read only by an explicit
  /// node reload. It is not a workspace and never participates in one.
  node: RwLock<NodeMcp>,
  /// Random identity of this registry instance. A restarted node process gets a
  /// new one, so a registration token cannot repeat across restarts even when
  /// its in-memory counter starts again at zero.
  instance: String,
  next_registration: AtomicU64,
  environment: Arc<EnvironmentConfig>,
  node_usage: Arc<usage::Gate>,
}

/// The node-resident MCP configuration: the servers `weaved.toml` declares and
/// the file they are re-read from.
#[derive(Debug, Default)]
struct NodeMcp {
  /// The config file the table came from, when the node was configured from a
  /// file. Absent means there is nothing to re-read.
  source: Option<PathBuf>,
  /// The directory relative `cwd` resolves against: the config file's own.
  root: PathBuf,
  servers: Vec<McpServer>,
}

/// The wire-independent descriptor of the node-resident MCP scope.
fn descriptor(node: &NodeMcp) -> McpWorkspace {
  McpWorkspace {
    scope: McpScope::Node,
    name: NODE_SCOPE_NAME.to_string(),
    registration: 0,
    root: node.root.clone(),
    servers: node.servers.clone(),
    environment: Environment::skipped(),
  }
}

/// One registered workspace. `path` is the canonical root used for uniqueness
/// and reload identity; `display` is its target-native spelling for the wire and
/// for association with filesystem results, which use the same representation.
#[derive(Debug, Clone)]
struct Workspace {
  path: PathBuf,
  display: String,
  registration: u64,
  /// Durable wire identity of this registration: `instance:registration`.
  /// Unlike the in-memory `registration` counter, this is distinct across
  /// process restarts as well as reopen and reload.
  registration_token: String,
  /// Configured servers, with everything needed to start the one this slice
  /// runs. Their wire status is `stopped` here: this registry starts nothing.
  lsp: Vec<LspServer>,
  mcp: Vec<McpServer>,
  /// Environment every child started here inherits.
  environment: Arc<Environment>,
  #[cfg(any(target_os = "linux", windows))]
  shell_epochs: shell::ShellEpochs,
  /// Whether this registration accepts work, and who holds it.
  state: WorkspaceState,
  /// In-flight operations admitted against this registration.
  activity: Arc<Activity>,
  usage: Arc<usage::Gate>,
  /// An explicit native workspace stays native when it is reloaded.
  direnv: Option<bool>,
}

impl Workspace {
  /// The wire shape. `status` is always `stopped` here: opening reads
  /// configuration and starts nothing, so this record cannot know that a
  /// language server has been started since. The owner of that lifecycle layers
  /// the live statuses over this answer.
  fn info(&self, name: &str) -> WorkspaceInfo {
    let (lifecycle, holder_count) = match &self.state {
      WorkspaceState::Open { holders } => (WorkspaceLifecycle::Open, holders.len() as u32),
      WorkspaceState::Closing { .. } => (WorkspaceLifecycle::Closing, 0),
    };
    WorkspaceInfo {
      name: name.to_string(),
      path: self.display.clone(),
      status: WorkspaceStatus::Stopped,
      lifecycle,
      holder_count,
      registration: Some(self.registration_token.clone()),
      lsp: self.lsp.iter().map(LspServer::service).collect(),
      mcp: self.mcp.iter().map(McpServer::service).collect(),
      environment: Some(sigil_protocol::rpc::workspace::WorkspaceEnvironment {
        direnv: self.environment.direnv,
        source: self.environment.source,
        status: self.environment.status,
      }),
    }
  }

  /// The MCP selection of this registration, as `Registry::mcp` reports it.
  fn mcp_workspace(&self, name: &str) -> McpWorkspace {
    McpWorkspace {
      scope: McpScope::Workspace,
      name: name.to_string(),
      registration: self.registration,
      root: self.path.clone(),
      servers: self.mcp.clone(),
      environment: self.environment.as_ref().clone(),
    }
  }
}

pub(crate) struct LspWriteTarget {
  pub(crate) root: PathBuf,
  pub(crate) environment: Arc<Environment>,
  pub(crate) servers: Vec<LspServer>,
  _claims: Vec<usage::Use>,
  _activity: WorkGuard,
}

/// A parsed MCP configuration that has not been installed yet.
///
/// An MCP reload is selective: it reconciles the servers its caller names, and a
/// name it did not name keeps running the process it already has. Installing the
/// whole re-read table would erase that difference — the later reload of an
/// unselected server would compare the file against its own new entry, answer
/// `unchanged`, and never replace the process that still runs the old one. The
/// pair below keeps the file's view apart from the registry's applied view until
/// the selection is known to be one this target can serve.
#[derive(Debug)]
pub struct McpReload {
  /// The workspace the parse belongs to; `None` is the node-resident table, which
  /// has no name, no root and no generations.
  name: Option<String>,
  /// What the registry held when the file was read.
  previous: McpWorkspace,
  /// What the file declares now, before any selection is applied to it.
  current: McpWorkspace,
}

impl McpReload {
  /// The configuration the registry held when the file was read.
  pub fn previous(&self) -> &McpWorkspace {
    &self.previous
  }

  /// The configuration the file declares now, selected or not.
  pub fn current(&self) -> &McpWorkspace {
    &self.current
  }
}

/// Install the entries `selected` names, keeping every other applied entry.
///
/// The file's order is the configuration's order, so a name it declares takes its
/// declared slot — the declared entry when this reload selected it, the applied
/// one otherwise. A name only the applied configuration has is a pending removal
/// or disable: it stays until a reload that names it drops it.
fn merge_servers(
  applied: &[McpServer],
  declared: &[McpServer],
  selected: Option<&[String]>,
) -> Vec<McpServer> {
  let in_scope = |name: &str| {
    selected.is_none_or(|selected| selected.iter().any(|entry| entry.as_str() == name))
  };
  let mut merged: Vec<McpServer> = Vec::with_capacity(applied.len().max(declared.len()));
  for server in declared {
    if in_scope(&server.name) {
      merged.push(server.clone());
    } else if let Some(held) = applied.iter().find(|held| held.name == server.name) {
      merged.push(held.clone());
    }
  }
  for server in applied {
    if !in_scope(&server.name) && !declared.iter().any(|declared| declared.name == server.name) {
      merged.push(server.clone());
    }
  }
  // A retained removal may sort before a newly declared entry.
  merged.sort_unstable_by(|left, right| left.name.cmp(&right.name));
  merged
}

impl Default for Registry {
  fn default() -> Self {
    Self::with_node_mcp(EnvironmentConfig::default(), None, Vec::new())
  }
}

impl Registry {
  /// An empty registry whose opens resolve no direnv.
  #[cfg(test)]
  pub fn new() -> Self {
    Self::with_environment(EnvironmentConfig::default())
  }

  /// An empty registry whose opens resolve direnv with `environment`, and no
  /// node-resident MCP servers. Tests use it; production always supplies the
  /// node's own MCP table through [`Registry::with_node_mcp`].
  #[cfg(test)]
  pub fn with_environment(environment: EnvironmentConfig) -> Self {
    Self::with_node_mcp(environment, None, Vec::new())
  }

  /// A registry with the node-resident MCP servers `weaved.toml` declares.
  ///
  /// `source` is the config file they were read from: its directory is the root
  /// a relative `cwd` resolves against, and it is what `mcp.reload` re-reads.
  pub fn with_node_mcp(
    environment: EnvironmentConfig,
    source: Option<PathBuf>,
    servers: Vec<McpServer>,
  ) -> Self {
    let source = source.map(|file| std::path::absolute(&file).unwrap_or(file));
    let root = source
      .as_deref()
      .and_then(Path::parent)
      .map(Path::to_path_buf)
      .unwrap_or_default();
    Self {
      workspaces: RwLock::new(BTreeMap::new()),
      watches: std::sync::OnceLock::new(),
      closers: Mutex::new(BTreeMap::new()),
      node: RwLock::new(NodeMcp {
        source,
        root,
        servers,
      }),
      instance: uuid::Uuid::new_v4().to_string(),
      next_registration: AtomicU64::new(0),
      environment: Arc::new(environment),
      node_usage: Arc::default(),
    }
  }

  /// Allocate the next registration counter and its durable wire token.
  ///
  /// The token binds one registration to this process instance: a new open,
  /// reopen, reload or process restart produces a different value, so a caller
  /// cannot prove identity with the in-process counter alone.
  fn allocate_registration(&self) -> (u64, String) {
    let id = self.next_registration.fetch_add(1, Ordering::Relaxed);
    (id, format!("{}:{id}", self.instance))
  }

  /// Register `params.path` under `params.name` (or its basename) as the
  /// anonymous agent. Tests that exercise leases use [`Registry::open_for`].
  ///
  /// The configuration files are read before anything is registered, so a
  /// workspace with an unusable configuration never becomes visible. A second
  /// name for a registered root, or a second root for a registered name, is
  /// refused rather than replaced: a silent re-point would make every other
  /// agent's cached name describe a different directory.
  #[cfg(test)]
  pub fn open(&self, params: &WorkspaceOpenParams) -> Result<WorkspaceInfo, ProtocolError> {
    self.open_for(ANONYMOUS_AGENT, params, None)
  }

  /// Register a workspace, or acquire this agent's lease on it.
  ///
  /// A name that is already registered for the same canonical root is a lease,
  /// not a registration attempt: the same agent's repeat is idempotent and a
  /// second agent becomes another holder of the one registration. A name bound
  /// to a different root, or a root bound to a different name, keeps the
  /// existing `ws_name_taken` / `ws_path_taken` refusals.
  pub fn open_for(
    &self,
    agent: &str,
    params: &WorkspaceOpenParams,
    request_deadline: Option<Duration>,
  ) -> Result<WorkspaceInfo, ProtocolError> {
    let canonical = canonical_root(&params.path)?;
    let display = path::display(&canonical);
    let explicit = params.name.is_some();
    let name = match &params.name {
      Some(name) => name.clone(),
      None => default_name(&canonical),
    };
    validate_name(&name, explicit, &display)?;

    // A conflict is answered before the configuration is read: the caller has
    // to rename or reuse the workspace either way, and a broken `.lsp.json` in
    // a duplicate directory is not the interesting failure. A lease on the
    // same root needs no configuration read either.
    {
      let guard = self.read();
      if let Some(existing) = guard.get(&name)
        && same_root(&existing.path, &canonical)
      {
        let is_closing = matches!(existing.state, WorkspaceState::Closing { .. });
        drop(guard);
        if is_closing {
          return Err(closing(&name));
        }
        return self.lease(&name, agent);
      }
      conflict(&guard, &name, &canonical)?;
    }

    let services = Services::discover(&canonical)?;
    let environment = Environment::activate(
      &canonical,
      &self.environment,
      params.direnv,
      params.timeout_ms,
      request_deadline,
    )?;

    let mut guard = self.write();
    if let Some(existing) = guard.get_mut(&name)
      && same_root(&existing.path, &canonical)
    {
      return lease(existing, &name, agent);
    }
    conflict(&guard, &name, &canonical)?;
    let (registration, registration_token) = self.allocate_registration();
    let workspace = Workspace {
      path: canonical,
      display,
      registration,
      registration_token,
      lsp: services.lsp,
      mcp: services.mcp,
      environment: Arc::new(environment),
      #[cfg(any(target_os = "linux", windows))]
      shell_epochs: shell::ShellEpochs::default(),
      state: WorkspaceState::Open {
        holders: BTreeSet::from([agent.to_string()]),
      },
      activity: Arc::new(Activity::default()),
      usage: Arc::default(),
      direnv: params.direnv,
    };
    let info = workspace.info(&name);
    if let Some(watches) = self.watches.get() {
      watches.subscribe(
        Some(&name),
        workspace.registration,
        workspace.path.join(".mcp.json"),
        workspace.environment.source,
      );
    }
    guard.insert(name, workspace);
    Ok(info)
  }

  /// Take this agent's lease on a registered workspace.
  ///
  /// Repeating it is idempotent. A workspace that is closing refuses the lease:
  /// a name that is going away must not gain a holder that would outlive it.
  pub fn lease(&self, name: &str, agent: &str) -> Result<WorkspaceInfo, ProtocolError> {
    let mut guard = self.write();
    if !guard.contains_key(name) {
      return Err(unknown(name, &guard));
    }
    let workspace = guard.get_mut(name).expect("checked above");
    lease(workspace, name, agent)
  }

  /// Admit one workspace-scoped operation, or refuse it while closing.
  ///
  /// `Ok(None)` means the name is not registered: the caller's own lookup then
  /// produces the `ws_unknown` answer every workspace method already gives.
  #[cfg(test)]
  pub fn begin_work(&self, name: &str) -> Result<Option<WorkGuard>, ProtocolError> {
    self.begin_work_for(name, None)
  }

  /// Admit workspace work only against the registration the caller resolved.
  ///
  /// A closing or reopened registration keeps the same name and possibly the
  /// same root, so the durable token is what distinguishes the target the
  /// caller resolved from a newer one. A stale token is refused before any
  /// work starts, and before a closing check that might otherwise join a
  /// different registration's state.
  pub fn begin_work_for(
    &self,
    name: &str,
    expected_registration: Option<&str>,
  ) -> Result<Option<WorkGuard>, ProtocolError> {
    let guard = self.read();
    let Some(workspace) = guard.get(name) else {
      // A pinned registration cannot be admitted against a name that no
      // longer resolves: letting it through unguarded would let the work
      // proceed and resolve against a reopened registration under the name.
      if expected_registration.is_some() {
        return Err(stale_binding(name));
      }
      return Ok(None);
    };
    if let Some(expected) = expected_registration
      && workspace.registration_token != expected
    {
      return Err(stale_binding(name));
    }
    match workspace.state {
      WorkspaceState::Open { .. } => {
        workspace.usage.allows_work()?;
        Ok(Some(workspace.activity.enter()))
      }
      WorkspaceState::Closing { .. } => Err(closing(name)),
    }
  }

  /// Admit a graceful close of one workspace for `caller`.
  ///
  /// Admission is one write-lock section: either the lease check fails and
  /// nothing was touched, or the state is `Closing` before any caller can admit
  /// new work. A caller retrying a closing workspace joins or resumes the
  /// cleanup instead of being told it is already closing.
  #[cfg(test)]
  pub fn begin_close(&self, name: &str, caller: &str) -> Result<CloseAdmission, ProtocolError> {
    self.begin_close_for(name, caller, None)
  }

  /// Admit a graceful close only for the registration the caller resolved.
  ///
  /// A delayed close must not close a newer registration under the same name:
  /// the token check and the state transition happen under one write lock.
  pub fn begin_close_for(
    &self,
    name: &str,
    caller: &str,
    expected_registration: Option<&str>,
  ) -> Result<CloseAdmission, ProtocolError> {
    let mut closers = self.closers();
    let mut guard = self.write();
    if !guard.contains_key(name) {
      return Err(unknown(name, &guard));
    }
    let workspace = guard.get_mut(name).expect("checked above");
    if let Some(expected) = expected_registration
      && workspace.registration_token != expected
    {
      return Err(stale_binding(name));
    }
    match begin_close(&mut workspace.state, caller) {
      Ok(()) => {}
      Err(CloseError::InUse {
        other_holders,
        holders,
      }) => return Err(in_use(name, other_holders, holders)),
    }
    Ok(self.admission(workspace, name, &mut closers))
  }

  /// Remove a closing registration after its cleanup confirmed completely.
  ///
  /// Only a `Closing` record of exactly `registration` is removed, so a worker
  /// that outlived its generation cannot delete a newer one.
  pub fn finish_close(&self, name: &str, registration: u64) -> bool {
    let mut guard = self.write();
    let removable = guard.get(name).is_some_and(|workspace| {
      workspace.registration == registration
        && matches!(workspace.state, WorkspaceState::Closing { .. })
    });
    if removable {
      guard.remove(name);
    }
    removable
  }

  /// Drop one agent's lease from every workspace that still holds it.
  ///
  /// A workspace left with no holder is admitted for graceful close right here,
  /// in the same lock section that removed the last lease, so no window exists
  /// in which an open workspace has no holders. The returned admissions are the
  /// cleanups the caller must start; `None` means other holders remain and the
  /// workspace stays open.
  ///
  /// A workspace this agent already put into `Closing` is included as well: a
  /// retried release then joins a cleanup that is still running or resumes one
  /// that failed, so the retry state never depends on a second hook.
  pub fn release_agent(&self, agent: &str) -> Vec<ReleaseItem> {
    let names: Vec<String> = {
      let guard = self.read();
      guard
        .iter()
        .filter(|(_, workspace)| workspace.state.holds(agent) || workspace.state.owned_by(agent))
        .map(|(name, _)| name.clone())
        .collect()
    };
    let mut released = Vec::new();
    for name in names {
      if let Some(item) = self.release_one(&name, agent) {
        released.push(item);
      }
    }
    released
  }

  fn release_one(&self, name: &str, agent: &str) -> Option<ReleaseItem> {
    let mut closers = self.closers();
    let mut guard = self.write();
    let workspace = guard.get_mut(name)?;
    if workspace.state.owned_by(agent) {
      // The lease is already gone; this is a retry of the close the first
      // release admitted. Joining or resuming it is the same graceful path.
      let admission = self.admission(workspace, name, &mut closers);
      return Some(ReleaseItem {
        name: name.to_string(),
        holder_count: 0,
        admission: Some(admission),
      });
    }
    let WorkspaceState::Open { holders } = &mut workspace.state else {
      return None;
    };
    if !holders.remove(agent) {
      return None;
    }
    if !holders.is_empty() {
      return Some(ReleaseItem {
        name: name.to_string(),
        holder_count: holders.len() as u32,
        admission: None,
      });
    }
    // The last lease is gone: an open workspace with no holders would be
    // stranded, so the same lock section admits the close that ends it.
    workspace.state = WorkspaceState::Closing {
      owner: agent.to_string(),
    };
    let admission = self.admission(workspace, name, &mut closers);
    Some(ReleaseItem {
      name: name.to_string(),
      holder_count: 0,
      admission: Some(admission),
    })
  }

  /// Stop tracking one accepted close once its worker settled it.
  pub(crate) fn release_close_job(&self, name: &str, registration: u64, job: &Arc<CloseJob>) {
    let mut closers = self.closers();
    let key = (name.to_string(), registration);
    if closers
      .get(&key)
      .is_some_and(|current| Arc::ptr_eq(current, job))
    {
      closers.remove(&key);
    }
  }

  /// Build the admission record for a workspace this lock section put into
  /// `Closing`, reusing the cleanup that is already running for this
  /// registration when there is one.
  fn admission(
    &self,
    workspace: &Workspace,
    name: &str,
    closers: &mut BTreeMap<(String, u64), Arc<CloseJob>>,
  ) -> CloseAdmission {
    #[cfg(any(target_os = "linux", windows))]
    workspace.shell_epochs.close();
    if let Some(watches) = self.watches.get() {
      watches.remove(name, &workspace.path);
    }
    let key = (name.to_string(), workspace.registration);
    let (job, start) = match closers.get(&key) {
      Some(running) if running.is_pending() => (Arc::clone(running), false),
      _ => {
        // A finished job leaves its report behind for anyone who already holds
        // it, but a new attempt after a failure is a new worker.
        let job = Arc::new(CloseJob::new());
        closers.insert(key, Arc::clone(&job));
        (job, true)
      }
    };
    CloseAdmission {
      name: name.to_string(),
      registration: workspace.registration,
      info: workspace.info(name),
      mcp: workspace.mcp_workspace(name),
      activity: Arc::clone(&workspace.activity),
      job,
      start,
    }
  }

  /// Forget `params.name` immediately, for tests that drive the runtimes by
  /// hand. Production closes go through [`Registry::begin_close`] so the
  /// services are drained and ended first.
  #[cfg(test)]
  pub fn close(&self, params: &WorkspaceNameParams) -> Result<Registration, ProtocolError> {
    let admission = self.begin_close(&params.name, ANONYMOUS_AGENT)?;
    self.finish_close(&params.name, admission.registration);
    Ok(Registration {
      info: admission.info,
      id: admission.registration,
    })
  }

  /// Re-read the configuration of an existing workspace.
  ///
  /// The new configuration is parsed in full before the registry is touched, so
  /// a reload that fails leaves the previous service list exactly as it was and
  /// changes no identity. A reload that takes effect is a new registration: the
  /// processes started from the configuration it replaced are not this one's.
  #[cfg(test)]
  pub fn reload(&self, params: &WorkspaceNameParams) -> Result<Registration, ProtocolError> {
    self
      .reload_for(params, None, None, || ())
      .map(|(row, ())| row)
  }

  /// Re-read a workspace only when it is still the registration the caller
  /// resolved. A stale token is refused both before and after the file read.
  pub fn reload_for<T>(
    &self,
    params: &WorkspaceNameParams,
    request_deadline: Option<std::time::Duration>,
    expected_registration: Option<&str>,
    detach: impl FnOnce() -> T,
  ) -> Result<(Registration, T), ProtocolError> {
    let (root, registration, registration_token, direnv) = {
      let guard = self.read();
      let workspace = guard
        .get(&params.name)
        .ok_or_else(|| unknown(&params.name, &guard))?;
      if let Some(expected) = expected_registration
        && workspace.registration_token != expected
      {
        return Err(stale_binding(&params.name));
      }
      (
        workspace.path.clone(),
        workspace.registration,
        workspace.registration_token.clone(),
        workspace.direnv,
      )
    };

    let services = Services::discover(&root)?;
    let environment =
      Environment::activate(&root, &self.environment, direnv, None, request_deadline)?;

    let mut guard = self.write();
    let Some(workspace) = guard.get_mut(&params.name) else {
      return Err(unknown(&params.name, &guard));
    };
    if workspace.path != root
      || workspace.registration != registration
      || workspace.registration_token != registration_token
    {
      // Closed and reopened while the configuration was being read; that
      // parse does not describe the new registration, even when its root
      // is the same directory.
      return Err(unknown(&params.name, &guard));
    }
    if let Some(expected) = expected_registration
      && workspace.registration_token != expected
    {
      return Err(stale_binding(&params.name));
    }
    // A reload is new business: the services it replaces are the ones a close
    // has already promised to end.
    if matches!(workspace.state, WorkspaceState::Closing { .. }) {
      return Err(closing(&params.name));
    }
    let retired = detach();
    workspace.lsp = services.lsp;
    workspace.mcp = services.mcp;
    #[cfg(any(target_os = "linux", windows))]
    workspace.shell_epochs.reload();
    workspace.environment = Arc::new(environment);
    // A reload is a new generation: the processes started from the previous
    // configuration belong to an identity that no longer describes the
    // workspace, so a later stop of the old one cannot end the new one's.
    let (registration, registration_token) = self.allocate_registration();
    workspace.registration = registration;
    workspace.registration_token = registration_token;
    if let Some(watches) = self.watches.get() {
      watches.remove(&params.name, &workspace.path);
      watches.subscribe(
        Some(&params.name),
        workspace.registration,
        workspace.path.join(".mcp.json"),
        workspace.environment.source,
      );
    }
    Ok((
      Registration {
        info: workspace.info(&params.name),
        id: workspace.registration,
      },
      retired,
    ))
  }

  /// Parse `.mcp.json` for `name` without touching the registry.
  ///
  /// The pair a selective reload diffs: the configuration the registry holds and
  /// the one the file declares now. Nothing is installed until
  /// [`Registry::commit_mcp_reload`], because only the caller knows which servers
  /// it asked for — and installing an unselected entry would make its change look
  /// already reconciled, so the reload that later names that server would answer
  /// `unchanged` and leave its old process running.
  ///
  /// A broken file changes nothing and fails with the family's own error.
  pub fn prepare_mcp_reload(&self, name: &str) -> Result<McpReload, ProtocolError> {
    let (root, previous) = {
      let guard = self.read();
      let workspace = guard.get(name).ok_or_else(|| unknown(name, &guard))?;
      // A reload is new business: the services it would reconcile are the ones a
      // close has already promised to end.
      if matches!(workspace.state, WorkspaceState::Closing { .. }) {
        return Err(closing(name));
      }
      (workspace.path.clone(), workspace.mcp_workspace(name))
    };
    let servers = mcp::discover(&root)?;
    Ok(McpReload {
      name: Some(name.to_string()),
      current: McpWorkspace {
        servers,
        ..previous.clone()
      },
      previous,
    })
  }

  /// Install a prepared MCP reload for the servers `selected` names.
  ///
  /// `None` selects every server the file declares, which is what an all-servers
  /// reload means. `Some(names)` installs exactly those entries and leaves every
  /// other name at what the registry already holds, so the change an unselected
  /// server carries stays detectable by the reload that eventually names it. A
  /// selected name the file no longer declares leaves the record, because the
  /// reconcile that closes it already holds the previous entry.
  ///
  /// The registration the parse read is revalidated here: a workspace closed or
  /// reopened between the read and this commit installs nothing.
  pub fn commit_mcp_reload(
    &self,
    reload: &McpReload,
    selected: Option<&[String]>,
  ) -> Result<(), ProtocolError> {
    let Some(name) = reload.name.as_deref() else {
      // The node-resident table has no root and no generations: it is the same
      // scope for the process's whole life, so the merge is the whole answer.
      let mut node = self.node_write();
      node.servers = merge_servers(&node.servers, &reload.current.servers, selected);
      if let Some(watches) = self.watches.get() {
        watches.changed(None, &node.root);
      }
      return Ok(());
    };
    let mut guard = self.write();
    let Some(workspace) = guard.get_mut(name) else {
      return Err(unknown(name, &guard));
    };
    if workspace.path != reload.previous.root
      || workspace.registration != reload.previous.registration
    {
      // Closed or reopened while the configuration was being read; that parse
      // does not describe the new registration, whose own open read the file.
      return Err(stale_registration(name));
    }
    if matches!(workspace.state, WorkspaceState::Closing { .. }) {
      return Err(closing(name));
    }
    workspace.mcp = merge_servers(&workspace.mcp, &reload.current.servers, selected);
    if let Some(watches) = self.watches.get() {
      watches.changed(Some(name), &workspace.path);
    }
    Ok(())
  }

  /// One workspace as it is right now.
  #[cfg(test)]
  pub fn status(&self, params: &WorkspaceNameParams) -> Result<WorkspaceInfo, ProtocolError> {
    self
      .status_snapshot(&params.name, None)
      .map(|(record, _)| record.info)
  }

  /// Every workspace, ordered by name.
  pub fn list(&self) -> WorkspaceListResult {
    self.list_for(None)
  }

  /// List and optionally identify the caller's holders under the same read lock.
  pub fn list_for(&self, caller: Option<&str>) -> WorkspaceListResult {
    let guard = self.read();
    let mut held = caller.map(|_| Vec::new());
    let workspaces = guard
      .iter()
      .map(|(name, workspace)| {
        if let (Some(caller), Some(held), WorkspaceState::Open { holders }) =
          (caller, &mut held, &workspace.state)
          && holders.contains(caller)
        {
          held.push(name.clone());
        }
        workspace.info(name)
      })
      .collect();
    WorkspaceListResult { workspaces, held }
  }

  /// The target-native path `raw` names inside workspace `name`.
  ///
  /// `raw` must be relative: an absolute path, a NUL byte or any `..` segment
  /// is refused as `path_invalid`, because those are the three ways a caller
  /// could mean something other than "below this root". The joined path is not
  /// canonicalized here — the `fs` and `shell` code that follows does that, and
  /// a create needs the path as given.
  pub fn resolve(&self, name: &str, raw: &str) -> Result<PathBuf, ProtocolError> {
    let guard = self.read();
    let workspace = guard.get(name).ok_or_else(|| unknown(name, &guard))?;
    relative(name, &workspace.display, raw)
  }

  /// The canonical root of one workspace.
  pub fn root(&self, name: &str) -> Result<PathBuf, ProtocolError> {
    let guard = self.read();
    let workspace = guard.get(name).ok_or_else(|| unknown(name, &guard))?;
    Ok(workspace.path.clone())
  }

  /// The root of one workspace for a stored-result call, checking the bound
  /// registration under the same lock that resolves the root.
  ///
  /// A pinned registration that no longer holds `name` — including a name that
  /// is currently absent — is `stale_binding`, never `Ok(None)`: a bound result
  /// call must not resolve its durable owner against a replacement. An unbound
  /// call keeps the alias-only lookup, where a missing name has no owner.
  pub fn result_root(
    &self,
    name: &str,
    expected_registration: Option<&str>,
  ) -> Result<Option<PathBuf>, ProtocolError> {
    let guard = self.read();
    let Some(workspace) = guard.get(name) else {
      return if expected_registration.is_some() {
        Err(stale_binding(name))
      } else {
        Ok(None)
      };
    };
    if let Some(expected) = expected_registration
      && workspace.registration_token != expected
    {
      return Err(stale_binding(name));
    }
    Ok(Some(workspace.path.clone()))
  }

  /// The MCP servers one workspace configures, with the identity of the
  /// registration they belong to and the root every child is started in.
  pub fn mcp(&self, name: &str) -> Result<McpWorkspace, ProtocolError> {
    let guard = self.read();
    let workspace = guard.get(name).ok_or_else(|| unknown(name, &guard))?;
    Ok(workspace.mcp_workspace(name))
  }

  /// The node-resident MCP scope: the servers `weaved.toml` declares.
  ///
  /// It has no registration, is never ended by a workspace close, and is never
  /// reclaimed for idleness. An empty list is a node with no resident servers,
  /// not a failure.
  pub fn node_mcp(&self) -> McpWorkspace {
    descriptor(&self.node_read())
  }

  /// Parse the node's `[mcp.servers]` table without touching the registry.
  ///
  /// A node with no config file has no table to re-read: the empty scope is both
  /// what the registry holds and what the file declares, so a commit of it is a
  /// no-op.
  pub fn prepare_node_mcp_reload(&self) -> Result<McpReload, ProtocolError> {
    let (source, previous) = {
      let node = self.node_read();
      (node.source.clone(), descriptor(&node))
    };
    let Some(source) = source else {
      return Ok(McpReload {
        name: None,
        current: previous.clone(),
        previous,
      });
    };
    let servers = crate::config::Config::node_mcp_from_file(&source)?;
    Ok(McpReload {
      name: None,
      current: McpWorkspace {
        servers,
        ..previous.clone()
      },
      previous,
    })
  }

  /// The environment of one workspace.
  pub fn environment(&self, name: &str) -> Result<Environment, ProtocolError> {
    let guard = self.read();
    let workspace = guard.get(name).ok_or_else(|| unknown(name, &guard))?;
    Ok(workspace.environment.as_ref().clone())
  }

  /// Admit only the language servers that an optional write sync can use.
  /// This also covers node-path writes whose workspace is only known after
  /// resolving the actual path. A replacement cannot start under their sync.
  pub(crate) fn lsp_write_target(&self, name: &str, path: &Path) -> Option<LspWriteTarget> {
    use sigil_protocol::rpc::reload::ReloadComponent;
    let bindings = self.read();
    let binding = bindings.get(name)?;
    if !matches!(binding.state, WorkspaceState::Open { .. }) {
      return None;
    }
    let caller = usage::Call::get();
    let mut servers = Vec::new();
    let mut claims = Vec::new();
    for config in binding
      .lsp
      .iter()
      .filter(|config| config.is_startable() && config.handles(path))
    {
      let resource = usage::Resource::new(ReloadComponent::Lsp, Some(&config.name));
      let admitted = if let Some(caller) = &caller {
        caller.claim_in(Some(name), &binding.usage, resource, usage::Kind::Active)
      } else {
        binding
          .usage
          .enter(resource, None, usage::Kind::Internal, None)
          .map(|claim| claims.push(claim))
      };
      if admitted.is_ok() {
        servers.push(config.clone());
      }
    }
    if servers.is_empty() {
      return None;
    }
    Some(LspWriteTarget {
      root: binding.path.clone(),
      environment: Arc::clone(&binding.environment),
      servers,
      _claims: claims,
      _activity: binding.activity.enter(),
    })
  }

  pub(crate) fn usage(&self, workspace: Option<&str>) -> Result<Arc<usage::Gate>, ProtocolError> {
    let Some(name) = workspace else {
      return Ok(Arc::clone(&self.node_usage));
    };
    let bindings = self.read();
    let binding = bindings.get(name).ok_or_else(|| unknown(name, &bindings))?;
    if matches!(binding.state, WorkspaceState::Closing { .. }) {
      return Err(closing(name));
    }
    Ok(Arc::clone(&binding.usage))
  }

  /// The identity of one workspace's current registration.
  ///
  /// A live service state is only this registration's, so a status overlay asks
  /// which generation the record it is describing belongs to.
  pub fn identity(&self, name: &str) -> Option<u64> {
    self
      .read()
      .get(name)
      .map(|workspace| workspace.registration)
  }

  pub(crate) fn with_registration<T>(
    &self,
    name: &str,
    token: &str,
    snapshot: impl FnOnce(u64) -> T,
  ) -> Option<T> {
    self
      .read()
      .get(name)
      .filter(|workspace| workspace.registration_token == token)
      .map(|workspace| snapshot(workspace.registration))
  }

  /// The durable wire identity of one workspace's current registration.
  ///
  /// `None` means no registration holds the name. A stopped server, a result
  /// or a notice compares this token to the registration it was resolved
  /// against; the in-memory counter alone cannot survive a restart.
  pub fn registration_token(&self, name: &str) -> Option<String> {
    self
      .read()
      .get(name)
      .map(|workspace| workspace.registration_token.clone())
  }

  /// Observe one workspace's physical directory identity and static Git remote.
  ///
  /// The registration token is checked before and after the filesystem read:
  /// a reopen, reload or close while the observation is in flight makes the
  /// answer stale instead of describing two different registrations. The
  /// registered canonical root must also still resolve to the same directory,
  /// even when the workspace has no Git metadata. Remote problems never fail
  /// the observation; they only omit the candidate or mark it ambiguous.
  pub fn observe_identity(
    &self,
    name: &str,
    expected_registration: Option<&str>,
  ) -> Result<WorkspaceIdentityResult, ProtocolError> {
    let (root, registration_token) = {
      let guard = self.read();
      let workspace = guard.get(name).ok_or_else(|| unknown(name, &guard))?;
      if let Some(expected) = expected_registration
        && workspace.registration_token != expected
      {
        return Err(stale_binding(name));
      }
      (workspace.path.clone(), workspace.registration_token.clone())
    };
    let observed = identity::observe_registered(&root, &root)?;
    let guard = self.read();
    let Some(current) = guard.get(name) else {
      return Err(unknown(name, &guard));
    };
    if current.path != root || current.registration_token != registration_token {
      return Err(stale_binding(name));
    }
    Ok(observed)
  }

  /// One workspace status snapshot, refused when the registration it describes
  /// is not the registration the caller resolved.
  pub fn status_snapshot_for(
    &self,
    name: &str,
    family: Option<sigil_protocol::rpc::workspace::ConfigChangeFamily>,
    expected_registration: Option<&str>,
  ) -> Result<
    (
      Registration,
      Option<Vec<sigil_protocol::rpc::workspace::ConfigChange>>,
    ),
    ProtocolError,
  > {
    let snapshot = self.status_snapshot(name, family)?;
    if let Some(expected) = expected_registration
      && snapshot.0.info.registration.as_deref() != Some(expected)
    {
      return Err(stale_binding(name));
    }
    Ok(snapshot)
  }

  /// The LSP servers one workspace configures, in name order.
  pub fn lsp_servers(&self, name: &str) -> Result<Vec<LspServer>, ProtocolError> {
    let guard = self.read();
    let workspace = guard.get(name).ok_or_else(|| unknown(name, &guard))?;
    Ok(workspace.lsp.clone())
  }

  /// The name of the deepest workspace whose root contains `candidate`.
  ///
  /// `candidate` is the display path a filesystem operation just produced:
  /// canonical for an existing file, canonical parent plus filename for a new
  /// one, with any Windows verbatim prefix removed. Compare against the same
  /// root representation so those prefixes cannot disable association.
  /// Comparison is component-wise, so `/work/proj2` is not inside `/work/proj`.
  /// No match is `None`: association never registers anything.
  pub fn attribute(&self, candidate: &str) -> Option<String> {
    let candidate = Path::new(candidate);
    let guard = self.read();
    guard
      .iter()
      .filter(|(_, workspace)| path::contains(Path::new(&workspace.display), candidate))
      .max_by_key(|(_, workspace)| workspace.path.components().count())
      .map(|(name, _)| name.clone())
  }

  fn read(&self) -> RwLockReadGuard<'_, BTreeMap<String, Workspace>> {
    // A poisoned lock still holds valid data, and refusing every request
    // because one task panicked would be worse than reading it.
    self
      .workspaces
      .read()
      .unwrap_or_else(|poison| poison.into_inner())
  }

  fn write(&self) -> RwLockWriteGuard<'_, BTreeMap<String, Workspace>> {
    self
      .workspaces
      .write()
      .unwrap_or_else(|poison| poison.into_inner())
  }

  fn node_read(&self) -> RwLockReadGuard<'_, NodeMcp> {
    self
      .node
      .read()
      .unwrap_or_else(|poison| poison.into_inner())
  }

  fn node_write(&self) -> RwLockWriteGuard<'_, NodeMcp> {
    self
      .node
      .write()
      .unwrap_or_else(|poison| poison.into_inner())
  }

  fn closers(&self) -> MutexGuard<'_, BTreeMap<(String, u64), Arc<CloseJob>>> {
    self
      .closers
      .lock()
      .unwrap_or_else(|poison| poison.into_inner())
  }
}

/// The canonical root a workspace is registered under.
fn canonical_root(raw: &str) -> Result<PathBuf, ProtocolError> {
  path::validate(raw)?;
  let canonical =
    std::fs::canonicalize(raw).map_err(|error| path::from_io(raw, "resolve", &error))?;
  if !canonical.is_dir() {
    return Err(path::invalid(
      format!("not a directory on this node: {raw}"),
      json!({ "reason": path::REASON_NOT_A_DIRECTORY, "path": raw }),
    ));
  }
  Ok(canonical)
}

/// The directory name a root is registered under when the caller names none.
fn default_name(canonical: &Path) -> String {
  canonical
    .file_name()
    .map(|name| name.to_string_lossy().into_owned())
    .unwrap_or_default()
}

/// Apply the registry name rule, including to a name derived from a directory
/// the caller did not control.
///
/// A basename that is not a valid name is refused rather than mangled: the model
/// asked for a directory, and quietly registering `Proj` as `proj` would give it
/// a workspace address it never wrote.
fn validate_name(name: &str, explicit: bool, display: &str) -> Result<(), ProtocolError> {
  let error = if name == "." || name == ".." {
    Some("must not be a dot path segment".to_string())
  } else {
    validate_node_name(name)
      .err()
      .map(|error| error.to_string())
  };
  match error {
    None => Ok(()),
    Some(error) => Err(
      ProtocolError::new(
        ErrorCode::BadFrame,
        format!("workspace name {name:?} is not usable on this node: {error}"),
      )
      .with_data(json!({
          "reason": REASON_INVALID_PARAMS,
          "field": "name",
          "name": name,
          "rule": NODE_NAME_REGEX,
          "path": display,
          "derived": !explicit,
          "hint": if explicit {
              "pass a name matching [a-z0-9._-]+, other than . and .."
          } else {
              "pass an explicit name: this directory's basename is not a valid workspace name"
          },
      })),
    ),
  }
}

/// Refuse a name or root that is already registered.
fn conflict(
  workspaces: &BTreeMap<String, Workspace>,
  name: &str,
  canonical: &Path,
) -> Result<(), ProtocolError> {
  let display = path::display(canonical);
  if let Some((holder, workspace)) = workspaces
    .iter()
    .find(|(_, workspace)| same_root(&workspace.path, canonical))
  {
    return Err(
      ProtocolError::new(
        ErrorCode::WsPathTaken,
        format!("{display} is already open as workspace {holder:?}"),
      )
      .with_data(json!({
          "reason": REASON_PATH_TAKEN,
          "path": display,
          "name": name,
          "existing": { "name": holder, "path": workspace.display },
          "suggestions": suggestions(canonical),
      })),
    );
  }
  if let Some(workspace) = workspaces.get(name) {
    return Err(
      ProtocolError::new(
        ErrorCode::WsNameTaken,
        format!("workspace {name:?} already names {}", workspace.display),
      )
      .with_data(json!({
          "reason": REASON_NAME_TAKEN,
          "name": name,
          "path": display,
          "existing": { "name": name, "path": workspace.display },
          "suggestions": suggestions(canonical),
      })),
    );
  }
  Ok(())
}

/// Two canonical roots are the same when each contains the other, which is
/// component equality under the target's own comparison rule.
fn same_root(left: &Path, right: &Path) -> bool {
  path::contains(left, right) && path::contains(right, left)
}

/// Add one agent's lease to a registration, or refuse because it is closing.
fn lease(
  workspace: &mut Workspace,
  name: &str,
  agent: &str,
) -> Result<WorkspaceInfo, ProtocolError> {
  match &mut workspace.state {
    WorkspaceState::Open { holders } => {
      holders.insert(agent.to_string());
      Ok(workspace.info(name))
    }
    WorkspaceState::Closing { .. } => Err(closing(name)),
  }
}

/// `precondition_failed` for a workspace another agent still leases.
///
/// `holder_count` in `data` counts the *other* holders, so a caller's own lease
/// never appears in a refusal about it; `holders` carries the total for logs.
fn in_use(name: &str, other_holders: usize, holders: usize) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::PreconditionFailed,
    format!(
      "workspace {name:?} is held by {other_holders} other agent(s); close is refused until they release"
    ),
  )
  .with_data(json!({
      "reason": REASON_WS_IN_USE,
      "workspace": name,
      "holder_count": other_holders,
      "holders": holders,
  }))
}

/// `precondition_failed` for work aimed at a workspace that is already closing.
fn closing(name: &str) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::PreconditionFailed,
    format!("workspace {name:?} is closing and accepts no new work"),
  )
  .with_data(json!({
      "reason": REASON_WS_CLOSING,
      "workspace": name,
      "lifecycle": WorkspaceLifecycle::Closing.as_str(),
  }))
}

/// The agent identity one request carries.
///
/// `Request.agent` is the only identity a lease uses: a workspace alias, a path
/// or a session label never stands in for it. A request without one is the
/// node's anonymous holder, shared by every unlabelled caller exactly as one
/// labelled agent is shared by its own requests.
pub fn caller_agent(request: &Request) -> &str {
  request.agent.as_deref().unwrap_or(ANONYMOUS_AGENT)
}

/// The workspace one request is scoped to, when the method takes work on it.
///
/// This is the admission point every `fs.*`, `search.*`, `shell.*`, `lsp.*` and
/// `mcp.*` request goes through: while the workspace is closing, none of them
/// starts. `workspace.open` is the lease itself, and `workspace.status`,
/// `workspace.identity`, `workspace.list`, `workspace.close` and
/// `workspace.release` must keep answering during a close. A reload is work:
/// its `name` is the scope.
pub fn scoped(request: &Request) -> Option<&str> {
  match Method::parse(&request.method)? {
    // The result's workspace is a durable ownership label, not a request to
    // run anything in a currently open workspace. Closing must not block it.
    Method::ResultRead | Method::ResultList | Method::ResultRelease => None,
    Method::WorkspaceOpen
    | Method::WorkspaceClose
    | Method::WorkspaceStatus
    | Method::WorkspaceIdentity
    | Method::WorkspaceList
    | Method::WorkspaceRelease
    | Method::ReloadPreview
    | Method::ReloadCommit => None,
    Method::WorkspaceReload => request.params.get("name").and_then(Value::as_str),
    _ => request.params.get("workspace").and_then(Value::as_str),
  }
}

/// Names the caller could use instead, derived from the directory it asked for.
///
/// Both are stable for a given path and neither counts upwards: an ordinal suffix
/// would drift as siblings come and go.
fn suggestions(canonical: &Path) -> Value {
  let basename = default_name(canonical);
  let parent = canonical.parent().map(default_name).unwrap_or_default();
  let display = path::display(canonical);
  json!({
      "parent_basename": sanitize_name(&format!("{parent}_{basename}")),
      "basename_hash": format!("{}-{}", sanitize_name(&basename), short_hash(&display)),
  })
}

/// Coerce arbitrary text into the registry name alphabet, without ever returning
/// an empty string.
fn sanitize_name(raw: &str) -> String {
  let mut out = String::with_capacity(raw.len());
  for character in raw.chars() {
    match character {
      'a'..='z' | '0'..='9' | '.' | '_' | '-' => out.push(character),
      'A'..='Z' => out.push(character.to_ascii_lowercase()),
      _ => out.push('-'),
    }
  }
  let trimmed = out.trim_matches('-');
  if trimmed.is_empty() {
    "workspace".to_string()
  } else {
    trimmed.to_string()
  }
}

/// FNV-1a over the canonical path, as sixteen lowercase hex digits. Short,
/// stable across runs and platforms, and not a promise of collision-freedom.
fn short_hash(text: &str) -> String {
  let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
  for byte in text.as_bytes() {
    hash ^= u64::from(*byte);
    hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
  }
  format!("{hash:016x}")
}

/// Join a workspace-relative path below a root, or say why it cannot be one.
fn relative(name: &str, root: &str, raw: &str) -> Result<PathBuf, ProtocolError> {
  if raw.is_empty() {
    return Err(path::invalid(
      "workspace-relative path is empty".to_string(),
      json!({
          "reason": path::REASON_ILLEGAL_ON_TARGET,
          "path": raw,
          "workspace": name,
      }),
    ));
  }
  if raw.contains('\0') {
    return Err(path::invalid(
      "workspace path contains a NUL byte".to_string(),
      json!({
          "reason": path::REASON_ILLEGAL_ON_TARGET,
          "detail": DETAIL_NUL,
          "path": raw,
          "workspace": name,
      }),
    ));
  }
  #[cfg(windows)]
  path::validate_windows_components(raw)?;
  let mut nested = PathBuf::new();
  for component in Path::new(raw).components() {
    match component {
      Component::ParentDir => {
        return Err(path::invalid(
          format!("{raw} climbs out of workspace {name:?}"),
          json!({
              "reason": REASON_ESCAPES_WORKSPACE,
              "path": raw,
              "workspace": name,
              "root": root,
          }),
        ));
      }
      Component::RootDir | Component::Prefix(_) => {
        return Err(path::invalid(
          format!("{raw} is absolute; a workspace path must be relative"),
          json!({
              "reason": path::REASON_ILLEGAL_ON_TARGET,
              "detail": DETAIL_ABSOLUTE,
              "path": raw,
              "workspace": name,
          }),
        ));
      }
      Component::CurDir => {}
      Component::Normal(part) => nested.push(part),
    }
  }
  Ok(Path::new(root).join(nested))
}

/// The status of a workspace, given the live status of the services it lists.
///
/// A workspace is `degraded` when any service failed, `running` when at least one
/// is running and none failed, and `stopped` otherwise. A server nobody started is
/// not a failure: a configured but unused language server leaves the workspace stopped.
pub fn aggregate(lsp: &[WorkspaceService], mcp: &[WorkspaceService]) -> WorkspaceStatus {
  let statuses = lsp.iter().chain(mcp.iter()).map(|service| service.status);
  let mut worst = WorkspaceStatus::Stopped;
  for status in statuses {
    match status {
      WorkspaceStatus::Degraded => return WorkspaceStatus::Degraded,
      WorkspaceStatus::Running => worst = WorkspaceStatus::Running,
      WorkspaceStatus::Stopped => {}
    }
  }
  worst
}

/// The `stopped` record every configuration entry reports before anything starts
/// it: an entry is listed as soon as it is read, never as running.
pub(crate) fn stopped_service(name: &str) -> WorkspaceService {
  WorkspaceService {
    server: name.to_string(),
    status: WorkspaceStatus::Stopped,
  }
}

/// `ws_unknown`, naming the workspaces that do exist so a caller can recover
/// without a second round trip.
fn unknown(name: &str, workspaces: &BTreeMap<String, Workspace>) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::WsUnknown,
    format!("no workspace named {name:?} on this node"),
  )
  .with_data(json!({
      "reason": REASON_UNKNOWN_WORKSPACE,
      "name": name,
      "known": workspaces.keys().collect::<Vec<_>>(),
  }))
}

/// `precondition_failed` for a call resolved against a workspace registration
/// that is no longer the current one under the same name.
///
/// The name and root may be identical after a reopen or reload; only the
/// durable registration token proves the caller meant this registration.
pub(crate) fn stale_binding(name: &str) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::PreconditionFailed,
    format!("workspace {name:?} was reopened or reloaded after this call was resolved"),
  )
  .with_data(json!({
      "reason": REASON_STALE_BINDING,
      "workspace": name,
  }))
}

/// `ws_unknown` for a configuration parsed against a registration the
/// registry no longer holds.
///
/// A close and reopen between the file read and the commit makes that parse
/// describe a workspace that no longer exists: the reopened registration read the
/// file itself, so installing the older view would give it a configuration it
/// never read.
fn stale_registration(name: &str) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::WsUnknown,
    format!("workspace {name:?} was closed or reopened before its configuration was reconciled"),
  )
  .with_data(json!({
      "reason": mcp::REASON_STALE_REGISTRATION,
      "workspace": name,
  }))
}

/// The services one workspace's configuration lists.
#[derive(Debug, Default)]
struct Services {
  lsp: Vec<LspServer>,
  mcp: Vec<McpServer>,
}

impl Services {
  /// Read both configuration files under `root`, most specific name first.
  ///
  /// Each format is parsed by the module that owns it. A file
  /// that does not parse or does not have that format's shape is
  /// `upstream_error`/`config_invalid`; nothing is started and nothing is
  /// executed, so an unusable configuration is a report, not a side effect.
  /// The pair is returned only when both files are usable: an error reaches
  /// open or reload before either touches the registry.
  fn discover(root: &Path) -> Result<Self, ProtocolError> {
    Ok(Self {
      lsp: lsp::discover(root)?,
      mcp: mcp::discover(root)?,
    })
  }
}

/// One configuration file that exists, already parsed.
struct ConfigFile {
  /// Canonical file path, used for messages.
  path: PathBuf,
  value: Value,
}

impl ConfigFile {
  /// The file `name` in `root`, or `None` when it does not exist.
  ///
  /// One name is the whole rule: a workspace has exactly one LSP file and one
  /// MCP file, and nothing else in the directory is consulted, so a file this
  /// node does not read cannot change what a workspace lists.
  fn read(root: &Path, name: &str) -> Result<Option<Self>, ProtocolError> {
    Self::load(root, name, |canonical| std::fs::read(canonical))
  }

  /// The same observation as [`ConfigFile::read`], opened nonblocking and
  /// checked as a regular file on the descriptor that is read. A watcher or a
  /// status repair must never hang on a pipe or device substituted for a config.
  fn observe(root: &Path, name: &str) -> Result<Option<Self>, ProtocolError> {
    Self::load(root, name, read_config_passive)
  }

  fn load(
    root: &Path,
    name: &str,
    read: impl FnOnce(&Path) -> std::io::Result<Vec<u8>>,
  ) -> Result<Option<Self>, ProtocolError> {
    let candidate = root.join(name);
    let canonical = match std::fs::canonicalize(&candidate) {
      Ok(canonical) => canonical,
      Err(error) if path::is_missing(&error) => return Ok(None),
      Err(error) => return Err(unreadable(&candidate, &error)),
    };
    let bytes = read(&canonical).map_err(|error| unreadable(&canonical, &error))?;
    Self::parse(canonical, &bytes).map(Some)
  }

  fn parse(path: PathBuf, bytes: &[u8]) -> Result<Self, ProtocolError> {
    let value = serde_json::from_slice(bytes)
      .map_err(|error| invalid(&path, format!("not valid JSON: {error}")))?;
    Ok(Self { path, value })
  }
}

/// Open `path` for a passive observation without blocking on a pipe or device.
///
/// The regular-file check is made on the descriptor that is read, so replacing
/// the path between validation and read cannot turn this into a blocking open.
pub(crate) fn read_config_passive(path: &Path) -> std::io::Result<Vec<u8>> {
  let mut options = std::fs::OpenOptions::new();
  options.read(true);
  #[cfg(unix)]
  {
    use std::os::unix::fs::OpenOptionsExt;
    options.custom_flags(libc::O_NONBLOCK);
  }
  let mut file = options.open(path)?;
  if !file.metadata()?.is_file() {
    return Err(std::io::Error::new(
      std::io::ErrorKind::InvalidInput,
      "not a regular file",
    ));
  }
  let mut bytes = Vec::new();
  file.read_to_end(&mut bytes)?;
  Ok(bytes)
}

/// The object under `key`, when the document is an object and declares one.
fn servers<'a>(
  config: &'a ConfigFile,
  key: &str,
) -> Result<Option<&'a serde_json::Map<String, Value>>, ProtocolError> {
  let Some(root) = config.value.as_object() else {
    return Err(invalid(&config.path, "the top level must be an object"));
  };
  let Some(entries) = root.get(key) else {
    return Ok(None);
  };
  entries.as_object().map(Some).ok_or_else(|| {
    invalid(
      &config.path,
      format!("`{key}` must be an object of server entries"),
    )
  })
}

fn invalid(file: &Path, detail: impl Into<String>) -> ProtocolError {
  let file = path::display(file);
  let detail = detail.into();
  ProtocolError::upstream(
    REASON_CONFIG_INVALID,
    format!("workspace configuration {file} is not usable: {detail}"),
  )
  .with_data(json!({
      "reason": REASON_CONFIG_INVALID,
      "file": file,
      "detail": detail,
  }))
}

fn unreadable(file: &Path, error: &std::io::Error) -> ProtocolError {
  let file = path::display(file);
  ProtocolError::upstream(
    REASON_CONFIG_UNREADABLE,
    format!("cannot read workspace configuration {file}: {error}"),
  )
  .with_data(json!({
      "reason": REASON_CONFIG_UNREADABLE,
      "file": file,
      "os_error": error.raw_os_error(),
  }))
}

#[cfg(test)]
mod tests;
