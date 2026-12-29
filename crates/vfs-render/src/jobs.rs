use std::fmt::Write;

use sigil_protocol::error::ProtocolError;
use sigil_protocol::rpc::job::{JobInfo, JobStatus};
use vfs_core::{Capability, LineError, LinePage, LineSource, Span, read_lines};

use crate::markdown::push_cell;

const JOB_HEADER: [&str; 2] = [
  "| Target | Job | Status | Kind | Command | Description | Detail | Bytes | Lines | Exit |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
];
const FAILURE_HEADER: [&str; 4] = [
  "",
  "## Failed targets",
  "| Target | Code | Message |",
  "| --- | --- | --- |",
];

pub struct JobRow<'a> {
  pub target: &'a str,
  pub node: &'a str,
  pub job: JobCells<'a>,
}

/// Controller jobs and native shell jobs share a view, not a wire protocol.
pub struct JobCells<'a> {
  pub id: &'a str,
  pub kind: &'a str,
  pub label: &'a str,
  pub status: JobStatus,
  pub description: Option<&'a str>,
  pub detail: Option<&'a str>,
  pub bytes: u64,
  pub lines: u64,
  pub exit_code: Option<i32>,
}

impl<'a> From<&'a JobInfo> for JobCells<'a> {
  fn from(job: &'a JobInfo) -> Self {
    Self {
      id: &job.id,
      kind: job.kind.as_str(),
      label: &job.label,
      status: job.status,
      description: job.description.as_deref(),
      detail: job.detail.as_deref(),
      bytes: job.bytes,
      lines: job.lines,
      exit_code: job.exit_code,
    }
  }
}

pub struct JobFailure<'a> {
  pub target: &'a str,
  pub code: &'a str,
  pub message: &'a str,
}

pub struct JobPage {
  pub page: LinePage,
  /// Selected jobs as indices into the input, in display order.
  pub job_indices: Vec<usize>,
}

/// Read jobs and target failures in one Markdown document.
///
/// # Errors
/// Returns an invalid selector error from the shared line reader.
pub fn read_jobs<'a>(
  rows: impl IntoIterator<Item = JobRow<'a>>,
  failures: impl IntoIterator<Item = JobFailure<'a>>,
  tokens: &[String],
  capability: Capability,
) -> Result<JobPage, LineError> {
  let mut rows: Vec<_> = rows.into_iter().enumerate().collect();
  rows.sort_unstable_by_key(|(_, row)| (row.target, row.job.id, row.node));
  let mut failures: Vec<_> = failures.into_iter().collect();
  failures.sort_unstable_by_key(|row| (row.target, row.code, row.message));
  let mut source = JobLines {
    rows,
    failures,
    buffer: String::new(),
  };
  let page = read_lines(&mut source, tokens, capability)?;
  let first_job = JOB_HEADER.len() as u64 + 1;
  let last_job = JOB_HEADER.len() as u64 + source.rows.len() as u64;
  let job_indices = page
    .logical_spans
    .iter()
    .flat_map(|span| span.start.max(first_job)..=span.end.min(last_job))
    .map(|line| source.rows[(line - first_job) as usize].0)
    .collect();
  Ok(JobPage { page, job_indices })
}

struct JobLines<'a> {
  rows: Vec<(usize, JobRow<'a>)>,
  failures: Vec<JobFailure<'a>>,
  buffer: String,
}

impl JobLines<'_> {
  fn job_lines(&self) -> usize {
    if self.rows.is_empty() {
      1
    } else {
      JOB_HEADER.len() + self.rows.len()
    }
  }

  fn line(&mut self, index: usize) -> &str {
    let job_lines = self.job_lines();
    if index < job_lines {
      if self.rows.is_empty() {
        return "No jobs.";
      }
      if let Some(header) = JOB_HEADER.get(index) {
        return header;
      }
      let (_, row) = &self.rows[index - JOB_HEADER.len()];
      write_job(&mut self.buffer, row);
    } else {
      let index = index - job_lines;
      if let Some(header) = FAILURE_HEADER.get(index) {
        return header;
      }
      let row = &self.failures[index - FAILURE_HEADER.len()];
      self.buffer.clear();
      self.buffer.push('|');
      for cell in [row.target, row.code, row.message] {
        push_cell(&mut self.buffer, cell);
      }
    }
    &self.buffer
  }
}

impl LineSource for JobLines<'_> {
  fn total_lines(&self) -> u64 {
    let failure_lines = if self.failures.is_empty() {
      0
    } else {
      FAILURE_HEADER.len() + self.failures.len()
    };
    (self.job_lines() + failure_lines) as u64
  }

  fn read_range(
    &mut self,
    span: Span,
    sink: &mut dyn FnMut(u64, &[u8]) -> bool,
  ) -> Result<(), ProtocolError> {
    for line in span.start..=span.end {
      if !sink(line, self.line((line - 1) as usize).as_bytes()) {
        break;
      }
    }
    Ok(())
  }
}

fn write_job(out: &mut String, row: &JobRow<'_>) {
  let job = &row.job;
  out.clear();
  out.push('|');
  for cell in [
    row.target,
    job.id,
    job.status.as_str(),
    job.kind,
    job.label,
    job.description.unwrap_or_default(),
    job.detail.unwrap_or_default(),
  ] {
    push_cell(out, cell);
  }
  let _ = write!(out, " {} | {} | ", job.bytes, job.lines);
  if let Some(exit) = job.exit_code {
    let _ = write!(out, "{exit} ");
  }
  out.push('|');
}
