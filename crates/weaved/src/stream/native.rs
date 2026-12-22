//! The `std::fs` adapter: one node directory, real files, the process clock.
//!
//! The adapter is deliberately thin. It maps an opaque key to a path inside the
//! result directory and performs the operation the core asked for; it never
//! parses a record, never decides what to keep, and never reimplements a page.
//! A key is a flat name the core built (`<agent32>-<epoch>-<n>.jsonl`, `epoch`,
//! `*.tmp`), so joining it cannot escape the directory.

use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, Write};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use result_core::{Append, Entry, Host, Key, Limits, Source, Storage, Store};

#[cfg(test)]
use super::Stream;

/// The node's result directory.
#[derive(Debug)]
pub struct FsStorage {
  dir: PathBuf,
}

impl FsStorage {
  pub fn new(dir: PathBuf) -> Self {
    Self { dir }
  }

  /// The path one key names inside the result directory.
  pub fn path(&self, key: &Key) -> PathBuf {
    self.dir.join(key.as_str())
  }
}

/// Open the node's result directory, creating it and sealing what a previous
/// process left open.
pub fn open_store(dir: PathBuf, limits: Limits) -> io::Result<Arc<Store<FsStorage>>> {
  fs::create_dir_all(&dir)?;
  Store::open(FsStorage::new(dir), Arc::new(NativeHost), limits)
}

/// The file behind one result, when it has one: a test-only view of the node's
/// own directory, never part of the result path.
#[cfg(test)]
pub fn stream_path(stream: &Stream) -> Option<PathBuf> {
  stream.key().map(|key| stream.store().storage().path(&key))
}

/// The platform inputs the core may not read: the node's clock and its stderr.
#[derive(Debug, Clone, Copy, Default)]
pub struct NativeHost;

impl Host for NativeHost {
  fn now_ms(&self) -> i64 {
    SystemTime::now()
      .duration_since(UNIX_EPOCH)
      .map(|elapsed| elapsed.as_millis() as i64)
      .unwrap_or(0)
  }

  fn warn(&self, message: &str) {
    eprintln!("weaved: {message}");
  }
}

/// One file opened for appending, with the durability point a rewrite needs.
struct AppendFile(File);

impl Write for AppendFile {
  fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
    self.0.write(buf)
  }

  fn flush(&mut self) -> io::Result<()> {
    self.0.flush()
  }
}

impl Append for AppendFile {
  fn sync(&mut self) -> io::Result<()> {
    self.0.sync_all()
  }
}

impl Storage for FsStorage {
  // Neither the legacy base32 agent alphabet nor the anonymous sentinel `0`
  // starts with `1`. Untagged files have no recoverable target provenance.
  fn owner_namespace(&self) -> &'static str {
    "1"
  }

  fn create(&self, key: &Key) -> io::Result<Box<dyn Append>> {
    let file = OpenOptions::new()
      .create_new(true)
      .append(true)
      .open(self.path(key))?;
    Ok(Box::new(AppendFile(file)))
  }

  fn replace(&self, key: &Key) -> io::Result<Box<dyn Append>> {
    Ok(Box::new(AppendFile(File::create(self.path(key))?)))
  }

  fn append(&self, key: &Key) -> io::Result<Box<dyn Append>> {
    let file = OpenOptions::new().append(true).open(self.path(key))?;
    Ok(Box::new(AppendFile(file)))
  }

  fn open(&self, key: &Key) -> io::Result<Box<dyn Source>> {
    Ok(Box::new(BufReader::new(File::open(self.path(key))?)))
  }

  fn len(&self, key: &Key) -> io::Result<u64> {
    Ok(fs::metadata(self.path(key))?.len())
  }

  fn rename(&self, from: &Key, to: &Key) -> io::Result<()> {
    fs::rename(self.path(from), self.path(to))
  }

  fn remove(&self, key: &Key) -> io::Result<()> {
    fs::remove_file(self.path(key))
  }

  fn touch(&self, key: &Key) -> io::Result<()> {
    File::open(self.path(key))?.set_modified(SystemTime::now())
  }

  fn scan(&self) -> io::Result<Vec<Entry>> {
    let mut entries = Vec::new();
    for entry in fs::read_dir(&self.dir)? {
      let entry = entry?;
      let path = entry.path();
      let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        continue;
      };
      let metadata = match entry.metadata() {
        Ok(metadata) => metadata,
        Err(_) => continue,
      };
      if !metadata.is_file() {
        continue;
      }
      let modified_ms = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0);
      entries.push(Entry {
        key: Key::new(name),
        bytes: metadata.len(),
        modified_ms,
      });
    }
    Ok(entries)
  }
}
