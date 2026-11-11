use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::shell::ShellKind;

/// Lifecycle state of one background job.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum JobStatus {
    /// The process group is alive.
    Running,
    /// A kill was requested; the group is being stopped or its pipes drained.
    Stopping,
    /// The command exited with status 0 on its own.
    Completed,
    /// The command ended because it was killed.
    Killed,
    /// The command exited non-zero, ended on a signal, or could not be spawned.
    Failed,
}

impl JobStatus {
    /// Every status, in emitted order.
    pub const ALL: [Self; 5] = [
        Self::Running,
        Self::Stopping,
        Self::Completed,
        Self::Killed,
        Self::Failed,
    ];

    /// The wire spelling, which is also the generated TypeScript literal.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Stopping => "stopping",
            Self::Completed => "completed",
            Self::Killed => "killed",
            Self::Failed => "failed",
        }
    }

    /// True once the job can no longer run: it has output but will produce no more.
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Killed | Self::Failed)
    }
}

/// One job as the node reports it.
///
/// `id` is the job's result: the same name `shell.start` answered with, the same
/// name `result.read` pages, and the same name `job_finished` carries. `kind` is
/// the shell that runs the command and `label` is the command text as the caller
/// gave it: the node does not rewrite either. `started_at` and `finished_at` are
/// Unix epoch milliseconds. `detail` is human-readable text that describes how a
/// failed or killed job ended, and is never machine-parsed. `bytes` and `lines`
/// are the stored result's size and last line number, so a caller can decide to
/// read without a second call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct JobInfo {
    pub id: String,
    pub kind: ShellKind,
    pub label: String,
    pub status: JobStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub detail: Option<String>,
    pub started_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub finished_at: Option<i64>,
    /// Bytes the stored result holds.
    pub bytes: u64,
    /// Highest line number the stored result holds.
    pub lines: u64,
    /// The exit code, once the command ended with one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub exit_code: Option<i32>,
}

/// `job.list` parameters: the job items to return.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct JobListParams {
    /// Job item ranges; absent names the default window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub selector: Option<Vec<String>>,
}

/// `job.list` result, oldest admission first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct JobListResult {
    pub jobs: Vec<JobInfo>,
    /// Number of retained jobs, not the number returned.
    #[serde(default)]
    pub total: u32,
    /// The selector left jobs unread.
    #[serde(default)]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub next_selector: Option<Vec<String>>,
}

/// Parameters of `job.get`: the job's result id alone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct JobGetParams {
    pub id: String,
}

/// `job.kill` parameters. `reason` is audit text; the node stops the group either way.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct JobKillParams {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<String>,
}

/// What a kill request did to one job.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum JobKillOutcome {
    /// The group was asked to stop; the job will settle as `killed`.
    CancellationRequested,
    /// The job had already settled; nothing was signalled.
    AlreadyFinished,
}

impl JobKillOutcome {
    /// Every outcome, in emitted order.
    pub const ALL: [Self; 2] = [Self::CancellationRequested, Self::AlreadyFinished];

    /// The wire spelling, which is also the generated TypeScript literal.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::CancellationRequested => "cancellation-requested",
            Self::AlreadyFinished => "already-finished",
        }
    }
}

/// `job.kill` result: what this call did, and the job's state afterwards.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct JobKillResult {
    pub outcome: JobKillOutcome,
    pub job: JobInfo,
}
