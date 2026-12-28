//! One JSONL file per result: the record of what a command printed.
//!
//! The layout is flat on purpose: one key per result inside the namespace the
//! adapter owns, named `<agent32>-<epoch>-<n>.jsonl`, plus one `epoch` record. A
//! result's model-visible name is `<epoch>-<n>`, so two agents that both hold a
//! result called `3-1k` have two keys and neither can read the other's. A fresh
//! namespace asks the host for its first epoch; every restart increments the
//! recorded one and refuses to wrap past the top of the range.
//!
//! Nothing here reads or writes through a page token, and there is no side index:
//! a first read of a file scans it and remembers a checkpoint every
//! [`crate::limits::CHECKPOINT_LINES`] groups in this process only. A rewrite invalidates those
//! checkpoints through [`Store::generation`].
//!
//! File I/O is blocking by contract. A stream file is local, a write is a few
//! kilobytes, and the caller already holds one lock for the group, so the cost is
//! a syscall per group rather than a thread hop.

use std::collections::HashMap;
use std::io::{self, BufRead, Read, Seek, SeekFrom, Write};
use std::sync::{Arc, Mutex};

use crate::key::{
  Key, base36, epoch_key, epoch_temp_key, file_key, id_of, is_id, owner_prefix, parse_base36,
};
use crate::limits::Limits;
use crate::port::{Append, Host, Source, Storage};
use crate::read::{self, Page};
use crate::record::{EndReason, Record, parse_record, write_record};
use crate::{janitor, lock};

/// One stored stream, as the store hands it out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Handle {
  /// The model-visible name: `<epoch>-<counter>`.
  pub id: String,
  /// The agent whose prefix the key carries.
  pub agent: Option<String>,
  /// The key the file lives under.
  pub key: Key,
}

/// What one file looks like to the janitor and to a listing.
#[derive(Debug, Clone)]
pub struct FileInfo {
  pub key: Key,
  pub id: String,
  pub created_s: i64,
  /// The file's own modification time, in milliseconds since the Unix epoch.
  pub modified_ms: i64,
  pub bytes: u64,
  /// A file with an `end` record. Only one of these may ever be deleted.
  pub closed: bool,
  /// The highest `l` the file holds, for a listing that must say how many lines
  /// a result has without reading it twice.
  pub lines: u64,
  /// The originating foreground submission, only from a sealed writer.
  pub submission: Option<String>,
}

/// A checkpoint: a byte offset in the file and the `l` of the group that starts
/// there.
#[derive(Debug, Clone)]
pub struct Checkpoints {
  pub generation: u64,
  /// `(offset, l)` pairs, ascending, one per [`crate::limits::CHECKPOINT_LINES`] groups.
  pub points: Vec<(u64, u64)>,
  /// `(offset, folded)` pairs, ascending, one per [`crate::limits::CHECKPOINT_LINES`]
  /// folded lines; `folded` is the 1-based ordinal of the record at `offset`.
  pub folded: Vec<(u64, u64)>,
  pub total_lines: u64,
  /// Every folded line the file holds: one per stored segment, exactly as written.
  pub total_folded: u64,
  pub first_line: u64,
  /// The first record of the file is the tail of a line whose start was dropped.
  pub partial_first_line: bool,
  /// Bytes the file held when it was scanned: a longer file has records the
  /// checkpoints do not cover, so the scan is redone.
  pub bytes: u64,
  /// The file has an `end` record.
  pub closed: bool,
  /// Why it ended, when it is closed.
  pub end: Option<EndReason>,
}

#[derive(Debug)]
struct Cached {
  checkpoints: Checkpoints,
}

#[derive(Debug, Default)]
struct State {
  /// The next id this process will hand out, from 1.
  counter: u64,
  cache: HashMap<Key, Cached>,
  generations: HashMap<Key, u64>,
}

/// Every result this process has stored in one namespace.
pub struct Store<S> {
  storage: S,
  host: Arc<dyn Host>,
  limits: Limits,
  epoch: u64,
  state: Mutex<State>,
}

impl<S> std::fmt::Debug for Store<S> {
  fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    formatter
      .debug_struct("Store")
      .field("limits", &self.limits)
      .field("epoch", &self.epoch)
      .finish_non_exhaustive()
  }
}

impl<S: Storage> Store<S> {
  /// Prepare the namespace: read the epoch, bump it (or take the host's initial
  /// epoch for a fresh namespace), and seal whatever a previous process left open.
  ///
  /// A file with no `end` record is a result whose producer died. It is sealed
  /// with `node-shutdown` here, at the one moment nothing can still be writing it,
  /// so a reader never sees an open file from a previous life.
  pub fn open(storage: S, host: Arc<dyn Host>, limits: Limits) -> io::Result<Arc<Self>> {
    limits.check()?;
    let epoch = match read_epoch(&storage)? {
      Some(epoch) => host.next_epoch(epoch)?,
      None => host.initial_epoch()?,
    };
    write_epoch(&storage, epoch)?;
    let store = Arc::new(Self {
      storage,
      host,
      limits,
      epoch,
      state: Mutex::new(State::default()),
    });
    janitor::seal(&store)?;
    Ok(store)
  }

  /// The limits this store enforces.
  pub fn limits(&self) -> &Limits {
    &self.limits
  }

  /// The storage adapter, for the one native place that needs a platform path.
  pub fn storage(&self) -> &S {
    &self.storage
  }

  /// Milliseconds since the Unix epoch, injected by the platform.
  pub fn now_ms(&self) -> i64 {
    self.host.now_ms()
  }

  /// Seconds since the Unix epoch, or 0 when the clock reads before it.
  pub fn now_s(&self) -> i64 {
    let ms = self.host.now_ms();
    if ms < 0 { 0 } else { ms / 1000 }
  }

  /// Report a failure a caller cannot see.
  pub fn warn(&self, message: &str) {
    self.host.warn(message);
  }

  /// The epoch of this process.
  pub fn epoch(&self) -> u64 {
    self.epoch
  }

  /// Allocate one result and write its `meta` record.
  ///
  /// The file exists from this moment, so a background job can be read while it
  /// runs and a foreground result that crosses its inline budget has somewhere to
  /// go. A start that is refused afterwards removes the file again.
  pub fn create(&self, agent: Option<&str>) -> io::Result<Handle> {
    Ok(self.create_at(agent)?.0)
  }

  /// Allocate one result and report the `meta` timestamp it persisted.
  ///
  /// A stream needs the exact timestamp the file carries so a foreground result
  /// can report its persisted creation time without reading the file back.
  pub(crate) fn create_at(&self, agent: Option<&str>) -> io::Result<(Handle, i64)> {
    let counter = {
      let mut state = lock(&self.state);
      state.counter += 1;
      state.counter
    };
    let id = format!("{}-{}", base36(self.epoch), base36(counter));
    let key = self.key_of(agent, &id);
    let mut file = self.storage.create(&key)?;
    let t = self.now_s();
    let meta = Record::Meta {
      v: crate::record::FORMAT_VERSION,
      t,
    };
    if let Err(error) = write_record(&mut file, &meta) {
      drop(file);
      if let Err(cleanup) = self.remove(&key)
        && cleanup.kind() != io::ErrorKind::NotFound
      {
        self.warn(&format!("cannot remove failed result header: {cleanup}"));
      }
      return Err(error);
    }
    Ok((
      Handle {
        id,
        agent: agent.map(str::to_string),
        key,
      },
      t,
    ))
  }

  /// The key one `<agent, id>` pair names.
  pub fn key_of(&self, agent: Option<&str>, id: &str) -> Key {
    file_key(self.storage.owner_namespace(), agent, id)
  }

  /// The timestamp in one file's persisted `meta` record, when it has one.
  pub(crate) fn meta_time(&self, key: &Key) -> Option<i64> {
    let mut reader = self.storage.open(key).ok()?;
    read_meta_time(&mut reader)
  }

  /// Resolve a model-visible id against one agent's files.
  ///
  /// The id shape is checked rather than trusted: it comes from a caller, and a
  /// separator in it would address something outside this namespace.
  pub fn resolve(&self, agent: Option<&str>, id: &str) -> io::Result<Key> {
    if !is_id(id) {
      return Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        format!("not a result id: {id}"),
      ));
    }
    let key = self.key_of(agent, id);
    match self.storage.len(&key) {
      Ok(_) => Ok(key),
      Err(error) if error.kind() == io::ErrorKind::NotFound => Err(io::Error::new(
        io::ErrorKind::NotFound,
        format!("no result {id} on this node"),
      )),
      Err(error) => Err(error),
    }
  }

  /// Open one existing stream for appending.
  pub fn open_append(&self, key: &Key) -> io::Result<Box<dyn Append>> {
    self.storage.append(key)
  }

  /// The current rewrite generation of one file.
  ///
  /// A reader records this before it scans and only keeps its checkpoints if the
  /// generation is still the same, so a compaction that landed mid-scan cannot
  /// leave a stale offset behind.
  pub fn generation(&self, key: &Key) -> u64 {
    lock(&self.state).generations.get(key).copied().unwrap_or(0)
  }

  /// Invalidate every checkpoint of one file, because its bytes moved.
  pub fn bump_generation(&self, key: &Key) {
    let mut state = lock(&self.state);
    let next = state.generations.get(key).copied().unwrap_or(0) + 1;
    state.generations.insert(key.clone(), next);
    state.cache.remove(key);
  }

  /// The checkpoints of one file, when they match its current generation.
  pub fn checkpoints(&self, key: &Key, generation: u64) -> Option<Checkpoints> {
    let state = lock(&self.state);
    state
      .cache
      .get(key)
      .filter(|cached| cached.checkpoints.generation == generation)
      .map(|cached| cached.checkpoints.clone())
  }

  /// Remember a scan of one file, unless it was rewritten while being scanned.
  pub fn remember(&self, key: &Key, checkpoints: Checkpoints) {
    if self.generation(key) != checkpoints.generation {
      return;
    }
    lock(&self.state)
      .cache
      .insert(key.clone(), Cached { checkpoints });
  }

  /// Slide a file's idle clock: a read is what keeps a result alive.
  pub fn touch(&self, key: &Key) {
    let _ = self.storage.touch(key);
  }

  /// Delete one file, and report the bytes that were actually freed.
  ///
  /// A failed removal is an error, never a zero-byte success: the janitor must
  /// not believe it made room when the file is still there.
  pub fn remove(&self, key: &Key) -> io::Result<u64> {
    let bytes = self.storage.len(key).unwrap_or(0);
    self.storage.remove(key)?;
    let mut state = lock(&self.state);
    state.cache.remove(key);
    state.generations.remove(key);
    Ok(bytes)
  }

  /// Every stream file, with the facts the janitor and a listing need.
  pub fn scan(&self) -> io::Result<Vec<FileInfo>> {
    self.files(None)
  }

  /// This agent's results, oldest first.
  pub fn list(&self, agent: Option<&str>) -> io::Result<Vec<FileInfo>> {
    let prefix = owner_prefix(self.storage.owner_namespace(), agent);
    self.files(Some(&prefix))
  }

  /// Stream files, selecting by owner prefix before any file is opened.
  fn files(&self, prefix: Option<&str>) -> io::Result<Vec<FileInfo>> {
    let mut files = Vec::new();
    for entry in self.storage.scan()? {
      let name = entry.key.as_str();
      if let Some(prefix) = prefix
        && !name.starts_with(prefix)
      {
        continue;
      }
      let Some(id) = id_of(name) else {
        continue;
      };
      let Some(inspected) = inspect(&self.storage, &entry.key) else {
        continue;
      };
      files.push(FileInfo {
        key: entry.key,
        id,
        created_s: inspected.created_s,
        modified_ms: entry.modified_ms,
        bytes: entry.bytes,
        closed: inspected.closed,
        lines: inspected.lines,
        submission: inspected.submission,
      });
    }
    files.sort_by_key(|file| (file.created_s, file.id.clone()));
    Ok(files)
  }

  /// The size of one file in bytes.
  pub(crate) fn len(&self, key: &Key) -> io::Result<u64> {
    self.storage.len(key)
  }

  /// Open one file for reading.
  pub(crate) fn open_source(&self, key: &Key) -> io::Result<Box<dyn Source>> {
    self.storage.open(key)
  }

  /// One page of one result, addressed by the selector a file read uses.
  pub fn page(&self, key: &Key, selector: &[String]) -> io::Result<Page> {
    read::page(self, key, selector)
  }

  /// The `end` record of a closed file, for a listing that wants the reason.
  #[cfg(test)]
  pub fn end_reason(&self, key: &Key) -> Option<EndReason> {
    inspect(&self.storage, key).and_then(|inspected| inspected.reason)
  }
}

/// What a cheap pass over one file finds.
struct Inspected {
  created_s: i64,
  closed: bool,
  lines: u64,
  #[allow(dead_code)]
  reason: Option<EndReason>,
  submission: Option<String>,
}

/// Bytes read from the head of one file to recover its `meta` record.
const META_READ_LIMIT: u64 = 4 * 1024;

/// Bytes read from the tail of one file to recover its closure and last line.
const TAIL_READ_LIMIT: u64 = 16 * 1024;

/// Recover one file's metadata without reading its body.
///
/// The `meta` record is the first line and the highest line number and closure
/// are at the end of the file, so a bounded header read and a bounded tail read
/// are enough. A large stream body is skipped by seeking instead of deserializing
/// every record it holds.
fn inspect<S: Storage>(storage: &S, key: &Key) -> Option<Inspected> {
  let mut reader = storage.open(key).ok()?;
  let created_s = read_meta_time(&mut reader).unwrap_or(0);
  let (closed, lines, reason, submission) = read_tail_state(&mut reader);
  Some(Inspected {
    created_s,
    closed,
    lines,
    reason,
    submission,
  })
}

/// Read the first line only, bounded, and return the `meta` timestamp.
fn read_meta_time(reader: &mut Box<dyn Source>) -> Option<i64> {
  let mut line = String::new();
  let mut limited = (&mut **reader).take(META_READ_LIMIT);
  limited.read_line(&mut line).ok()?;
  match parse_record(line.trim_end_matches(['\n', '\r'])) {
    Some(Record::Meta { t, .. }) => Some(t),
    _ => None,
  }
}

/// Read a bounded tail and recover closure and the highest line it holds.
///
/// The writer appends whole lines in order, so the last complete `r` record
/// carries the highest line number and a closed file's `end` record is last. A
/// trailing partial write fails to parse and is skipped, matching a full scan.
fn read_tail_state(reader: &mut Box<dyn Source>) -> (bool, u64, Option<EndReason>, Option<String>) {
  let mut closed = false;
  let mut lines = 0u64;
  let mut reason = None;
  let mut submission = None;
  let Ok(len) = reader.seek(SeekFrom::End(0)) else {
    return (closed, lines, reason, None);
  };
  let start = len.saturating_sub(TAIL_READ_LIMIT);
  if reader.seek(SeekFrom::Start(start)).is_err() {
    return (closed, lines, reason, None);
  }
  let capacity = usize::try_from(len.min(TAIL_READ_LIMIT)).unwrap_or(0);
  let mut tail = Vec::with_capacity(capacity);
  if (&mut **reader)
    .take(TAIL_READ_LIMIT)
    .read_to_end(&mut tail)
    .is_err()
  {
    return (closed, lines, reason, None);
  }
  // When the window starts mid-file its first line is cut; start after the next
  // newline so only whole records are parsed.
  let body = if start > 0 {
    match tail.iter().position(|byte| *byte == b'\n') {
      Some(end) => &tail[end + 1..],
      None => &tail[tail.len()..],
    }
  } else {
    tail.as_slice()
  };
  let mut records = body.split_inclusive(|byte| *byte == b'\n').peekable();
  while let Some(raw) = records.next() {
    let complete = raw.ends_with(b"\n");
    let raw = raw.strip_suffix(b"\n").unwrap_or(raw);
    let raw = raw.strip_suffix(b"\r").unwrap_or(raw);
    if raw.is_empty() {
      continue;
    }
    let Ok(text) = std::str::from_utf8(raw) else {
      continue;
    };
    let Ok(record) = serde_json::from_str::<Record>(text) else {
      continue;
    };
    match record {
      Record::Meta { .. } => {}
      Record::R { l, .. } => lines = lines.max(l),
      Record::End {
        reason: ended,
        submission: sealed,
        ..
      } => {
        closed = true;
        reason = Some(ended);
        // An unterminated write or an end followed by other data is not proof.
        if complete && records.peek().is_none() {
          submission = sealed;
        }
      }
    }
  }
  (closed, lines, reason, submission)
}

fn read_epoch<S: Storage>(storage: &S) -> io::Result<Option<u64>> {
  let mut reader = match storage.open(&epoch_key()) {
    Ok(reader) => reader,
    Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
    Err(error) => return Err(error),
  };
  let mut text = String::new();
  reader.read_to_string(&mut text)?;
  Ok(parse_base36(text.trim()))
}

fn write_epoch<S: Storage>(storage: &S, epoch: u64) -> io::Result<()> {
  let temporary = epoch_temp_key();
  {
    let mut file = storage.replace(&temporary)?;
    file.write_all(base36(epoch).as_bytes())?;
    file.write_all(b"\n")?;
    file.sync()?;
  }
  storage.rename(&temporary, &epoch_key())
}

#[cfg(test)]
mod tests;
