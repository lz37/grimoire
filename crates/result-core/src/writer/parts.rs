//! The fixed order one locked result moves in: fold, sequence, render, spill,
//! compact.
//!
//! `Parts` is the state behind one result's mutex. It owns no lock and no
//! lifecycle of its own: [`Stream`] takes the lock and hands it one chunk, one
//! close or one lifecycle question, and every method here assumes that lock is
//! held.

use std::io;

use sigil_protocol::rpc::result::{Facts, IncompleteReason};

use super::retention::Retention;
use super::sequencer::{Fold, Folders, LineSequencer};
use super::sink::ResultSink;
use super::tail::TailWindow;
use super::{Parts, Stream};
use crate::port::Storage;
use crate::record::{Channel, EndReason};
use crate::store::{Handle, Store};

impl Parts {
  pub(super) fn new(retention: Retention) -> Self {
    Self {
      folders: Folders::new(),
      sequencer: LineSequencer::new(),
      tail: TailWindow::new(retention.inline()),
      sink: ResultSink::new(),
      end: None,
      submission: None,
      refused: false,
      folds: Vec::new(),
      lines: Vec::new(),
    }
  }

  /// The state of a result whose file already exists.
  pub(super) fn attached<S: Storage>(
    store: &Store<S>,
    handle: Handle,
    retention: Retention,
    created_s: Option<i64>,
  ) -> io::Result<Self> {
    Ok(Self {
      sink: ResultSink::attached(store, handle, created_s)?,
      ..Self::new(retention)
    })
  }

  /// One chunk through the pipeline.
  ///
  /// The guards are the state half of the old single guard: a closed or poisoned
  /// result absorbs nothing, and the verdict half stays in [`Stream::write`],
  /// which is the only caller that returns one.
  pub(super) fn write<S: Storage>(&mut self, stream: &Stream<S>, channel: Channel, bytes: &[u8]) {
    if self.end.is_some() || self.sink.poisoned() || self.refused {
      return;
    }
    self.folds.clear();
    self.lines.clear();
    self.feed(stream, channel, bytes);
  }

  /// One chunk, as the old `feed` ran it: each segment takes its steps in order,
  /// a chunk that ends on a line break closes and writes its line, and only then
  /// does the chunk take its own inline decision and its one compaction attempt.
  ///
  /// The chunk is folded first and its segments are then walked in order: a folder
  /// only hands over segments, it decides nothing, so segment *n*'s steps are still
  /// "close the previous line, write it, count the segment, render it, take the
  /// decision" and a chunk's thresholds never see a segment the earlier ones have
  /// not absorbed.
  fn feed<S: Storage>(&mut self, stream: &Stream<S>, channel: Channel, bytes: &[u8]) {
    let mut folds = std::mem::take(&mut self.folds);
    self.folders.fold(channel, bytes, &mut folds);
    for fold in folds.drain(..) {
      self.segment(stream, fold);
    }
    self.folds = folds;
    // A chunk that ends on a line break ends a real line: its group is complete
    // and is written now, so a running job's output is readable without waiting
    // for the command to print another line.
    if bytes.last() == Some(&b'\n') {
      self.sequencer.close(channel, &mut self.lines);
      self.append(stream);
    }
    // The chunk's own inline decision, then its compaction: a spill that failed
    // here already poisoned the sink, and the old code skipped the compaction in
    // that case.
    if let Some(error) = self.inline_spill(stream) {
      self.sink.fail(stream.store().as_ref(), &error);
      return;
    }
    self.maintain(stream);
  }

  /// One segment, in the order the old `segment` used.
  ///
  /// A `Start` is where the previous real line of this channel ended: that line is
  /// closed and written *before* this segment is counted, so the buffer the inline
  /// decision reads already holds it. The group push itself has no side effects,
  /// which is why counting and rendering may come first.
  fn segment<S: Storage>(&mut self, stream: &Stream<S>, fold: Fold) {
    let channel = fold.channel;
    if !fold.continuation {
      self.sequencer.close(channel, &mut self.lines);
      self.append(stream);
    }
    self.folders.account(&fold);
    self.tail.push(&fold);
    self.sequencer.push(fold);
    // A segment's inline decision: a failure poisons the sink and the chunk keeps
    // being consumed, exactly as the old per-segment check did.
    if let Some(error) = self.inline_spill(stream) {
      self.sink.fail(stream.store().as_ref(), &error);
    }
  }

  /// The inline decision: a result that crossed `X` has to exist as a file from
  /// here on. One place compares, and the failure is handed back rather than
  /// applied because the callers differ in what follows it: a segment carries on,
  /// a chunk returns.
  fn inline_spill<S: Storage>(&mut self, stream: &Stream<S>) -> Option<io::Error> {
    if self.sink.memory_only()
      && stream
        .retention()
        .crossed_inline(self.folders.seen(), self.sink.buffered_len())
      && let Err(error) = self.sink.spill(stream.store().as_ref(), stream.agent())
    {
      // A spill that cannot write leaves the sink poisoned rather than pretending
      // the buffer is still the whole result.
      return Some(error);
    }
    None
  }

  /// Write the lines the sequencer completed, in the order it numbered them.
  ///
  /// A failed write poisons the sink and the loop keeps going: the lines after it
  /// land in the buffer, which is what the old `write_group`/`drain_queue` pair
  /// did once the file was gone.
  fn append<S: Storage>(&mut self, stream: &Stream<S>) {
    for line in self.lines.drain(..) {
      let ts = stream.store().now_s();
      if let Err(error) = self.sink.append(line, ts) {
        self.sink.fail(stream.store().as_ref(), &error);
      }
    }
  }

  /// One compaction attempt: maintenance, so a failure is reported and every byte
  /// the file already has stays there.
  fn maintain<S: Storage>(&mut self, stream: &Stream<S>) {
    if let Err(error) = self
      .sink
      .compact(stream.store().as_ref(), stream.retention())
    {
      stream
        .store()
        .warn(&format!("stream compaction failed: {error}"));
    }
  }

  /// Finish one channel's folder: its last (unterminated) line still folds out,
  /// and its segments take the same steps a chunk's segments take.
  fn finish_channel<S: Storage>(&mut self, stream: &Stream<S>, channel: Channel) {
    let mut folds = std::mem::take(&mut self.folds);
    self.folders.finish(channel, &mut folds);
    for fold in folds.drain(..) {
      self.segment(stream, fold);
    }
    self.folds = folds;
  }

  /// Close whatever line is still open, then everything that waited behind it.
  ///
  /// These lines are written and nothing else: the old `close_stream` took no
  /// inline decision and no compaction, and the buffer they render into is not
  /// re-measured until the next chunk decides it.
  fn close_stream<S: Storage>(&mut self, stream: &Stream<S>) {
    self.sequencer.close_all(&mut self.lines);
    self.append(stream);
  }

  /// Idempotent close: each channel's empty chunk and folder flush, then the last
  /// lines, then one compaction, then `end` **only** if the record landed.
  ///
  /// An empty chunk is still a chunk: the old `feed(channel, &[])` took one inline
  /// decision and one compaction per channel before that channel's folder flush,
  /// and the lines `close_stream` writes take neither.
  pub(super) fn finish<S: Storage>(
    &mut self,
    stream: &Stream<S>,
    reason: EndReason,
    retain_inline: bool,
  ) -> Facts {
    let submission = self.submission.take();
    let submitted = submission.is_some();
    if self.end.is_none() && !self.sink.poisoned() {
      for channel in Channel::ALL {
        self.feed(stream, channel, &[]);
        self.finish_channel(stream, channel);
      }
      self.close_stream(stream);
      if retain_inline
        && self.sink.memory_only()
        && self.sink.buffered_len() != 0
        && let Err(error) = self.sink.spill(stream.store().as_ref(), stream.agent())
      {
        self.sink.fail(stream.store().as_ref(), &error);
      }
      let reason = if self.lost() > 0 && reason == EndReason::SourceEnd {
        EndReason::Decode
      } else {
        reason
      };
      // The last group may have pushed the file past `Yp`: a closed result is
      // still compacted, so a reader never pays for a head nobody can use.
      self.maintain(stream);
      match self.sink.close(reason, stream.store().now_s(), submission) {
        Ok(()) => self.end = Some(reason),
        Err(error) => self.sink.fail(stream.store().as_ref(), &error),
      }
    }
    if submitted && self.sink.poisoned() {
      self.sink.discard(stream.store().as_ref());
    }
    self.facts(self.end.unwrap_or(reason))
  }

  fn facts(&self, reason: EndReason) -> Facts {
    let sink = self.sink.facts();
    let complete = self.end == Some(EndReason::SourceEnd) && !self.sink.poisoned();
    let incomplete = if complete {
      None
    } else if self.sink.poisoned() {
      Some(IncompleteReason::Disconnect)
    } else {
      Some(match reason {
        EndReason::Ceiling => IncompleteReason::Ceiling,
        EndReason::Disconnect => IncompleteReason::Disconnect,
        EndReason::Decode => IncompleteReason::Decode,
        EndReason::NodeShutdown => IncompleteReason::NodeShutdown,
        EndReason::SourceEnd => IncompleteReason::Decode,
      })
    };
    Facts {
      created_s: self.sink.created_s(),
      bytes_seen: self.folders.seen(),
      bytes_kept: sink.bytes_kept,
      total_lines: self.sequencer.last_line(),
      head_dropped: sink.head_dropped,
      partial_first_line: sink.partial_first_line,
      source_complete: complete,
      incomplete_reason: incomplete,
      exit_code: None,
      signal: None,
      duration_ms: None,
      parts: Vec::new(),
    }
  }

  pub(super) fn seen(&self) -> u64 {
    self.folders.seen()
  }

  fn lost(&self) -> u64 {
    self.folders.lost()
  }

  pub(super) fn refused(&self) -> bool {
    self.refused
  }

  pub(super) fn refuse(&mut self) {
    self.refused = true;
  }
}
