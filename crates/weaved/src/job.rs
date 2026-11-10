//! Background jobs: `shell.start` registers one, `job.list` and `job.kill` observe
//! and stop it.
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
//!   `stopping` and sends SIGTERM to its process group; the supervisor task
//!   settles it as `killed`. A second kill while it is stopping is the same
//!   request, and a kill after settlement answers `already-finished` without
//!   signalling anything. The request is also bounded: a group that ignores
//!   SIGTERM is SIGKILLed after [`KILL_GRACE`], so no command can hold a job in
//!   `stopping` forever. `stopping` itself is wider than a kill — the window where
//!   the leader has exited but its pipes are still open is `stopping` too, and a
//!   first kill in that window still sends the signal.
//! * **Bounded admission, decided before anything runs.** At most
//!   [`MAX_RETAINED_JOBS`] jobs are retained. A slot is reserved before the
//!   command is spawned and committed once the process exists, so a start the node
//!   is going to refuse is refused while it still has no side effect — including
//!   the result file. Admitting a new job evicts the oldest settled one, and a
//!   reservation that is never committed puts that record back and deletes the
//!   file it had already created.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::json;
use sigil_protocol::{
    ErrorCode, Facts, JobInfo, JobKillOutcome, JobKillParams, JobKillResult, JobListResult,
    JobStatus, MAX_RETAINED_JOBS, ProtocolError, REASON_JOB_CAPACITY, REASON_JOB_UNKNOWN,
    ShellKind,
};
use tokio::sync::watch;

use crate::shell::Tree;
use crate::stream::store::{Channel, EndReason, StreamStore};
use crate::stream::writer::{Stream, Verdict};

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
}

/// Jobs by id plus admission order, so eviction and listing are deterministic.
#[derive(Debug, Default)]
struct Jobs {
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
    /// The agent the start named. It only prefixes the file; it is never part of
    /// the name a caller copies.
    agent: Option<String>,
    /// The result this job writes.
    stream: Arc<Stream>,
    state: Mutex<State>,
    /// Latches once the job settles, so a waiter cannot miss the transition.
    settled: watch::Sender<bool>,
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
    agent: Option<String>,
    stream: Option<Arc<Stream>>,
    /// Position and record of the settled job this reservation displaced.
    displaced: Option<(usize, Arc<Job>)>,
    committed: bool,
}

#[derive(Debug)]
struct State {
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
        }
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
        streams: Arc<StreamStore>,
        agent: Option<String>,
        max_bytes: u64,
    ) -> Result<Reservation<'_>, ProtocolError> {
        let handle = streams
            .create(agent.as_deref())
            .map_err(|error| stream_error(&error))?;
        let stream = match Stream::attach(Arc::clone(&streams), handle.clone(), max_bytes) {
            Ok(stream) => stream,
            Err(error) => {
                let _ = std::fs::remove_file(&handle.path);
                return Err(stream_error(&error));
            }
        };
        let mut jobs = lock(&self.inner);
        let mut displaced = None;
        if jobs.by_id.len() + jobs.reserved.len() >= MAX_RETAINED_JOBS as usize {
            let Some(index) = evictable(&jobs) else {
                // The slot is refused before anything is spawned, so the result file
                // created above has no owner and must not survive the answer.
                drop(stream);
                let _ = std::fs::remove_file(&handle.path);
                return Err(ProtocolError::new(
                    ErrorCode::Overloaded,
                    format!("{MAX_RETAINED_JOBS} jobs are already live on this node"),
                )
                .with_data(json!({
                    "reason": REASON_JOB_CAPACITY,
                    "max_jobs": MAX_RETAINED_JOBS,
                })));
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
            agent,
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
        Ok(self
            .reserve(kind, label, streams, None, 64 * 1024)?
            .commit())
    }

    /// One job by id, or `gone` — the id died with a previous process, or never existed.
    pub(crate) fn get(&self, id: &str) -> Result<Arc<Job>, ProtocolError> {
        lock(&self.inner).by_id.get(id).cloned().ok_or_else(|| {
            ProtocolError::new(ErrorCode::Gone, format!("no such job on this node: {id}"))
                .with_data(json!({ "reason": REASON_JOB_UNKNOWN, "id": id }))
        })
    }

    /// Every retained job, oldest admission first.
    pub(crate) fn list(&self) -> JobListResult {
        let jobs = lock(&self.inner);
        JobListResult {
            jobs: jobs
                .order
                .iter()
                .filter_map(|id| jobs.by_id.get(id))
                .map(|job| job.snapshot())
                .collect(),
        }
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
    #[cfg(test)]
    pub(crate) async fn settle_wait(&self, id: &str, budget: Duration) -> JobInfo {
        let job = self.get(id).expect("a live job");
        job.wait_settled(budget).await;
        job.snapshot()
    }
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
            self.agent.take(),
            stream,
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
        if let Some(stream) = self.stream.take()
            && let Some(path) = stream.path()
        {
            drop(stream);
            let _ = std::fs::remove_file(path);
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
        jobs.by_id
            .get(id)
            .is_some_and(|job| job.status().is_terminal())
    })
}

impl Job {
    fn new(
        id: String,
        kind: ShellKind,
        label: String,
        agent: Option<String>,
        stream: Arc<Stream>,
    ) -> Self {
        Self {
            id,
            kind,
            label,
            agent,
            stream,
            state: Mutex::new(State {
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
            }),
            settled: watch::channel(false).0,
        }
    }

    /// The id `shell.start` answered with: the name of the job's result.
    pub(crate) fn id(&self) -> &str {
        &self.id
    }

    /// The result this job writes, for a reader that already has the job.
    #[cfg(test)]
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
    pub(crate) fn attach_tree(self: &Arc<Self>, tree: Tree) {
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
            // `running`, or `stopping` only because the leader was reaped: no
            // signal is owed, so the group keeps running.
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
    }

    /// Record the exit code the supervisor observed, before the job settles.
    pub(crate) fn record_exit_code(&self, code: Option<i32>) {
        lock(&self.state).exit_code = code;
    }

    /// SIGTERM the process group and arm the SIGKILL owed to a group that ignores it.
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
        tokio::spawn(async move {
            tokio::time::sleep(KILL_GRACE).await;
            let mut state = lock(&job.state);
            state.tree.kill();
        });
    }

    /// SIGKILL the process group now: reaping the leader failed, so nothing in the
    /// group can be trusted to have exited.
    pub(crate) fn kill_group(&self) {
        let mut state = lock(&self.state);
        state.tree.kill();
    }

    /// Wait until the job settles, or the budget expires.
    #[cfg(test)]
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

/// A poisoned lock still holds a valid job record; recovering it is better than
/// losing the job because one task panicked.
fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::stream::store::Limits;
    use crate::test_support::temp_dir;

    fn store(label: &str) -> Arc<StreamStore> {
        StreamStore::open(temp_dir(label), Limits::default()).expect("open store")
    }

    /// A store with thresholds small enough that one test can cross them.
    fn narrow_store(label: &str) -> Arc<StreamStore> {
        StreamStore::open(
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
    fn page(job: &Job, selector: &[&str]) -> crate::stream::read::Page {
        let tokens: Vec<String> = selector.iter().map(|token| token.to_string()).collect();
        job.stream
            .page(&tokens, 0)
            .expect("a job that wrote has a result")
    }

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
        assert_eq!(first.id(), "1-1");
        assert_eq!(second.id(), "1-2");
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
        let read = page(&job, &["1-10"]);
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
        let before = page(&job, &["1-10"]).total_lines;
        job.write(Channel::Stdout, b"after\n");
        assert_eq!(page(&job, &["1-10"]).total_lines, before);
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
        let read = page(&job, &["1-10"]);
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
                Arc::clone(&streams),
                None,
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
                Arc::clone(&streams),
                None,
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
                Arc::clone(&streams),
                None,
                64 * 1024,
            )
            .expect("room was made")
            .commit();
        let listed = manager.list().jobs;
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
                Arc::clone(&streams),
                None,
                64 * 1024,
            )
            .expect("a free slot");
        assert!(
            manager.list().jobs.is_empty(),
            "a reservation is not a job yet"
        );
        let job = held.commit();
        assert_eq!(manager.list().jobs.len(), 1);
        assert_eq!(manager.list().jobs[0].id, job.id());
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
        let files_before = streams.list(None).expect("list").len();
        {
            // The settled record makes room, so this reservation displaces it and
            // creates a file of its own; dropping it must undo both.
            let reservation = manager
                .reserve(
                    ShellKind::Bash,
                    "abandoned".to_string(),
                    Arc::clone(&streams),
                    None,
                    64 * 1024,
                )
                .expect("the settled job made room");
            assert_eq!(
                streams.list(None).expect("list").len(),
                files_before + 1,
                "the reservation created its result"
            );
            drop(reservation);
        }
        let listed = manager.list().jobs;
        assert_eq!(listed.len(), MAX_RETAINED_JOBS as usize);
        assert!(
            listed.iter().any(|job| job.id == first.id()),
            "the displaced record came back"
        );
        assert!(path.exists(), "the restored record keeps its file");
        assert_eq!(
            streams.list(None).expect("list").len(),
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
}
