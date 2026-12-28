//! Reclaiming results: idle, too old, or over quota.
//!
//! Three rules, all of them about not breaking a reader:
//!
//! * **Only closed files are ever deleted.** A file without an `end` record is one
//!   a command is still writing; deleting it would truncate a live result at a
//!   random point. Idle, absolute age and quota all begin with that check.
//! * **A failed removal frees nothing.** The report counts a file only once the
//!   removal succeeded, so a permission error cannot make the next sweep believe
//!   there is room that does not exist. One failure never stops the rest.
//! * **A restart seals what it inherits.** A file with no `end` record at startup
//!   is a result whose producer died with the previous process; it is closed with
//!   `node-shutdown`, at the one moment nothing can still be writing it, so a
//!   reader never sees an open file from a previous life.
//!
//! The idle clock is the file's own modification time, which a read slides
//! ([`Store::touch`]): a result someone keeps reading stays, and one nobody opens
//! expires. The absolute lifetime starts at the `meta` record and cannot be slid at
//! all, so a result cannot be kept alive for ever by reading it. Both spans are
//! measured in milliseconds against the injected clock; the decision, not the
//! scheduling, is this module's.

use std::io::{self, Write};

use crate::port::Storage;
use crate::record::{EndReason, Record, render_record};
use crate::store::{FileInfo, Store};

/// What one sweep did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SweepReport {
  /// Bytes the namespace actually lost.
  pub freed: u64,
  /// Files removed.
  pub removed: u32,
  /// Files the sweep wanted to remove and could not.
  pub failed: u32,
}

/// Close every file a previous process left open.
pub fn seal<S: Storage>(store: &Store<S>) -> io::Result<u32> {
  let now = store.now_s();
  let mut sealed = 0;
  for file in store.scan()? {
    if file.closed {
      continue;
    }
    let record = Record::End {
      t: now,
      reason: EndReason::NodeShutdown,
      submission: None,
    };
    let text = render_record(&record)?;
    let mut handle = store.open_append(&file.key)?;
    handle.write_all(text.as_bytes())?;
    sealed += 1;
  }
  Ok(sealed)
}

/// One sweep: idle and absolute lifetime first, then the quota.
pub fn sweep<S: Storage>(store: &Store<S>, now_ms: i64) -> io::Result<SweepReport> {
  let limits = store.limits();
  let mut report = SweepReport::default();
  let mut files = store.scan()?;
  let mut kept: Vec<FileInfo> = Vec::with_capacity(files.len());
  for file in files.drain(..) {
    let idle = span_since(now_ms, file.modified_ms) > limits.idle_ttl_ms;
    let aged = age(now_ms, &file) > limits.max_lifetime_ms;
    if (idle || aged) && file.closed {
      match store.remove(&file.key) {
        Ok(bytes) => {
          report.freed += bytes;
          report.removed += 1;
          continue;
        }
        Err(_) => report.failed += 1,
      }
    }
    kept.push(file);
  }

  // The quota is a disk safety valve, so it goes by the oldest creation time and
  // still never touches an open file.
  let mut total: u64 = kept.iter().map(|file| file.bytes).sum();
  kept.sort_by_key(|file| file.created_s);
  for file in kept {
    if total <= limits.quota {
      break;
    }
    if !file.closed {
      continue;
    }
    match store.remove(&file.key) {
      Ok(bytes) => {
        total = total.saturating_sub(file.bytes.max(bytes));
        report.freed += bytes;
        report.removed += 1;
      }
      Err(_) => report.failed += 1,
    }
  }
  Ok(report)
}

/// How long ago one file was created, from its `meta` record.
///
/// A file whose meta time could not be read falls back to its modification time,
/// which can only make it expire sooner than the absolute lifetime says — and it
/// can never be deleted unless it is closed.
fn age(now_ms: i64, file: &FileInfo) -> u64 {
  if file.created_s > 0 {
    let created_ms = file.created_s.saturating_mul(1000);
    return span_since(now_ms, created_ms);
  }
  span_since(now_ms, file.modified_ms)
}

/// Milliseconds between `then` and `now`, never negative.
fn span_since(now_ms: i64, then_ms: i64) -> u64 {
  u64::try_from(now_ms.saturating_sub(then_ms)).unwrap_or(0)
}

#[cfg(test)]
mod tests;
