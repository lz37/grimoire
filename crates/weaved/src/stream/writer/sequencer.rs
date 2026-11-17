//! Folding and line sequencing: bytes into segments, segments into numbered lines.
//!
//! Nothing here touches a file, a buffer or a clock. `Folders` splits each channel's
//! bytes into the segments a result is stored as and owns the folded-byte counters,
//! so the inline budget and the stop threshold are both stated in terms of what it
//! emitted. `LineSequencer` decides which number a real line takes and in what order
//! the lines of two channels reach the file: the order it hands them back in is the
//! order their records belong in, so no caller sorts or renumbers.
//!
//! A number is decided only when a line is complete, which is what keeps the file a
//! monotonic run of whole lines: while one channel is inside a line, another
//! channel's finished lines wait in the queue instead of taking a number in
//! between, and every segment of one line shares that line's single number.
//!
//! Folding and counting are separate steps on purpose: a segment's bytes become
//! visible to the inline budget only when the caller accounts it, so the decision a
//! result takes between two segments of one chunk is the decision it would have
//! taken while the folder was still emitting them.

use std::collections::VecDeque;

use vfs_core::fold::{FOLD_WIDTH, Folder, Segment};

use crate::stream::store::Channel;

/// One folded continuation of a real line.
pub(super) struct Fold {
  /// The source that produced it.
  pub(super) channel: Channel,
  /// Follows its line behind the marker instead of starting a display line.
  pub(super) continuation: bool,
  /// Exactly what the folder emitted.
  pub(super) text: String,
}

impl Fold {
  #[cfg(test)]
  fn bytes(&self) -> usize {
    self.text.len()
  }
}

/// The three folders and the counters they own.
///
/// Folding is a byte-level step: it knows segments, not lines, and no other unit
/// counts folded bytes. The counters move only through [`Folders::account`], which
/// the caller runs per segment, in the order the folder emitted them.
pub(super) struct Folders {
  folders: [Folder; Channel::ALL.len()],
  /// Folded bytes the producers wrote.
  seen: u64,
  /// Bytes the folders could not decode.
  lost: u64,
}

impl Folders {
  pub(super) fn new() -> Self {
    Self {
      folders: [
        Folder::new(FOLD_WIDTH),
        Folder::new(FOLD_WIDTH),
        Folder::new(FOLD_WIDTH),
      ],
      seen: 0,
      lost: 0,
    }
  }

  /// Fold one chunk into segments, in the order the folder emitted them.
  ///
  /// The emitted segments are collected, not counted: the caller accounts each one
  /// at the point that segment's inline decision belongs, which is what keeps a
  /// chunk's per-segment thresholds identical to folding them one at a time.
  pub(super) fn fold(&mut self, channel: Channel, bytes: &[u8], out: &mut Vec<Fold>) {
    let index = channel.index();
    let mut folder = std::mem::replace(&mut self.folders[index], Folder::new(FOLD_WIDTH));
    folder.push(bytes, &mut |kind, text| {
      out.push(Fold {
        channel,
        continuation: kind == Segment::Continuation,
        text: text.to_owned(),
      });
    });
    self.folders[index] = folder;
    self.lost = self.folders.iter().map(|folder| folder.lost_bytes()).sum();
  }

  /// End of one channel: its last (unterminated) line still folds out.
  pub(super) fn finish(&mut self, channel: Channel, out: &mut Vec<Fold>) {
    let index = channel.index();
    let mut folder = std::mem::replace(&mut self.folders[index], Folder::new(FOLD_WIDTH));
    folder.finish(&mut |kind, text| {
      out.push(Fold {
        channel,
        continuation: kind == Segment::Continuation,
        text: text.to_owned(),
      });
    });
    self.folders[index] = folder;
    self.lost = self.folders.iter().map(|folder| folder.lost_bytes()).sum();
  }

  /// Count one segment's folded bytes.
  pub(super) fn account(&mut self, fold: &Fold) {
    self.seen += fold.text.len() as u64;
  }

  pub(super) fn seen(&self) -> u64 {
    self.seen
  }

  pub(super) fn lost(&self) -> u64 {
    self.lost
  }
}

/// One complete real line: its number is assigned here and never revised.
pub(super) struct Line {
  pub(super) number: u64,
  pub(super) channel: Channel,
  pub(super) segments: Vec<Fold>,
}

/// The groups that have not taken a number yet, and the numbers themselves.
pub(super) struct LineSequencer {
  /// Segments of each channel's still-open real line.
  groups: [Vec<Fold>; Channel::ALL.len()],
  /// The channel whose real line is open, if one is.
  open: Option<usize>,
  /// Finished lines of other channels, waiting for the open line to end so they
  /// can take the numbers that follow it.
  queue: VecDeque<(Channel, Vec<Fold>)>,
  /// The next line number to hand out.
  next: u64,
  /// The highest number handed out.
  last: u64,
}

impl LineSequencer {
  pub(super) fn new() -> Self {
    Self {
      groups: Default::default(),
      open: None,
      queue: VecDeque::new(),
      next: 1,
      last: 0,
    }
  }

  /// Add one segment to its channel's group, taking the open slot when this is a
  /// line's first segment.
  ///
  /// Closing the previous line of this channel is the caller's step, so the order
  /// of "close, write, count, render" stays the caller's to fix: the number a line
  /// takes is still decided at write time and never revised.
  pub(super) fn push(&mut self, fold: Fold) {
    let channel = fold.channel;
    // The number of a line is decided only when it is written, so an open line
    // can simply hold the slot: another channel's finished lines wait for it.
    if self.open.is_none() {
      self.open = Some(channel.index());
    }
    self.groups[channel.index()].push(fold);
  }

  /// Close one channel's real line: it takes a number now, or waits for the open
  /// line of another channel to end.
  pub(super) fn close(&mut self, channel: Channel, out: &mut Vec<Line>) {
    let index = channel.index();
    if self.groups[index].is_empty() {
      return;
    }
    let segments = std::mem::take(&mut self.groups[index]);
    if self.open == Some(index) {
      self.open = None;
      self.emit(channel, segments, out);
      self.drain(out);
    } else {
      // Another channel is inside a line: this one takes the numbers after it.
      self.queue.push_back((channel, segments));
    }
  }

  /// End of source: every channel closes, then everything that waited behind it.
  pub(super) fn close_all(&mut self, out: &mut Vec<Line>) {
    for channel in Channel::ALL {
      self.close(channel, out);
    }
    self.open = None;
    self.drain(out);
  }

  /// The highest number handed out; 0 when the result has no line yet.
  pub(super) fn last_line(&self) -> u64 {
    self.last
  }

  /// Bytes the segments no line has claimed are holding, so a test can watch the
  /// memory high-water mark of the pipeline.
  #[cfg(test)]
  pub(super) fn memory_bytes(&self) -> usize {
    let open: usize = self
      .groups
      .iter()
      .map(|segments| segments.iter().map(Fold::bytes).sum::<usize>())
      .sum();
    let queued: usize = self
      .queue
      .iter()
      .flat_map(|(_, segments)| segments.iter())
      .map(Fold::bytes)
      .sum();
    open + queued
  }

  /// Hand every waiting line its number, in the order it was queued.
  fn drain(&mut self, out: &mut Vec<Line>) {
    while let Some((channel, segments)) = self.queue.pop_front() {
      self.emit(channel, segments, out);
    }
  }

  /// Give one complete real line the next number and hand it to the caller.
  ///
  /// Every segment takes the same number, handed out here: the order a group
  /// leaves this unit is the order its number increases in, so the file the
  /// caller writes is a monotonic sequence of whole lines.
  fn emit(&mut self, channel: Channel, segments: Vec<Fold>, out: &mut Vec<Line>) {
    if segments.is_empty() {
      return;
    }
    let number = self.next;
    self.next += 1;
    self.last = number;
    out.push(Line {
      number,
      channel,
      segments,
    });
  }
}
