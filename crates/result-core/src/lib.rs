//! One result core for the node and the host: JSONL records, ids, retention,
//! paging and janitor decisions.
//!
//! The crate is the single implementation of what a stored result *is*: the
//! `meta`/`r`/`end` records and their byte format, the `<epoch>-<counter>` id and
//! its agent prefix, the folding of bytes into numbered real lines, the in-memory
//! tail, the `Y`/`Yp`/`D` thresholds, the paged read with its checkpoints, the
//! `Facts` a caller reads, and the idle/absolute/quota sweep decisions. A native
//! node and a WASM host adapter both drive this code; neither may keep a second
//! copy of any of it.
//!
//! The crate is pure in the sense that matters here: it owns no directory, opens
//! no file by name, reads no clock, spawns nothing and awaits nothing. Every byte
//! reaches it through [`Storage`] — a synchronous, opaque-key port whose keys are
//! flat names the core itself builds — and every wall-clock value comes from
//! [`Host`]. Formats and plans (what record to write, where to seek, what to copy,
//! what to delete) are decided here; an adapter only performs the I/O and reports
//! failure.

use std::sync::{Mutex, MutexGuard};

mod janitor;
mod key;
mod limits;
mod port;
mod read;
mod record;
mod store;
#[cfg(any(test, target_arch = "wasm32"))]
mod wasm;
mod writer;

pub use janitor::{SweepReport, seal, sweep};
pub use key::{Key, agent_prefix, base36, is_id};
pub use limits::{
  CHECKPOINT_LINES, DEFAULT_COMPACT_BYTES, DEFAULT_DISCARD_BYTES, DEFAULT_IDLE_TTL_MS,
  DEFAULT_MAX_LIFETIME_MS, DEFAULT_QUOTA_BYTES, DEFAULT_RETAIN_BYTES, DEFAULT_SWEEP_INTERVAL_MS,
  Limits,
};
pub use port::{Append, Entry, Host, Source, Storage};
pub use read::Page;
pub use record::{
  Channel, EndReason, FORMAT_VERSION, Record, parse_record, render_record, write_record,
};
pub use store::{Checkpoints, FileInfo, Handle, Store};
pub use writer::{GROUP_BYTES, Stream, Tail, Verdict, valid_budget};

/// A poisoned lock still holds a valid record, so recovering the guard is better
/// than failing a request over somebody else's panic.
pub(crate) fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
  value
    .lock()
    .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod test_support;

#[cfg(test)]
mod tests {
  /// The core owns result bytes and rules, not a platform.
  ///
  /// `lib.rs` is not scanned: this test lives in it, so it necessarily spells
  /// the names it forbids, and `test_support.rs` is the test-only adapter that
  /// has to reach a filesystem-shaped state to prove it.
  #[test]
  fn the_core_depends_on_no_platform_edge() {
    let sources = [
      ("key.rs", include_str!("key.rs")),
      ("limits.rs", include_str!("limits.rs")),
      ("port.rs", include_str!("port.rs")),
      ("read.rs", include_str!("read.rs")),
      ("record.rs", include_str!("record.rs")),
      ("store.rs", include_str!("store.rs")),
      ("janitor.rs", include_str!("janitor.rs")),
      ("writer/mod.rs", include_str!("writer/mod.rs")),
      ("writer/parts.rs", include_str!("writer/parts.rs")),
      ("writer/retention.rs", include_str!("writer/retention.rs")),
      ("writer/sequencer.rs", include_str!("writer/sequencer.rs")),
      ("writer/sink.rs", include_str!("writer/sink.rs")),
      ("writer/tail.rs", include_str!("writer/tail.rs")),
    ];
    for (name, source) in sources {
      for forbidden in [
        "std::fs",
        "std::net",
        "std::time",
        "std::thread",
        "std::process",
        "std::env",
        "tokio",
        "async fn",
        ".await",
        "crate::fs",
        "crate::exec",
        "crate::job",
        "crate::shell",
        "crate::mcp",
        "crate::lsp",
        "weaved",
        "dsh",
        "crate::wasm",
        "super::wasm",
      ] {
        assert!(
          !source.contains(forbidden),
          "{name} contains {forbidden}; result-core must stay free of a platform, clocks and async"
        );
      }
    }
  }
}
