//! The write half of a result: memory first, then a file, then a truncated head.
//!
//! One result is one [`Stream`], shared by every producer of that result — both
//! pipes of a foreground command, both pipes of a background job, later the
//! content blocks of an MCP call. The state behind one mutex gives the properties
//! the rest of the node relies on:
//!
//! * **Memory first.** A result whose folded output stays within its inline
//!   budget (`X`) never touches storage and never gets an id: the buffer *is* the
//!   result. The first folded byte past `X` creates the file, writes the buffer to
//!   it, and from then on only a tail of at most `X` stays in memory.
//! * **A background job always has a file.** Its result must be readable after the
//!   answer, so [`Stream::attach`] starts it spilled even when it prints one byte.
//! * **One real line is one group.** A line's segments are collected until the line
//!   ends and are written together under one `l`, so no other channel's record can
//!   land between them and `total_lines` counts the line once. While one channel is
//!   inside a line, another channel's finished lines wait in a queue instead of
//!   taking a number in between — the file stays a monotonic sequence of complete
//!   lines.
//! * **Bounded by construction.** Past `X`, memory is the shared tail of at most `X`
//!   plus whatever a single still-open line holds. That is the one case the inline
//!   budget cannot bound: a line is folded into segments only as it completes, so a
//!   producer that never prints a newline is bounded by the stop threshold (`D`),
//!   which cancels it.
//!
//! The stop threshold (`D`) is reported to the caller of [`Stream::write`]; the
//! owner of the process cancels it. A stream never kills anything, because the
//! process is not its to own.
//!
//! Compaction keeps the last `Y` **folded bytes** of the file and drops whole real
//! lines from the head; the physical size only decides *when* that rewrite happens
//! (`Yp`). A single real line larger than the whole retention budget cannot be
//! dropped that way: its tail is kept and its first segment is marked `partial`.
//!
//! Four units meet here and none of them absorbs the others: `retention` turns the
//! request into thresholds, `sequencer` folds bytes and numbers real lines, `tail`
//! keeps the rendered suffix a caller reads, and `sink` holds the bytes and is the
//! only holder of a write handle. `Parts` drives them in one fixed order — fold,
//! sequence, render, spill, compact — and owns the lock and the lifecycle.

mod parts;
mod retention;
mod sequencer;
mod sink;
mod tail;

use std::io;
use std::sync::{Arc, Mutex};

use sigil_protocol::rpc::result::Facts;

use self::retention::Retention;
use self::sequencer::{Fold, Folders, Line, LineSequencer};
use self::sink::ResultSink;
pub use self::tail::Tail;
use self::tail::TailWindow;
use crate::key::Key;
use crate::limits::Limits;
use crate::port::Storage;
use crate::record::{Channel, EndReason};
use crate::store::{Handle, Store};
use crate::{lock, read};

/// Bytes one chunk may carry, mirrored from the readers.
///
/// The memory bound is stated in terms of it: a chunk of bytes can fold into more
/// segments, but never into more than this many bytes of text.
pub const GROUP_BYTES: usize = 8 * 1024;

/// What a write decided.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Verdict {
  /// Keep going.
  Continue,
  /// The result crossed the stop threshold (`D`): cancel the command.
  Ceiling,
}

/// Whether a caller-supplied inline budget is usable.
///
/// The node owns the retention rules, so the budget has to sit inside them: wide
/// enough for two folded segments (a smaller budget would cut inside the first
/// line of almost every result) and narrower than the retention budget, so a result
/// that crossed it can still be stored whole. A caller that asks for a gigabyte is
/// not obeyed: it would cancel nothing and store nothing.
pub fn valid_budget(requested: u64, limits: &Limits) -> bool {
  retention::usable(requested, limits)
}

/// One result, as its producers write it and a reader sees it.
pub struct Stream<S> {
  parts: Mutex<Parts>,
  store: Arc<Store<S>>,
  agent: Option<String>,
  retention: Retention,
}

/// The state one lock protects, and the fixed order it moves in.
///
/// Nothing here branches on which channel wrote or on what kind of result this is:
/// the only branches are the two lifecycle guards and the reason a caller asked
/// for. Every method assumes the caller holds this result's lock.
struct Parts {
  /// Segments into lines, and the folded bytes that bound memory.
  folders: Folders,
  /// Lines and the numbers they take; no bytes and no I/O of its own.
  sequencer: LineSequencer,
  /// The rendered tail of each channel, trimmed to one shared budget.
  tail: TailWindow,
  /// The buffer, the file it becomes and the head it gives up.
  sink: ResultSink,
  /// The reason this stream is closed, once it is.
  end: Option<EndReason>,
  /// Publish only as part of a successful close, never as a spill begins.
  submission: Option<String>,
  /// The stop threshold was already reported.
  refused: bool,
  /// Segments and lines the units handed back, reused so a chunk does not
  /// allocate for them.
  folds: Vec<Fold>,
  lines: Vec<Line>,
}

impl<S> std::fmt::Debug for Stream<S> {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    let parts = lock(&self.parts);
    formatter
      .debug_struct("Stream")
      .field("id", &parts.sink.handle().map(|handle| &handle.id))
      .field("seen", &parts.folders.seen())
      .field("logical", &parts.sink.logical())
      .field("written", &parts.sink.written())
      .field("lines", &parts.sequencer.last_line())
      .field("closed", &parts.end.is_some())
      .finish_non_exhaustive()
  }
}

impl<S: Storage> Stream<S> {
  /// A foreground result: buffered in memory until it crosses the budget.
  pub fn foreground(store: Arc<Store<S>>, agent: Option<String>, max_bytes: u64) -> Arc<Self> {
    Self::foreground_submitted(store, agent, max_bytes, None)
  }

  /// A foreground result whose sealed file can attest to a host submission.
  pub fn foreground_submitted(
    store: Arc<Store<S>>,
    agent: Option<String>,
    max_bytes: u64,
    submission: Option<String>,
  ) -> Arc<Self> {
    let retention = Retention::for_request(max_bytes, store.limits());
    Arc::new(Self {
      parts: Mutex::new(Parts {
        submission,
        ..Parts::new(retention)
      }),
      store,
      agent,
      retention,
    })
  }

  /// A background result: the file exists before the first byte does.
  pub fn attach(store: Arc<Store<S>>, handle: Handle, max_bytes: u64) -> io::Result<Arc<Self>> {
    let created_s = store.meta_time(&handle.key);
    Self::attach_with_created(store, handle, max_bytes, created_s)
  }

  /// Attach a stream whose persisted `meta` timestamp is already known.
  fn attach_with_created(
    store: Arc<Store<S>>,
    handle: Handle,
    max_bytes: u64,
    created_s: Option<i64>,
  ) -> io::Result<Arc<Self>> {
    let retention = Retention::for_request(max_bytes, store.limits());
    let agent = handle.agent.clone();
    let parts = Parts::attached(store.as_ref(), handle, retention, created_s)?;
    Ok(Arc::new(Self {
      parts: Mutex::new(parts),
      store,
      agent,
      retention,
    }))
  }

  /// Allocate a result and start it spilled, which is what a background job and
  /// any result that must be addressable before it ends both need.
  pub fn create(
    store: Arc<Store<S>>,
    agent: Option<String>,
    max_bytes: u64,
  ) -> io::Result<Arc<Self>> {
    let (handle, created_s) = store.create_at(agent.as_deref())?;
    Self::attach_with_created(store, handle, max_bytes, Some(created_s))
  }

  /// Promote an open inline stream without interrupting its producers or folding bytes twice.
  ///
  /// # Errors
  /// Returns the storage error if a durable writer cannot be obtained.
  pub fn publish(&self) -> io::Result<String> {
    let mut parts = lock(&self.parts);
    if parts.end.is_some() || parts.sink.poisoned() {
      return Err(io::Error::other("stream is no longer writable"));
    }
    if let Err(error) = parts.sink.spill(&self.store, &self.agent) {
      parts.sink.fail(&self.store, &error);
      return Err(error);
    }
    Ok(parts.sink.handle().expect("published stream").id.clone())
  }

  /// The model-visible id, once this result has a file.
  pub fn id(&self) -> Option<String> {
    lock(&self.parts)
      .sink
      .handle()
      .map(|handle| handle.id.clone())
  }

  /// The key behind this result, once it has a file.
  pub fn key(&self) -> Option<Key> {
    lock(&self.parts)
      .sink
      .handle()
      .map(|handle| handle.key.clone())
  }

  /// Seconds since the Unix epoch from this result's persisted `meta` record.
  ///
  /// `None` while a foreground result is still confined to memory: nothing was
  /// persisted, so there is no timestamp to report. A background result reports
  /// the timestamp written when its file was created, not when it finishes.
  pub fn created_s(&self) -> Option<i64> {
    lock(&self.parts).sink.created_s()
  }

  /// The store a spill allocates from and a compaction rewrites into.
  pub fn store(&self) -> &Arc<Store<S>> {
    &self.store
  }

  /// The agent whose prefix a new file carries.
  fn agent(&self) -> &Option<String> {
    &self.agent
  }

  /// The rules this result is written under.
  fn retention(&self) -> Retention {
    self.retention
  }

  /// Append one chunk of bytes from one channel.
  ///
  /// The bytes are folded here, so a caller hands over exactly what it read. A
  /// write past the stop threshold answers [`Verdict::Ceiling`] once, and nothing
  /// is absorbed after that: the result is already incomplete, and the owner of
  /// the process is cancelling it.
  pub fn write(&self, channel: Channel, bytes: &[u8]) -> Verdict {
    let mut parts = lock(&self.parts);
    // `Ceiling` is reported exactly once — the crossing chunk — because a refused
    // stream accepts no further bytes and must keep answering `Continue`.
    if parts.end.is_some() || parts.sink.poisoned() || parts.refused() {
      return Verdict::Continue;
    }
    parts.write(self, channel, bytes);
    if self.retention.crossed_ceiling(parts.seen()) {
      parts.refuse();
      return Verdict::Ceiling;
    }
    Verdict::Continue
  }

  /// Close the stream: finish every folder, write the `end` record, and report
  /// what a caller needs to describe the result.
  ///
  /// Idempotent: a second call reports the same facts and writes nothing. The
  /// `end` record is committed only after it reached the file, so a stream whose
  /// close failed stays open — [`Stream::closed`] then answers `false` and the
  /// job that owns it announces nothing.
  pub fn finish(&self, reason: EndReason) -> Facts {
    lock(&self.parts).finish(self, reason, false)
  }

  /// Close and preserve any output even if the caller is gone and the
  /// original inline answer would have been the only copy.
  pub fn finish_retained(&self, reason: EndReason) -> Facts {
    lock(&self.parts).finish(self, reason, true)
  }

  /// Whether the result is closed: an `end` record reached the file.
  pub fn closed(&self) -> bool {
    lock(&self.parts).end.is_some()
  }

  /// The tail of every channel: the suffix of each channel's part of the file.
  pub fn tail(&self) -> Tail {
    let mut parts = lock(&self.parts);
    parts.tail.trim();
    parts.tail.view()
  }

  /// The size of the result as a listing reports it: bytes it holds and the
  /// highest line number it has reached.
  pub fn size(&self) -> (u64, u64) {
    let parts = lock(&self.parts);
    (parts.sink.bytes_kept(), parts.sequencer.last_line())
  }

  /// Folded bytes this result has accepted, for a test that watches the ceiling.
  #[cfg(test)]
  pub fn seen(&self) -> u64 {
    lock(&self.parts).seen()
  }

  /// Make the file unwritable without removing it, so a test can watch a close
  /// fail: the result must stay open rather than announce a completeness it does
  /// not have.
  #[cfg(test)]
  pub fn poison(&self) {
    lock(&self.parts).sink.poison();
  }

  /// Bytes this result is holding in memory, for the high-water assertion.
  #[cfg(test)]
  pub fn memory_bytes(&self) -> usize {
    let parts = lock(&self.parts);
    parts.sink.buffered_len() + parts.sequencer.memory_bytes() + parts.tail.total()
  }

  /// One page of this result, addressed by the selector a file read uses.
  pub fn page(&self, selector: &[String]) -> io::Result<read::Page> {
    let key = self
      .key()
      .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "this result has no file"))?;
    let page = read::page(self.store.as_ref(), &key, selector)?;
    self.store.touch(&key);
    Ok(page)
  }
}

#[cfg(test)]
mod tests;
