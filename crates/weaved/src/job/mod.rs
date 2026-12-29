//! Background jobs: `shell.start` registers one, `job.list`, `job.get` and
//! `job.wait` observe it, and `job.kill` stops it.
//!
//! Five rules shape this module:
//!
//! * **The job owns the process, the link does not.** A job is admitted into this
//!   manager, which lives in the [`crate::exec::NodeBackend`] for the whole
//!   process. Dropping a link aborts its requests but never its jobs, so the next
//!   link lists and reads them. A restarted weaved starts empty, and an id from
//!   before it answers `gone` rather than a fresh job.
//! * **The job id is its result id.** `shell.start` answers with the name of the
//!   JSONL file the job appends to, `job.list` shows that same name, and
//!   `result.read` pages it. There is no second identity and no second read path:
//!   a job's output is a stored result that happens to grow while it runs.
//! * **The file exists before the first byte.** A background result must be
//!   readable after the answer, so a job's stream is created at admission, not at
//!   the first write. Killing a job closes the stream and leaves the file alone:
//!   the bytes it produced stay readable until the janitor reclaims them.
//! * **A kill is a request, not an outcome.** `job.kill` moves a live job to
//!   `stopping`; the supervisor settles it as `killed`. A second kill while it is
//!   stopping is the same request, and a kill after settlement answers
//!   `already-finished` without touching the process tree. Windows stops the job
//!   object immediately; Unix sends SIGTERM and escalates after [`KILL_GRACE`].
//!   The leader can also exit before its pipes drain: that window is `stopping`
//!   too, and a kill still reaches the tree rather than only the leader.
//! * **Bounded admission, decided before anything runs.** At most
//!   [`MAX_RETAINED_JOBS`] jobs are retained. A slot is reserved before the
//!   command is spawned and committed once the process exists, so a start the node
//!   is going to refuse is refused while it still has no side effect — including
//!   the result file. Admitting a new job evicts the oldest settled one, and a
//!   reservation that is never committed puts that record back and deletes the
//!   file it had already created.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::future::BoxFuture;
use magehand::Channel as CommandChannel;
use serde_json::json;
use sigil_protocol::error::{ErrorCode, ProtocolError};
use sigil_protocol::rpc::job::{
  JobInfo, JobKillOutcome, JobKillParams, JobKillResult, JobStatus, JobWaitMode, JobWaitParams,
  JobWaitResult,
};
use sigil_protocol::rpc::result::Facts;
use sigil_protocol::rpc::shared::{MAX_RETAINED_JOBS, REASON_JOB_CAPACITY, REASON_JOB_UNKNOWN};
use sigil_protocol::rpc::shell::ShellKind;
use tokio::sync::watch;

use crate::exec::{StopSignal, StreamTask, Terminal, cancelled, decode, encode};
use crate::process::Tree;
use crate::stream::{Channel, EndReason, Stream, StreamStore, Verdict};
use crate::sync::lock;

/// How long a killed job's process group has to honour SIGTERM.
///
/// The bounded half of the kill contract: a trap gets the same allowance the plan
/// gives command cleanup, and a group that ignores the signal is SIGKILLed when it
/// expires, so no command can hold a job in `stopping` forever.
pub(crate) const KILL_GRACE: Duration = Duration::from_secs(5);

/// `data.reason` for a result the node could not create.
const REASON_STREAM_UNAVAILABLE: &str = "streams_unavailable";

/// The process-wide job registry.
#[derive(Debug)]
pub(crate) struct JobManager {
  inner: Mutex<Jobs>,
  /// Bumped once per settlement, so `job.wait` can sleep on one channel instead
  /// of polling every record it watches. It is a version, not an event: a wait
  /// that subscribes after a settlement still sees the bump as pending, so no
  /// wakeup is lost between checking the table and sleeping.
  settled: watch::Sender<u64>,
}

/// Jobs by id plus admission order, so eviction and listing are deterministic.
#[derive(Debug, Default)]
struct Jobs {
  pending_foreground: usize,
  by_id: BTreeMap<String, Arc<Job>>,
  order: VecDeque<String>,
  /// Ids whose slot is taken but whose process does not exist yet. They hold
  /// capacity without being visible, so a refused start cannot be mistaken for
  /// a job.
  reserved: BTreeSet<String>,
}

/// One background command.
#[derive(Debug)]
pub(crate) struct Job {
  id: String,
  kind: ShellKind,
  label: String,
  /// The caller's one-line label from `shell.start`, if it gave one. `label`
  /// stays the raw command: this is an addition, never a rewrite of it.
  description: Option<String>,
  /// Original agent label for completion notices, not the storage key.
  agent: Option<String>,
  /// The result this job writes.
  stream: Arc<Stream>,
  state: Mutex<State>,
  /// Latches once the job settles, so a waiter cannot miss the transition.
  settled: watch::Sender<bool>,
  /// The registry's settlement version channel; every settlement bumps it.
  progress: watch::Sender<u64>,
}

/// A slot taken before the process exists.
///
/// Capacity, and with it the eviction of the oldest settled record, is decided by
/// [`JobManager::reserve`], which is the last thing that happens before a spawn.
/// Committing installs the record for the process that now exists; dropping an
/// unspent reservation puts the slot — and the record it displaced — back, and
/// deletes the result file it had already created.
#[derive(Debug)]
pub(crate) struct Reservation<'a> {
  manager: &'a JobManager,
  id: String,
  kind: ShellKind,
  label: String,
  description: Option<String>,
  agent: Option<String>,
  stream: Option<Arc<Stream>>,
  /// Position and record of the settled job this reservation displaced.
  displaced: Option<(usize, Arc<Job>)>,
  committed: bool,
}

#[derive(Debug)]
struct State {
  interrupt: Option<StopSignal>,
  status: JobStatus,
  detail: Option<String>,
  started_at: i64,
  finished_at: Option<i64>,
  exit_code: Option<i32>,
  /// A kill has been requested. `stopping` alone does not mean this: the
  /// leader-exited window is `stopping` too, and that window has been signalled
  /// by nobody.
  kill_requested: bool,
  /// Free-text reason the last kill request carried.
  kill_reason: Option<String>,
  /// The stream reported the stop threshold, so the end reason is `ceiling` even
  /// though the process was killed.
  refused: bool,
  /// A pipe could not be read: the result is missing output, whatever the exit
  /// status says.
  incomplete: bool,
  /// The process group, until it is disarmed or killed. It lives under the same
  /// lock as the status, so a kill and the attach of a group it raced cannot
  /// both miss each other.
  tree: Tree,
  commands: Option<CommandChannel>,
}

/// Capacity held before starting a foreground command that may change owners.
pub(crate) struct HandoffSlot<'a>(&'a JobManager);

impl Drop for HandoffSlot<'_> {
  fn drop(&mut self) {
    lock(&self.0.inner).pending_foreground -= 1;
  }
}

impl HandoffSlot<'_> {
  pub(crate) fn publish(
    self,
    stream: Arc<Stream>,
    spec: ForegroundJob,
  ) -> Result<Arc<Job>, ProtocolError> {
    let id = stream.publish().map_err(|error| stream_error(&error))?;
    let job = Arc::new(Job::new(
      id.clone(),
      spec.kind,
      spec.command,
      spec.description,
      spec.agent,
      stream,
      self.0.settled.clone(),
    ));
    {
      let mut state = lock(&job.state);
      state.interrupt = Some(spec.stop);
      state.started_at = spec.started_at;
    }
    let mut slots = lock(&self.0.inner);
    if slots.by_id.len() + slots.reserved.len() >= MAX_RETAINED_JOBS as usize {
      let index = evictable(&slots).expect("handoff reserved before launch");
      if let Some(old) = slots.order.remove(index) {
        slots.by_id.remove(&old);
      }
    }
    slots.order.push_back(id.clone());
    slots.by_id.insert(id, Arc::clone(&job));
    drop(slots);
    Ok(job)
  }
}

pub(crate) struct ForegroundJob {
  pub kind: ShellKind,
  pub command: String,
  pub description: Option<String>,
  pub agent: Option<String>,
  pub stop: StopSignal,
  pub started_at: i64,
}

impl Default for JobManager {
  fn default() -> Self {
    Self::new()
  }
}

impl JobManager {
  pub(crate) fn new() -> Self {
    Self {
      inner: Mutex::new(Jobs::default()),
      settled: watch::channel(0).0,
    }
  }

  pub(crate) fn reserve_handoff(&self) -> Result<HandoffSlot<'_>, ProtocolError> {
    let mut jobs = lock(&self.inner);
    let occupied = jobs.pending_foreground
      + jobs.reserved.len()
      + jobs
        .by_id
        .values()
        .filter(|job| !job.status().is_terminal())
        .count();
    if occupied >= MAX_RETAINED_JOBS as usize {
      return Err(
        ProtocolError::new(ErrorCode::Overloaded, "no job slots available for handoff")
          .with_data(json!({"reason":REASON_JOB_CAPACITY})),
      );
    }
    jobs.pending_foreground += 1;
    Ok(HandoffSlot(self))
  }

  /// Take a slot for one job and create the result it will write.
  ///
  /// This is the only place a start can be refused for capacity, and it runs
  /// before the caller creates a process: a node that answers `overloaded` must
  /// not have started the command it refuses. A full table displaces its oldest
  /// settled record here; if the reservation is never committed, [`Drop`] puts
  /// that record back and removes the result file.
  pub(crate) fn reserve(
    &self,
    kind: ShellKind,
    label: String,
    description: Option<String>,
    streams: Arc<StreamStore>,
    owner: crate::stream::ResultOwner,
    max_bytes: u64,
  ) -> Result<Reservation<'_>, ProtocolError> {
    let handle = streams
      .create(Some(&owner.key()))
      .map_err(|error| stream_error(&error))?;
    let stream = match Stream::attach(Arc::clone(&streams), handle.clone(), max_bytes) {
      Ok(stream) => stream,
      Err(error) => {
        let _ = streams.remove(&handle.key);
        return Err(stream_error(&error));
      }
    };
    let mut jobs = lock(&self.inner);
    let mut displaced = None;
    if jobs.by_id.len() + jobs.reserved.len() + jobs.pending_foreground
      >= MAX_RETAINED_JOBS as usize
    {
      let Some(index) = evictable(&jobs) else {
        // The slot is refused before anything is spawned, so the result file
        // created above has no owner and must not survive the answer.
        drop(stream);
        let _ = streams.remove(&handle.key);
        return Err(
          ProtocolError::new(
            ErrorCode::Overloaded,
            format!("{MAX_RETAINED_JOBS} jobs are already live on this node"),
          )
          .with_data(json!({
              "reason": REASON_JOB_CAPACITY,
              "max_jobs": MAX_RETAINED_JOBS,
          })),
        );
      };
      if let Some(evicted) = jobs.order.remove(index)
        && let Some(job) = jobs.by_id.remove(&evicted)
      {
        displaced = Some((index, job));
      }
    }
    jobs.reserved.insert(handle.id.clone());
    Ok(Reservation {
      manager: self,
      id: handle.id,
      kind,
      label,
      description,
      agent: owner.agent().map(str::to_owned),
      stream: Some(stream),
      displaced,
      committed: false,
    })
  }

  /// Admit a job whose record is all there is to it, without a process.
  #[cfg(test)]
  pub(crate) fn admit(
    &self,
    kind: ShellKind,
    label: String,
    streams: Arc<StreamStore>,
  ) -> Result<Arc<Job>, ProtocolError> {
    Ok(
      self
        .reserve(kind, label, None, streams, Default::default(), 64 * 1024)?
        .commit(),
    )
  }

  /// One job by id, or `gone` — the id died with a previous process, or never existed.
  pub(crate) fn get(&self, id: &str) -> Result<Arc<Job>, ProtocolError> {
    lock(&self.inner).by_id.get(id).cloned().ok_or_else(|| {
      ProtocolError::new(ErrorCode::Gone, format!("no such job on this node: {id}"))
        .with_data(json!({ "reason": REASON_JOB_UNKNOWN, "id": id }))
    })
  }

  /// Every retained job, oldest admission first.
  pub(crate) fn list(&self) -> Vec<JobInfo> {
    let jobs = lock(&self.inner);
    jobs
      .order
      .iter()
      .filter_map(|id| jobs.by_id.get(id))
      .map(|job| job.snapshot())
      .collect()
  }

  /// Stop one job's process group.
  ///
  /// The status change and the signal are separate steps on purpose: the
  /// transition is what makes the final state `killed` even if the supervisor had
  /// already reaped the leader and is only draining pipes.
  pub(crate) fn kill(&self, params: &JobKillParams) -> Result<JobKillResult, ProtocolError> {
    let job = self.get(&params.id)?;
    let outcome = job.request_stop(params.reason.clone());
    // The record is taken before the signal goes out, so the answer describes the
    // state this call found rather than racing the supervisor's settlement.
    let record = job.snapshot();
    if outcome == JobKillOutcome::CancellationRequested {
      // SIGTERM first, as the contract says, and a bounded grace behind it:
      // a group that ignores the signal must not hold the job in `stopping`.
      job.terminate_group();
    }
    Ok(JobKillResult {
      outcome,
      job: record,
    })
  }

  /// Wait for one job to settle, for a test that watches a real process tree.
  #[cfg(all(test, unix))]
  pub(crate) async fn settle_wait(&self, id: &str, budget: Duration) -> JobInfo {
    let job = self.get(id).expect("a live job");
    job.wait_settled(budget).await;
    job.snapshot()
  }

  /// Wait for the requested jobs to settle, without stopping or changing them.
  ///
  /// Every id is resolved before anything sleeps, so one id this process never
  /// held answers `gone` for the whole call instead of hiding behind an earlier
  /// job's settlement. The mode decides the stop condition: `all` waits until
  /// every requested job is terminal, `any` until the first one is.
  ///
  /// The budget bounds this call only. When it expires, the answer is the records
  /// at that moment plus the ids that are still pending — never an error, and
  /// never a kill: a wait that ends is not a job that ends.
  pub(crate) async fn wait(
    &self,
    ids: &[String],
    mode: JobWaitMode,
    budget: Duration,
  ) -> Result<JobWaitResult, ProtocolError> {
    let mut jobs = Vec::with_capacity(ids.len());
    for id in ids {
      jobs.push(self.get(id)?);
    }
    // Subscribed before the first check: any settlement after this point bumps
    // the version, and one that already happened is visible in the statuses the
    // loop reads.
    let mut progress = self.settled.subscribe();
    let deadline = tokio::time::Instant::now() + budget;
    let satisfied = loop {
      if reached(&jobs, mode) {
        break true;
      }
      let now = tokio::time::Instant::now();
      if now >= deadline {
        break false;
      }
      // `changed` resolves on the next settlement of any job; the counter is a
      // version, so a settlement between the check above and this await still
      // wakes it instead of being missed. A closed channel means no record can
      // change any more, which ends the wait with what is there.
      match tokio::time::timeout(deadline - now, progress.changed()).await {
        Ok(Ok(())) => {}
        Ok(Err(_)) | Err(_) => break false,
      }
    };
    Ok(answer(&jobs, satisfied))
  }
}

/// Whether a wait's stop condition already holds.
fn reached(jobs: &[Arc<Job>], mode: JobWaitMode) -> bool {
  match mode {
    JobWaitMode::All => jobs.iter().all(|job| job.status().is_terminal()),
    JobWaitMode::Any => jobs.iter().any(|job| job.status().is_terminal()),
  }
}

/// One record per requested id in request order, plus what is still pending.
fn answer(jobs: &[Arc<Job>], satisfied: bool) -> JobWaitResult {
  let snapshots: Vec<JobInfo> = jobs.iter().map(|job| job.snapshot()).collect();
  let pending = snapshots
    .iter()
    .filter(|job| !job.status.is_terminal())
    .map(|job| job.id.clone())
    .collect();
  JobWaitResult {
    timed_out: !satisfied,
    jobs: snapshots,
    pending,
  }
}

/// `job.wait` as the dispatcher's streaming half.
///
/// The request streams no events: it answers once, but it owns its budget and
/// its stop latch, because the work is a sleep rather than a table read. A
/// caller that withdraws answers `cancelled` and leaves every job running; an
/// expired budget answers records instead of `timeout`, so the caller always
/// learns what the jobs are doing.
pub(crate) fn wait_request(
  task: StreamTask,
  jobs: Arc<JobManager>,
) -> BoxFuture<'static, Terminal> {
  Box::pin(async move {
    let StreamTask {
      request,
      out: _out,
      stop,
      ..
    } = task;
    let params: JobWaitParams = match decode(&request) {
      Ok(params) => params,
      Err(error) => return Terminal::Err(error),
    };
    if params.ids.is_empty() {
      return Terminal::Err(crate::fs::invalid_param(
        "job.wait",
        "ids",
        "at least one job id is required",
      ));
    }
    // A cancel that landed before the wait began must not start one: the
    // dispatcher has already answered, and nothing here may touch the jobs.
    if stop.is_stopped() {
      return Terminal::Err(cancelled("cancelled"));
    }
    // The request's own deadline is the outer bound: a wait may never outlive
    // the transport budget that carries its answer, so the shorter of the two
    // is the one that decides.
    let budget = Duration::from_millis(params.timeout_ms)
      .min(Duration::from_millis(request.deadline_ms.max(1)));
    tokio::select! {
      biased;
      () = stop.stopped() => Terminal::Err(cancelled("cancelled")),
      result = jobs.wait(&params.ids, params.mode, budget) => encode(result),
    }
  })
}

impl Reservation<'_> {
  /// Install the record for the process that now exists.
  ///
  /// The slot was taken by [`JobManager::reserve`], so this cannot be refused
  /// for capacity: a start that reached the spawn is always accepted.
  pub(crate) fn commit(mut self) -> Arc<Job> {
    let stream = self.stream.take().expect("a reservation owns one stream");
    let mut jobs = lock(&self.manager.inner);
    let id = std::mem::take(&mut self.id);
    jobs.reserved.remove(&id);
    debug_assert!(
      jobs.by_id.len() < MAX_RETAINED_JOBS as usize,
      "the slot was reserved before the spawn"
    );
    let job = Arc::new(Job::new(
      id.clone(),
      self.kind,
      std::mem::take(&mut self.label),
      self.description.take(),
      self.agent.take(),
      stream,
      self.manager.settled.clone(),
    ));
    jobs.by_id.insert(id.clone(), Arc::clone(&job));
    jobs.order.push_back(id);
    self.committed = true;
    job
  }
}

impl Drop for Reservation<'_> {
  fn drop(&mut self) {
    if self.committed {
      return;
    }
    // A start that never happened leaves no result behind: the file was created
    // at reservation time, and nobody will ever read it.
    if let Some(stream) = self.stream.take() {
      let store = Arc::clone(stream.store());
      let key = stream.key();
      drop(stream);
      if let Some(key) = key {
        let _ = store.remove(&key);
      }
    }
    let mut jobs = lock(&self.manager.inner);
    jobs.reserved.remove(&self.id);
    if let Some((index, job)) = self.displaced.take() {
      // The start never happened, so the record it displaced is still the
      // node's to answer with: it goes back where eviction took it from.
      let index = index.min(jobs.order.len());
      jobs.order.insert(index, job.id().to_string());
      jobs.by_id.insert(job.id().to_string(), job);
    }
  }
}

/// `data.reason` for a result file the node could not create.
fn stream_error(error: &std::io::Error) -> ProtocolError {
  ProtocolError::new(
    ErrorCode::UpstreamError,
    format!("cannot create a result on this node: {error}"),
  )
  .with_data(json!({ "reason": REASON_STREAM_UNAVAILABLE }))
}

/// Index of the oldest settled job, if one exists.
fn evictable(jobs: &Jobs) -> Option<usize> {
  jobs.order.iter().position(|id| {
    jobs
      .by_id
      .get(id)
      .is_some_and(|job| job.status().is_terminal())
  })
}

impl Job {
  fn new(
    id: String,
    kind: ShellKind,
    label: String,
    description: Option<String>,
    agent: Option<String>,
    stream: Arc<Stream>,
    progress: watch::Sender<u64>,
  ) -> Self {
    Self {
      id,
      kind,
      label,
      description,
      agent,
      stream,
      state: Mutex::new(State {
        interrupt: None,
        status: JobStatus::Running,
        detail: None,
        started_at: now_ms(),
        finished_at: None,
        exit_code: None,
        kill_requested: false,
        kill_reason: None,
        refused: false,
        incomplete: false,
        tree: Tree::default(),
        commands: None,
      }),
      settled: watch::channel(false).0,
      progress,
    }
  }

  /// The id `shell.start` answered with: the name of the job's result.
  pub(crate) fn id(&self) -> &str {
    &self.id
  }

  /// The result this job writes, for a reader that already has the job.
  #[cfg(all(test, unix))]
  pub(crate) fn stream(&self) -> &Arc<Stream> {
    &self.stream
  }

  /// The agent label the start named, for the notice payload.
  pub(crate) fn agent_label(&self) -> Option<&str> {
    self.agent.as_deref()
  }

  /// Append one chunk of one pipe to the job's result.
  ///
  /// This is the same write a foreground command makes: the job's reader does not
  /// keep a copy of its own. A settled job accepts nothing, so a late pump cannot
  /// reopen its result.
  pub(crate) fn write(&self, channel: Channel, bytes: &[u8]) -> Verdict {
    if lock(&self.state).status.is_terminal() {
      return Verdict::Continue;
    }
    let verdict = self.stream.write(channel, bytes);
    if verdict == Verdict::Ceiling {
      lock(&self.state).refused = true;
    }
    verdict
  }

  /// Whether the stream reported the stop threshold.
  pub(crate) fn refused(&self) -> bool {
    lock(&self.state).refused
  }

  /// Record that one of the job's pipes could not be read.
  pub(crate) fn note_incomplete(&self) {
    lock(&self.state).incomplete = true;
  }

  /// Whether the job's output is missing something it should have had.
  pub(crate) fn incomplete(&self) -> bool {
    lock(&self.state).incomplete
  }

  /// Whether the job's result is closed: its `end` record reached the file.
  pub(crate) fn closed(&self) -> bool {
    self.stream.closed()
  }

  /// Close the job's result and report what it holds.
  pub(crate) fn close_stream(&self, reason: EndReason) -> Facts {
    self.stream.finish(reason)
  }

  /// Take ownership of the process group the supervisor must clean up.
  ///
  /// A kill that landed between admission and this spawn could not signal a
  /// group that did not exist yet; it moved the job to `stopping` instead. That
  /// stop is applied here, so a cancelled or refused start never leaves a
  /// running process behind.
  pub(crate) fn attach_tree(
    self: &Arc<Self>,
    tree: Tree,
    commands: impl FnOnce() -> Option<CommandChannel>,
  ) {
    let mut state = lock(&self.state);
    state.tree = tree;
    let terminal = state.status.is_terminal();
    let killed = state.kill_requested;
    let armed = if killed {
      // The kill that could not see this group applies the stop now.
      state.tree.terminate()
    } else if terminal {
      // Not reachable from `shell.start`, which settles nothing by itself,
      // but a live group must never survive a settled record.
      state.tree.kill();
      false
    } else {
      // Only a job that is still running may start accepting command clients.
      state.commands = commands();
      false
    };
    drop(state);
    if armed {
      self.escalate();
    }
  }

  /// Current lifecycle state, without copying the whole record.
  pub(crate) fn status(&self) -> JobStatus {
    lock(&self.state).status
  }

  /// One coherent view of the job's metadata, for a list or a get.
  pub(crate) fn snapshot(&self) -> JobInfo {
    let state = lock(&self.state);
    let (bytes, lines) = self.stream.size();
    JobInfo {
      id: self.id.clone(),
      kind: self.kind,
      label: self.label.clone(),
      description: self.description.clone(),
      status: state.status,
      detail: state.detail.clone(),
      started_at: state.started_at,
      finished_at: state.finished_at,
      bytes,
      lines,
      exit_code: state.exit_code,
    }
  }

  /// The leader is gone but the group is not reclaimed yet.
  ///
  /// The drain window is `stopping`: the job is no longer running, while the
  /// processes that still hold its pipes are. It is not a kill — no signal has
  /// been sent, nothing is owed, and the settlement is still whatever the exit
  /// status says.
  pub(crate) fn begin_drain(&self) {
    let mut state = lock(&self.state);
    drop(state.commands.take());
    if state.status == JobStatus::Running {
      state.status = JobStatus::Stopping;
    }
  }

  /// Ask the job to stop; idempotent while it is stopping.
  ///
  /// A terminal job answers `already-finished`, whether or not a previous kill is
  /// what settled it. A job that is `stopping` only because it is draining has
  /// not been signalled yet, so this is still the first kill request and it must
  /// send the signal.
  fn request_stop(&self, reason: Option<String>) -> JobKillOutcome {
    let mut state = lock(&self.state);
    if state.status.is_terminal() {
      return JobKillOutcome::AlreadyFinished;
    }
    state.status = JobStatus::Stopping;
    state.kill_requested = true;
    if let Some(cancel) = &state.interrupt {
      cancel.stop();
    }
    drop(state.commands.take());
    if reason.is_some() {
      state.kill_reason = reason;
    }
    JobKillOutcome::CancellationRequested
  }

  /// Settle from the supervisor's view of the exit, atomically with a kill.
  ///
  /// The status is read and written under one lock, so a kill that wins the race
  /// makes the final state `killed` and a kill that loses it sees a terminal job.
  pub(crate) fn settle(&self, status: JobStatus, detail: Option<String>) {
    let mut state = lock(&self.state);
    if state.status.is_terminal() {
      return;
    }
    if state.kill_requested {
      // The caller asked for this group to die. Draining is over, so the
      // request is enforced here instead of waiting for the grace: anything
      // still in the group goes now, and the record is cleared after it.
      state.tree.kill();
      let detail = match state.kill_reason.take() {
        Some(reason) => format!("killed: {reason}"),
        None => "killed by request".to_string(),
      };
      state.status = JobStatus::Killed;
      state.detail = Some(detail);
    } else {
      // Nothing asked this job to stop: the command exited by itself, so its
      // group may lawfully outlive it. The id is forgotten without a signal —
      // remembering it past settlement would let a late SIGKILL name an
      // unrelated, recycled group.
      state.tree.disarm();
      state.status = status;
      state.detail = detail;
    }
    state.finished_at = Some(now_ms());
    drop(state);
    self.settled.send_replace(true);
    // One wakeup for every wait on this node. `send_modify` always changes the
    // value, so it always notifies, and the version is stored: a wait that
    // subscribed earlier observes it even if it checks the table afterwards.
    self.progress.send_modify(|epoch| *epoch += 1);
  }

  /// Record the exit code the supervisor observed, before the job settles.
  pub(crate) fn record_exit_code(&self, code: Option<i32>) {
    lock(&self.state).exit_code = code;
  }

  /// Stop the process tree, with a grace period for Unix groups to handle SIGTERM.
  ///
  /// Idempotent: a repeated kill sends no second term and arms no second
  /// escalation, so holding the request has no cost.
  pub(crate) fn terminate_group(self: &Arc<Self>) {
    let armed = {
      let mut state = lock(&self.state);
      state.tree.terminate()
    };
    if armed {
      self.escalate();
    }
  }

  /// The bounded half of a kill: the group is SIGKILLed after [`KILL_GRACE`].
  ///
  /// A group that already ended is forgotten by [`Job::settle`], so this is a
  /// no-op for the ordinary case and only fires for a command that outlived
  /// SIGTERM.
  fn escalate(self: &Arc<Self>) {
    let job = Arc::clone(self);
    let mut settled = self.settled.subscribe();
    tokio::spawn(async move {
      tokio::select! {
        () = tokio::time::sleep(KILL_GRACE) => {
          let mut state = lock(&job.state);
          state.tree.kill();
        }
        _ = settled.wait_for(|done| *done) => {}
      }
    });
  }

  /// End any processes still in the tree, independently of the leader's status.
  pub(crate) fn kill_group(&self) {
    let mut state = lock(&self.state);
    drop(state.commands.take());
    state.tree.kill();
  }

  /// Wait until the job settles, or the budget expires.
  #[cfg(all(test, unix))]
  async fn wait_settled(&self, budget: Duration) {
    let deadline = tokio::time::Instant::now() + budget;
    let mut settled = self.settled.subscribe();
    loop {
      if *settled.borrow_and_update() {
        return;
      }
      let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
      if remaining.is_zero() {
        return;
      }
      let _ = tokio::time::timeout(remaining, settled.changed()).await;
    }
  }
}

pub(crate) fn now_ms() -> i64 {
  SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|elapsed| elapsed.as_millis() as i64)
    .unwrap_or(0)
}

#[cfg(test)]
mod tests;
