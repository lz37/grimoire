//! The rules one result is written under, derived once from the caller's request
//! and the namespace's limits.
//!
//! Every threshold the writer compares against is computed here: the inline budget
//! (`X`), the retention budget (`Y`), the size that triggers a rewrite (`Yp`) and
//! the stop threshold (`D`). Nothing below re-reads the request, so a caller that
//! asks for a gigabyte is corrected in one place instead of at three call sites.

use sigil_protocol::rpc::shared::DEFAULT_RESULT_BYTES;
use vfs_core::fold::FOLD_WIDTH;

use crate::limits::Limits;

/// The rules one result is written under, derived once from the caller's request
/// and the namespace's limits.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Retention {
  /// Inline budget (`X`): below this a foreground result never touches storage.
  inline: usize,
  /// Folded bytes the file keeps (`Y`).
  retain: u64,
  /// Physical size that triggers a rewrite (`Yp`).
  compact_at: u64,
  /// Folded bytes that cancel the producer (`D`).
  discard: u64,
}

impl Retention {
  /// The one place a caller's `max_bytes` becomes a rule.
  pub(crate) fn for_request(requested: u64, limits: &Limits) -> Self {
    let inline = if usable(requested, limits) {
      usize::try_from(requested).unwrap_or(usize::MAX)
    } else {
      let fallback = DEFAULT_RESULT_BYTES
        .min(limits.retain.saturating_sub(1))
        .max((4 * FOLD_WIDTH) as u64 + 1);
      usize::try_from(fallback).unwrap_or(usize::MAX)
    };
    Self {
      inline,
      retain: limits.retain,
      compact_at: limits.compact_at,
      discard: limits.discard,
    }
  }

  /// The inline budget this result actually enforces.
  pub(crate) fn inline(&self) -> usize {
    self.inline
  }

  /// Folded bytes the file keeps, which is what `Y` bounds.
  pub(crate) fn retain(&self) -> u64 {
    self.retain
  }

  /// The inline budget is crossed: a result past it has to exist as a file from
  /// here on. The buffer length is checked too, because a chunk of one-byte lines
  /// renders to several times its size in records and the budget must still bound
  /// what is held.
  pub(crate) fn crossed_inline(&self, seen: u64, buffered: usize) -> bool {
    seen > self.inline as u64 || buffered > self.inline
  }

  /// The stop threshold: the producer is cancelled, and reported once.
  pub(crate) fn crossed_ceiling(&self, seen: u64) -> bool {
    seen > self.discard
  }

  /// The file outgrew `Yp`: one rewrite is due.
  pub(crate) fn compact_due(&self, written: u64) -> bool {
    written > self.compact_at
  }
}

/// Whether a caller-supplied inline budget is usable; the one implementation
/// behind `valid_budget`.
pub(crate) fn usable(requested: u64, limits: &Limits) -> bool {
  let floor = (4 * FOLD_WIDTH) as u64;
  requested > floor && requested < limits.retain
}
