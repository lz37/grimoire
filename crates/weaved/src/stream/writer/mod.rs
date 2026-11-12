//! The write half of a result: memory first, then a file, then a truncated head.
//!
//! One result is one [`Stream`], shared by every producer of that result — both
//! pipes of a foreground command, both pipes of a background job, later the
//! content blocks of an MCP call. The state behind one mutex gives the properties
//! the rest of the node relies on:
//!
//! * **Memory first.** A result whose folded output stays within its inline
//!   budget (`X`) never touches the disk and never gets an id: the buffer *is* the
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
//! only writer of a file. `Parts` drives them in one fixed order — fold, sequence,
//! render, spill, compact — and owns the lock and the lifecycle.

mod retention;
mod sequencer;
mod sink;
mod tail;

use std::fs::File;
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use sigil_protocol::rpc::result::{Facts, IncompleteReason};

use self::retention::Retention;
use self::sequencer::{Fold, Folders, Line, LineSequencer};
use self::sink::ResultSink;
pub use self::tail::Tail;
use self::tail::TailWindow;
#[cfg(test)]
use crate::fold::{CONTINUATION, FOLD_WIDTH};
#[cfg(test)]
use crate::stream::now_s;
#[cfg(test)]
use crate::stream::read;
use crate::stream::store::{
  Channel, EndReason, Handle, Limits, Record, StreamStore, parse_record, render_record,
};
use crate::sync::lock;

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
pub struct Stream {
  parts: Mutex<Parts>,
  store: Arc<StreamStore>,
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
  /// The stop threshold was already reported.
  refused: bool,
  /// Segments and lines the units handed back, reused so a chunk does not
  /// allocate for them.
  folds: Vec<Fold>,
  lines: Vec<Line>,
}

impl std::fmt::Debug for Stream {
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

impl Stream {
  /// A foreground result: buffered in memory until it crosses the budget.
  pub fn foreground(store: Arc<StreamStore>, agent: Option<String>, max_bytes: u64) -> Arc<Self> {
    let retention = Retention::for_request(max_bytes, store.limits());
    Arc::new(Self {
      parts: Mutex::new(Parts::new(retention)),
      store,
      agent,
      retention,
    })
  }

  /// A background result: the file exists before the first byte does.
  pub fn attach(store: Arc<StreamStore>, handle: Handle, max_bytes: u64) -> io::Result<Arc<Self>> {
    let retention = Retention::for_request(max_bytes, store.limits());
    let agent = handle.agent.clone();
    let parts = Parts::attached(&store, handle, retention)?;
    Ok(Arc::new(Self {
      parts: Mutex::new(parts),
      store,
      agent,
      retention,
    }))
  }

  /// Allocate a result and start it spilled, which is what a background job and
  /// any result that must be addressable before it ends both need.
  #[cfg(test)]
  pub fn create(
    store: Arc<StreamStore>,
    agent: Option<String>,
    max_bytes: u64,
  ) -> io::Result<Arc<Self>> {
    let handle = store.create(agent.as_deref())?;
    Self::attach(store, handle, max_bytes)
  }

  /// The model-visible id, once this result has a file.
  pub fn id(&self) -> Option<String> {
    lock(&self.parts)
      .sink
      .handle()
      .map(|handle| handle.id.clone())
  }

  /// The file behind this result, once it has one.
  pub fn path(&self) -> Option<PathBuf> {
    lock(&self.parts)
      .sink
      .handle()
      .map(|handle| handle.path.clone())
  }

  /// The store a spill allocates from and a compaction rewrites into.
  fn store(&self) -> &StreamStore {
    self.store.as_ref()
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
    let mut parts = lock(&self.parts);
    parts.finish(self, reason)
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
  #[cfg(test)]
  pub fn page(&self, selector: &[String], max_bytes: usize) -> io::Result<read::Page> {
    let path = self
      .path()
      .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "this result has no file"))?;
    let page = read::page(&self.store, &path, selector, max_bytes)?;
    self.store.touch(&path);
    Ok(page)
  }
}

impl Parts {
  fn new(retention: Retention) -> Self {
    Self {
      folders: Folders::new(),
      sequencer: LineSequencer::new(),
      tail: TailWindow::new(retention.inline()),
      sink: ResultSink::new(),
      end: None,
      refused: false,
      folds: Vec::new(),
      lines: Vec::new(),
    }
  }

  /// The state of a result whose file already exists.
  fn attached(store: &StreamStore, handle: Handle, retention: Retention) -> io::Result<Self> {
    Ok(Self {
      sink: ResultSink::attached(store, handle)?,
      ..Self::new(retention)
    })
  }

  /// One chunk through the pipeline.
  ///
  /// The guards are the state half of the old single guard: a closed or poisoned
  /// result absorbs nothing, and the verdict half stays in [`Stream::write`],
  /// which is the only caller that returns one.
  fn write(&mut self, stream: &Stream, channel: Channel, bytes: &[u8]) {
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
  fn feed(&mut self, stream: &Stream, channel: Channel, bytes: &[u8]) {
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
      self.append();
    }
    // The chunk's own inline decision, then its compaction: a spill that failed
    // here already poisoned the sink, and the old code skipped the compaction in
    // that case.
    if let Some(error) = self.inline_spill(stream) {
      self.sink.fail(&error);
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
  fn segment(&mut self, stream: &Stream, fold: Fold) {
    let channel = fold.channel;
    if !fold.continuation {
      self.sequencer.close(channel, &mut self.lines);
      self.append();
    }
    self.folders.account(&fold);
    self.tail.push(&fold);
    self.sequencer.push(fold);
    // A segment's inline decision: a failure poisons the sink and the chunk keeps
    // being consumed, exactly as the old per-segment check did.
    if let Some(error) = self.inline_spill(stream) {
      self.sink.fail(&error);
    }
  }

  /// The inline decision: a result that crossed `X` has to exist as a file from
  /// here on. One place compares, and the failure is handed back rather than
  /// applied because the callers differ in what follows it: a segment carries on,
  /// a chunk returns.
  fn inline_spill(&mut self, stream: &Stream) -> Option<io::Error> {
    if self.sink.memory_only()
      && stream
        .retention()
        .crossed_inline(self.folders.seen(), self.sink.buffered_len())
      && let Err(error) = self.sink.spill(stream.store(), stream.agent())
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
  fn append(&mut self) {
    for line in self.lines.drain(..) {
      if let Err(error) = self.sink.append(line) {
        self.sink.fail(&error);
      }
    }
  }

  /// One compaction attempt: maintenance, so a failure is reported and every byte
  /// the file already has stays there.
  fn maintain(&mut self, stream: &Stream) {
    if let Err(error) = self
      .sink
      .compact(stream.store(), stream.retention(), self.end)
    {
      eprintln!("weaved: stream compaction failed: {error}");
    }
  }

  /// Finish one channel's folder: its last (unterminated) line still folds out,
  /// and its segments take the same steps a chunk's segments take.
  fn finish_channel(&mut self, stream: &Stream, channel: Channel) {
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
  fn close_stream(&mut self) {
    self.sequencer.close_all(&mut self.lines);
    self.append();
  }

  /// Idempotent close: each channel's empty chunk and folder flush, then the last
  /// lines, then one compaction, then `end` **only** if the record landed.
  ///
  /// An empty chunk is still a chunk: the old `feed(channel, &[])` took one inline
  /// decision and one compaction per channel before that channel's folder flush,
  /// and the lines `close_stream` writes take neither.
  fn finish(&mut self, stream: &Stream, reason: EndReason) -> Facts {
    if self.end.is_none() {
      for channel in Channel::ALL {
        self.feed(stream, channel, &[]);
        self.finish_channel(stream, channel);
      }
      self.close_stream();
      let reason = if self.lost() > 0 && reason == EndReason::SourceEnd {
        EndReason::Decode
      } else {
        reason
      };
      // The last group may have pushed the file past `Yp`: a closed result is
      // still compacted, so a reader never pays for a head nobody can use.
      self.maintain(stream);
      match self.sink.close(reason) {
        Ok(()) => self.end = Some(reason),
        Err(error) => self.sink.fail(&error),
      }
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

  fn seen(&self) -> u64 {
    self.folders.seen()
  }

  fn lost(&self) -> u64 {
    self.folders.lost()
  }

  fn refused(&self) -> bool {
    self.refused
  }

  fn refuse(&mut self) {
    self.refused = true;
  }
}

/// Where the retained part of a rewritten file begins.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Start {
  /// A whole real line begins at `offset`.
  Group { offset: u64, line: u64 },
  /// Only the tail of one real line fits, so the first segment kept is marked
  /// `partial`.
  Segments { offset: u64, line: u64 },
  /// The file holds no whole line at all.
  Nothing,
}

/// Find where the last `retain` folded bytes begin.
///
/// `drop` is how many folded bytes have to go. The walk counts whole lines first;
/// only when one line alone holds more than `drop` does it fall back to segment
/// offsets inside that line.
fn retained_start(path: &Path, drop: u64) -> io::Result<Start> {
  let file = File::open(path)?;
  let mut reader = BufReader::new(file);
  let mut offset = 0u64;
  let mut line = String::new();
  let mut current: Option<u64> = None;
  let mut dropped = 0u64;
  let mut last: Option<(u64, u64, u64)> = None;
  loop {
    line.clear();
    let read = reader.read_line(&mut line)?;
    if read == 0 {
      break;
    }
    if let Some(Record::R { l, d, .. }) = parse_record(line.trim_end_matches(['\n', '\r'])) {
      if current != Some(l) {
        if let Some((_, _, size)) = last.take() {
          dropped += size;
          if dropped >= drop {
            return Ok(Start::Group { offset, line: l });
          }
        }
        last = Some((offset, l, d.len() as u64));
        current = Some(l);
      } else if let Some(group) = last.as_mut() {
        group.2 += d.len() as u64;
      }
    }
    offset += read as u64;
  }
  let Some((start, group_line, _)) = last else {
    return Ok(Start::Nothing);
  };
  // One line holds everything that is left: keep its tail, segment by segment.
  let remaining = drop.saturating_sub(dropped);
  Ok(Start::Segments {
    offset: segment_at(path, start, remaining)?,
    line: group_line,
  })
}

/// The offset of the first segment in the group at `start` whose tail is within
/// `keep` bytes.
fn segment_at(path: &Path, start: u64, keep: u64) -> io::Result<u64> {
  let file = File::open(path)?;
  let mut reader = BufReader::new(file);
  let mut offset = 0u64;
  let mut line = String::new();
  let mut accumulated = 0u64;
  loop {
    line.clear();
    let read = reader.read_line(&mut line)?;
    if read == 0 {
      return Ok(start);
    }
    if offset < start {
      offset += read as u64;
      continue;
    }
    if let Some(Record::R { d, .. }) = parse_record(line.trim_end_matches(['\n', '\r'])) {
      // Stop at the first segment whose suffix fits: the one before it would
      // still hold more than the budget.
      if accumulated >= keep {
        return Ok(offset);
      }
      accumulated += d.len() as u64;
    }
    offset += read as u64;
  }
}

/// Copy one file from `offset`, keeping the record that straddles it.
///
/// `consumed` starts after the `meta` line, because `offset` is an absolute file
/// position: starting at zero would silently shift every comparison by the meta
/// record's length. A record that starts before `offset` and ends after it is kept
/// (not skipped) and rewritten as the first segment of a partial line.
fn copy_from<R: BufRead, W: Write>(
  reader: &mut R,
  writer: &mut W,
  offset: u64,
  meta_len: u64,
  force_partial: bool,
) -> io::Result<(u64, bool)> {
  let mut consumed = meta_len;
  let mut retained = 0u64;
  let mut first = true;
  let mut line = String::new();
  loop {
    line.clear();
    let read = reader.read_line(&mut line)?;
    if read == 0 {
      return Ok((retained, false));
    }
    if consumed + read as u64 <= offset {
      consumed += read as u64;
      continue;
    }
    // A group boundary keeps its first record as it is; a segment boundary means
    // the line began before the kept part, so its first record must say so.
    let straddles = force_partial || consumed < offset;
    match parse_record(line.trim_end_matches(['\n', '\r'])) {
      Some(Record::R { l, c, p, ts, d, .. }) => {
        if first && straddles {
          let record = Record::R {
            l,
            f: false,
            c,
            p,
            ts,
            d: d.clone(),
            partial: true,
          };
          writer.write_all(render_record(&record)?.as_bytes())?;
          retained += d.len() as u64;
          first = false;
        } else {
          writer.write_all(line.as_bytes())?;
          retained += d.len() as u64;
          first = false;
        }
      }
      _ => writer.write_all(line.as_bytes())?,
    }
    consumed += read as u64;
  }
}

fn temporary_path(path: &Path) -> PathBuf {
  let mut name = path
    .file_name()
    .map(|name| name.to_owned())
    .unwrap_or_default();
  name.push(".tmp");
  path.with_file_name(name)
}

/// Cut a rendered tail down to `cap` bytes, on a real-line boundary.
fn trim_from_the_front(text: &mut String, cap: usize) {
  if text.len() <= cap {
    return;
  }
  let mut cut = text.len() - cap;
  while cut < text.len() && !text.is_char_boundary(cut) {
    cut += 1;
  }
  // A suffix has to start at a real line, not in the middle of a folded one: the
  // first line break at or after the cut is that boundary.
  match text[cut..].find('\n') {
    Some(index) => {
      cut += index + 1;
      text.drain(..cut);
    }
    // One line bigger than the whole budget: keep its tail as it is.
    None => {
      text.drain(..cut);
    }
  }
}

/// Drop the oldest line of one tail, and report how many bytes that freed.
fn trim_one_line(text: &mut String) -> usize {
  match text.find('\n') {
    Some(index) => {
      text.drain(..index + 1);
      index + 1
    }
    None => {
      let mut cut = text.len() / 2;
      while cut > 0 && !text.is_char_boundary(cut) {
        cut -= 1;
      }
      text.drain(..cut);
      cut
    }
  }
}

#[cfg(test)]
mod tests;
