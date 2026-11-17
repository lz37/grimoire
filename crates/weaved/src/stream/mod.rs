//! Native result storage: the node's adapter over `result-core`.
//!
//! Everything a result *is* — the JSONL records, ids, folding, the tail, the
//! `Y`/`Yp`/`D` thresholds, paging and the sweep decisions — lives in
//! `result-core`. This module owns only what a node has and the core may not: a
//! directory, real files, the process clock, the janitor's Tokio task, and the
//! conversion between the core's opaque keys and `PathBuf`s.
//!
//! `StreamStore` and `Stream` are the same names the rest of the node already
//! used: they are the core's types over [`FsStorage`], so a caller cannot tell
//! whether a page, a fact or a sweep was decided in the core or here.

pub mod janitor;
pub mod native;

pub use native::{FsStorage, open_store};
pub use result_core::{
  Channel, DEFAULT_PAGE_BYTES, EndReason, GROUP_BYTES, Tail, Verdict, valid_budget,
};
use result_core::{Store, Stream as CoreStream};

/// Every result this node has stored, one JSONL file each.
pub type StreamStore = Store<FsStorage>;

/// One result, over this node's storage.
pub type Stream = CoreStream<FsStorage>;

/// The one thing a `PathBuf` is still needed for: a test that has to assert a
/// result file exists. Nothing on the node's result path uses a path any more —
/// the core addresses files by opaque key.
#[cfg(test)]
pub trait NativeStream {
  /// The file behind this result, once it has one.
  fn path(&self) -> Option<std::path::PathBuf>;
}

#[cfg(test)]
impl NativeStream for Stream {
  fn path(&self) -> Option<std::path::PathBuf> {
    native::stream_path(self)
  }
}
