//! Test-only adapter: an in-memory namespace and a clock the test owns.
//!
//! The core's own tests need the byte formats, paging, retention and sweep
//! decisions, not a directory. This adapter implements the same port the native
//! node does — create, replace, append, seekable read, size, atomic rename,
//! remove, touch and listing — over one map, so every rule is exercised with a
//! controllable clock and mtime and without a filesystem. The node's real
//! adapter is exercised by weaved's own tests.

use std::collections::BTreeMap;
use std::io::{self, BufRead, Cursor, Read, Seek, SeekFrom, Write};
use std::sync::{Arc, Mutex};

use crate::port::{Append, Entry, Host, Source, Storage};
use crate::record::Record;
use crate::store::Store;
use crate::{Key, Limits, SweepReport, parse_record};

/// The fixed wall-clock origin of every test: 2025-11-10T08:00:00Z, in ms.
pub const BASE_MS: i64 = 1_762_761_600_000;

/// A wall clock the test advances by hand.
#[derive(Debug, Clone)]
pub struct TestClock(Arc<Mutex<i64>>);

impl TestClock {
  pub fn new() -> Self {
    Self(Arc::new(Mutex::new(BASE_MS)))
  }

  pub fn now_ms(&self) -> i64 {
    *self.0.lock().expect("clock")
  }

  pub fn advance(&self, ms: i64) {
    *self.0.lock().expect("clock") += ms;
  }
}

impl Default for TestClock {
  fn default() -> Self {
    Self::new()
  }
}

#[derive(Debug, Clone)]
struct File {
  bytes: Vec<u8>,
  modified_ms: i64,
}

#[derive(Debug, Clone, Copy, Default)]
struct ReadStats {
  opens: u64,
  bytes: u64,
}

type Files = Arc<Mutex<BTreeMap<String, File>>>;
type Reads = Arc<Mutex<BTreeMap<String, ReadStats>>>;

/// One in-memory namespace.
#[derive(Debug, Clone)]
pub struct MemStorage {
  files: Files,
  clock: TestClock,
  deny_removal: Arc<Mutex<bool>>,
  deny_write: Arc<Mutex<bool>>,
  reads: Reads,
}

impl MemStorage {
  fn writable(&self, key: &Key) -> MemAppend {
    MemAppend {
      files: Arc::clone(&self.files),
      key: key.as_str().to_string(),
      clock: self.clock.clone(),
      deny_write: Arc::clone(&self.deny_write),
    }
  }

  pub fn new(clock: TestClock) -> Self {
    Self {
      files: Arc::new(Mutex::new(BTreeMap::new())),
      clock,
      deny_removal: Arc::new(Mutex::new(false)),
      deny_write: Arc::new(Mutex::new(false)),
      reads: Arc::new(Mutex::new(BTreeMap::new())),
    }
  }

  /// Clear the read counters a test uses to prove a body was never touched.
  pub fn reset_read_counts(&self) {
    self.reads.lock().expect("reads").clear();
  }

  /// How many times one key was opened for reading.
  pub fn open_count(&self, key: &Key) -> u64 {
    self
      .reads
      .lock()
      .expect("reads")
      .get(key.as_str())
      .map_or(0, |stats| stats.opens)
  }

  /// Bytes delivered from one key's reader.
  pub fn read_bytes(&self, key: &Key) -> u64 {
    self
      .reads
      .lock()
      .expect("reads")
      .get(key.as_str())
      .map_or(0, |stats| stats.bytes)
  }

  /// Make every removal fail, the way a read-only directory would.
  pub fn deny_removal(&self, deny: bool) {
    *self.deny_removal.lock().expect("removal latch") = deny;
  }

  /// Make every append fail, the way a full disk would.
  pub fn deny_write(&self, deny: bool) {
    *self.deny_write.lock().expect("write latch") = deny;
  }

  /// Every byte one key holds.
  pub fn bytes(&self, key: &Key) -> Vec<u8> {
    self
      .files
      .lock()
      .expect("files")
      .get(key.as_str())
      .map(|file| file.bytes.clone())
      .unwrap_or_default()
  }

  /// One key's bytes as text.
  pub fn text(&self, key: &Key) -> String {
    String::from_utf8(self.bytes(key)).expect("valid UTF-8 result text")
  }

  /// Every record one key holds, in order.
  pub fn records(&self, key: &Key) -> Vec<Record> {
    self.text(key).lines().filter_map(parse_record).collect()
  }

  pub fn exists(&self, key: &Key) -> bool {
    self.files.lock().expect("files").contains_key(key.as_str())
  }
}

struct MemAppend {
  files: Files,
  key: String,
  clock: TestClock,
  deny_write: Arc<Mutex<bool>>,
}

struct TrackedSource {
  inner: Cursor<Vec<u8>>,
  key: String,
  reads: Reads,
}

impl TrackedSource {
  fn record(&self, bytes: usize) {
    if bytes == 0 {
      return;
    }
    self
      .reads
      .lock()
      .expect("reads")
      .entry(self.key.clone())
      .or_default()
      .bytes += bytes as u64;
  }
}

impl Read for TrackedSource {
  fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
    let read = self.inner.read(buf)?;
    self.record(read);
    Ok(read)
  }
}

impl BufRead for TrackedSource {
  fn fill_buf(&mut self) -> io::Result<&[u8]> {
    self.inner.fill_buf()
  }

  fn consume(&mut self, amount: usize) {
    self.record(amount);
    self.inner.consume(amount);
  }
}

impl Seek for TrackedSource {
  fn seek(&mut self, position: SeekFrom) -> io::Result<u64> {
    self.inner.seek(position)
  }
}

impl Write for MemAppend {
  fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
    if *self.deny_write.lock().expect("write latch") {
      return Err(io::Error::other("the test namespace is full"));
    }
    let mut files = self.files.lock().expect("files");
    let Some(file) = files.get_mut(&self.key) else {
      return Err(not_found(&self.key));
    };
    file.bytes.extend_from_slice(buf);
    file.modified_ms = self.clock.now_ms();
    Ok(buf.len())
  }

  fn flush(&mut self) -> io::Result<()> {
    Ok(())
  }
}

impl Append for MemAppend {
  fn sync(&mut self) -> io::Result<()> {
    Ok(())
  }
}

fn not_found(key: &str) -> io::Error {
  io::Error::new(io::ErrorKind::NotFound, format!("no key {key}"))
}

impl Storage for MemStorage {
  fn create(&self, key: &Key) -> io::Result<Box<dyn Append>> {
    let mut files = self.files.lock().expect("files");
    if files.contains_key(key.as_str()) {
      return Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        format!("key {} exists", key.as_str()),
      ));
    }
    files.insert(
      key.as_str().to_string(),
      File {
        bytes: Vec::new(),
        modified_ms: self.clock.now_ms(),
      },
    );
    Ok(Box::new(self.writable(key)))
  }

  fn replace(&self, key: &Key) -> io::Result<Box<dyn Append>> {
    self.files.lock().expect("files").insert(
      key.as_str().to_string(),
      File {
        bytes: Vec::new(),
        modified_ms: self.clock.now_ms(),
      },
    );
    Ok(Box::new(self.writable(key)))
  }

  fn append(&self, key: &Key) -> io::Result<Box<dyn Append>> {
    if !self.exists(key) {
      return Err(not_found(key.as_str()));
    }
    Ok(Box::new(self.writable(key)))
  }

  fn open(&self, key: &Key) -> io::Result<Box<dyn Source>> {
    let bytes = {
      let files = self.files.lock().expect("files");
      let Some(file) = files.get(key.as_str()) else {
        return Err(not_found(key.as_str()));
      };
      file.bytes.clone()
    };
    self
      .reads
      .lock()
      .expect("reads")
      .entry(key.as_str().to_string())
      .or_default()
      .opens += 1;
    Ok(Box::new(TrackedSource {
      inner: Cursor::new(bytes),
      key: key.as_str().to_string(),
      reads: Arc::clone(&self.reads),
    }))
  }

  fn len(&self, key: &Key) -> io::Result<u64> {
    let files = self.files.lock().expect("files");
    let Some(file) = files.get(key.as_str()) else {
      return Err(not_found(key.as_str()));
    };
    Ok(file.bytes.len() as u64)
  }

  fn rename(&self, from: &Key, to: &Key) -> io::Result<()> {
    let mut files = self.files.lock().expect("files");
    let Some(file) = files.remove(from.as_str()) else {
      return Err(not_found(from.as_str()));
    };
    files.insert(to.as_str().to_string(), file);
    Ok(())
  }

  fn remove(&self, key: &Key) -> io::Result<()> {
    if *self.deny_removal.lock().expect("removal latch") {
      return Err(io::Error::new(
        io::ErrorKind::PermissionDenied,
        format!("removal of {} is denied", key.as_str()),
      ));
    }
    let mut files = self.files.lock().expect("files");
    files
      .remove(key.as_str())
      .map(|_| ())
      .ok_or_else(|| not_found(key.as_str()))
  }

  fn touch(&self, key: &Key) -> io::Result<()> {
    let mut files = self.files.lock().expect("files");
    let Some(file) = files.get_mut(key.as_str()) else {
      return Err(not_found(key.as_str()));
    };
    file.modified_ms = self.clock.now_ms();
    Ok(())
  }

  fn scan(&self) -> io::Result<Vec<Entry>> {
    let files = self.files.lock().expect("files");
    Ok(
      files
        .iter()
        .map(|(name, file)| Entry {
          key: Key::new(name.clone()),
          bytes: file.bytes.len() as u64,
          modified_ms: file.modified_ms,
        })
        .collect(),
    )
  }
}

/// The injected platform: the test clock and a list of warnings.
#[derive(Debug, Clone)]
struct TestHost {
  clock: TestClock,
  warnings: Arc<Mutex<Vec<String>>>,
  initial_epoch: u64,
}

impl TestHost {
  fn new(clock: TestClock, warnings: Arc<Mutex<Vec<String>>>, initial_epoch: u64) -> Self {
    Self {
      clock,
      warnings,
      initial_epoch,
    }
  }
}

impl Host for TestHost {
  fn now_ms(&self) -> i64 {
    self.clock.now_ms()
  }

  fn initial_epoch(&self) -> io::Result<u64> {
    Ok(self.initial_epoch)
  }

  fn warn(&self, message: &str) {
    self
      .warnings
      .lock()
      .expect("warnings")
      .push(message.to_string());
  }
}

/// One store over a fresh namespace, with the handles a test needs.
pub struct Harness {
  pub store: Arc<Store<MemStorage>>,
  pub storage: MemStorage,
  pub clock: TestClock,
  pub limits: Limits,
  initial_epoch: u64,
  warnings: Arc<Mutex<Vec<String>>>,
}

impl Harness {
  pub fn open(limits: Limits) -> Self {
    Self::open_with_initial_epoch(limits, 1)
  }

  /// A fresh namespace whose host supplies `initial_epoch` when no epoch record
  /// exists yet.
  pub fn open_with_initial_epoch(limits: Limits, initial_epoch: u64) -> Self {
    let clock = TestClock::new();
    let storage = MemStorage::new(clock.clone());
    let warnings = Arc::new(Mutex::new(Vec::new()));
    let store = Store::open(
      storage.clone(),
      Arc::new(TestHost::new(
        clock.clone(),
        Arc::clone(&warnings),
        initial_epoch,
      )),
      limits.clone(),
    )
    .expect("open store");
    Self {
      store,
      storage,
      clock,
      limits,
      initial_epoch,
      warnings,
    }
  }

  /// The same namespace as a new process would see it: epoch bumped, files
  /// sealed.
  pub fn reopen(&self) -> Arc<Store<MemStorage>> {
    self.reopen_result().expect("reopen store")
  }

  /// Reopen without panicking, for the epoch ceiling check.
  pub fn reopen_result(&self) -> io::Result<Arc<Store<MemStorage>>> {
    Store::open(
      self.storage.clone(),
      Arc::new(TestHost::new(
        self.clock.clone(),
        Arc::clone(&self.warnings),
        self.initial_epoch,
      )),
      self.limits.clone(),
    )
  }

  /// Every diagnostic the core reported through the injected host.
  pub fn warnings(&self) -> Vec<String> {
    self.warnings.lock().expect("warnings").clone()
  }

  pub fn sweep(&self) -> SweepReport {
    crate::sweep(&self.store, self.clock.now_ms()).expect("sweep")
  }

  pub fn advance(&self, ms: i64) {
    self.clock.advance(ms);
  }
}
