//! Result storage: the buffer a foreground result lives in, the file it becomes
//! once it crosses its inline budget, and the head a rewrite gives up.
//!
//! This is the only unit that holds a write handle. A line arrives already
//! numbered and its records are rendered here in that order; what a line is, and
//! which number it takes, is decided elsewhere. A background job starts with a
//! file even before it prints one byte, so `attached` is the other way in, and the
//! only way a result can be addressable before it ends.
//!
//! Every byte format and every plan lives here: which records a line becomes, what
//! a rewrite keeps, where the retained part begins, and which temporary key it is
//! staged under. The adapter only creates, appends, reads, seeks, renames and
//! removes.

use std::io::{self, BufRead, Write};

use super::retention::Retention;
use super::sequencer::Line;
use crate::key::{Key, temporary_key};
use crate::port::{Append, Storage};
use crate::record::{EndReason, Record, parse_record, render_record};
use crate::store::{Handle, Store};

/// What a caller needs to know about where the bytes ended up.
pub(crate) struct SinkFacts {
  /// Bytes the result still holds: the file's size, or the buffer's.
  pub(crate) bytes_kept: u64,
  /// Whole lines were dropped from the head to stay within `Y`.
  pub(crate) head_dropped: bool,
  /// The first line kept is only the tail of a larger one.
  pub(crate) partial_first_line: bool,
}

/// Everything a result's bytes live in, and the one place they are written.
pub(crate) struct ResultSink {
  /// Everything written before the file existed, already rendered as JSONL.
  pub(crate) buffered: String,
  file: Option<Box<dyn Append>>,
  handle: Option<Handle>,
  /// Bytes in the file: what triggers a rewrite.
  written: u64,
  /// Folded bytes the file still holds, which is what `Y` bounds.
  logical: u64,
  /// `l` of the first record still in the file.
  first_line: u64,
  head_dropped: bool,
  partial_first_line: bool,
  /// A write failed: the file is no longer trustworthy.
  failed: bool,
  /// The timestamp in the persisted `meta` record, once this result has a file.
  created_s: Option<i64>,
}

impl ResultSink {
  pub(crate) fn new() -> Self {
    Self {
      buffered: String::new(),
      file: None,
      handle: None,
      written: 0,
      logical: 0,
      first_line: 1,
      head_dropped: false,
      partial_first_line: false,
      failed: false,
      created_s: None,
    }
  }

  /// A background result: the file exists before the first byte does.
  pub(crate) fn attached<S: Storage>(
    store: &Store<S>,
    handle: Handle,
    created_s: Option<i64>,
  ) -> io::Result<Self> {
    let written = store.len(&handle.key).unwrap_or(0);
    let file = Some(store.open_append(&handle.key)?);
    Ok(Self {
      file,
      handle: Some(handle),
      written,
      created_s,
      ..Self::new()
    })
  }

  /// The timestamp persisted in this result's `meta` record, once it has a file.
  pub(crate) fn created_s(&self) -> Option<i64> {
    self.created_s
  }

  /// The file's identity, once this result has one.
  pub(crate) fn handle(&self) -> Option<&Handle> {
    self.handle.as_ref()
  }

  /// Folded bytes the file still holds, for diagnostics.
  pub(crate) fn logical(&self) -> u64 {
    self.logical
  }

  /// Physical bytes in the file, for diagnostics.
  pub(crate) fn written(&self) -> u64 {
    self.written
  }

  /// Bytes the memory buffer holds, which is half of the inline condition.
  pub(crate) fn buffered_len(&self) -> usize {
    self.buffered.len()
  }

  /// No file yet and still writable: the only state a spill may start from.
  pub(crate) fn memory_only(&self) -> bool {
    self.file.is_none() && !self.failed
  }

  /// A write failed: nothing more may be written or announced.
  pub(crate) fn poisoned(&self) -> bool {
    self.failed
  }

  /// Bytes the result still holds: the file's size, or the buffer's.
  pub(crate) fn bytes_kept(&self) -> u64 {
    if self.file.is_some() {
      self.written
    } else {
      self.buffered.len() as u64
    }
  }

  pub(crate) fn facts(&self) -> SinkFacts {
    SinkFacts {
      bytes_kept: self.bytes_kept(),
      head_dropped: self.head_dropped,
      partial_first_line: self.partial_first_line,
    }
  }

  /// Render and append one complete real line: one `write_all` per line group.
  pub(crate) fn append(&mut self, line: Line, ts: i64) -> io::Result<()> {
    let mut rendered = String::new();
    for fold in line.segments {
      self.logical += fold.text.len() as u64;
      let record = Record::R {
        l: line.number,
        f: fold.continuation,
        c: line.channel,
        p: false,
        ts,
        d: fold.text,
        partial: false,
      };
      rendered.push_str(&render_record(&record)?);
    }
    if let Some(file) = self.file.as_mut() {
      file.write_all(rendered.as_bytes())?;
      self.written += rendered.len() as u64;
    } else {
      self.buffered.push_str(&rendered);
    }
    Ok(())
  }

  /// Create the file and move the buffered records into it, once.
  pub(crate) fn spill<S: Storage>(
    &mut self,
    store: &Store<S>,
    agent: &Option<String>,
  ) -> io::Result<()> {
    if self.file.is_some() {
      return Ok(());
    }
    let handle = match self.handle.clone() {
      Some(handle) => handle,
      None => {
        let (handle, created_s) = store.create_at(agent.as_deref())?;
        self.handle = Some(handle.clone());
        self.created_s = Some(created_s);
        handle
      }
    };
    let mut file = store.open_append(&handle.key)?;
    let buffered = std::mem::take(&mut self.buffered);
    if !buffered.is_empty() {
      file.write_all(buffered.as_bytes())?;
      self.written += buffered.len() as u64;
    }
    self.file = Some(file);
    Ok(())
  }

  /// Append the `end` record.
  ///
  /// The caller commits the reason only when this succeeds: a result whose close
  /// failed is open, not complete.
  pub(crate) fn close(
    &mut self,
    reason: EndReason,
    now_s: i64,
    submission: Option<String>,
  ) -> io::Result<()> {
    if self.failed {
      return Err(io::Error::other("the result is no longer writable"));
    }
    // A foreground result that never crossed its inline budget has no file: its
    // buffer is the whole result, and there is nothing to close.
    let Some(file) = self.file.as_mut() else {
      return Ok(());
    };
    let record = Record::End {
      t: now_s,
      reason,
      submission,
    };
    let text = render_record(&record)?;
    file.write_all(text.as_bytes())?;
    self.written += text.len() as u64;
    Ok(())
  }

  pub(crate) fn fail<S: Storage>(&mut self, store: &Store<S>, error: &io::Error) {
    if !self.failed {
      store.warn(&format!("stream write failed: {error}"));
    }
    self.failed = true;
    self.file = None;
  }

  /// A failed submitted foreground stream never had a usable address.
  pub(crate) fn discard<S: Storage>(&mut self, store: &Store<S>) {
    if let Some(handle) = self.handle.take()
      && let Err(error) = store.remove(&handle.key)
      && error.kind() != io::ErrorKind::NotFound
    {
      store.warn(&format!("cannot remove failed foreground result: {error}"));
    }
  }

  /// Make the file unwritable without removing it, so a test can watch a close
  /// fail: the result must stay open rather than announce a completeness it does
  /// not have.
  #[cfg(test)]
  pub(crate) fn poison(&mut self) {
    self.file = None;
    self.failed = true;
  }

  /// Rewrite the file when it outgrew `Yp`, keeping its last `Y` folded bytes.
  ///
  /// Only folded bytes are retained, so JSONL overhead can carry the file past
  /// `Yp` while every folded byte still fits `Y`: there is nothing to drop then,
  /// and the file is left exactly as written. When there is excess, two streaming
  /// passes follow: the first finds where the retained part begins, the second
  /// copies from there. Nothing larger than one line is ever held in memory, and
  /// the temporary file is bounded by `Y` plus one line. Compaction happens before
  /// writing the final closing record.
  pub(crate) fn compact<S: Storage>(
    &mut self,
    store: &Store<S>,
    retention: Retention,
  ) -> io::Result<()> {
    if self.file.is_none() || !retention.compact_due(self.written) {
      return Ok(());
    }
    let Some(handle) = self.handle.clone() else {
      return Ok(());
    };
    let drop = self.logical.saturating_sub(retention.retain());
    // JSONL overhead is not retained output: a file can pass `Yp` while every
    // folded byte still fits `Y`. There is nothing to drop then, so nothing is
    // rewritten — a rewrite here would drop a line that was never excess.
    if drop == 0 {
      return Ok(());
    }
    let start = retained_start(store, &handle.key, drop)?;
    let temporary = temporary_key(&handle.key);
    let kept = {
      let mut reader = store.open_source(&handle.key)?;
      let mut writer = store.storage().replace(&temporary)?;
      // The meta record is the file's identity: it is always kept.
      let mut meta = String::new();
      reader.read_line(&mut meta)?;
      writer.write_all(meta.as_bytes())?;
      let meta_len = meta.len() as u64;
      let kept = match start {
        Start::Group { offset, line } => {
          let (retained, _) = copy_from(&mut reader, &mut writer, offset, meta_len, false)?;
          Some((line, false, retained))
        }
        Start::Segments { offset, line } => {
          let (retained, _) = copy_from(&mut reader, &mut writer, offset, meta_len, true)?;
          Some((line, true, retained))
        }
        Start::Nothing => None,
      };
      writer.flush()?;
      kept
    };
    let Some((line, partial, retained)) = kept else {
      let _ = store.storage().remove(&temporary);
      return Ok(());
    };
    store.storage().rename(&temporary, &handle.key)?;
    self.written = store.len(&handle.key).unwrap_or(0);
    self.logical = retained;
    self.first_line = line;
    // Only whole lines make a head loss: a single line that was cut is reported
    // as `partial_first_line`, not as a dropped head.
    self.head_dropped = line > 1;
    self.partial_first_line = partial;
    // The bytes moved, so every checkpoint of this file is stale from here on.
    store.bump_generation(&handle.key);
    // The original handle now addresses the unlinked file. Never report a seal
    // written through it if the replacement cannot be opened for appending.
    match store.open_append(&handle.key) {
      Ok(file) => self.file = Some(file),
      Err(error) => self.fail(store, &error),
    }
    Ok(())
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
fn retained_start<S: Storage>(store: &Store<S>, key: &Key, drop: u64) -> io::Result<Start> {
  let mut reader = store.open_source(key)?;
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
    offset: segment_at(store, key, start, remaining)?,
    line: group_line,
  })
}

/// The offset of the first segment in the group at `start` whose tail is within
/// `keep` bytes.
fn segment_at<S: Storage>(store: &Store<S>, key: &Key, start: u64, keep: u64) -> io::Result<u64> {
  let mut reader = store.open_source(key)?;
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
