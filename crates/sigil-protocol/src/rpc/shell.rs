use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::result::Facts;
#[expect(unused_imports, reason = "named by the doc links below")]
use super::shared::DEFAULT_RESULT_BYTES;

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

/// `shell.run` parameters. `workdir` is required and is a target-native path
/// unless `workspace` names a workspace, in which case it is relative to it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellRunParams {
  /// Shell family to run. Absent lets the node pick its own OS default
  /// (`pwsh` on Windows, `bash` everywhere else), and the result names the
  /// family it actually used in `resolved_as`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub shell: Option<ShellKind>,
  pub command: String,
  pub workdir: String,
  /// Relative budget for the command itself, in milliseconds.
  pub timeout_ms: u64,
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
/// relative to that registered root, exactly as for `shell.run`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ShellStartParams {
  /// Shell family to run. Absent lets the node pick its own OS default
  /// (`pwsh` on Windows, `bash` everywhere else), and the result names the
  /// family it actually used in `resolved_as`.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  #[ts(optional)]
  pub shell: Option<ShellKind>,
  pub command: String,
  pub workdir: String,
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
