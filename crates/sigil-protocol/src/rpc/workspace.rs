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
    /// `direnv export json` succeeded and its environment is available to
    /// child processes of this workspace.
    Resolved,
    /// No environment resolution ran: direnv is disabled, the workspace opted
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

/// The environment result carried by a workspace registration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceEnvironment {
    /// Whether direnv is active for this workspace.
    pub direnv: bool,
    pub status: EnvironmentStatus,
}

/// One workspace as the node reports it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceInfo {
    /// Unique workspace name; the selector `fs.*` and `shell.run` accept.
    pub name: String,
    /// Canonical target-native root directory of the workspace.
    pub path: String,
    pub status: WorkspaceStatus,
    /// Language servers configured for the workspace.
    pub lsp: Vec<WorkspaceService>,
    /// MCP servers configured for the workspace.
    pub mcp: Vec<WorkspaceService>,
    /// Environment resolution for this registration, when one was considered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub environment: Option<WorkspaceEnvironment>,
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

/// Parameters of `workspace.close`, `workspace.reload` and
/// `workspace.status`: the workspace `name` alone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceNameParams {
    pub name: String,
}

/// `workspace.list` parameters: the workspace items to return.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WorkspaceListParams {
    /// Workspace item ranges; absent names the default window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub selector: Option<Vec<String>>,
}

/// `workspace.list` result. `open`, `close`, `reload` and `status` all answer
/// with a single [`WorkspaceInfo`] instead.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct WorkspaceListResult {
    pub workspaces: Vec<WorkspaceInfo>,
    /// Number of registered workspaces, not the number returned.
    #[serde(default)]
    pub total: u32,
    /// The selector left workspaces unread.
    #[serde(default)]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_selector: Option<Vec<String>>,
}
