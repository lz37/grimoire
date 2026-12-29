use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::command::ShellCommands;
use super::result::Facts;
#[expect(unused_imports, reason = "named by the doc links below")]
use super::shared::DEFAULT_RESULT_BYTES;
use super::shared::ProgramData;

/// The default and explicit Bash invocations can retain foreground state.
pub const CAPABILITY_SHELL_SESSION_BASH: &str = "shell_session_bash";
/// The default and explicit PowerShell invocations can retain foreground state.
pub const CAPABILITY_SHELL_SESSION_PWSH: &str = "shell_session_pwsh";

/// Foreground Shell can seal a submission for recovery after a lost reply.
pub const CAPABILITY_SHELL_RESULT_RECOVERY: &str = "shell_result_recovery";

/// A command that depended on a lost foreground session was not started.
pub const REASON_SHELL_STATE_LOST: &str = "shell_state_lost";

/// A queued command could not cross into a replacement foreground shell.
pub const REASON_SHELL_QUEUE_STALE: &str = "shell_queue_stale";

/// Decode a present string parameter as `Some`, so only a genuinely missing
/// field reaches `#[serde(default)]`; an explicit JSON `null` is rejected.
fn deserialize_present_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
  D: serde::Deserializer<'de>,
{
  String::deserialize(deserializer).map(Some)
}

/// Which shell runs a command. The node must advertise it in `hello.shells`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ShellKind {
  Bash,
  Sh,
  Zsh,
  Fish,
  Pwsh,
  Cmd,
}

impl ShellKind {
  /// Every shell, in emitted order.
  pub const ALL: [Self; 6] = [
    Self::Bash,
    Self::Sh,
    Self::Zsh,
    Self::Fish,
    Self::Pwsh,
    Self::Cmd,
  ];

  /// The wire spelling, which is also the generated TypeScript literal.
  pub fn as_str(self) -> &'static str {
    match self {
      Self::Bash => "bash",
      Self::Sh => "sh",
      Self::Zsh => "zsh",
      Self::Fish => "fish",
      Self::Pwsh => "pwsh",
      Self::Cmd => "cmd",
    }
  }

  /// Parse a configured family name.
  pub fn parse(name: &str) -> Option<Self> {
    Self::ALL.into_iter().find(|shell| shell.as_str() == name)
  }
}

/// `shell.run` parameters. An explicit `workdir` is a target-native path,
/// relative to the workspace root when `workspace` is named. Omission uses
/// the retained directory when there is one, otherwise the target baseline.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellRunParams {
  /// Shell family to run. Absent lets the node pick its own OS default
  /// (`pwsh` on Windows, `bash` everywhere else), and the result names the
  /// family it actually used in `resolved_as`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub shell: Option<ShellKind>,
  pub command: String,
  /// Directory to start this command in. Absent uses retained state or the
  /// target baseline; the node must not silently continue after state loss.
  #[serde(
    default,
    deserialize_with = "deserialize_present_string",
    skip_serializing_if = "Option::is_none"
  )]
  #[ts(optional)]
  pub workdir: Option<String>,
  /// Remaining command budget, including node-side waiting, in milliseconds.
  pub timeout_ms: u64,
  /// Reserve a job slot and emit a shell_started event once the command owns its process.
  #[serde(default, skip_serializing_if = "std::ops::Not::not")]
  #[ts(optional, as = "Option<_>")]
  pub handoff: bool,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub description: Option<String>,
  /// Workspace `workdir` is relative to; absent keeps `workdir` absolute.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// Inline budget of the whole result (`X`). Absent means
  /// [`DEFAULT_RESULT_BYTES`]. A result that crosses it is also stored, under
  /// the `id` the answer carries.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub max_bytes: Option<u64>,
  /// Opt-in raw program-data budget. Absent keeps the ordinary display answer
  /// without a second copy of the output.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program_bytes: Option<u64>,
  /// Optional command bridge, scoped to this foreground command.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub commands: Option<ShellCommands>,
  /// Run in isolation even if a session was supplied. Absent is false.
  #[serde(default, skip_serializing_if = "std::ops::Not::not")]
  #[ts(optional, as = "Option<_>")]
  pub fresh: bool,
  /// Opaque Agent incarnation, scoped to `Request.agent` on this link.
  /// Absent keeps the original one-shot RPC. Send only to a capable node.
  #[serde(
    default,
    deserialize_with = "deserialize_present_string",
    skip_serializing_if = "Option::is_none"
  )]
  #[ts(optional)]
  pub session: Option<String>,
  /// Host-issued correlation for one foreground call, not a read address.
  #[serde(
    default,
    deserialize_with = "deserialize_present_string",
    skip_serializing_if = "Option::is_none"
  )]
  #[ts(optional)]
  pub result_submission: Option<String>,
}

/// Effective foreground shell state. For a refused call this may also be
/// carried as `error.data.session`, with the baseline directory after loss.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellState {
  /// Absolute directory, in the executing node's path syntax.
  pub workdir: String,
  /// If present, why the previous directory, variables and functions were lost.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub reset: Option<String>,
}

/// `shell.run` result.
///
/// The two channels come back as the tail of each one — the suffix of what the
/// node kept, folded the way a read shows it — plus the facts a caller needs to
/// describe the result honestly. `id` is present only when the result crossed its
/// inline budget: a small result is answered whole and has nothing to read later.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellRunResult {
  /// The shell family that actually ran the command.
  pub resolved_as: ShellKind,
  /// The suffix of each channel, folded and terminated by a newline per line.
  pub tail: ShellTail,
  /// The stored result, present only when the output crossed `max_bytes`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub id: Option<String>,
  pub facts: Facts,
  /// Exact program data, present only when the request asked for it with
  /// `program_bytes`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub program: Option<ProgramData>,
  /// Only present when the call used persistent shell state.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub session: Option<ShellState>,
}

/// `shell.release`: retire one incarnation of `Request.agent` on this link.
/// This control does not accept another Agent's id and does not stop jobs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellReleaseParams {
  pub session: String,
}

/// The tail of one shell result: one folded suffix per channel.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellTail {
  pub stdout: String,
  pub stderr: String,
}

/// `shell.start` parameters.
///
/// The spawn half of `shell.run` without a command budget: a background job runs
/// until it ends by itself or a `job.kill` stops its process group. `workdir` is a
/// target-native path unless `workspace` names a workspace, in which case it is
/// relative to that registered root, exactly as for `shell.run`; an omitted
/// workdir resolves on the executing node by the same rule as `shell.run`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellStartParams {
  /// Shell family to run. Absent lets the node pick its own OS default
  /// (`pwsh` on Windows, `bash` everywhere else), and the result names the
  /// family it actually used in `resolved_as`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub shell: Option<ShellKind>,
  pub command: String,
  /// Working directory, relative to `workspace` when one is named. Absent
  /// asks the executing node to resolve its own safe default.
  #[serde(
    default,
    deserialize_with = "deserialize_present_string",
    skip_serializing_if = "Option::is_none"
  )]
  #[ts(optional)]
  pub workdir: Option<String>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub workspace: Option<String>,
  /// One-line caller label for the job, kept on its record and shown by every
  /// `job.*` observation. The label stays the raw command: this is the
  /// human-readable name the caller chose, not a replacement for it.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub description: Option<String>,
  /// Inline budget of the whole result (`X`). A background result always has a
  /// file, so this only bounds the part a reader is handed inline.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub max_bytes: Option<u64>,
  /// Optional command bridge, scoped to this job and its originating link.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub commands: Option<ShellCommands>,
}

/// `shell.start` result: the job that now owns the command, and where it runs.
///
/// `id` is the result the job writes — the same name `result.read` and
/// `job_finished` use. It exists before the first byte does, so a job can be read
/// while it runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellStartResult {
  /// The shell family the job actually runs.
  pub resolved_as: ShellKind,
  /// The stored result the job appends to.
  pub id: String,
  /// Canonical target-native absolute working directory of the job.
  pub workdir: String,
}

/// Only the owning authenticated connection can promote its running request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellHandoffParams {
  pub request: String,
}
