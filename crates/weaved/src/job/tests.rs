use result_core::Limits;

use super::*;
use crate::stream::{NativeStream, open_store};
use crate::test_support::{page, temp_dir};

fn store(label: &str) -> Arc<StreamStore> {
  open_store(temp_dir(label), Limits::default()).expect("open store")
}

/// A store with thresholds small enough that one test can cross them.
fn narrow_store(label: &str) -> Arc<StreamStore> {
  open_store(
    temp_dir(label),
    Limits {
      retain: 1024,
      compact_at: 2048,
      discard: 4096,
      ..Limits::default()
    },
  )
  .expect("open store")
}

fn kill_params(job: &Job, reason: Option<&str>) -> JobKillParams {
  JobKillParams {
    id: job.id().to_string(),
    reason: reason.map(str::to_string),
  }
}

/// One page of a job's result, as `result.read` would answer it.
#[test]
fn a_job_id_is_the_name_of_its_result_file() {
  let streams = store("job-ids");
  let manager = JobManager::new();
  let first = manager
    .admit(ShellKind::Bash, "cmd".to_string(), Arc::clone(&streams))
    .expect("admitted");
  let second = manager
    .admit(ShellKind::Pwsh, "cmd".to_string(), Arc::clone(&streams))
    .expect("admitted");
  let epoch = result_core::base36(streams.epoch());
  assert_eq!(first.id(), format!("{epoch}-1"));
  assert_eq!(second.id(), format!("{epoch}-2"));
  let path = first.stream.path().expect("a job always has a file");
  let name = path.file_name().expect("name").to_string_lossy();
  assert!(
    name.ends_with(&format!("-{}.jsonl", first.id())),
    "the file name ends with the id: {name}"
  );
  // The file is open, so the janitor can never take it while it runs.
  let record = first.snapshot();
  assert!(record.bytes > 0, "the meta record is already written");
  assert_eq!(record.lines, 0, "no real line has arrived yet");
}

#[test]
fn one_byte_still_leaves_a_readable_result() {
  let streams = store("job-one-byte");
  let manager = JobManager::new();
  let job = manager
    .admit(ShellKind::Bash, "cmd".to_string(), Arc::clone(&streams))
    .expect("admitted");
  assert_eq!(job.write(Channel::Stdout, b"x\n"), Verdict::Continue);
  let read = page(&job.stream, &["1-10"]);
  assert_eq!(read.text, "1:x");
  assert_eq!(read.total_lines, 1);
  // Closing it writes the `end` record, and the file is then closed.
  let facts = job.close_stream(EndReason::SourceEnd);
  assert!(facts.source_complete);
  let files = streams.scan().expect("scan");
  assert!(files.iter().all(|file| file.closed), "the result is closed");
}

#[test]
fn a_settled_job_accepts_no_more_output() {
  let streams = store("job-late-write");
  let manager = JobManager::new();
  let job = manager
    .admit(ShellKind::Bash, "cmd".to_string(), Arc::clone(&streams))
    .expect("admitted");
  job.write(Channel::Stdout, b"before\n");
  job.settle(JobStatus::Completed, None);
  let before = page(&job.stream, &["1-10"]).total_lines;
  job.write(Channel::Stdout, b"after\n");
  assert_eq!(page(&job.stream, &["1-10"]).total_lines, before);
}

#[test]
fn a_killed_job_keeps_its_result_readable() {
  let streams = store("job-killed-readable");
  let manager = JobManager::new();
  let job = manager
    .admit(ShellKind::Bash, "cmd".to_string(), Arc::clone(&streams))
    .expect("admitted");
  job.write(Channel::Stdout, b"partial\n");
  let first = manager
    .kill(&kill_params(&job, Some("user asked")))
    .expect("kill");
  assert_eq!(first.outcome, JobKillOutcome::CancellationRequested);
  job.settle(JobStatus::Killed, None);
  job.close_stream(EndReason::Disconnect);
  let read = page(&job.stream, &["1-10"]);
  assert_eq!(read.text, "1:partial");
  assert!(!read.head_dropped);
  // The record says what happened, and the file is closed but not deleted.
  assert_eq!(job.snapshot().status, JobStatus::Killed);
  assert!(job.stream.path().expect("path").exists());
}

#[test]
fn the_stop_threshold_is_reported_once_and_recorded() {
  let streams = narrow_store("job-ceiling");
  let manager = JobManager::new();
  let limits = streams.limits().discard;
  let job = manager
    .reserve(
      ShellKind::Bash,
      "cmd".to_string(),
      None,
      Arc::clone(&streams),
      Default::default(),
      1024,
    )
    .expect("admitted")
    .commit();
  let chunk = vec![b'x'; 512];
  let mut verdicts = 0;
  let mut written = 0u64;
  while written <= limits + 512 {
    if job.write(Channel::Stdout, &chunk) == Verdict::Ceiling {
      verdicts += 1;
    }
    written += chunk.len() as u64;
  }
  assert_eq!(verdicts, 1, "the ceiling is reported exactly once");
  assert!(job.refused());
}

#[test]
fn kill_requests_stopping_then_settles_as_killed() {
  let streams = store("job-kill");
  let manager = JobManager::new();
  let job = manager
    .admit(ShellKind::Bash, "cmd".to_string(), Arc::clone(&streams))
    .expect("admitted");

  let first = manager
    .kill(&kill_params(&job, Some("user asked")))
    .expect("kill");
  assert_eq!(first.outcome, JobKillOutcome::CancellationRequested);
  assert_eq!(first.job.status, JobStatus::Stopping);
  assert!(first.job.finished_at.is_none());

  // Repeating the request while it is stopping is the same request.
  let again = manager.kill(&kill_params(&job, None)).expect("kill");
  assert_eq!(again.outcome, JobKillOutcome::CancellationRequested);
  assert_eq!(again.job.status, JobStatus::Stopping);

  // A natural exit that races the kill settles as killed, and the reason the
  // caller gave is what `detail` reports.
  job.settle(JobStatus::Completed, None);
  let settled = job.snapshot();
  assert_eq!(settled.status, JobStatus::Killed);
  assert_eq!(settled.detail.as_deref(), Some("killed: user asked"));
  assert!(settled.finished_at.is_some());

  let after = manager.kill(&kill_params(&job, None)).expect("kill");
  assert_eq!(after.outcome, JobKillOutcome::AlreadyFinished);
  assert_eq!(after.job.status, JobStatus::Killed);
}

/// The leader-exited drain window is `stopping`, but that state is not a kill: a
/// job that drains and settles naturally keeps its exit status, while a first
/// kill in the window still owns the signal and settles `killed`.
#[test]
fn draining_is_stopping_without_being_a_kill() {
  let streams = store("job-drain");
  let manager = JobManager::new();
  let natural = manager
    .admit(ShellKind::Bash, "cmd".to_string(), Arc::clone(&streams))
    .expect("admitted");
  natural.begin_drain();
  assert_eq!(
    natural.status(),
    JobStatus::Stopping,
    "the drain window is `stopping`"
  );
  natural.settle(JobStatus::Completed, None);
  let settled = natural.snapshot();
  assert_eq!(
    settled.status,
    JobStatus::Completed,
    "nothing asked this job to stop"
  );
  assert!(settled.detail.is_none());

  let killed = manager
    .admit(ShellKind::Bash, "cmd".to_string(), Arc::clone(&streams))
    .expect("admitted");
  killed.begin_drain();
  killed.request_stop(Some("drain".to_string()));
  killed.settle(JobStatus::Completed, None);
  assert_eq!(killed.snapshot().status, JobStatus::Killed);
}

#[test]
fn a_natural_exit_settles_completed_or_failed_with_a_detail() {
  let streams = store("job-settle");
  let manager = JobManager::new();
  let completed = manager
    .admit(ShellKind::Bash, "cmd".to_string(), Arc::clone(&streams))
    .expect("admitted");
  completed.settle(JobStatus::Completed, None);
  assert_eq!(completed.snapshot().status, JobStatus::Completed);
  assert!(completed.snapshot().detail.is_none());

  let failed = manager
    .admit(ShellKind::Bash, "cmd".to_string(), Arc::clone(&streams))
    .expect("admitted");
  failed.record_exit_code(Some(2));
  failed.settle(JobStatus::Failed, Some("exit code 2".to_string()));
  let record = failed.snapshot();
  assert_eq!(record.status, JobStatus::Failed);
  assert_eq!(record.detail.as_deref(), Some("exit code 2"));
  assert_eq!(record.exit_code, Some(2));
}

#[test]
fn the_table_evicts_the_oldest_settled_job_and_refuses_when_all_are_live() {
  let streams = store("job-capacity");
  let manager = JobManager::new();
  let mut admitted = Vec::new();
  for index in 0..MAX_RETAINED_JOBS {
    admitted.push(
      manager
        .admit(
          ShellKind::Bash,
          format!("cmd-{index}"),
          Arc::clone(&streams),
        )
        .expect("a free slot"),
    );
  }
  // Nothing settled, so the next start is refused rather than growing.
  let error = manager
    .reserve(
      ShellKind::Bash,
      "overflow".to_string(),
      None,
      Arc::clone(&streams),
      Default::default(),
      64 * 1024,
    )
    .expect_err("a full table refuses");
  assert_eq!(error.code.as_str(), "overloaded");
  assert_eq!(error.reason(), Some(REASON_JOB_CAPACITY));

  // With one settled record the oldest settled one makes room.
  admitted[0].settle(JobStatus::Completed, None);
  let replacement = manager
    .reserve(
      ShellKind::Bash,
      "next".to_string(),
      None,
      Arc::clone(&streams),
      Default::default(),
      64 * 1024,
    )
    .expect("room was made")
    .commit();
  let listed = manager.list();
  assert_eq!(listed.len(), MAX_RETAINED_JOBS as usize);
  assert!(listed.iter().all(|job| job.id != admitted[0].id()));
  assert!(listed.iter().any(|job| job.id == replacement.id()));
}

#[test]
fn a_slot_is_held_before_the_process_exists() {
  let streams = store("job-reserved");
  let manager = JobManager::new();
  let held = manager
    .reserve(
      ShellKind::Bash,
      "cmd".to_string(),
      None,
      Arc::clone(&streams),
      Default::default(),
      64 * 1024,
    )
    .expect("a free slot");
  assert!(manager.list().is_empty(), "a reservation is not a job yet");
  let job = held.commit();
  assert_eq!(manager.list().len(), 1);
  assert_eq!(manager.list()[0].id, job.id());
}

#[test]
fn a_reservation_that_is_never_committed_drops_its_file_and_restores_the_record() {
  let streams = store("job-abandoned");
  let manager = JobManager::new();
  let first = manager
    .admit(ShellKind::Bash, "first".to_string(), Arc::clone(&streams))
    .expect("admitted");
  first.settle(JobStatus::Completed, None);
  let path = first.stream.path().expect("path");
  for _ in 1..MAX_RETAINED_JOBS {
    manager
      .admit(ShellKind::Bash, "fill".to_string(), Arc::clone(&streams))
      .expect("a free slot");
  }
  let files_before = streams.scan().expect("list").len();
  {
    // The settled record makes room, so this reservation displaces it and
    // creates a file of its own; dropping it must undo both.
    let reservation = manager
      .reserve(
        ShellKind::Bash,
        "abandoned".to_string(),
        None,
        Arc::clone(&streams),
        Default::default(),
        64 * 1024,
      )
      .expect("the settled job made room");
    assert_eq!(
      streams.scan().expect("list").len(),
      files_before + 1,
      "the reservation created its result"
    );
    drop(reservation);
  }
  let listed = manager.list();
  assert_eq!(listed.len(), MAX_RETAINED_JOBS as usize);
  assert!(
    listed.iter().any(|job| job.id == first.id()),
    "the displaced record came back"
  );
  assert!(path.exists(), "the restored record keeps its file");
  assert_eq!(
    streams.scan().expect("list").len(),
    files_before,
    "the abandoned reservation left no file behind"
  );
}

#[test]
fn an_id_the_process_never_held_is_gone() {
  let manager = JobManager::new();
  let error = manager.get("9-9").expect_err("no such job");
  assert_eq!(error.code.as_str(), "gone");
  assert_eq!(error.reason(), Some(REASON_JOB_UNKNOWN));
}

#[test]
fn eviction_is_the_oldest_settled_record() {
  let streams = store("job-evictable");
  let manager = JobManager::new();
  let first = manager
    .admit(ShellKind::Bash, "first".to_string(), Arc::clone(&streams))
    .expect("admitted");
  let second = manager
    .admit(ShellKind::Bash, "second".to_string(), Arc::clone(&streams))
    .expect("admitted");
  {
    let jobs = lock(&manager.inner);
    assert_eq!(evictable(&jobs), None, "nothing has settled yet");
  }
  second.settle(JobStatus::Completed, None);
  let jobs = lock(&manager.inner);
  let index = evictable(&jobs).expect("one settled record");
  assert_eq!(
    jobs.order.get(index).map(String::as_str),
    Some(second.id()),
    "the settled one is evictable, not the live one"
  );
  drop(jobs);
  assert_eq!(first.status(), JobStatus::Running);
}

// ---- job.wait -------------------------------------------------------

/// One admitted record with nothing behind it: the wait tests watch the table,
/// not a process.
fn admitted(manager: &JobManager, streams: &Arc<StreamStore>, label: &str) -> Arc<Job> {
  manager
    .admit(ShellKind::Bash, label.to_string(), Arc::clone(streams))
    .expect("admitted")
}

fn ids_of(jobs: &[&Arc<Job>]) -> Vec<String> {
  jobs.iter().map(|job| job.id().to_string()).collect()
}

/// Settle `job` after `delay`, off the test's own task.
fn settle_later(job: Arc<Job>, delay: Duration) {
  tokio::spawn(async move {
    tokio::time::sleep(delay).await;
    job.settle(JobStatus::Completed, None);
  });
}

#[tokio::test]
async fn wait_all_answers_only_once_every_job_is_terminal() {
  let streams = store("job-wait-all");
  let manager = JobManager::new();
  let first = admitted(&manager, &streams, "first");
  let second = admitted(&manager, &streams, "second");
  let ids = ids_of(&[&first, &second]);
  settle_later(Arc::clone(&first), Duration::from_millis(10));
  settle_later(Arc::clone(&second), Duration::from_millis(40));

  let result = manager
    .wait(&ids, JobWaitMode::All, Duration::from_secs(5))
    .await
    .expect("wait");
  assert!(!result.timed_out);
  assert!(result.pending.is_empty(), "both jobs settled");
  assert_eq!(
    result
      .jobs
      .iter()
      .map(|job| job.id.clone())
      .collect::<Vec<_>>(),
    ids,
    "records keep request order"
  );
  assert!(
    result
      .jobs
      .iter()
      .all(|job| job.status == JobStatus::Completed),
    "every record is terminal: {:?}",
    result.jobs
  );
}

#[tokio::test]
async fn wait_any_answers_on_the_first_terminal_and_names_the_rest_pending() {
  let streams = store("job-wait-any");
  let manager = JobManager::new();
  let first = admitted(&manager, &streams, "first");
  let second = admitted(&manager, &streams, "second");
  let ids = ids_of(&[&first, &second]);
  settle_later(Arc::clone(&first), Duration::from_millis(10));

  let result = manager
    .wait(&ids, JobWaitMode::Any, Duration::from_secs(5))
    .await
    .expect("wait");
  assert!(!result.timed_out, "the first job settled in time");
  assert_eq!(result.jobs[0].status, JobStatus::Completed);
  assert_eq!(result.jobs[1].status, JobStatus::Running);
  assert_eq!(
    result.pending,
    vec![second.id().to_string()],
    "`any` reports what it did not wait for"
  );
}

#[tokio::test]
async fn wait_rejects_an_unknown_id_before_any_job_can_settle() {
  let streams = store("job-wait-unknown");
  let manager = JobManager::new();
  let known = admitted(&manager, &streams, "known");
  // The known job is already terminal, so a wait that checked ids as it went
  // would answer `ok` under `any` without ever noticing the bad one.
  known.settle(JobStatus::Completed, None);
  let ids = vec![known.id().to_string(), "9-zz".to_string()];
  let started = std::time::Instant::now();
  let error = manager
    .wait(&ids, JobWaitMode::Any, Duration::from_secs(5))
    .await
    .expect_err("an unknown id fails the whole call");
  assert_eq!(error.code.as_str(), "gone");
  assert_eq!(error.reason(), Some(REASON_JOB_UNKNOWN));
  assert!(
    started.elapsed() < Duration::from_secs(1),
    "the ids are resolved before anything waits"
  );
}

#[tokio::test]
async fn an_expired_budget_answers_the_records_and_leaves_the_jobs_running() {
  let streams = store("job-wait-timeout");
  let manager = JobManager::new();
  let job = admitted(&manager, &streams, "slow");
  let ids = ids_of(&[&job]);

  let result = manager
    .wait(&ids, JobWaitMode::All, Duration::from_millis(30))
    .await
    .expect("a budget is not an error");
  assert!(result.timed_out);
  assert_eq!(result.pending, ids);
  assert_eq!(result.jobs[0].status, JobStatus::Running);

  // A wait never ends what it watched: the record is untouched, and a kill
  // after the wait is still the first request for it.
  let killed = manager.kill(&kill_params(&job, None)).expect("kill");
  assert_eq!(killed.outcome, JobKillOutcome::CancellationRequested);
}

#[tokio::test]
async fn a_withdrawn_wait_answers_cancelled_and_leaves_the_jobs_running() {
  use sigil_protocol::rpc::methods::METHOD_JOB_WAIT;
  use tokio::sync::mpsc;

  use crate::exec::{StopSignal, StreamTask, Terminal};
  use crate::test_support::request;

  let streams = store("job-wait-cancel");
  let manager = Arc::new(JobManager::new());
  let job = admitted(&manager, &streams, "slow");
  let ids = ids_of(&[&job]);
  let (out, _frames) = mpsc::channel(4);
  let stop = StopSignal::new();
  let task = StreamTask {
    request: request(
      "w1",
      METHOD_JOB_WAIT,
      serde_json::json!({ "ids": ids, "mode": "all", "timeout_ms": 30_000 }),
      5_000,
    ),
    out,
    stop: stop.clone(),
    watch: crate::observe::Watch::new(),
  };
  let waiter = tokio::spawn(wait_request(task, Arc::clone(&manager)));
  tokio::time::sleep(Duration::from_millis(20)).await;
  stop.stop();
  let terminal = tokio::time::timeout(Duration::from_secs(2), waiter)
    .await
    .expect("a withdrawn wait answers")
    .expect("the task did not panic");
  let Terminal::Err(error) = terminal else {
    panic!("a cancelled wait must fail, got {terminal:?}");
  };
  assert_eq!(error.code.as_str(), "cancelled");
  assert_eq!(job.status(), JobStatus::Running, "nothing was stopped");
  assert_eq!(manager.list().len(), 1, "and nothing was evicted");
}

#[test]
fn a_record_carries_the_description_the_start_gave() {
  let streams = store("job-description");
  let manager = JobManager::new();
  let described = manager
    .reserve(
      ShellKind::Bash,
      "pnpm dev".to_string(),
      Some("dev server".to_string()),
      Arc::clone(&streams),
      Default::default(),
      64 * 1024,
    )
    .expect("a free slot")
    .commit();
  let plain = admitted(&manager, &streams, "plain");

  assert_eq!(
    described.snapshot().description.as_deref(),
    Some("dev server")
  );
  let listed = manager.list();
  assert_eq!(listed[0].description.as_deref(), Some("dev server"));
  assert_eq!(
    listed[1].description, None,
    "an absent description stays absent"
  );
  assert_eq!(plain.snapshot().description, None);
}
