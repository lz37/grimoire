use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Lifecycle state of one workspace on the node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceStatus {
  /// Known but not running; no process is held for it.
  Stopped,
  /// Running with every configured service up.
  Running,
  /// Running, but at least one service failed to start or died.
  Degraded,
}

impl WorkspaceStatus {
  /// Every status, in emitted order.
  pub const ALL: [Self; 3] = [Self::Stopped, Self::Running, Self::Degraded];

  /// The wire spelling, which is also the generated TypeScript literal.
  pub fn as_str(self) -> &'static str {
    match self {
      Self::Stopped => "stopped",
      Self::Running => "running",
      Self::Degraded => "degraded",
    }
  }
}

/// One LSP or MCP server a workspace manages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceService {
  /// Server name as the workspace configuration spells it.
  pub server: String,
  pub status: WorkspaceStatus,
}

/// Whether a workspace's execution environment was resolved or deliberately
/// skipped for this registration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum EnvironmentStatus {
  /// The selected resolver succeeded and its environment is available to
  /// child processes of this workspace.
  Resolved,
  /// No environment resolution ran: no manager is enabled, the workspace opted
  /// out, or the open explicitly skipped it.
  Skipped,
}

impl EnvironmentStatus {
  pub const ALL: [Self; 2] = [Self::Resolved, Self::Skipped];

  pub fn as_str(self) -> &'static str {
    match self {
      Self::Resolved => "resolved",
      Self::Skipped => "skipped",
    }
  }
}

/// Exactly one applied environment resolver per workspace.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum EnvironmentSource {
  #[default]
  Native,
  Direnv,
  Mise,
}

impl EnvironmentSource {
  pub fn as_str(self) -> &'static str {
    match self {
      Self::Native => "native",
      Self::Direnv => "direnv",
      Self::Mise => "mise",
    }
  }
}

/// The environment result carried by a workspace registration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceEnvironment {
  pub source: EnvironmentSource,
  /// Whether direnv is active for this workspace.
  pub direnv: bool,
  pub status: EnvironmentStatus,
}

/// Lifecycle of one registered workspace: whether it accepts work or is closing.
///
/// `open` is the ordinary state. `closing` is entered the moment a graceful
/// close is admitted: new leases and new workspace-scoped operations are
/// refused, `workspace.status` keeps answering, and the binding is removed only
/// when every service ended. A failed or timed-out close stays `closing` and is
/// retryable; a workspace that stopped resolving is `unknown`, not `closed`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceLifecycle {
  #[default]
  Open,
  Closing,
}

impl WorkspaceLifecycle {
  /// Every lifecycle, in emitted order.
  pub const ALL: [Self; 2] = [Self::Open, Self::Closing];

  /// The wire spelling, which is also the generated TypeScript literal.
  pub fn as_str(self) -> &'static str {
    match self {
      Self::Open => "open",
      Self::Closing => "closing",
    }
  }
}

/// The authenticated binding a resolved node call carries to the node.
///
/// `node_id` is the handshake identity the host resolved the alias to before
/// sending. For a workspace-scoped call, `workspace` names the alias and
/// `registration` is the durable `WorkspaceInfo.registration` the caller
/// resolved. A node refuses a request whose binding no longer matches its
/// current identity or workspace registration instead of running it against a
/// replacement.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RequestBinding {
  /// Authenticated node identity the host resolved for the alias.
  pub node_id: String,
  /// Workspace alias, for a workspace-scoped call.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Durable registration token resolved with the workspace alias.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub registration: Option<String>,
}

/// One workspace as the node reports it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceInfo {
  /// Unique workspace name; the selector `fs.*` and `shell.run` accept.
  pub name: String,
  /// Canonical target-native root directory of the workspace.
  pub path: String,
  pub status: WorkspaceStatus,
  /// Whether the workspace accepts work or is closing. An answer to
  /// `workspace.close` describes the registration that stopped resolving, so it
  /// reports `closing` even when the cleanup succeeded.
  #[serde(default)]
  pub lifecycle: WorkspaceLifecycle,
  /// Number of agents currently holding a lease. `open` counts every holder;
  /// `closing` is 0 because admission released them. The `ws_in_use` refusal
  /// counts the *other* holders instead, so one agent's own close never sees
  /// itself.
  #[serde(default)]
  pub holder_count: u32,
  /// Language servers configured for the workspace.
  pub lsp: Vec<WorkspaceService>,
  /// MCP servers configured for the workspace.
  pub mcp: Vec<WorkspaceService>,
  /// Durable opaque identity of this workspace registration. It changes on a
  /// close/reopen, a reload that replaces services, and every node process
  /// restart, even when the name, root and in-memory counter repeat. Absent
  /// only on payloads written before registrations carried an identity.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub registration: Option<String>,
  /// Environment resolution for this registration, when one was considered.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub environment: Option<WorkspaceEnvironment>,
}

/// Request live workspace facts, optionally with a page of the status document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceStatusParams {
  pub name: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub selector: Option<Vec<String>>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub view: Option<WorkspaceStatusView>,
}

/// Which document to read from the live workspace observation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceStatusView {
  Lsp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ConfigChangeFamily {
  Environment,
  Mcp,
  Lsp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ConfigChangeKind {
  Added,
  Modified,
  Removed,
  Disabled,
  Invalid,
  WatchFailed,
}

/// An unapplied service definition or a family-wide observation failure.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ConfigChange {
  pub family: ConfigChangeFamily,
  pub kind: ConfigChangeKind,
  /// Omitted for invalid configuration and watcher failures.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub server: Option<String>,
}

/// The decorated observation and its page when a view was requested.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceStatusResult {
  #[serde(flatten)]
  pub info: WorkspaceInfo,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub pending_config: Option<Vec<ConfigChange>>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub page: Option<super::shared::ReadPage>,
}

/// `workspace.open` parameters. Reusing a registered name or canonical root is
/// rejected as `ws_name_taken` or `ws_path_taken`; open is not idempotent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceOpenParams {
  /// Target-native root directory of the workspace.
  pub path: String,
  /// Explicit name; absent lets the node derive one from `path`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub name: Option<String>,
  /// Whether to resolve direnv for this open. Absent means `true`; `false`
  /// registers the workspace with the base environment, for repair.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub direnv: Option<bool>,
  /// Requested direnv budget in milliseconds. The node caps it at its own
  /// configured limit; it never exceeds 300000.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub timeout_ms: Option<u64>,
}

/// Parameters of `workspace.close`: the workspace name and the caller's wait
/// budget.
///
/// `timeout_ms` bounds only how long this caller waits. A close that outlives
/// it answers `timeout` while the cleanup continues; a later close of the same
/// workspace joins that cleanup instead of starting a second one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceCloseParams {
  pub name: String,
  /// Caller wait budget in milliseconds. Never cancels the cleanup.
  pub timeout_ms: u64,
}

/// Parameters of `workspace.release`: every workspace lease one agent holds.
///
/// This is the node-internal hook a host calls after disposing an agent. It is
/// not model-facing and grants no workspace access of its own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceReleaseParams {
  /// Agent whose leases are released. Absent releases the calling agent, the
  /// same identity `workspace.open` recorded from `Request.agent`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub agent: Option<String>,
  /// Caller wait budget in milliseconds for any cleanup the release starts.
  /// Never cancels that cleanup.
  pub timeout_ms: u64,
}

/// What one released lease did to one workspace.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceReleaseOutcome {
  /// The lease was dropped and other holders remain: the workspace stays open.
  Released,
  /// The last lease was dropped and the workspace closed completely.
  Closed,
  /// The last lease was dropped; the graceful close is still running.
  Closing,
  /// The last lease was dropped but cleanup failed; the workspace stays
  /// `closing` and a later close or release retries it.
  Failed,
}

impl WorkspaceReleaseOutcome {
  pub const ALL: [Self; 4] = [Self::Released, Self::Closed, Self::Closing, Self::Failed];

  pub fn as_str(self) -> &'static str {
    match self {
      Self::Released => "released",
      Self::Closed => "closed",
      Self::Closing => "closing",
      Self::Failed => "failed",
    }
  }
}

/// One workspace a release touched, in name order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceReleaseItem {
  /// Workspace whose lease was dropped.
  pub name: String,
  pub outcome: WorkspaceReleaseOutcome,
  /// Durable registration token of the workspace whose close removed the
  /// binding, when `outcome` is `closed`. Absent for outcomes that leave the
  /// binding addressable and for legacy replies; a host must not remove a
  /// mirrored workspace without it.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub registration: Option<String>,
  /// Leases still held after the release: other agents for `released`, zero
  /// once the workspace is closing.
  pub holder_count: u32,
  /// Why cleanup failed, when `outcome` is `failed`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub reason: Option<String>,
}

/// `workspace.release` result: every lease the agent held on this node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceReleaseResult {
  /// The agent identity whose leases were released.
  pub agent: String,
  /// One entry per workspace that held a lease for it, in name order.
  pub workspaces: Vec<WorkspaceReleaseItem>,
}

/// `workspace.identity` result: the workspace root's opaque physical identity
/// and, when the repository's remote can be confirmed, its normalized form.
///
/// `directory` is stable across reopen and node restart, and changes when the
/// directory is replaced. `remote` omits scheme, credentials, default ports and
/// a trailing `.git`; it is absent when no remote is configured or when the
/// remote configuration is unusable. `ambiguous` is true when a configured
/// remote cannot be reduced to one usable normalized remote: multiple
/// candidates, or an invalid, unsafe, unsupported or inaccessible configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceIdentityResult {
  pub directory: String,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub remote: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub ambiguous: Option<bool>,
}

/// Parameters of `workspace.reload`, `workspace.status` and
/// `workspace.identity`: the workspace `name` alone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceNameParams {
  pub name: String,
}

/// `workspace.list` parameters: none.
///
/// The internal RPC returns every registered workspace as neutral facts; the
/// host owns the model's Markdown page, so there is no selector here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceListParams {
  /// Include only the leases held by the request's own agent.
  #[serde(default)]
  pub include_held: bool,
}

/// `workspace.list` result: every registered workspace. `open`, `close`,
/// `reload` and `status` all answer with a single [`WorkspaceInfo`] instead.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct WorkspaceListResult {
  pub workspaces: Vec<WorkspaceInfo>,
  /// Workspace names leased by the request's agent in the same snapshot.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub held: Option<Vec<String>>,
}
