//! Capability-gated reload negotiation. The authenticated request envelope
//! supplies the Agent and target binding; callers cannot supply voters.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::error::ProtocolError;

pub const CAPABILITY_SCOPED_RELOAD: &str = "scoped_reload";

pub const REASON_RELOAD_REVISION_CHANGED: &str = "reload_revision_changed";
pub const REASON_RELOAD_BUSY: &str = "reload_busy";
pub const REASON_RELOAD_UNTRACKED_USAGE: &str = "reload_untracked_usage";
pub const REASON_RELOAD_IN_PROGRESS: &str = "reload_in_progress";

/// Which resources the caller wants to replace. A workspace `all` also
/// renews the environment; the node has no workspace environment or LSP.
#[derive(
  Debug, Default, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS,
)]
#[serde(rename_all = "snake_case")]
pub enum ReloadComponent {
  #[default]
  All,
  Mcp,
  Lsp,
  Shell,
}

/// Identify a reload without executing project code or changing resources.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ReloadPreviewParams {
  /// Absent selects the node itself.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Defaults to `all`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub component: Option<ReloadComponent>,
  /// An exact name, only with `mcp` or `lsp`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub server: Option<String>,
}

/// Commit the previously described operation, only if its revision is current.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct ReloadCommitParams {
  /// Absent selects the node itself.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Defaults to `all`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub component: Option<ReloadComponent>,
  /// An exact name, only with `mcp` or `lsp`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub server: Option<String>,
  pub revision: String,
  /// Pre-admission wait for preparation and drain. Once admitted, the same
  /// request reports the outcome when the accepted operation settles.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub timeout_ms: Option<u64>,
}

/// A concrete kind of state another Agent may lose.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ReloadImpactComponent {
  Mcp,
  Lsp,
  Shell,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
pub struct ReloadImpact {
  pub component: ReloadImpactComponent,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub server: Option<String>,
  /// Opaque identity of the affected instance(s), for consent comparison only.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub generation: Option<String>,
}

/// Only the listed Agent's own affected resources. This is for the controller,
/// not a directory of Agents for the requesting model.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
pub struct ReloadAffectedAgent {
  pub agent: String,
  pub impacts: Vec<ReloadImpact>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ReloadPreviewResult {
  /// Opaque revision of resource identities and owners, including the caller.
  pub revision: String,
  /// Opaque version of the selected binding, configuration and service
  /// instances. Unrelated Agent activity does not alter it.
  pub configuration: String,
  /// Actual affected Agents other than the requester.
  pub affected: Vec<ReloadAffectedAgent>,
  /// Lease holders to notify on a full workspace reload; not voters.
  pub notify_agents: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ReloadOutcomeComponent {
  Mcp,
  Lsp,
  Shell,
  Env,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ReloadStatus {
  Restarted,
  Stopped,
  Reset,
  Unchanged,
  Failed,
}

/// One component's actual result. A failed start does not erase the results
/// of the other services or roll back an installed environment.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ReloadOutcome {
  pub component: ReloadOutcomeComponent,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub server: Option<String>,
  pub status: ReloadStatus,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub error: Option<ProtocolError>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ReloadCommitResult {
  /// Current workspace registration after a successful full switch; absent
  /// for a node or a reload that did not replace the registration.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub registration_id: Option<String>,
  pub affected: Vec<ReloadAffectedAgent>,
  pub notify_agents: Vec<String>,
  pub outcomes: Vec<ReloadOutcome>,
}

#[cfg(test)]
mod tests {
  use serde_json::json;

  use super::*;

  #[test]
  fn node_scope_omits_workspace_and_does_not_accept_a_caller_supplied_agent() {
    let commit: ReloadCommitParams = serde_json::from_value(json!({
      "component": "mcp", "server": "catalog", "revision": "opaque"
    }))
    .unwrap();
    assert_eq!(commit.workspace, None);
    assert_eq!(commit.component, Some(ReloadComponent::Mcp));
    assert!(serde_json::from_value::<ReloadPreviewParams>(json!({"agent": "other"})).is_err());
    assert!(serde_json::from_value::<ReloadPreviewParams>(json!({"component": "env"})).is_err());
  }
}
