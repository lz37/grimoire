//! Background jobs: `shell.start` registers one, `job.*` observes and stops it.
//!
//! Five rules shape this module:
//!
//! * **The job owns the process, the link does not.** A job is admitted into this
//!   manager, which lives in the [`crate::exec::NodeBackend`] for the whole
//!   process. Dropping a link aborts its requests but never its jobs, so the next
//!   link lists and reads them. A restarted weaved starts empty, and an id from
//!   before it answers `gone` rather than a fresh job.
//! * **One sequence over both pipes.** Output chunks are numbered in the order
//!   the node read them, whichever pipe they came from, so `next_seq` is a cursor a
//!   caller can resume from without merging two streams itself.
//! * **Bounded memory.** A job retains at most [`JOB_OUTPUT_CACHE_BYTES`] of text;
//!   when that is not enough the oldest chunk is dropped and `lossy` says so, now
//!   and in every later answer. A cursor behind the retained head resumes at the
//!   head and is `lossy` too, instead of silently skipping bytes.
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
//!   is going to refuse is refused while it still has no side effect. Admitting a
//!   new job evicts the oldest settled one, and a reservation that is never
//!   committed puts that record back.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::future::BoxFuture;
use serde_json::json;
use sigil_protocol::{
    ErrorCode, JOB_OUTPUT_CACHE_BYTES, JOB_OUTPUT_DEFAULT_BYTES, JOB_OUTPUT_MAX_BYTES,
    JOB_OUTPUT_MAX_WAIT_MS, JOB_OUTPUT_MIN_BYTES, JobChannel, JobChunk, JobInfo, JobKillOutcome,
    JobKillParams, JobKillResult, JobListResult, JobOutputParams, JobOutputResult, JobStatus,
    MAX_RETAINED_JOBS, ProtocolError, REASON_CURSOR_AHEAD, REASON_JOB_CAPACITY, REASON_JOB_UNKNOWN,
    ShellKind,
};
use tokio::sync::watch;

use crate::exec::{StreamTask, Terminal, cancelled, deadline_error, decode, encode};
use crate::shell::Tree;

/// Longest text one retained chunk may carry.
///
/// A pipe read decodes to text that can be longer than the bytes it came from:
/// every undecodable byte becomes a three-byte replacement character. The pump
/// splits its decoded text to this bound, so one chunk never exceeds the smallest
/// `limit_bytes` a caller may ask for and a whole chunk always fits one answer.
pub(crate) const MAX_CHUNK_TEXT_BYTES: usize = 16 * 1024;

/// How long a killed job's process group has to honour SIGTERM.
///
/// The bounded half of the kill contract: a trap gets the same allowance the plan
/// gives command cleanup (§4.2), and a group that ignores the signal is SIGKILLed
/// when it expires, so no command can hold a job in `stopping` forever.
pub(crate) const KILL_GRACE: Duration = Duration::from_secs(5);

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
    state: Mutex<State>,
    /// Latches once the job settles, so a waiter cannot miss the transition.
    settled: watch::Sender<bool>,
}

/// A slot taken before the process exists.
///
/// Capacity, and with it the eviction of the oldest settled record, is decided
/// by [`JobManager::reserve`], which is the last thing that happens before a
/// spawn. Committing installs the record for the process that now exists;
/// dropping an unspent reservation puts the slot — and the record it displaced —
/// back, so a spawn that fails costs the node nothing.
#[derive(Debug)]
pub(crate) struct Reservation<'a> {
    manager: &'a JobManager,
    id: String,
    kind: ShellKind,
    label: String,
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
    chunks: VecDeque<JobChunk>,
    /// Sequence number the next stored chunk will take.
    next_seq: u64,
    /// Sequence number of the oldest retained chunk.
    head_seq: u64,
    retained: usize,
    lossy: bool,
    /// A kill has been requested. `stopping` alone does not mean this: the
    /// leader-exited window is `stopping` too, and that window has been signalled
    /// by nobody.
    kill_requested: bool,
    /// Free-text reason the last kill request carried.
    kill_reason: Option<String>,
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

    /// Take a slot for one job, before anything is spawned.
    ///
    /// This is the only place a start can be refused for capacity, and it runs
    /// before the caller creates a process: a node that answers `overloaded` must
    /// not have started the command it refuses. A full table displaces its oldest
    /// settled record here; if the reservation is never committed, [`Drop`] puts
    /// that record back.
    pub(crate) fn reserve(
        &self,
        kind: ShellKind,
        label: String,
    ) -> Result<Reservation<'_>, ProtocolError> {
        let mut jobs = lock(&self.inner);
        let mut displaced = None;
        if jobs.by_id.len() + jobs.reserved.len() >= MAX_RETAINED_JOBS as usize {
            let Some(index) = evictable(&jobs) else {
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
        let id = fresh_id(kind, &jobs);
        jobs.reserved.insert(id.clone());
        Ok(Reservation {
            manager: self,
            id,
            kind,
            label,
            displaced,
            committed: false,
        })
    }

    /// Admit a job whose record is all there is to it, without a process.
    #[cfg(test)]
    pub(crate) fn admit(&self, kind: ShellKind, label: String) -> Result<Arc<Job>, ProtocolError> {
        Ok(self.reserve(kind, label)?.commit())
    }

    /// One job by id, or `gone` — the id died with a previous process, or never existed.
    pub(crate) fn get(&self, id: &str) -> Result<Arc<Job>, ProtocolError> {
        lock(&self.inner).by_id.get(id).cloned().ok_or_else(|| {
            ProtocolError::new(ErrorCode::Gone, format!("no such job on this node: {id}"))
                .with_data(json!({ "reason": REASON_JOB_UNKNOWN, "job_id": id }))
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
        let job = self.get(&params.job_id)?;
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

    /// Read retained output from a cursor, without waiting.
    pub(crate) fn output(
        &self,
        params: &JobOutputParams,
    ) -> Result<JobOutputResult, ProtocolError> {
        let limit = limit_bytes(params.limit_bytes)?;
        let job = self.get(&params.job_id)?;
        job.read(params.from_seq, limit)
    }

    /// Wait for the job's terminal state, then read from the cursor.
    ///
    /// `wait_ms` never kills the job and never turns an expired wait into an error:
    /// an expired wait is simply an answer with whatever the job has produced.
    pub(crate) async fn output_wait(
        &self,
        params: &JobOutputParams,
    ) -> Result<JobOutputResult, ProtocolError> {
        let wait = wait_ms(params.wait_ms)?;
        if let Some(wait) = wait {
            self.get(&params.job_id)?.wait_settled(wait).await;
        }
        // The read re-checks the cursor and the budget against the state the job is
        // in after the wait, so an answer can never describe a moment before it.
        self.output(params)
    }
}

impl Reservation<'_> {
    /// Install the record for the process that now exists.
    ///
    /// The slot was taken by [`JobManager::reserve`], so this cannot be refused
    /// for capacity: a start that reached the spawn is always accepted.
    pub(crate) fn commit(mut self) -> Arc<Job> {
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

/// `job.output` as a streaming request: it sends no events, but it needs the stop
/// latch and the relative deadline, which `execute` cannot observe.
pub(crate) fn output(task: StreamTask, jobs: Arc<JobManager>) -> BoxFuture<'static, Terminal> {
    Box::pin(async move {
        let params: JobOutputParams = match decode(&task.request) {
            Ok(params) => params,
            Err(error) => return Terminal::Err(error),
        };
        let deadline = Duration::from_millis(task.request.deadline_ms.max(1));
        tokio::select! {
            biased;
            // The dispatcher already answered `cancelled`; this task only stops.
            () = task.stop.stopped() => Terminal::Err(cancelled("cancelled")),
            () = tokio::time::sleep(deadline) => Terminal::Err(deadline_error(deadline)),
            result = jobs.output_wait(&params) => encode(result),
        }
    })
}

/// `data.reason` for a `limit_bytes` outside the allowed range names the field.
fn limit_bytes(requested: Option<u64>) -> Result<u64, ProtocolError> {
    match requested {
        None => Ok(JOB_OUTPUT_DEFAULT_BYTES),
        Some(value) if (JOB_OUTPUT_MIN_BYTES..=JOB_OUTPUT_MAX_BYTES).contains(&value) => Ok(value),
        Some(value) => Err(ProtocolError::new(
            ErrorCode::BadFrame,
            format!(
                "limit_bytes {value} is outside {JOB_OUTPUT_MIN_BYTES}..={JOB_OUTPUT_MAX_BYTES}"
            ),
        )
        .with_data(json!({
            "reason": "invalid_params",
            "field": "limit_bytes",
            "min_bytes": JOB_OUTPUT_MIN_BYTES,
            "max_bytes": JOB_OUTPUT_MAX_BYTES,
        }))),
    }
}

fn wait_ms(requested: Option<u64>) -> Result<Option<Duration>, ProtocolError> {
    match requested {
        None => Ok(None),
        Some(value) if value <= JOB_OUTPUT_MAX_WAIT_MS => Ok(Some(Duration::from_millis(value))),
        Some(value) => Err(ProtocolError::new(
            ErrorCode::BadFrame,
            format!("wait_ms {value} exceeds {JOB_OUTPUT_MAX_WAIT_MS}"),
        )
        .with_data(json!({
            "reason": "invalid_params",
            "field": "wait_ms",
            "max_wait_ms": JOB_OUTPUT_MAX_WAIT_MS,
        }))),
    }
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
    fn new(id: String, kind: ShellKind, label: String) -> Self {
        Self {
            id,
            kind,
            label,
            state: Mutex::new(State {
                status: JobStatus::Running,
                detail: None,
                started_at: now_ms(),
                finished_at: None,
                chunks: VecDeque::new(),
                next_seq: 0,
                head_seq: 0,
                retained: 0,
                lossy: false,
                kill_requested: false,
                kill_reason: None,
                tree: Tree::default(),
            }),
            settled: watch::channel(false).0,
        }
    }

    /// The id `shell.start` answered with.
    pub(crate) fn id(&self) -> &str {
        &self.id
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
        JobInfo {
            id: self.id.clone(),
            kind: self.kind,
            label: self.label.clone(),
            status: state.status,
            detail: state.detail.clone(),
            started_at: state.started_at,
            finished_at: state.finished_at,
        }
    }

    /// Append one decoded chunk, numbering it in the job's single sequence.
    ///
    /// Empty text produces no chunk, but a replacement still marks the job `lossy`:
    /// the loss has to be visible even when no character came out of it. A settled
    /// job accepts nothing: its output is complete and a late pump must not reopen
    /// the record.
    pub(crate) fn append(&self, channel: JobChannel, text: &str, undecodable: bool) {
        let mut state = lock(&self.state);
        if state.status.is_terminal() {
            return;
        }
        if undecodable {
            state.lossy = true;
        }
        if text.is_empty() {
            return;
        }
        for piece in split_text(text) {
            let seq = state.next_seq;
            state.next_seq += 1;
            state.retained += piece.len();
            state.chunks.push_back(JobChunk {
                seq,
                channel,
                text: piece.to_string(),
            });
        }
        // Keep at least the newest chunk, even in the impossible case that one
        // chunk alone is larger than the whole cache: losing the newest bytes is
        // worse than exceeding the bound by one chunk.
        while state.retained > JOB_OUTPUT_CACHE_BYTES as usize && state.chunks.len() > 1 {
            let Some(dropped) = state.chunks.pop_front() else {
                break;
            };
            state.retained -= dropped.text.len();
            state.head_seq = dropped.seq + 1;
            state.lossy = true;
        }
    }

    /// The leader is gone but the group is not reclaimed yet.
    ///
    /// §4.7 and §8.9 put this window in `stopping`: the job is no longer running,
    /// while the processes that still hold its pipes are. It is not a kill — no
    /// signal has been sent, nothing is owed, and the settlement is still whatever
    /// the exit status says.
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

    /// Read chunks from `from_seq`, at most `limit` text bytes.
    fn read(&self, from_seq: u64, limit: u64) -> Result<JobOutputResult, ProtocolError> {
        let state = lock(&self.state);
        if from_seq > state.next_seq {
            return Err(ProtocolError::new(
                ErrorCode::BadFrame,
                format!(
                    "from_seq {from_seq} is past the job's next seq {}",
                    state.next_seq
                ),
            )
            .with_data(json!({
                "reason": REASON_CURSOR_AHEAD,
                "job_id": self.id,
                "from_seq": from_seq,
                "next_seq": state.next_seq,
            })));
        }
        let start = from_seq.max(state.head_seq);
        let limit = limit as usize;
        let mut chunks: Vec<JobChunk> = Vec::new();
        let mut taken = 0usize;
        for chunk in &state.chunks {
            if chunk.seq < start {
                continue;
            }
            if !chunks.is_empty() && taken + chunk.text.len() > limit {
                break;
            }
            taken += chunk.text.len();
            chunks.push(chunk.clone());
        }
        let next_seq = match chunks.last() {
            Some(chunk) => chunk.seq + 1,
            None => start,
        };
        Ok(JobOutputResult {
            job: JobInfo {
                id: self.id.clone(),
                kind: self.kind,
                label: self.label.clone(),
                status: state.status,
                detail: state.detail.clone(),
                started_at: state.started_at,
                finished_at: state.finished_at,
            },
            chunks,
            next_seq,
            lossy: state.lossy || start > from_seq,
        })
    }
}

/// Split decoded text at character boundaries, no piece longer than
/// [`MAX_CHUNK_TEXT_BYTES`].
pub(crate) fn split_text(text: &str) -> Vec<&str> {
    let mut pieces = Vec::new();
    let mut start = 0;
    while start < text.len() {
        let mut end = (start + MAX_CHUNK_TEXT_BYTES).min(text.len());
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        pieces.push(&text[start..end]);
        start = end;
    }
    if pieces.is_empty() {
        pieces.push("");
    }
    pieces
}

/// `<shell>-` followed by 16 lowercase hex characters, unique among both the jobs
/// the table holds and the slots reserved by a start that has not spawned yet.
fn fresh_id(kind: ShellKind, jobs: &Jobs) -> String {
    loop {
        let candidate = format!("{}-{}", kind.as_str(), random_suffix());
        if !jobs.by_id.contains_key(&candidate) && !jobs.reserved.contains(&candidate) {
            return candidate;
        }
    }
}

fn random_suffix() -> String {
    let mut bytes = [0u8; 8];
    if getrandom::fill(&mut bytes).is_err() {
        // A broken entropy source must not keep the node from running a command:
        // the fallback is unique per process, which is the only property a job id
        // needs while this process answers for it.
        static FALLBACK: AtomicU64 = AtomicU64::new(0);
        let counter = FALLBACK.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_nanos() as u64)
            .unwrap_or_default();
        bytes = (nanos ^ counter.rotate_left(17)).to_le_bytes();
    }
    let mut out = String::with_capacity(16);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or_default()
}

/// A poisoned lock still holds a valid job record; recovering it is better than
/// losing the job because one task panicked.
fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn output_params(job: &Job) -> JobOutputParams {
        JobOutputParams {
            job_id: job.id().to_string(),
            from_seq: 0,
            limit_bytes: None,
            wait_ms: None,
        }
    }

    fn kill_params(job: &Job, reason: Option<&str>) -> JobKillParams {
        JobKillParams {
            job_id: job.id().to_string(),
            reason: reason.map(str::to_string),
        }
    }

    #[test]
    fn job_ids_name_the_shell_and_carry_sixteen_hex_characters() {
        let manager = JobManager::new();
        let mut seen = std::collections::BTreeSet::new();
        for kind in [ShellKind::Bash, ShellKind::Pwsh] {
            let job = manager
                .admit(kind, "cmd".to_string())
                .expect("a job is admitted");
            let id = job.id().to_string();
            let prefix = format!("{}-", kind.as_str());
            assert!(id.starts_with(&prefix), "{id} must name its shell");
            let suffix = &id[prefix.len()..];
            assert_eq!(suffix.len(), 16, "{id} must carry 16 hex characters");
            assert!(
                suffix
                    .chars()
                    .all(|character| character.is_ascii_hexdigit())
            );
            assert!(
                suffix
                    .chars()
                    .all(|character| !character.is_ascii_uppercase()),
                "{id} must be lowercase"
            );
            assert!(seen.insert(id));
        }
        assert_eq!(manager.list().jobs.len(), 2);
    }

    #[test]
    fn output_chunks_share_one_sequence_over_both_pipes() {
        let manager = JobManager::new();
        let job = manager
            .admit(ShellKind::Bash, "cmd".to_string())
            .expect("admitted");
        job.append(JobChannel::Stdout, "one\n", false);
        job.append(JobChannel::Stderr, "bad\n", false);
        job.append(JobChannel::Stdout, "two\n", false);

        let first = manager.output(&output_params(&job)).expect("read");
        assert_eq!(
            first
                .chunks
                .iter()
                .map(|chunk| chunk.seq)
                .collect::<Vec<_>>(),
            vec![0, 1, 2],
            "stdout and stderr interleave in read order"
        );
        assert_eq!(first.chunks[1].channel, JobChannel::Stderr);
        assert_eq!(first.chunks[1].text, "bad\n");
        assert_eq!(first.next_seq, 3);
        assert!(!first.lossy);
        assert_eq!(first.job.id, job.id());
        assert_eq!(first.job.kind, ShellKind::Bash);
        assert_eq!(first.job.label, "cmd");
        assert_eq!(first.job.status, JobStatus::Running);
        assert!(first.job.detail.is_none());
        assert!(first.job.finished_at.is_none());

        let resumed = manager
            .output(&JobOutputParams {
                from_seq: first.next_seq,
                ..output_params(&job)
            })
            .expect("read");
        assert!(resumed.chunks.is_empty());
        assert_eq!(resumed.next_seq, 3);
        assert!(!resumed.lossy);

        // Reading is not destructive: an earlier cursor sees the same chunks again.
        let again = manager
            .output(&JobOutputParams {
                from_seq: 1,
                ..output_params(&job)
            })
            .expect("read");
        assert_eq!(again.chunks.len(), 2);
        assert_eq!(again.next_seq, 3);
    }

    #[test]
    fn a_cursor_past_everything_is_a_broken_request() {
        let manager = JobManager::new();
        let job = manager
            .admit(ShellKind::Bash, "cmd".to_string())
            .expect("admitted");
        job.append(JobChannel::Stdout, "one\n", false);
        let error = manager
            .output(&JobOutputParams {
                from_seq: 2,
                ..output_params(&job)
            })
            .expect_err("a cursor cannot pass the job's next seq");
        assert_eq!(error.code.as_str(), "bad_frame");
        assert_eq!(error.reason(), Some(REASON_CURSOR_AHEAD));
        let data = error.data.expect("structured data");
        assert_eq!(data["from_seq"], 2);
        assert_eq!(data["next_seq"], 1);
        assert_eq!(data["job_id"], job.id());
    }

    #[test]
    fn the_output_budget_is_validated_and_bounds_the_answer() {
        let manager = JobManager::new();
        let job = manager
            .admit(ShellKind::Bash, "cmd".to_string())
            .expect("admitted");
        let chunk = "x".repeat(MAX_CHUNK_TEXT_BYTES);
        for _ in 0..8 {
            job.append(JobChannel::Stdout, &chunk, false);
        }

        let smallest = manager
            .output(&JobOutputParams {
                limit_bytes: Some(JOB_OUTPUT_MIN_BYTES),
                ..output_params(&job)
            })
            .expect("read");
        assert_eq!(
            smallest.chunks.len(),
            1,
            "one whole chunk fits the smallest budget"
        );
        assert_eq!(smallest.next_seq, 1);

        let largest = manager
            .output(&JobOutputParams {
                limit_bytes: Some(JOB_OUTPUT_MAX_BYTES),
                ..output_params(&job)
            })
            .expect("read");
        assert_eq!(
            largest.chunks.len(),
            8,
            "the whole answer fits the largest budget"
        );
        assert_eq!(largest.next_seq, 8);

        for bad in [0, JOB_OUTPUT_MIN_BYTES - 1, JOB_OUTPUT_MAX_BYTES + 1] {
            let error = manager
                .output(&JobOutputParams {
                    limit_bytes: Some(bad),
                    ..output_params(&job)
                })
                .expect_err("budget outside the allowed range");
            assert_eq!(error.code.as_str(), "bad_frame");
            let data = error.data.expect("structured data");
            assert_eq!(data["field"], "limit_bytes");
            assert_eq!(data["min_bytes"], JOB_OUTPUT_MIN_BYTES);
            assert_eq!(data["max_bytes"], JOB_OUTPUT_MAX_BYTES);
        }

        // The default budget is used when the call asks for none.
        let defaulted = manager.output(&output_params(&job)).expect("read");
        assert_eq!(
            defaulted.next_seq,
            (JOB_OUTPUT_DEFAULT_BYTES / MAX_CHUNK_TEXT_BYTES as u64),
            "the default budget is 64 KiB"
        );
    }

    #[test]
    fn a_chatty_job_drops_its_oldest_chunks_and_says_so() {
        let manager = JobManager::new();
        let job = manager
            .admit(ShellKind::Bash, "cmd".to_string())
            .expect("admitted");
        let chunk = "x".repeat(MAX_CHUNK_TEXT_BYTES);
        let fits = JOB_OUTPUT_CACHE_BYTES as usize / MAX_CHUNK_TEXT_BYTES;
        let written = fits + 4;
        for _ in 0..written {
            job.append(JobChannel::Stdout, &chunk, false);
        }

        // Bypass the per-response wire budget: the bounded-response contract has
        // its own test above; this one examines every chunk retained by the cache.
        let all = job.read(0, JOB_OUTPUT_CACHE_BYTES).expect("read");
        assert!(all.lossy, "dropped chunks are visible in the answer");
        assert_eq!(
            all.chunks.first().expect("retained").seq,
            4,
            "the four oldest chunks were dropped"
        );
        assert_eq!(all.next_seq, written as u64);
        let bytes: usize = all.chunks.iter().map(|chunk| chunk.text.len()).sum();
        assert_eq!(bytes, fits * MAX_CHUNK_TEXT_BYTES);
        assert!(bytes <= JOB_OUTPUT_CACHE_BYTES as usize);

        // A cursor behind the retained head resumes at the head and is lossy.
        let behind = job.read(2, JOB_OUTPUT_CACHE_BYTES).expect("read");
        assert!(behind.lossy);
        assert_eq!(behind.chunks.first().expect("retained").seq, 4);

        // Reading from the head still reports the loss that already happened.
        let head = job.read(4, JOB_OUTPUT_CACHE_BYTES).expect("read");
        assert!(head.lossy);
        assert_eq!(head.chunks.len(), fits);

        // A cursor at the end sees no new bytes and keeps the loss flag.
        let tail = job
            .read(all.next_seq, JOB_OUTPUT_CACHE_BYTES)
            .expect("read");
        assert!(tail.chunks.is_empty());
        assert_eq!(tail.next_seq, all.next_seq);
        assert!(tail.lossy);
    }

    #[test]
    fn undecodable_bytes_are_lossy_even_when_they_produce_no_text() {
        let manager = JobManager::new();
        let job = manager
            .admit(ShellKind::Bash, "cmd".to_string())
            .expect("admitted");
        job.append(JobChannel::Stderr, "", true);
        let read = manager.output(&output_params(&job)).expect("read");
        assert!(read.chunks.is_empty());
        assert!(read.lossy);
        assert_eq!(read.next_seq, 0);
    }

    #[tokio::test]
    async fn waiting_answers_at_settlement_or_at_the_budget_without_killing() {
        let manager = JobManager::new();
        let job = manager
            .admit(ShellKind::Bash, "cmd".to_string())
            .expect("admitted");

        let started = std::time::Instant::now();
        let expired = manager
            .output_wait(&JobOutputParams {
                wait_ms: Some(20),
                ..output_params(&job)
            })
            .await
            .expect("an expired wait is an answer, not an error");
        assert!(started.elapsed() >= Duration::from_millis(15));
        assert_eq!(
            expired.job.status,
            JobStatus::Running,
            "an expired wait must not kill the job"
        );
        job.append(JobChannel::Stdout, "still here\n", false);

        // Settlement wakes a waiter even though the wait was already armed.
        let settling = Arc::clone(&job);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            settling.settle(JobStatus::Completed, None);
        });
        let settled = manager
            .output_wait(&JobOutputParams {
                wait_ms: Some(60_000),
                ..output_params(&job)
            })
            .await
            .expect("read");
        assert_eq!(settled.job.status, JobStatus::Completed);
        assert!(settled.job.finished_at.is_some());
        assert_eq!(settled.chunks.len(), 1);

        let error = manager
            .output_wait(&JobOutputParams {
                wait_ms: Some(JOB_OUTPUT_MAX_WAIT_MS + 1),
                ..output_params(&job)
            })
            .await
            .expect_err("a wait past the cap is a broken request");
        assert_eq!(error.code.as_str(), "bad_frame");
        assert_eq!(error.data.expect("structured data")["field"], "wait_ms");
    }

    #[test]
    fn kill_requests_stopping_then_settles_as_killed() {
        let manager = JobManager::new();
        let job = manager
            .admit(ShellKind::Bash, "cmd".to_string())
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

    /// §4.7 puts the leader-exited drain window in `stopping`, but that state is
    /// not a kill: a job that drains and settles naturally keeps its exit status,
    /// while a first kill in the window still owns the signal and settles `killed`.
    #[test]
    fn draining_is_stopping_without_being_a_kill() {
        let manager = JobManager::new();
        let natural = manager
            .admit(ShellKind::Bash, "cmd".to_string())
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
            .admit(ShellKind::Bash, "cmd".to_string())
            .expect("admitted");
        killed.begin_drain();
        // The first kill in the window is still the first kill: it requests the
        // stop, so the settlement is `killed` and carries the reason.
        let first = manager
            .kill(&kill_params(&killed, Some("late")))
            .expect("kill");
        assert_eq!(first.outcome, JobKillOutcome::CancellationRequested);
        assert_eq!(first.job.status, JobStatus::Stopping);
        killed.settle(JobStatus::Completed, None);
        let settled = killed.snapshot();
        assert_eq!(settled.status, JobStatus::Killed);
        assert_eq!(settled.detail.as_deref(), Some("killed: late"));

        // A job already settled by its own exit cannot be killed afterwards.
        assert_eq!(
            manager
                .kill(&kill_params(&natural, None))
                .expect("kill")
                .outcome,
            JobKillOutcome::AlreadyFinished
        );
    }

    #[test]
    fn a_natural_exit_settles_completed_or_failed_with_a_detail() {
        let manager = JobManager::new();
        let done = manager
            .admit(ShellKind::Bash, "cmd".to_string())
            .expect("admitted");
        done.append(JobChannel::Stdout, "ok\n", false);
        done.settle(JobStatus::Completed, None);
        let settled = done.snapshot();
        assert_eq!(settled.status, JobStatus::Completed);
        assert!(settled.detail.is_none());
        assert!(settled.finished_at.is_some());

        // Output that arrives after settlement is not accepted: the record is closed.
        done.append(JobChannel::Stdout, "late\n", false);
        let read = manager.output(&output_params(&done)).expect("read");
        assert_eq!(read.chunks.len(), 1);
        assert_eq!(read.chunks[0].text, "ok\n");

        let failed = manager
            .admit(ShellKind::Bash, "cmd".to_string())
            .expect("admitted");
        failed.settle(JobStatus::Failed, Some("exit code 2".to_string()));
        assert_eq!(
            failed.snapshot().detail.as_deref(),
            Some("exit code 2"),
            "the supervisor's detail is what the caller reads"
        );
        assert_eq!(
            manager
                .kill(&kill_params(&failed, None))
                .expect("kill")
                .outcome,
            JobKillOutcome::AlreadyFinished,
            "a settled job cannot be killed"
        );
    }

    #[test]
    fn the_table_evicts_the_oldest_settled_job_and_refuses_when_all_are_live() {
        let manager = JobManager::new();
        let mut jobs = Vec::new();
        for _ in 0..MAX_RETAINED_JOBS {
            jobs.push(
                manager
                    .admit(ShellKind::Bash, "cmd".to_string())
                    .expect("a slot is free"),
            );
        }

        let error = manager
            .admit(ShellKind::Pwsh, "cmd".to_string())
            .expect_err("every slot is live");
        assert_eq!(error.code.as_str(), "overloaded");
        assert_eq!(error.reason(), Some(REASON_JOB_CAPACITY));
        assert_eq!(
            error.data.expect("structured data")["max_jobs"],
            MAX_RETAINED_JOBS
        );

        jobs[0].settle(JobStatus::Completed, None);
        jobs[7].settle(JobStatus::Failed, Some("exit code 1".to_string()));
        let admitted = manager
            .admit(ShellKind::Bash, "new".to_string())
            .expect("the oldest settled slot is reused");

        let listed = manager.list();
        assert_eq!(listed.jobs.len(), MAX_RETAINED_JOBS as usize);
        assert!(
            !listed.jobs.iter().any(|info| info.id == jobs[0].id()),
            "the oldest settled job is the one evicted"
        );
        assert!(
            listed.jobs.iter().any(|info| info.id == jobs[7].id()),
            "a newer settled job stays"
        );
        assert_eq!(listed.jobs.last().expect("newest").id, admitted.id());
        assert_eq!(
            listed.jobs.first().expect("oldest").id,
            jobs[1].id(),
            "admission order is preserved"
        );
        assert_eq!(
            manager
                .get(jobs[0].id())
                .expect_err("the evicted id is gone")
                .code
                .as_str(),
            "gone"
        );
    }

    /// A slot is taken before the process exists, so the refusal that depends on
    /// capacity cannot happen after a spawn.
    #[test]
    fn a_slot_is_held_before_the_process_exists() {
        let manager = JobManager::new();
        for _ in 0..MAX_RETAINED_JOBS - 1 {
            manager
                .admit(ShellKind::Bash, "cmd".to_string())
                .expect("a slot");
        }

        let reservation = manager
            .reserve(ShellKind::Bash, "pending".to_string())
            .expect("the last slot");
        assert_eq!(
            manager.list().jobs.len(),
            (MAX_RETAINED_JOBS - 1) as usize,
            "a reserved slot is not yet a job"
        );
        let error = manager
            .reserve(ShellKind::Pwsh, "too many".to_string())
            .expect_err("the reservation already holds the last slot");
        assert_eq!(error.code.as_str(), "overloaded");
        assert_eq!(error.reason(), Some(REASON_JOB_CAPACITY));

        // Committing turns the reservation into the job it promised.
        let job = reservation.commit();
        assert_eq!(manager.list().jobs.len(), MAX_RETAINED_JOBS as usize);
        assert_eq!(
            manager
                .output(&output_params(&job))
                .expect("read")
                .job
                .label,
            "pending"
        );
    }

    /// A reservation that is dropped unspent — the spawn failed — must not cost the
    /// node the record it displaced to make room.
    #[test]
    fn a_reservation_that_is_never_committed_restores_the_displaced_record() {
        let manager = JobManager::new();
        let mut jobs = Vec::new();
        for _ in 0..MAX_RETAINED_JOBS {
            jobs.push(
                manager
                    .admit(ShellKind::Bash, "cmd".to_string())
                    .expect("a slot"),
            );
        }
        jobs[0].append(JobChannel::Stdout, "old\n", false);
        jobs[0].settle(JobStatus::Completed, None);

        let reservation = manager
            .reserve(ShellKind::Bash, "next".to_string())
            .expect("the settled slot is reused");
        assert!(
            !manager
                .list()
                .jobs
                .iter()
                .any(|info| info.id == jobs[0].id()),
            "the displaced record is out of the table while its slot is held"
        );

        drop(reservation);
        let listed = manager.list();
        assert_eq!(listed.jobs.len(), MAX_RETAINED_JOBS as usize);
        assert_eq!(
            listed.jobs.first().expect("oldest").id,
            jobs[0].id(),
            "the record goes back where eviction took it from"
        );
        let restored = manager
            .output(&JobOutputParams {
                job_id: jobs[0].id().to_string(),
                from_seq: 0,
                limit_bytes: None,
                wait_ms: None,
            })
            .expect("the restored record still has its output");
        assert_eq!(restored.chunks[0].text, "old\n");

        // Committing instead keeps the eviction.
        let next = manager
            .reserve(ShellKind::Bash, "next".to_string())
            .expect("the settled slot is reused")
            .commit();
        let listed = manager.list();
        assert_eq!(listed.jobs.len(), MAX_RETAINED_JOBS as usize);
        assert!(!listed.jobs.iter().any(|info| info.id == jobs[0].id()));
        assert_eq!(listed.jobs.last().expect("newest").id, next.id());
    }

    #[test]
    fn an_id_the_process_never_held_is_gone() {
        let manager = JobManager::new();
        assert!(manager.list().jobs.is_empty());
        let error = manager
            .get("bash-0123456789abcdef")
            .expect_err("never admitted");
        assert_eq!(error.code.as_str(), "gone");
        assert_eq!(error.reason(), Some(REASON_JOB_UNKNOWN));
        assert_eq!(
            error.data.expect("structured data")["job_id"],
            "bash-0123456789abcdef"
        );
        // The other three methods answer the same way rather than inventing a job.
        let params_id = "bash-0123456789abcdef";
        assert_eq!(
            manager
                .output(&JobOutputParams {
                    job_id: params_id.to_string(),
                    from_seq: 0,
                    limit_bytes: None,
                    wait_ms: None,
                })
                .expect_err("never admitted")
                .code
                .as_str(),
            "gone"
        );
        assert_eq!(
            manager
                .kill(&JobKillParams {
                    job_id: params_id.to_string(),
                    reason: None,
                })
                .expect_err("never admitted")
                .code
                .as_str(),
            "gone"
        );
    }

    #[test]
    fn decoded_text_is_split_on_character_boundaries() {
        // The smallest budget a caller may ask for is one whole chunk, so a chunk is
        // never returned in fragments and never needs to be truncated to fit.
        assert_eq!(JOB_OUTPUT_MIN_BYTES as usize, MAX_CHUNK_TEXT_BYTES);
        let text = "é".repeat(MAX_CHUNK_TEXT_BYTES);
        let pieces = split_text(&text);
        assert_eq!(pieces.concat(), text);
        assert_eq!(pieces.len(), 2);
        for piece in &pieces {
            assert!(!piece.is_empty());
            assert!(piece.len() <= MAX_CHUNK_TEXT_BYTES);
        }
        assert_eq!(
            pieces.iter().map(|piece| piece.len()).sum::<usize>(),
            text.len()
        );
        assert_eq!(split_text(""), vec![""]);

        // An odd-length multi-byte string: the split backs up to a boundary rather
        // than cutting a character in half, so every piece still decodes on its own.
        let odd = format!("a{}", "é".repeat(MAX_CHUNK_TEXT_BYTES));
        for piece in split_text(&odd) {
            assert!(!piece.is_empty());
            assert!(piece.len() <= MAX_CHUNK_TEXT_BYTES);
        }
        assert_eq!(split_text(&odd).concat(), odd);
    }
}
