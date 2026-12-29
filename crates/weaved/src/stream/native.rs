//! The `std::fs` adapter: one node directory, real files, the process clock.
//!
//! The adapter is deliberately thin. It maps an opaque key to a path inside the
//! result directory and performs the operation the core asked for; it never
//! parses a record, never decides what to keep, and never reimplements a page.
//! A key is a flat name the core built (`<agent32>-<epoch>-<n>.jsonl`, `epoch`,
//! `*.tmp`), so joining it cannot escape the directory.

use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use result_core::{Append, Entry, Host, Key, Limits, Source, Storage, Store};

#[cfg(test)]
use super::Stream;

/// The node's result directory.
#[derive(Debug)]
pub struct FsStorage {
  dir: PathBuf,
  namespace: String,
  #[cfg(test)]
  fail_appends: Arc<std::sync::atomic::AtomicBool>,
}

impl FsStorage {
  #[cfg(test)]
  pub fn new(dir: PathBuf) -> Self {
    Self {
      dir,
      namespace: "1".into(),
      fail_appends: Arc::new(std::sync::atomic::AtomicBool::new(false)),
    }
  }

  /// The path one key names inside the result directory.
  pub fn path(&self, key: &Key) -> PathBuf {
    self.dir.join(key.as_str())
  }

  /// Make subsequent appends fail, so a test can exercise an unclosed result.
  #[cfg(all(test, unix))]
  pub fn fail_appends(&self, failing: bool) {
    self
      .fail_appends
      .store(failing, std::sync::atomic::Ordering::Relaxed);
  }

  fn append_file(&self, file: File) -> AppendFile {
    AppendFile {
      file,
      #[cfg(test)]
      fail: Arc::clone(&self.fail_appends),
    }
  }
}

/// Open the node's result directory, creating it and sealing what a previous
/// process left open.
#[cfg(test)]
pub fn open_store(dir: PathBuf, limits: Limits) -> io::Result<Arc<Store<FsStorage>>> {
  fs::create_dir_all(&dir)?;
  Store::open(FsStorage::new(dir), Arc::new(NativeHost), limits)
}

/// The directory incarnation is independent of both the node identity and boot epoch.
/// Never invent a replacement for a damaged marker: that would strand live receipts.
fn generation(dir: &Path) -> io::Result<String> {
  let path = dir.join("generation");
  match OpenOptions::new().write(true).create_new(true).open(&path) {
    Ok(mut file) => {
      let mut random = [0; 16];
      getrandom::fill(&mut random).map_err(|error| io::Error::other(error.to_string()))?;
      let id = format!("{:032x}", u128::from_be_bytes(random));
      file.write_all(id.as_bytes())?;
      file.sync_all()?;
      Ok(id)
    }
    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
      let id = fs::read_to_string(path)?;
      if id.len() != 32
        || !id
          .bytes()
          .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
      {
        return Err(io::Error::new(
          io::ErrorKind::InvalidData,
          "invalid result store generation",
        ));
      }
      Ok(id)
    }
    Err(error) => Err(error),
  }
}

/// Include the authenticated node in the owner prefix. Untagged legacy files
/// remain available to cleanup, never to a replacement node's recovery scan.
pub(crate) fn open_for_node(
  dir: PathBuf,
  limits: Limits,
  node_id: &str,
) -> io::Result<(Arc<Store<FsStorage>>, String)> {
  use sigil_protocol::keys::encode_lower_hex;
  fs::create_dir_all(&dir)?;
  let store_id = generation(&dir)?;
  let storage = FsStorage {
    dir,
    namespace: format!("2{}.", encode_lower_hex(node_id.as_bytes())),
    #[cfg(test)]
    fail_appends: Arc::new(std::sync::atomic::AtomicBool::new(false)),
  };
  let store = Store::open(storage, Arc::new(NativeHost), limits)?;
  Ok((store, store_id))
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

  fn initial_epoch(&self) -> io::Result<u64> {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).map_err(|error| {
      io::Error::other(format!(
        "operating system randomness is unavailable: {error}"
      ))
    })?;
    // 62 random bits with the high bit set: nonzero, never at u64::MAX (so a
    // restart can still increment it), and never a predictable small epoch.
    Ok((u64::from_le_bytes(bytes) >> 2) | (1u64 << 63))
  }

  fn next_epoch(&self, previous: u64) -> io::Result<u64> {
    if previous < 1u64 << 63 {
      return self.initial_epoch();
    }
    previous.checked_add(1).ok_or_else(|| {
      io::Error::new(
        io::ErrorKind::InvalidData,
        "result epoch cannot be incremented",
      )
    })
  }

  fn warn(&self, message: &str) {
    eprintln!("weaved: {message}");
  }
}

/// One file opened for appending, with the durability point a rewrite needs.
struct AppendFile {
  file: File,
  #[cfg(test)]
  fail: Arc<std::sync::atomic::AtomicBool>,
}

impl Write for AppendFile {
  fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
    #[cfg(test)]
    if self.fail.load(std::sync::atomic::Ordering::Relaxed) {
      return Err(io::Error::other("injected result append failure"));
    }
    self.file.write(buf)
  }

  fn flush(&mut self) -> io::Result<()> {
    self.file.flush()
  }
}

impl Append for AppendFile {
  fn sync(&mut self) -> io::Result<()> {
    self.file.sync_all()
  }
}

impl Storage for FsStorage {
  fn owner_namespace(&self) -> &str {
    &self.namespace
  }

  fn create(&self, key: &Key) -> io::Result<Box<dyn Append>> {
    let file = OpenOptions::new()
      .create_new(true)
      .append(true)
      .open(self.path(key))?;
    Ok(Box::new(self.append_file(file)))
  }

  fn replace(&self, key: &Key) -> io::Result<Box<dyn Append>> {
    Ok(Box::new(self.append_file(File::create(self.path(key))?)))
  }

  fn append(&self, key: &Key) -> io::Result<Box<dyn Append>> {
    let file = OpenOptions::new().append(true).open(self.path(key))?;
    Ok(Box::new(self.append_file(file)))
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

#[cfg(test)]
mod tests {
  use result_core::{Channel, EndReason, Limits, Stream};

  use super::*;
  use crate::test_support::temp_dir;

  #[test]
  fn upgrading_never_attributes_an_untagged_body_to_the_current_identity() {
    let dir = temp_dir("unverified-owner");
    let old = open_store(dir.clone(), Limits::default()).unwrap();
    let result = Stream::create(Arc::clone(&old), Some("agent".into()), 0).unwrap();
    result.write(Channel::Body, b"unverified\n");
    result.finish(EndReason::SourceEnd);
    let id = result.id().unwrap();
    drop(result);
    drop(old);
    let (node, _) = open_for_node(dir.clone(), Limits::default(), "alpha").unwrap();
    assert!(node.list(Some("agent")).unwrap().is_empty());
    assert!(node.resolve(Some("agent"), &id).is_err());
    assert_eq!(node.scan().unwrap()[0].id, id);
    drop(node);
    fs::write(dir.join("generation"), "corrupt").unwrap();
    assert!(matches!(open_for_node(dir, Limits::default(), "alpha"),
      Err(error) if error.kind() == io::ErrorKind::InvalidData));
  }

  #[test]
  fn existing_directories_and_node_identities_have_independent_results() {
    let a = temp_dir("stored-results-a");
    let b = temp_dir("stored-results-b");
    for dir in [&a, &b] {
      fs::write(dir.join("epoch"), "1").expect("old epoch");
    }
    let open = |dir: &Path, node| open_for_node(dir.to_owned(), Limits::default(), node).unwrap();
    let (store, first) = open(&a, "alpha");
    let (other, second) = open(&b, "alpha");
    assert_ne!(first, second);
    assert_ne!(store.epoch(), other.epoch());
    let result = Stream::create(Arc::clone(&store), Some("agent".into()), 0).unwrap();
    result.write(Channel::Body, b"owned\n");
    result.finish(EndReason::SourceEnd);
    let id = result.id().unwrap();
    drop(result);
    drop(store);
    let (rekeyed, _) = open(&a, "beta");
    assert!(rekeyed.list(Some("agent")).unwrap().is_empty());
    assert!(rekeyed.resolve(Some("agent"), &id).is_err());
    drop(rekeyed);
    let (restored, same) = open(&a, "alpha");
    assert_eq!(first, same);
    assert_eq!(restored.list(Some("agent")).unwrap()[0].id, id);
  }

  #[test]
  fn fresh_stores_start_at_unpredictable_epochs_and_restarts_increment_them() {
    let dir = temp_dir("native-fresh-epoch");
    let store = open_store(dir.clone(), Limits::default()).expect("open fresh store");
    let epoch = store.epoch();
    assert!(
      epoch >= 1u64 << 63,
      "a fresh native store starts from an unpredictable epoch: {epoch}"
    );
    assert_ne!(epoch, u64::MAX, "the epoch still has room to increment");

    let first =
      Stream::create(Arc::clone(&store), Some("agent-a".to_string()), 0).expect("create result");
    first.write(Channel::Stdout, b"old\n");
    first.finish(EndReason::SourceEnd);
    let id = first.id().expect("a created result has an id");
    let key = first.key().expect("a created result has a key");
    assert_eq!(id, format!("{}-1", result_core::base36(epoch)));
    drop(first);
    drop(store);

    let restarted = open_store(dir, Limits::default()).expect("restart store");
    assert_eq!(restarted.epoch(), epoch + 1);
    assert_eq!(
      restarted.resolve(Some("agent-a"), &id).expect("old id"),
      key
    );
    let next = Stream::create(Arc::clone(&restarted), Some("agent-a".to_string()), 0)
      .expect("create next result");
    let next_id = next.id().expect("next id");
    assert_eq!(next_id, format!("{}-1", result_core::base36(epoch + 1)));
    assert_ne!(next_id, id, "a restart never reuses an old result id");

    let other = open_store(temp_dir("native-fresh-epoch-other"), Limits::default())
      .expect("open another fresh store");
    assert_ne!(
      other.epoch(),
      epoch,
      "two fresh stores do not share an initial epoch"
    );
  }
}
