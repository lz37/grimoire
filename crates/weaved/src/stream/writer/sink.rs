//! Result storage: the buffer a foreground result lives in, the file it becomes
//! once it crosses its inline budget, and the head a rewrite gives up.
//!
//! This is the only unit that touches a `File`. A line arrives already numbered
//! and its records are rendered here in that order; what a line is, and which
//! number it takes, is decided elsewhere. A background job starts with a file
//! even before it prints one byte, so `attached` is the other way in, and the
//! only way a result can be addressable before it ends.

use std::fs::File;
use std::io::{self, BufRead, BufReader, BufWriter, Write};

use super::retention::Retention;
use super::sequencer::Line;
use super::{Start, copy_from, retained_start, temporary_path};
use crate::stream::now_s;
use crate::stream::store::{EndReason, Handle, Record, StreamStore, render_record};

/// What a caller needs to know about where the bytes ended up.
pub(super) struct SinkFacts {
  /// Bytes the result still holds: the file's size, or the buffer's.
  pub(super) bytes_kept: u64,
  /// Whole lines were dropped from the head to stay within `Y`.
  pub(super) head_dropped: bool,
  /// The first line kept is only the tail of a larger one.
  pub(super) partial_first_line: bool,
}

/// Everything a result's bytes live in, and the one place they are written.
pub(super) struct ResultSink {
  /// Everything written before the file existed, already rendered as JSONL.
  pub(super) buffered: String,
  file: Option<File>,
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
}

impl ResultSink {
  pub(super) fn new() -> Self {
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
    }
  }

  /// A background result: the file exists before the first byte does.
  pub(super) fn attached(store: &StreamStore, handle: Handle) -> io::Result<Self> {
    let written = std::fs::metadata(&handle.path).map_or(0, |meta| meta.len());
    let file = Some(store.open_append(&handle.path)?);
    Ok(Self {
      file,
      handle: Some(handle),
      written,
      ..Self::new()
    })
  }

  /// The file's identity, once this result has one.
  pub(super) fn handle(&self) -> Option<&Handle> {
    self.handle.as_ref()
  }

  /// Folded bytes the file still holds, for diagnostics.
  pub(super) fn logical(&self) -> u64 {
    self.logical
  }

  /// Physical bytes in the file, for diagnostics.
  pub(super) fn written(&self) -> u64 {
    self.written
  }

  /// Bytes the memory buffer holds, which is half of the inline condition.
  pub(super) fn buffered_len(&self) -> usize {
    self.buffered.len()
  }

  /// No file yet and still writable: the only state a spill may start from.
  pub(super) fn memory_only(&self) -> bool {
    self.file.is_none()
  }

  /// A write failed: nothing more may be written or announced.
  pub(super) fn poisoned(&self) -> bool {
    self.failed
  }

  /// Bytes the result still holds: the file's size, or the buffer's.
  pub(super) fn bytes_kept(&self) -> u64 {
    if self.file.is_some() {
      self.written
    } else {
      self.buffered.len() as u64
    }
  }

  pub(super) fn facts(&self) -> SinkFacts {
    SinkFacts {
      bytes_kept: self.bytes_kept(),
      head_dropped: self.head_dropped,
      partial_first_line: self.partial_first_line,
    }
  }

  /// Render and append one complete real line: one `write_all` per line group.
  pub(super) fn append(&mut self, line: Line) -> io::Result<()> {
    let ts = now_s();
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
  pub(super) fn spill(&mut self, store: &StreamStore, agent: &Option<String>) -> io::Result<()> {
    if self.file.is_some() {
      return Ok(());
    }
    let handle = match self.handle.clone() {
      Some(handle) => handle,
      None => {
        let handle = store.create(agent.as_deref())?;
        self.handle = Some(handle.clone());
        handle
      }
    };
    let mut file = store.open_append(&handle.path)?;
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
  pub(super) fn close(&mut self, reason: EndReason) -> io::Result<()> {
    if self.failed {
      return Err(io::Error::other("the result is no longer writable"));
    }
    // A foreground result that never crossed its inline budget has no file: its
    // buffer is the whole result, and there is nothing to close.
    let Some(file) = self.file.as_mut() else {
      return Ok(());
    };
    let record = Record::End { t: now_s(), reason };
    let text = render_record(&record)?;
    file.write_all(text.as_bytes())?;
    self.written += text.len() as u64;
    Ok(())
  }

  pub(super) fn fail(&mut self, error: &io::Error) {
    if !self.failed {
      eprintln!("weaved: stream write failed: {error}");
    }
    self.failed = true;
    self.file = None;
  }

  /// Make the file unwritable without removing it, so a test can watch a close
  /// fail: the result must stay open rather than announce a completeness it does
  /// not have.
  #[cfg(test)]
  pub(super) fn poison(&mut self) {
    self.file = None;
    self.failed = true;
  }

  /// Rewrite the file when it outgrew `Yp`, keeping its last `Y` folded bytes.
  ///
  /// Two streaming passes: the first finds where the retained part begins, the
  /// second copies from there. Nothing larger than one line is ever held in
  /// memory, and the temporary file is bounded by `Y` plus one line. A file whose
  /// stream is already closed keeps its `end` record, because the rewrite drops
  /// whatever sat behind it.
  pub(super) fn compact(
    &mut self,
    store: &StreamStore,
    retention: Retention,
    end: Option<EndReason>,
  ) -> io::Result<()> {
    if self.file.is_none() || !retention.compact_due(self.written) {
      return Ok(());
    }
    let Some(handle) = self.handle.clone() else {
      return Ok(());
    };
    let drop = self.logical.saturating_sub(retention.retain());
    let start = retained_start(&handle.path, drop)?;
    let temporary = temporary_path(&handle.path);
    let kept = {
      let source = File::open(&handle.path)?;
      let mut reader = BufReader::new(source);
      let mut writer = BufWriter::new(File::create(&temporary)?);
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
      if kept.is_some() && end.is_some() {
        let record = Record::End {
          t: now_s(),
          reason: end.unwrap_or(EndReason::SourceEnd),
        };
        writer.write_all(render_record(&record)?.as_bytes())?;
      }
      writer.flush()?;
      kept
    };
    let Some((line, partial, retained)) = kept else {
      let _ = std::fs::remove_file(&temporary);
      return Ok(());
    };
    std::fs::rename(&temporary, &handle.path)?;
    self.written = std::fs::metadata(&handle.path).map_or(0, |meta| meta.len());
    self.logical = retained;
    self.first_line = line;
    // Only whole lines make a head loss: a single line that was cut is reported
    // as `partial_first_line`, not as a dropped head.
    self.head_dropped = line > 1;
    self.partial_first_line = partial;
    // The bytes moved, so every checkpoint of this file is stale from here on.
    store.bump_generation(&handle.path);
    self.file = Some(store.open_append(&handle.path)?);
    Ok(())
  }
}
