//! Bounded program-data construction for filesystem and search answers.
//!
//! Program data is built from the same facts the display document is rendered
//! from, before folding or paging. It is capped at `MAX_PROGRAM_BYTES`, and an
//! answer that crosses its budget carries no partial value: `ProgramData::limit()`
//! says only that the requested whole value did not fit. Normal display calls
//! never construct any of this.

use serde::Serialize;
use serde_json::Value;
use sigil_protocol::rpc::shared::{MAX_PROGRAM_BYTES, ProgramData, encoded_size};

/// One array of program rows, bounded before each row is materialised.
pub(crate) struct ProgramItems {
  limit: u64,
  used: u64,
  over: bool,
  items: Vec<Value>,
}

/// Where one file's rows start, so a file that turns out not to be text can
/// discard its rows without disturbing earlier files.
pub(crate) struct ProgramCheckpoint {
  items: usize,
  used: u64,
  over: bool,
}

impl ProgramItems {
  /// Start an array bounded by `max_bytes`, capped at `MAX_PROGRAM_BYTES`.
  pub(crate) fn new(max_bytes: u64) -> Self {
    let limit = max_bytes.min(MAX_PROGRAM_BYTES);
    Self {
      limit,
      used: 0,
      over: limit == 0,
      items: Vec::new(),
    }
  }

  /// True once the rows cannot fit the budget.
  pub(crate) fn is_over(&self) -> bool {
    self.over
  }

  /// Remember the state before one file so its rows can be rolled back.
  pub(crate) fn checkpoint(&self) -> ProgramCheckpoint {
    ProgramCheckpoint {
      items: self.items.len(),
      used: self.used,
      over: self.over,
    }
  }

  /// Discard every row added after `checkpoint`.
  pub(crate) fn rollback(&mut self, checkpoint: ProgramCheckpoint) {
    self.items.truncate(checkpoint.items);
    self.used = checkpoint.used;
    self.over = checkpoint.over;
  }

  /// True when `item` fits the remaining budget without cloning it into a
  /// JSON value first.
  pub(crate) fn fits<T: Serialize + ?Sized>(&mut self, item: &T) -> bool {
    self.item_cost(item).is_some()
  }

  fn item_cost<T: Serialize + ?Sized>(&mut self, item: &T) -> Option<u64> {
    if self.over {
      return None;
    }
    let separator = u64::from(!self.items.is_empty());
    let size = (self.limit - self.used)
      .checked_sub(separator)
      .and_then(|remaining| encoded_size(item, remaining));
    self.over = size.is_none();
    size.map(|bytes| bytes + separator)
  }

  /// Append one row if the array stays inside its budget.
  ///
  /// The row is measured while borrowing it, so an oversized row is refused
  /// before any of its strings are cloned into a JSON value. Returns `false`
  /// when the budget is exhausted; later pushes are no-ops.
  pub(crate) fn push<T: Serialize + ?Sized>(&mut self, item: &T) -> bool {
    let Some(cost) = self.item_cost(item) else {
      return false;
    };
    let Ok(value) = serde_json::to_value(item) else {
      self.over = true;
      return false;
    };
    self.items.push(value);
    self.used += cost;
    true
  }

  /// The collected rows, or `None` when the array crossed its budget.
  pub(crate) fn into_items(self) -> Option<Vec<Value>> {
    (!self.over).then_some(self.items)
  }
}

/// Finish a program object from collected rows.
///
/// The final `ProgramData::bounded` call measures the complete wrapper, so a
/// row array that fit by itself while the wrapper crossed the budget still
/// answers `limit` rather than a truncated value.
pub(crate) fn finish_object(
  items: ProgramItems,
  max_bytes: u64,
  build: impl FnOnce(Vec<Value>) -> Value,
) -> ProgramData {
  match items.into_items() {
    Some(rows) => ProgramData::bounded(build(rows), max_bytes),
    None => ProgramData::limit(),
  }
}
