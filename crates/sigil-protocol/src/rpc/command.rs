//! Shell command bridge payloads exchanged over the authenticated node link.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// The node supports injecting `targetcall` and its fixed applets into shells.
/// A legacy `command_bridge` advertisement does not promise these entry points.
pub const CAPABILITY_COMMAND_BRIDGE: &str = "targetcall";

/// Most local command clients one link admits concurrently.
pub const MAX_COMMAND_CLIENTS: usize = 64;

/// Dynamic aliases to expose for one command. The fixed `targetcall` entries are implicit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellCommands {
  /// Opaque host id, never passed to the shell process.
  pub channel: String,
  pub names: Vec<String>,
}

/// One invocation, reported by the node as a `command_request` notice.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct CommandRequest {
  pub channel: String,
  pub id: String,
  pub command: String,
  pub args: Vec<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub stdin: Option<String>,
}

/// The end of a shell's bridge, reported as a `command_channel_closed` notice.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct CommandChannelClosed {
  pub channel: String,
}

/// An invocation whose local CLI disconnected before it received a reply.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct CommandCancelled {
  pub channel: String,
  pub id: String,
}

/// `command.revoke` disables a command channel without stopping its shell.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct CommandRevokeParams {
  pub channel: String,
}

/// `command.reply` parameters. The invocation can only be answered on its link.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct CommandReplyParams {
  pub channel: String,
  pub id: String,
  pub stdout: String,
  pub stderr: String,
  pub exit_code: u8,
}
