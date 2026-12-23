//! What one connection has read, and how long a write may rely on it.
//!
//! A write that replaces a whole file needs to know that the caller read what is
//! there now. The plugin used to keep that fact on its side; this node keeps it
//! instead, because the node is what sees every read and every write of the
//! filesystem:
//!
//! * **Scope is the connection.** One `Watch` belongs to one link and is dropped
//!   with it, so a reconnecting caller starts with nothing observed and has to read
//!   again. That is the whole point: a version remembered across a reconnect (or
//!   across a different caller) describes bytes nobody in this session has seen.
//! * **Key is the canonical path.** The key is the path the node itself resolved, so
//!   two spellings of one file — through a symlink, `..`, or a workspace-relative
//!   form — are one entry, and a write cannot satisfy a read of "the same" file
//!   under another name.
//! * **Each reading is one version and one instant.** What was read is the opaque
//!   version the read answered with, and the instant is when it was read; a
//!   reading older than [`WATCH_TTL`] no longer authorises a write. The node
//!   records the version a successful write produced too, so a chain of writes
//!   over one connection does not need a re-read between each pair — each of
//!   those writes was itself authorised, and the reading describes bytes the
//!   node just wrote.
//! * **Memory is bounded.** Entries past the window are pruned on every record, and
//!   the oldest is evicted if a session somehow exceeds [`MAX_ENTRIES`].
//!
//! Two operations read this state: `fs.write`/`fs.edit` with an `Observed`
//! precondition (which *is* the entry), and the same methods with an explicit
//! `Version` (which additionally requires that this connection observed exactly that
//! version inside the window). A creation needs no observation: `fs.write` with
//! `Observed` on a path that does not exist creates it, because there are no bytes
//! to have read, and the create itself fails if something appears first. A stat is
//! not a read: it answers metadata about a path, and this module only records
//! content reads.
//!
//! **Program reads are a separate proof.** A complete program read answers the
//! full program value, and a program mutation carries an explicit `Version`; it
//! may therefore prove that version to an explicit-version write. It must not
//! become ordinary `Observed` evidence: a caller that asked for program data may
//! still have its aggregate program budget reject the answer after delivery, so
//! an ordinary write can never rely on it. [`Watch::record_program`] stores that
//! proof separately, [`Watch::probe`] ignores it, and [`Watch::confirm`] accepts
//! the newest fresh reading from either channel. Only an ordinary paged read
//! publishes plain evidence through [`ObservationProof::publish`].

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use sigil_protocol::error::{ProtocolError, REASON_NOT_OBSERVED, REASON_WATCH_EXPIRED};

use crate::fs::path;

/// How long one read authorises a write.
///
/// Ten minutes is long enough for a model to read a file, think, and write it back,
/// and short enough that a version from a previous edit session is not mistaken for
/// a current one. The threshold is a node constant for now; when it becomes
/// configuration it belongs next to `[mcp] idle_ms`, because both answer "how long
/// may the node remember something it did on its own".
pub const WATCH_TTL: Duration = Duration::from_secs(10 * 60);

/// Entries one connection may hold before the oldest is evicted.
const MAX_ENTRIES: usize = 4096;

/// What one connection remembers about one path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Observation {
  /// It was read at this version, inside the window.
  Version(String),
  /// It was read, but the reading is older than [`WATCH_TTL`].
  Expired,
  /// It was never read on this connection.
  Never,
}

/// One connection's reads: canonical path to the newest ordinary and program
/// readings and when each happened.
#[derive(Debug, Default)]
pub struct Watch {
  entries: Mutex<BTreeMap<PathBuf, Slot>>,
}

#[derive(Debug, Clone)]
struct Entry {
  version: String,
  at: Instant,
}

#[derive(Debug, Clone, Default)]
struct Slot {
  /// A read without program data, or a successful mutation.
  ordinary: Option<Entry>,
  /// A complete program read, usable only to confirm an explicit version.
  program: Option<Entry>,
}

impl Slot {
  fn is_empty(&self) -> bool {
    self.ordinary.is_none() && self.program.is_none()
  }

  fn latest_at(&self) -> Option<Instant> {
    match (&self.ordinary, &self.program) {
      (Some(a), Some(b)) => Some(a.at.max(b.at)),
      (Some(a), None) => Some(a.at),
      (None, Some(b)) => Some(b.at),
      (None, None) => None,
    }
  }

  /// Drop any reading past the window.
  fn prune(&mut self) {
    if self
      .ordinary
      .as_ref()
      .is_some_and(|entry| entry.at.elapsed() > WATCH_TTL)
    {
      self.ordinary = None;
    }
    if self
      .program
      .as_ref()
      .is_some_and(|entry| entry.at.elapsed() > WATCH_TTL)
    {
      self.program = None;
    }
  }
}

/// A read whose version may be published once the answer is known deliverable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObservationProof {
  path: PathBuf,
  version: String,
}

impl ObservationProof {
  pub fn new(path: &Path, version: &str) -> Self {
    Self {
      path: path.to_path_buf(),
      version: version.to_string(),
    }
  }

  /// Publish ordinary observation evidence, for `Observed` and explicit writes.
  pub fn publish(self, watch: &Watch) {
    watch.record(&self.path, &self.version);
  }

  /// Publish program-only proof, usable only to confirm the explicit version.
  pub fn publish_program(self, watch: &Watch) {
    watch.record_program(&self.path, &self.version);
  }
}

impl Watch {
  /// A connection that has read nothing yet.
  pub fn new() -> Arc<Self> {
    Arc::new(Self::default())
  }

  /// Record that `path` was read at `version`, or written to produce it.
  pub fn record(&self, path: &Path, version: &str) {
    self.insert(path, version, Instant::now(), false);
  }

  /// Record that a complete program read observed `path` at `version`.
  ///
  /// This proof confirms only an explicit `Version`; it never satisfies an
  /// `Observed` write.
  pub fn record_program(&self, path: &Path, version: &str) {
    self.insert(path, version, Instant::now(), true);
  }

  /// What this connection's ordinary reads know about `path`, without deciding
  /// what to do about it.
  ///
  /// The caller distinguishes the three cases: `Observed` may treat "never read"
  /// as a create when the target does not exist, while an expired reading is
  /// always "read it again". Program-only proof is deliberately invisible here.
  pub fn probe(&self, path: &Path) -> Observation {
    let mut entries = self.lock();
    let Some(slot) = entries.get_mut(path) else {
      return Observation::Never;
    };
    let expired = slot
      .ordinary
      .as_ref()
      .is_some_and(|entry| entry.at.elapsed() > WATCH_TTL);
    if expired {
      // Drop it as it is noticed: an expired entry can never be used again.
      slot.ordinary = None;
      let empty = slot.is_empty();
      if empty {
        entries.remove(path);
      }
      return Observation::Expired;
    }
    match slot.ordinary.as_ref() {
      Some(entry) => Observation::Version(entry.version.clone()),
      None => Observation::Never,
    }
  }

  /// The version this connection read at `path`, while the reading is still inside
  /// the window.
  #[cfg(test)]
  pub fn fresh(&self, path: &Path) -> Result<String, ProtocolError> {
    match self.probe(path) {
      Observation::Version(version) => Ok(version),
      Observation::Expired => Err(watch_expired(path)),
      Observation::Never => Err(not_observed(path)),
    }
  }

  /// Require that this connection read exactly `version` at `path`, inside the
  /// window.
  ///
  /// An entry naming another version is `not_observed`: the caller declared a
  /// version this connection never saw. A caller whose declared version is also
  /// stale on disk hears `stale_version` from the version guard before this check,
  /// because the file is the more interesting fact.
  pub fn confirm(&self, path: &Path, version: &str) -> Result<(), ProtocolError> {
    let mut entries = self.lock();
    let Some(slot) = entries.get_mut(path) else {
      return Err(not_observed(path));
    };
    let had_reading = !slot.is_empty();
    slot.prune();
    let observed = match (&slot.ordinary, &slot.program) {
      (Some(ordinary), Some(program)) => {
        if program.at >= ordinary.at {
          Some(program.version.clone())
        } else {
          Some(ordinary.version.clone())
        }
      }
      (Some(ordinary), None) => Some(ordinary.version.clone()),
      (None, Some(program)) => Some(program.version.clone()),
      (None, None) => None,
    };
    let empty = slot.is_empty();
    let observed = match observed {
      Some(observed) => observed,
      None => {
        if empty {
          entries.remove(path);
        }
        return if had_reading {
          Err(watch_expired(path))
        } else {
          Err(not_observed(path))
        };
      }
    };
    if observed == version {
      Ok(())
    } else {
      Err(not_observed_version(path, version, &observed))
    }
  }

  fn insert(&self, path: &Path, version: &str, at: Instant, program: bool) {
    let mut entries = self.lock();
    for slot in entries.values_mut() {
      slot.prune();
    }
    entries.retain(|_, slot| !slot.is_empty());
    let slot = entries.entry(path.to_path_buf()).or_default();
    let entry = Entry {
      version: version.to_string(),
      at,
    };
    if program {
      slot.program = Some(entry);
    } else {
      slot.ordinary = Some(entry);
    }
    while entries.len() > MAX_ENTRIES {
      let Some(oldest) = entries
        .iter()
        .min_by_key(|(_, slot)| slot.latest_at())
        .map(|(path, _)| path.clone())
      else {
        break;
      };
      entries.remove(&oldest);
    }
  }

  fn lock(&self) -> MutexGuard<'_, BTreeMap<PathBuf, Slot>> {
    self
      .entries
      .lock()
      .unwrap_or_else(|poisoned| poisoned.into_inner())
  }

  /// How many entries are held, for a test that watches the bound.
  #[cfg(test)]
  pub fn len(&self) -> usize {
    self.lock().len()
  }

  /// Record at an explicit instant, so a test can age an entry without waiting.
  #[cfg(test)]
  pub fn record_at(&self, path: &Path, version: &str, at: Instant) {
    self.insert(path, version, at, false);
  }
}

/// `precondition_failed` for a path this connection has not read.
pub(crate) fn not_observed(path: &Path) -> ProtocolError {
  let display = path::display(path);
  ProtocolError::precondition(
    REASON_NOT_OBSERVED,
    format!("{display} has not been read on this connection; read it before writing"),
  )
  .with_data(serde_json::json!({
      "reason": REASON_NOT_OBSERVED,
      "path": display,
  }))
}

/// `precondition_failed` for a reading older than [`WATCH_TTL`].
pub(crate) fn watch_expired(path: &Path) -> ProtocolError {
  let display = path::display(path);
  ProtocolError::precondition(
    REASON_WATCH_EXPIRED,
    format!(
      "{display} was last read more than {} s ago; read it again before writing",
      WATCH_TTL.as_secs()
    ),
  )
  .with_data(serde_json::json!({
      "reason": REASON_WATCH_EXPIRED,
      "path": display,
      "ttl_ms": WATCH_TTL.as_millis() as u64,
  }))
}

/// `precondition_failed` for a declared version this connection never observed.
fn not_observed_version(path: &Path, declared: &str, observed: &str) -> ProtocolError {
  let display = path::display(path);
  ProtocolError::precondition(
    REASON_NOT_OBSERVED,
    format!("{display} was not read at version {declared} on this connection; read it again"),
  )
  .with_data(serde_json::json!({
      "reason": REASON_NOT_OBSERVED,
      "path": display,
      "declared": declared,
      "observed": observed,
  }))
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::test_support::temp_dir;

  fn sample(label: &str) -> PathBuf {
    let path = temp_dir(label).join("a.rs");
    std::fs::write(&path, "fn main() {}\n").expect("write");
    std::fs::canonicalize(&path).expect("canonical")
  }

  #[test]
  fn a_read_authorises_a_write_inside_the_window() {
    let path = sample("watch-fresh");
    let watch = Watch::default();
    watch.record(&path, "v1-a");
    assert_eq!(watch.fresh(&path).expect("fresh"), "v1-a");
    watch.confirm(&path, "v1-a").expect("the same version");
  }

  #[test]
  fn a_path_that_was_never_read_is_not_observed() {
    let path = sample("watch-missing");
    let watch = Watch::default();
    let error = watch.fresh(&path).expect_err("never read");
    assert_eq!(error.reason(), Some(REASON_NOT_OBSERVED));
    assert_eq!(
      error.code,
      sigil_protocol::error::ErrorCode::PreconditionFailed
    );
  }

  #[test]
  fn a_reading_older_than_the_window_expires_and_is_forgotten() {
    let path = sample("watch-expired");
    let watch = Watch::default();
    let old = Instant::now()
      .checked_sub(WATCH_TTL + Duration::from_secs(1))
      .expect("an instant in the past");
    watch.record_at(&path, "v1-a", old);
    let error = watch.fresh(&path).expect_err("expired");
    assert_eq!(error.reason(), Some(REASON_WATCH_EXPIRED));
    assert_eq!(
      watch.len(),
      0,
      "an expired entry is dropped as it is noticed"
    );
  }

  #[test]
  fn a_declared_version_this_connection_did_not_read_is_not_observed() {
    let path = sample("watch-mismatch");
    let watch = Watch::default();
    watch.record(&path, "v2-b");
    let error = watch.confirm(&path, "v1-a").expect_err("other version");
    assert_eq!(error.reason(), Some(REASON_NOT_OBSERVED));
    let data = error.data.expect("data");
    assert_eq!(data["declared"], "v1-a");
    assert_eq!(data["observed"], "v2-b");
  }

  #[test]
  fn two_spellings_of_one_file_are_one_entry() {
    let path = sample("watch-spellings");
    let watch = Watch::default();
    // The caller resolves paths before it records, so the entry is the canonical
    // one; a dotted spelling of the same path must not create a second entry.
    let dotted = path.parent().expect("parent").join(".").join("a.rs");
    watch.record(&path, "v1-a");
    assert_eq!(watch.fresh(&dotted).expect("the same file"), "v1-a");
    assert_eq!(watch.len(), 1);
  }

  #[test]
  fn recording_prunes_the_window_and_bounds_the_map() {
    let watch = Watch::default();
    let dir = temp_dir("watch-bounded");
    let old = Instant::now()
      .checked_sub(WATCH_TTL + Duration::from_secs(1))
      .expect("an instant in the past");
    for index in 0..8 {
      watch.record_at(&dir.join(format!("old{index}")), "v", old);
    }
    // One fresh record sweeps everything the window has already lost.
    watch.record(&dir.join("fresh"), "v1-a");
    assert_eq!(watch.len(), 1);

    for index in 0..MAX_ENTRIES + 8 {
      watch.record(&dir.join(format!("file{index}")), "v");
    }
    assert_eq!(
      watch.len(),
      MAX_ENTRIES,
      "the map does not grow without bound"
    );
  }

  #[test]
  fn a_reconnecting_connection_starts_with_nothing_observed() {
    let path = sample("watch-reconnect");
    let first = Watch::default();
    first.record(&path, "v1-a");
    let second = Watch::default();
    let error = second
      .fresh(&path)
      .expect_err("a new connection read nothing");
    assert_eq!(error.reason(), Some(REASON_NOT_OBSERVED));
  }
}
