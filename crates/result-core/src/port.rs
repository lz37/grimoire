//! The synchronous storage port and the platform inputs the core may not read.
//!
//! A key is opaque: an adapter maps it into whatever namespace it owns (a node
//! directory, a host directory behind a WASM boundary) and never parses it. The
//! operations are the ones the core's plans actually need — create, replace,
//! append, sequential read with a seek, size, atomic rename, remove, touch and a
//! listing — so an adapter is thin by construction and cannot grow a second copy
//! of fold, selector, retention or paging logic.
//!
//! Two things a platform has and the core does not are injected here as well: the
//! wall clock, in milliseconds since the Unix epoch, and one place to report a
//! failed write or rewrite. Nothing else crosses the boundary.

use std::io::{self, BufRead, Seek, Write};

use crate::Key;

/// One file an adapter listed: its key, its size, and when it was last written.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Entry {
  pub key: Key,
  pub bytes: u64,
  /// The file's own modification time, in milliseconds since the Unix epoch.
  pub modified_ms: i64,
}

/// One file opened for appending.
///
/// `sync` is the durability point before a rename: an adapter that cannot promise
/// it may leave the default, and the core's plans still run.
pub trait Append: Write + Send {
  fn sync(&mut self) -> io::Result<()>;
}

/// One file opened for sequential reading, starting wherever the caller seeks.
pub trait Source: BufRead + Seek + Send {}

impl<T: BufRead + Seek + Send> Source for T {}

/// Every file operation the core's formats and plans need.
pub trait Storage: Send + Sync {
  /// Namespace of the adapter's owner encoding. Changing this keeps old files
  /// visible to cleanup, but not to lookups under a different ownership rule.
  fn owner_namespace(&self) -> &str {
    ""
  }

  /// Create a file that must not exist yet, and open it for appending.
  fn create(&self, key: &Key) -> io::Result<Box<dyn Append>>;
  /// Create or truncate a file, and open it for writing.
  ///
  /// This is how a rewrite stages its temporary file and how the epoch record is
  /// replaced; the plan that follows is the core's.
  fn replace(&self, key: &Key) -> io::Result<Box<dyn Append>>;
  /// Open an existing file for appending.
  fn append(&self, key: &Key) -> io::Result<Box<dyn Append>>;
  /// Open an existing file for reading.
  fn open(&self, key: &Key) -> io::Result<Box<dyn Source>>;
  /// The size of one file in bytes.
  fn len(&self, key: &Key) -> io::Result<u64>;
  /// Atomically replace `to` with `from`.
  fn rename(&self, from: &Key, to: &Key) -> io::Result<()>;
  /// Remove one file.
  fn remove(&self, key: &Key) -> io::Result<()>;
  /// Slide one file's idle clock.
  fn touch(&self, key: &Key) -> io::Result<()>;
  /// Every file in the namespace, in any order.
  fn scan(&self) -> io::Result<Vec<Entry>>;
}

/// The platform inputs the core consumes instead of reading them itself.
pub trait Host: Send + Sync {
  /// Milliseconds since the Unix epoch.
  fn now_ms(&self) -> i64;
  /// First epoch a fresh namespace uses when it has no epoch record.
  ///
  /// Native providers override this with unpredictable bits so a fresh
  /// storage directory under the same node identity cannot reuse old result
  /// addresses. The default keeps deterministic test and WASM harnesses.
  fn initial_epoch(&self) -> io::Result<u64> {
    Ok(1)
  }
  /// A native provider can rebase counters from an older, predictable namespace.
  fn next_epoch(&self, previous: u64) -> io::Result<u64> {
    previous.checked_add(1).ok_or_else(|| {
      io::Error::new(
        io::ErrorKind::InvalidData,
        "result epoch cannot be incremented; refusing to reuse an address",
      )
    })
  }
  /// Report a failed write, rewrite or close that the caller cannot see.
  fn warn(&self, message: &str);
}
