//! The limits one namespace obeys, and the ordering the contract requires.
//!
//! Every threshold is a byte count or a millisecond span, never a `Duration`:
//! the core compares against a clock the platform injects, so it has no use for
//! the platform's time type. The defaults are the node's, unchanged.

use std::io;

/// Default logical retention of one result (`Y`).
pub const DEFAULT_RETAIN_BYTES: u64 = 16 * 1024 * 1024;

/// Default physical compaction threshold (`Yp = 2 × Y`).
pub const DEFAULT_COMPACT_BYTES: u64 = 2 * DEFAULT_RETAIN_BYTES;

/// Default stop threshold (`D`): past this the command is cancelled.
pub const DEFAULT_DISCARD_BYTES: u64 = 64 * 1024 * 1024;

/// Default sliding idle lifetime of a closed result, in milliseconds.
pub const DEFAULT_IDLE_TTL_MS: u64 = 60 * 60 * 1000;

/// Default absolute lifetime of a closed result, in milliseconds.
pub const DEFAULT_MAX_LIFETIME_MS: u64 = 24 * 60 * 60 * 1000;

/// Default disk safety valve for the whole result namespace.
pub const DEFAULT_QUOTA_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// Default sweep period, in milliseconds.
pub const DEFAULT_SWEEP_INTERVAL_MS: u64 = 60 * 1000;

/// Units between two in-memory checkpoints: real lines for the logical
/// coordinate, stored segments for the folded one.
pub const CHECKPOINT_LINES: u64 = 1024;

/// The limits the store and its writer obey.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Limits {
  /// `Y`: what a virtual file logically retains.
  pub retain: u64,
  /// `Yp`: the file size that triggers one compaction.
  pub compact_at: u64,
  /// `D`: the output size that cancels the command.
  pub discard: u64,
  /// Sliding idle lifetime of a closed file, in milliseconds.
  pub idle_ttl_ms: u64,
  /// Absolute lifetime of a closed file, in milliseconds.
  pub max_lifetime_ms: u64,
  /// Disk ceiling for the whole namespace.
  pub quota: u64,
  /// How often the janitor sweeps, in milliseconds.
  pub sweep_interval_ms: u64,
}

impl Default for Limits {
  fn default() -> Self {
    Self {
      retain: DEFAULT_RETAIN_BYTES,
      compact_at: DEFAULT_COMPACT_BYTES,
      discard: DEFAULT_DISCARD_BYTES,
      idle_ttl_ms: DEFAULT_IDLE_TTL_MS,
      max_lifetime_ms: DEFAULT_MAX_LIFETIME_MS,
      quota: DEFAULT_QUOTA_BYTES,
      sweep_interval_ms: DEFAULT_SWEEP_INTERVAL_MS,
    }
  }
}

impl Limits {
  /// Refuse a set of limits that would make the thresholds meaningless.
  ///
  /// The ordering is the contract's, not a preference: a stop threshold below
  /// the retention budget would cancel a command the node could still store, and
  /// a compaction threshold below the retention budget would rewrite on every
  /// write.
  pub fn check(&self) -> io::Result<()> {
    let ordered = self.retain < self.compact_at && self.compact_at < self.discard;
    if !ordered {
      return Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        format!(
          "streams: max_bytes (Y) < compact_at (Yp) < discard_bytes (D) is required, \
                     got {} / {} / {}",
          self.retain, self.compact_at, self.discard
        ),
      ));
    }
    if self.quota < self.retain.saturating_mul(8) {
      return Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        format!(
          "streams: quota_bytes ({}) must be at least 8 × max_bytes ({})",
          self.quota, self.retain
        ),
      ));
    }
    if self.idle_ttl_ms > self.max_lifetime_ms {
      return Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        "streams: idle_ttl must not exceed max_lifetime".to_string(),
      ));
    }
    Ok(())
  }
}
