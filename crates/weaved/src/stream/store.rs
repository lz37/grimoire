//! One JSONL file per result: the node's own record of what a command printed.
//!
//! The layout is flat on purpose: `<state-dir>/streams/<agent32>-<epoch>-<n>.jsonl`.
//! A result's model-visible name is `<epoch>-<n>`, so two agents that both hold a
//! result called `3-1k` have two files and neither can read the other's: the
//! agent is a filename prefix, never part of the name the model copies. The epoch
//! is bumped once per process start and the counter only ever grows, so an id is
//! never reused and an old id can never be resolved against a newer file.
//!
//! The format is JSONL v1 with three record kinds — `meta`, `r`, `end`:
//!
//! ```jsonl
//! {"k":"meta","v":1,"t":1762761600}
//! {"k":"r","l":1,"f":false,"c":"stdout","p":false,"ts":1762761601,"d":"$ pnpm test"}
//! {"k":"r","l":2,"f":false,"c":"stderr","p":false,"ts":1762761601,"d":"warn"}
//! {"k":"end","t":1762761609,"reason":"source-end"}
//! ```
//!
//! * `l` is one monotonic ordinal over the merged stream, from 1, shared by every
//!   channel; the segments of one real line all carry the same `l` and are
//!   contiguous, because they are appended as one group.
//! * `c` only records provenance (`stdout`, `stderr`, `body`). It never numbers
//!   anything, so adding a per-channel selector later needs no rename here.
//! * `f` marks a folded continuation; `d` is the segment text without its line
//!   terminator.
//! * `p` marks the first segment of an MCP content block.
//! * `partial` marks the first segment a compaction kept of a single real line
//!   that is larger than the whole retention budget.
//!
//! Nothing here reads or writes through a cursor, and there is no side index: a
//! first read of a file scans it and remembers a checkpoint every
//! [`CHECKPOINT_LINES`] groups in this process only. A rewrite invalidates those
//! checkpoints through [`StreamStore::generation`].
//!
//! File IO is blocking. A stream file is local, a write is a few kilobytes, and
//! the caller already holds one lock for the group, so the cost is a syscall per
//! group rather than a thread hop.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::stream::janitor;

/// The only format version this node writes.
pub const FORMAT_VERSION: u32 = 1;

/// Default logical retention of one result (`Y`).
pub const DEFAULT_RETAIN_BYTES: u64 = 16 * 1024 * 1024;

/// Default physical compaction threshold (`Yp = 2 × Y`).
pub const DEFAULT_COMPACT_BYTES: u64 = 2 * DEFAULT_RETAIN_BYTES;

/// Default stop threshold (`D`): past this the command is cancelled.
pub const DEFAULT_DISCARD_BYTES: u64 = 64 * 1024 * 1024;

/// Default sliding idle lifetime of a closed result.
pub const DEFAULT_IDLE_TTL: Duration = Duration::from_secs(60 * 60);

/// Default absolute lifetime of a closed result.
pub const DEFAULT_MAX_LIFETIME: Duration = Duration::from_secs(24 * 60 * 60);

/// Default disk safety valve for the whole stream directory.
pub const DEFAULT_QUOTA_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// Default janitor period.
pub const DEFAULT_SWEEP_INTERVAL: Duration = Duration::from_secs(60);

/// Groups between two in-memory checkpoints.
pub const CHECKPOINT_LINES: u64 = 1024;

/// Name of the epoch file inside the stream directory.
const EPOCH_FILE: &str = "epoch";

/// Suffix of every stream file.
const SUFFIX: &str = ".jsonl";

/// Which source produced a segment. Provenance only: it numbers nothing.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Channel {
    Stdout,
    Stderr,
    Body,
}

impl Channel {
    /// Every channel, in the order a tail reports them.
    pub const ALL: [Self; 3] = [Self::Stdout, Self::Stderr, Self::Body];

    /// Index into a per-channel array.
    pub fn index(self) -> usize {
        match self {
            Self::Stdout => 0,
            Self::Stderr => 1,
            Self::Body => 2,
        }
    }
}

/// Why a stream stopped growing.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EndReason {
    /// Every source reached EOF.
    SourceEnd,
    /// The output crossed the stop threshold and the command was cancelled.
    Ceiling,
    /// The link or the node lost the command.
    Disconnect,
    /// Bytes were not decodable, so the text is not a faithful copy.
    Decode,
    /// The node stopped with this file still open.
    NodeShutdown,
}

/// One JSONL record.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "k")]
pub enum Record {
    /// The first line of every file.
    #[serde(rename = "meta")]
    Meta { v: u32, t: i64 },
    /// One folded segment.
    #[serde(rename = "r")]
    R {
        l: u64,
        f: bool,
        c: Channel,
        p: bool,
        ts: i64,
        d: String,
        #[serde(default, skip_serializing_if = "is_false")]
        partial: bool,
    },
    /// The last line of a closed file.
    #[serde(rename = "end")]
    End { t: i64, reason: EndReason },
}

impl Record {
    /// The record kind, without paying for a full parse at a call site that only
    /// needs to know whether a file is closed.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Meta { .. } => "meta",
            Self::R { .. } => "r",
            Self::End { .. } => "end",
        }
    }
}

/// One stored stream, as the store hands it out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Handle {
    /// The model-visible name: `<epoch>-<counter>`.
    pub id: String,
    /// The agent whose prefix the file carries.
    pub agent: Option<String>,
    pub path: PathBuf,
}

/// The limits the store and its writer obey.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Limits {
    /// `Y`: what a virtual file logically retains.
    pub retain: u64,
    /// `Yp`: the file size that triggers one compaction.
    pub compact_at: u64,
    /// `D`: the output size that cancels the command.
    pub discard: u64,
    /// Sliding idle lifetime of a closed file.
    pub idle_ttl: Duration,
    /// Absolute lifetime of a closed file.
    pub max_lifetime: Duration,
    /// Disk ceiling for the whole directory.
    pub quota: u64,
    /// How often the janitor sweeps.
    pub sweep_interval: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            retain: DEFAULT_RETAIN_BYTES,
            compact_at: DEFAULT_COMPACT_BYTES,
            discard: DEFAULT_DISCARD_BYTES,
            idle_ttl: DEFAULT_IDLE_TTL,
            max_lifetime: DEFAULT_MAX_LIFETIME,
            quota: DEFAULT_QUOTA_BYTES,
            sweep_interval: DEFAULT_SWEEP_INTERVAL,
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
        if self.idle_ttl > self.max_lifetime {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "streams: idle_ttl must not exceed max_lifetime".to_string(),
            ));
        }
        Ok(())
    }
}

/// What one file in the directory looks like to the janitor and to a listing.
#[derive(Debug, Clone)]
pub struct FileInfo {
    pub path: PathBuf,
    pub id: String,
    pub created_s: i64,
    pub modified: SystemTime,
    pub bytes: u64,
    /// A file with an `end` record. Only one of these may ever be deleted.
    pub closed: bool,
    /// The highest `l` the file holds, for a listing that must say how many lines
    /// a result has without reading it twice.
    pub lines: u64,
}

/// A checkpoint: a byte offset in the file and the `l` of the group that starts
/// there.
#[derive(Debug, Clone)]
pub struct Checkpoints {
    pub generation: u64,
    /// `(offset, l)` pairs, ascending, one per [`CHECKPOINT_LINES`] groups.
    pub points: Vec<(u64, u64)>,
    pub total_lines: u64,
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

/// Every stream this node has stored.
#[derive(Debug)]
pub struct StreamStore {
    dir: PathBuf,
    limits: Limits,
    epoch: u64,
    counter: AtomicU64,
    cache: Mutex<HashMap<PathBuf, Cached>>,
    generations: Mutex<HashMap<PathBuf, u64>>,
}

impl StreamStore {
    /// Prepare the stream directory: create it, bump the epoch, and seal whatever
    /// a previous process left open.
    ///
    /// A file with no `end` record is a result whose producer died. It is sealed
    /// with `node-shutdown` here, at the one moment nothing can still be writing
    /// it, so a reader never sees an open file from a previous life.
    pub fn open(dir: PathBuf, limits: Limits) -> io::Result<Arc<Self>> {
        limits.check()?;
        fs::create_dir_all(&dir)?;
        let epoch = read_epoch(&dir)?.map_or(1, |epoch| epoch.saturating_add(1));
        write_epoch(&dir, epoch)?;
        let store = Arc::new(Self {
            dir,
            limits,
            epoch,
            counter: AtomicU64::new(0),
            cache: Mutex::new(HashMap::new()),
            generations: Mutex::new(HashMap::new()),
        });
        janitor::seal(&store)?;
        Ok(store)
    }

    /// The limits this store enforces.
    pub fn limits(&self) -> &Limits {
        &self.limits
    }

    /// The epoch of this process, in base 36.
    pub fn epoch(&self) -> u64 {
        self.epoch
    }

    /// Allocate one result and write its `meta` record.
    ///
    /// The file exists from this moment, so a background job can be read while it
    /// runs and a foreground result that crosses its inline budget has somewhere
    /// to go. A start that is refused afterwards removes the file again.
    pub fn create(&self, agent: Option<&str>) -> io::Result<Handle> {
        let counter = self.counter.fetch_add(1, Ordering::Relaxed) + 1;
        let id = format!("{}-{}", base36(self.epoch), base36(counter));
        let path = self.path_of(agent, &id);
        let mut file = OpenOptions::new()
            .create_new(true)
            .append(true)
            .open(&path)?;
        let meta = Record::Meta {
            v: FORMAT_VERSION,
            t: now_s(),
        };
        write_record(&mut file, &meta)?;
        Ok(Handle {
            id,
            agent: agent.map(str::to_string),
            path,
        })
    }

    /// The file one `<agent, id>` pair names.
    pub fn path_of(&self, agent: Option<&str>, id: &str) -> PathBuf {
        self.dir
            .join(format!("{}-{}{SUFFIX}", agent_prefix(agent), id))
    }

    /// Resolve a model-visible id against one agent's files.
    ///
    /// The id shape is checked rather than trusted: it comes from a caller, and a
    /// path separator in it would address a file outside this directory.
    pub fn resolve(&self, agent: Option<&str>, id: &str) -> io::Result<PathBuf> {
        if !is_id(id) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("not a result id: {id}"),
            ));
        }
        let path = self.path_of(agent, id);
        if path.is_file() {
            Ok(path)
        } else {
            Err(io::Error::new(
                io::ErrorKind::NotFound,
                format!("no result {id} on this node"),
            ))
        }
    }

    /// Open one existing stream for appending.
    pub fn open_append(&self, path: &Path) -> io::Result<File> {
        OpenOptions::new().append(true).open(path)
    }

    /// The current rewrite generation of one file.
    ///
    /// A reader records this before it scans and only keeps its checkpoints if the
    /// generation is still the same, so a compaction that landed mid-scan cannot
    /// leave a stale offset behind.
    pub fn generation(&self, path: &Path) -> u64 {
        self.generations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(path)
            .copied()
            .unwrap_or(0)
    }

    /// Invalidate every checkpoint of one file, because its bytes moved.
    pub fn bump_generation(&self, path: &Path) {
        let mut generations = self
            .generations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let next = generations.get(path).copied().unwrap_or(0) + 1;
        generations.insert(path.to_path_buf(), next);
        self.cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(path);
    }

    /// The checkpoints of one file, when they match its current generation.
    pub fn checkpoints(&self, path: &Path, generation: u64) -> Option<Checkpoints> {
        let cache = self
            .cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        cache
            .get(path)
            .filter(|cached| cached.checkpoints.generation == generation)
            .map(|cached| cached.checkpoints.clone())
    }

    /// Remember a scan of one file, unless it was rewritten while being scanned.
    pub fn remember(&self, path: &Path, checkpoints: Checkpoints) {
        if self.generation(path) != checkpoints.generation {
            return;
        }
        self.cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(path.to_path_buf(), Cached { checkpoints });
    }

    /// Slide a file's idle clock: a read is what keeps a result alive.
    pub fn touch(&self, path: &Path) {
        if let Ok(file) = File::open(path) {
            let _ = file.set_modified(SystemTime::now());
        }
    }

    /// Delete one file, and report the bytes that were actually freed.
    ///
    /// A failed removal is an error, never a zero-byte success: the janitor must
    /// not believe it made room when the file is still there.
    pub fn remove(&self, path: &Path) -> io::Result<u64> {
        let bytes = fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
        fs::remove_file(path)?;
        self.cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(path);
        self.generations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(path);
        Ok(bytes)
    }

    /// Every stream file, with the facts the janitor and a listing need.
    pub fn scan(&self) -> io::Result<Vec<FileInfo>> {
        let mut files = Vec::new();
        for entry in fs::read_dir(&self.dir)? {
            let entry = entry?;
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            if !name.ends_with(SUFFIX) {
                continue;
            }
            let Some(stem) = name.rsplit_once(SUFFIX).map(|(stem, _)| stem) else {
                continue;
            };
            // `<agent>-<epoch>-<counter>`: the name the model copies is the last
            // two parts, and the prefix is the agent it belongs to.
            let mut parts = stem.rsplitn(3, '-');
            let (Some(counter), Some(epoch)) = (parts.next(), parts.next()) else {
                continue;
            };
            let id = format!("{epoch}-{counter}");
            let metadata = match entry.metadata() {
                Ok(metadata) => metadata,
                Err(_) => continue,
            };
            if !metadata.is_file() {
                continue;
            }
            let modified = metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            let Some(inspected) = inspect(&path) else {
                continue;
            };
            files.push(FileInfo {
                path,
                id,
                created_s: inspected.created_s,
                modified,
                bytes: metadata.len(),
                closed: inspected.closed,
                lines: inspected.lines,
            });
        }
        files.sort_by_key(|file| (file.created_s, file.id.clone()));
        Ok(files)
    }

    /// This agent's results, oldest first.
    pub fn list(&self, agent: Option<&str>) -> io::Result<Vec<FileInfo>> {
        let prefix = format!("{}-", agent_prefix(agent));
        Ok(self
            .scan()?
            .into_iter()
            .filter(|file| {
                file.path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with(&prefix))
            })
            .collect())
    }

    /// The `end` record of a closed file, for a listing that wants the reason.
    pub fn end_reason(&self, path: &Path) -> Option<EndReason> {
        inspect(path).and_then(|inspected| inspected.reason)
    }
}

/// What a cheap pass over one file finds.
struct Inspected {
    created_s: i64,
    closed: bool,
    lines: u64,
    reason: Option<EndReason>,
}

/// Read one file and report its meta time, whether it is closed, and its last
/// line number.
///
/// The whole file is read rather than its tail: the last record of an open file
/// can be a partial write, and a `lines` count from the tail would be a guess. A
/// stream file is bounded by the compaction threshold, so this is one buffered
/// pass over at most `Yp` bytes.
fn inspect(path: &Path) -> Option<Inspected> {
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    let mut created_s = 0;
    let mut closed = false;
    let mut lines = 0u64;
    let mut reason = None;
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
        let trimmed = line.trim_end_matches(['\n', '\r']);
        if trimmed.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Record>(trimmed) else {
            continue;
        };
        match record {
            Record::Meta { t, .. } => created_s = t,
            Record::R { l, .. } => lines = lines.max(l),
            Record::End { reason: ended, .. } => {
                closed = true;
                reason = Some(ended);
            }
        }
    }
    Some(Inspected {
        created_s,
        closed,
        lines,
        reason,
    })
}

/// `true` for a model-visible id: two base-36 numbers joined by a dash.
fn is_id(id: &str) -> bool {
    let Some((epoch, counter)) = id.split_once('-') else {
        return false;
    };
    let base36 = |text: &str| {
        !text.is_empty()
            && text
                .bytes()
                .all(|byte| byte.is_ascii_digit() || byte.is_ascii_lowercase())
    };
    base36(epoch) && base36(counter)
}

fn now_s() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or(0)
}

/// Write one record as one line.
pub fn write_record<W: Write>(out: &mut W, record: &Record) -> io::Result<()> {
    let text = serde_json::to_string(record)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    out.write_all(text.as_bytes())?;
    out.write_all(b"\n")
}

/// Render one record as a JSONL line.
pub fn render_record(record: &Record) -> io::Result<String> {
    let mut text = serde_json::to_string(record)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    text.push('\n');
    Ok(text)
}

/// Parse one JSONL line.
pub fn parse_record(line: &str) -> Option<Record> {
    serde_json::from_str(line).ok()
}

/// Base-36, lowercase: short enough to copy and never ambiguous.
pub fn base36(mut value: u64) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if value == 0 {
        return "0".to_string();
    }
    let mut digits = Vec::with_capacity(13);
    while value > 0 {
        digits.push(DIGITS[(value % 36) as usize]);
        value /= 36;
    }
    digits.reverse();
    String::from_utf8(digits).expect("base-36 digits are ASCII")
}

fn parse_base36(text: &str) -> Option<u64> {
    if text.is_empty() {
        return None;
    }
    let mut value = 0u64;
    for byte in text.bytes() {
        let digit = match byte {
            b'0'..=b'9' => byte - b'0',
            b'a'..=b'z' => byte - b'a' + 10,
            _ => return None,
        };
        value = value.checked_mul(36)?.checked_add(u64::from(digit))?;
    }
    Some(value)
}

/// The filename prefix of one agent: RFC 4648 base 32, lowercased and unpadded.
///
/// A request that names no agent gets `0`, which the base-32 alphabet cannot
/// produce, so the sentinel can never collide with a real agent.
pub fn agent_prefix(agent: Option<&str>) -> String {
    let Some(agent) = agent.filter(|agent| !agent.is_empty()) else {
        return "0".to_string();
    };
    const ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
    let mut out = String::with_capacity(agent.len().div_ceil(5) * 8);
    let mut buffer: u32 = 0;
    let mut bits = 0;
    for byte in agent.bytes() {
        buffer = (buffer << 8) | u32::from(byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(ALPHABET[((buffer >> bits) & 0x1f) as usize] as char);
        }
    }
    if bits > 0 {
        out.push(ALPHABET[((buffer << (5 - bits)) & 0x1f) as usize] as char);
    }
    out
}

fn read_epoch(dir: &Path) -> io::Result<Option<u64>> {
    match fs::read_to_string(dir.join(EPOCH_FILE)) {
        Ok(text) => Ok(parse_base36(text.trim())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn write_epoch(dir: &Path, epoch: u64) -> io::Result<()> {
    let temporary = dir.join(format!("{EPOCH_FILE}.tmp"));
    {
        let mut file = File::create(&temporary)?;
        file.write_all(base36(epoch).as_bytes())?;
        file.write_all(b"\n")?;
        file.sync_all()?;
    }
    fs::rename(&temporary, dir.join(EPOCH_FILE))
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::test_support::temp_dir;

    fn store(label: &str) -> (Arc<StreamStore>, PathBuf) {
        let dir = temp_dir(label);
        let store = StreamStore::open(dir.clone(), Limits::default()).expect("open store");
        (store, dir)
    }

    #[test]
    fn base36_round_trips_and_stays_short() {
        for value in [0u64, 1, 35, 36, 1295, 1296, u32::MAX as u64, 1 << 40] {
            let text = base36(value);
            assert_eq!(parse_base36(&text), Some(value), "{text}");
        }
        assert_eq!(base36(1295), "zz");
        assert_eq!(base36(1296), "100");
    }

    #[test]
    fn the_agent_prefix_is_base32_and_the_absent_agent_is_zero() {
        assert_eq!(agent_prefix(None), "0");
        assert_eq!(agent_prefix(Some("")), "0");
        // RFC 4648 base 32 of "agent-7f3", lowercased.
        assert_eq!(agent_prefix(Some("a")), "me");
        assert!(
            agent_prefix(Some("agent-7f3"))
                .chars()
                .all(|c| { c.is_ascii_lowercase() || ('2'..='7').contains(&c) })
        );
        assert_ne!(agent_prefix(Some("agent-7f3")), "0");
    }

    #[test]
    fn an_id_is_two_base36_numbers_and_nothing_else() {
        assert!(is_id("3-1k"));
        assert!(is_id("z-1"));
        assert!(!is_id("3"));
        assert!(!is_id("3-"));
        assert!(!is_id("-1"));
        assert!(!is_id("../3-1"));
        assert!(!is_id("3-1/x"));
        assert!(!is_id("3-1K"));
    }

    #[test]
    fn the_epoch_starts_at_one_and_only_grows() {
        let dir = temp_dir("stream-epoch");
        let first = StreamStore::open(dir.clone(), Limits::default()).expect("open");
        assert_eq!(first.epoch(), 1);
        drop(first);
        let second = StreamStore::open(dir, Limits::default()).expect("reopen");
        assert_eq!(second.epoch(), 2);
    }

    #[test]
    fn a_created_file_starts_with_meta_and_names_one_agent() {
        let (store, dir) = store("stream-create");
        let handle = store.create(Some("agent-7f3")).expect("create");
        assert_eq!(handle.id, "1-1");
        let name = handle.path.file_name().expect("name").to_string_lossy();
        assert!(name.starts_with(&format!("{}-1-1", agent_prefix(Some("agent-7f3")))));
        assert!(name.ends_with(SUFFIX));
        let text = std::fs::read_to_string(&handle.path).expect("read");
        assert!(text.ends_with('\n'));
        let record = parse_record(text.trim_end()).expect("meta record");
        assert_eq!(record.kind(), "meta");
        assert!(text.starts_with("{\"k\":\"meta\",\"v\":1,"), "{text}");
        assert!(dir.exists());
    }

    #[test]
    fn a_second_result_of_the_same_agent_gets_the_next_counter() {
        let (store, _dir) = store("stream-counter");
        let first = store.create(Some("a")).expect("first");
        let second = store.create(Some("a")).expect("second");
        assert_eq!(first.id, "1-1");
        assert_eq!(second.id, "1-2");
        assert_ne!(first.path, second.path);
    }

    #[test]
    fn an_id_resolves_only_under_its_own_agents_prefix() {
        let (store, _dir) = store("stream-resolve");
        let handle = store.create(Some("agent-a")).expect("create");
        assert_eq!(
            store.resolve(Some("agent-a"), &handle.id).expect("own"),
            handle.path
        );
        assert!(store.resolve(Some("agent-b"), &handle.id).is_err());
        assert!(store.resolve(Some("agent-a"), "../1-1").is_err());
    }

    #[test]
    fn a_listing_sees_only_this_agents_files() {
        let (store, _dir) = store("stream-list");
        let mine = store.create(Some("agent-a")).expect("mine");
        store.create(Some("agent-b")).expect("theirs");
        let listed = store.list(Some("agent-a")).expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, mine.id);
        assert_eq!(listed[0].lines, 0);
        assert!(!listed[0].closed);
    }

    #[test]
    fn an_end_record_closes_a_file_and_a_scan_reads_it_back() {
        let (store, _dir) = store("stream-closed");
        let handle = store.create(Some("a")).expect("create");
        let mut file = store.open_append(&handle.path).expect("append");
        for (l, text) in [(1u64, "one"), (2, "two")] {
            write_record(
                &mut file,
                &Record::R {
                    l,
                    f: false,
                    c: Channel::Stdout,
                    p: false,
                    ts: 0,
                    d: text.to_string(),
                    partial: false,
                },
            )
            .expect("record");
        }
        write_record(
            &mut file,
            &Record::End {
                t: 7,
                reason: EndReason::SourceEnd,
            },
        )
        .expect("end");
        drop(file);

        let files = store.scan().expect("scan");
        assert_eq!(files.len(), 1);
        assert!(files[0].closed);
        assert_eq!(files[0].lines, 2);
        assert_eq!(files[0].id, handle.id);
        assert_eq!(store.end_reason(&handle.path), Some(EndReason::SourceEnd));
    }

    #[test]
    fn a_generation_change_drops_the_checkpoints_of_that_file() {
        let (store, _dir) = store("stream-generation");
        let handle = store.create(Some("a")).expect("create");
        let generation = store.generation(&handle.path);
        store.remember(
            &handle.path,
            Checkpoints {
                generation,
                points: vec![(0, 1)],
                total_lines: 1,
                first_line: 1,
                partial_first_line: false,
                bytes: 0,
                closed: false,
                end: None,
            },
        );
        assert!(store.checkpoints(&handle.path, generation).is_some());
        store.bump_generation(&handle.path);
        assert!(store.checkpoints(&handle.path, generation).is_none());
    }

    #[test]
    fn limits_are_checked_in_the_contract_order() {
        let limits = Limits::default();
        assert!(limits.check().is_ok());
        let unordered = Limits {
            retain: 1024,
            compact_at: 512,
            ..Limits::default()
        };
        assert!(unordered.check().is_err());
        let small_quota = Limits {
            quota: 1024,
            ..Limits::default()
        };
        assert!(small_quota.check().is_err());
        let impossible_ttl = Limits {
            idle_ttl: DEFAULT_MAX_LIFETIME + Duration::from_secs(1),
            ..Limits::default()
        };
        assert!(impossible_ttl.check().is_err());
    }
}
