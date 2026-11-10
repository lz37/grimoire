//! The write half of a result: memory first, then a file, then a truncated head.
//!
//! One result is one [`Stream`], shared by every producer of that result — both
//! pipes of a foreground command, both pipes of a background job, later the
//! content blocks of an MCP call. The state behind one mutex gives the properties
//! the rest of the node relies on:
//!
//! * **Memory first.** A result whose folded output stays within its inline
//!   budget (`X`, the caller's `max_bytes`) never touches the disk and never gets
//!   an id: the buffer *is* the result. The first byte past `X` creates the file,
//!   writes the buffer to it, and from then on only a tail of at most `X` stays in
//!   memory.
//! * **A background job always has a file.** Its result must be readable after the
//!   answer, so [`Stream::attach`] starts it spilled even when it prints one byte.
//! * **One group per real line, appended under one lock.** The segments of a real
//!   line are rendered together and written together, so no other channel's record
//!   can land between them. The line number is handed out at that moment, from the
//!   order the groups are appended, so `l` is monotonic and gap-free on disk and a
//!   reader can group by it.
//! * **Bounded by construction.** Past `X`, memory is one tail of at most `X` per
//!   channel plus each channel's unfinished group, which is written in pieces once
//!   it passes [`GROUP_BYTES`]. Retention (`Y`) is a property of the file, not of
//!   memory, and the file is rewritten only when it passes `Yp = 2Y`.
//!
//! The stop threshold (`D`) is reported to the caller of [`Stream::write`]; the
//! owner of the process cancels it. A stream never kills anything, because the
//! process is not its to own.
//!
//! Compaction drops whole real lines from the head and rewrites the file through a
//! temporary name. A single real line larger than the whole retention budget
//! cannot be dropped that way: its tail is kept and its first segment is marked
//! `partial`, which is the one place where the node says "the beginning of this
//! line is gone" instead of "these lines are gone".

use std::fs::File;
use std::io::{self, BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use sigil_protocol::{Facts, IncompleteReason};

use crate::stream::fold::{CONTINUATION, FOLD_WIDTH, Folder, Segment};
use crate::stream::read;
use crate::stream::store::{
    Channel, EndReason, Handle, Record, StreamStore, parse_record, render_record,
};

/// Cap of one channel's unfinished group.
///
/// A real line is normally written when it ends. A line that reaches this many
/// bytes is written in pieces instead, so a command that never prints a newline
/// cannot grow the stream's memory with its line. The one thing given up is that
/// another channel's record may then land between two pieces of that line; a read
/// still shows the pieces as one line, because they carry the same `l`. A line
/// that large is already the shape the retention rules mark `partial`/`truncated`.
pub const GROUP_BYTES: usize = 8 * 1024;

/// What a write decided.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Verdict {
    /// Keep going.
    Continue,
    /// The result crossed the stop threshold (`D`): cancel the command.
    Ceiling,
}

/// One channel's rendered tail: the suffix of that channel's part of the virtual
/// file, with folded continuations marked.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Tail {
    pub stdout: String,
    pub stderr: String,
    pub body: String,
}

impl Tail {
    fn slot(&mut self, channel: Channel) -> &mut String {
        match channel {
            Channel::Stdout => &mut self.stdout,
            Channel::Stderr => &mut self.stderr,
            Channel::Body => &mut self.body,
        }
    }
}

/// One result, as its producers write it and a reader sees it.
pub struct Stream {
    inner: Mutex<Inner>,
    store: Arc<StreamStore>,
    agent: Option<String>,
    max_bytes: usize,
}

struct Inner {
    /// One folder per channel: each source folds its own bytes, and the order the
    /// finished groups are appended in is the merged order of the real lines.
    folders: [Folder; 3],
    /// Segment text of each channel's unfinished group, with its continuation flag.
    groups: [Vec<(bool, String)>; 3],
    /// Everything written before the file existed, already rendered as JSONL.
    buffered: String,
    file: Option<File>,
    handle: Option<Handle>,
    tail: Tail,
    /// Bytes in the file: what compaction is triggered on.
    written: u64,
    /// Folded bytes seen: what the inline budget and the ceiling use.
    seen: u64,
    /// The next line number to hand out.
    next_line: u64,
    /// The highest `l` written.
    last_line: u64,
    /// `l` of the first record still in the file.
    first_line: u64,
    head_dropped: bool,
    partial_first_line: bool,
    /// Bytes the folders could not decode.
    lost: u64,
    /// The reason this stream is closed, once it is.
    end: Option<EndReason>,
    /// A write failed: the file is no longer trustworthy.
    failed: bool,
    /// The stop threshold was already reported.
    refused: bool,
}

impl std::fmt::Debug for Stream {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let inner = lock(&self.inner);
        formatter
            .debug_struct("Stream")
            .field("id", &inner.handle.as_ref().map(|handle| &handle.id))
            .field("seen", &inner.seen)
            .field("written", &inner.written)
            .field("lines", &inner.last_line)
            .finish_non_exhaustive()
    }
}

impl Stream {
    /// A foreground result: buffered in memory until it crosses `max_bytes`.
    pub fn foreground(store: Arc<StreamStore>, agent: Option<String>, max_bytes: u64) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(Inner::new()),
            store,
            agent,
            max_bytes: budget(max_bytes),
        })
    }

    /// A background result: the file exists before the first byte does.
    pub fn attach(
        store: Arc<StreamStore>,
        handle: Handle,
        max_bytes: u64,
    ) -> io::Result<Arc<Self>> {
        let written = std::fs::metadata(&handle.path).map_or(0, |meta| meta.len());
        let mut inner = Inner::new();
        inner.written = written;
        inner.file = Some(store.open_append(&handle.path)?);
        inner.handle = Some(handle.clone());
        Ok(Arc::new(Self {
            inner: Mutex::new(inner),
            store,
            agent: handle.agent,
            max_bytes: budget(max_bytes),
        }))
    }

    /// Allocate a result and start it spilled, which is what a background job and
    /// any result that must be addressable before it ends both need.
    pub fn create(
        store: Arc<StreamStore>,
        agent: Option<String>,
        max_bytes: u64,
    ) -> io::Result<Arc<Self>> {
        let handle = store.create(agent.as_deref())?;
        Self::attach(store, handle, max_bytes)
    }

    /// The model-visible id, once this result has a file.
    pub fn id(&self) -> Option<String> {
        lock(&self.inner)
            .handle
            .as_ref()
            .map(|handle| handle.id.clone())
    }

    /// The file behind this result, once it has one.
    pub fn path(&self) -> Option<PathBuf> {
        lock(&self.inner)
            .handle
            .as_ref()
            .map(|handle| handle.path.clone())
    }

    /// Append one chunk of bytes from one channel.
    ///
    /// The bytes are folded here, so a caller hands over exactly what it read.
    /// A write that crosses the stop threshold answers [`Verdict::Ceiling`] once
    /// and absorbs nothing more.
    pub fn write(&self, channel: Channel, bytes: &[u8]) -> Verdict {
        let mut inner = lock(&self.inner);
        if inner.end.is_some() || inner.failed {
            return Verdict::Continue;
        }
        inner.feed(&self.store, &self.agent, self.max_bytes, channel, bytes);
        let ceiling = self.store.limits().discard.max(self.max_bytes as u64);
        if inner.seen > ceiling && !inner.refused {
            inner.refused = true;
            return Verdict::Ceiling;
        }
        Verdict::Continue
    }

    /// Close the stream: finish every folder, write the `end` record, and report
    /// what a caller needs to describe the result.
    ///
    /// Idempotent: a second call reports the same facts and writes nothing.
    pub fn finish(&self, reason: EndReason) -> Facts {
        let mut inner = lock(&self.inner);
        if inner.end.is_none() {
            for channel in Channel::ALL {
                inner.feed(&self.store, &self.agent, self.max_bytes, channel, &[]);
                inner.finish_channel(channel, self.max_bytes, &self.store, &self.agent);
            }
            let reason = if inner.lost > 0 && reason == EndReason::SourceEnd {
                EndReason::Decode
            } else {
                reason
            };
            inner.end = Some(reason);
            // The last group may have pushed the file past `Yp`: a closed result is
            // still compacted, so a reader never pays for a head nobody can use.
            if let Err(error) = inner.compact(&self.store) {
                eprintln!("weaved: stream compaction failed: {error}");
            }
            if let Err(error) = inner.close() {
                inner.fail(&error);
            }
        }
        let reason = inner.end.unwrap_or(reason);
        inner.facts(reason)
    }

    /// The tail of every channel: the suffix of each channel's part of the file.
    pub fn tail(&self) -> Tail {
        lock(&self.inner).tail.clone()
    }

    /// The size of the result as a listing reports it: bytes it holds and the
    /// highest line number it has reached.
    pub fn size(&self) -> (u64, u64) {
        let inner = lock(&self.inner);
        let bytes = if inner.file.is_some() {
            inner.written
        } else {
            inner.buffered.len() as u64
        };
        (bytes, inner.last_line)
    }

    /// Bytes this result is holding in memory, for the high-water assertion.
    #[cfg(test)]
    pub fn memory_bytes(&self) -> usize {
        let inner = lock(&self.inner);
        let groups: usize = inner
            .groups
            .iter()
            .map(|segments| segments.iter().map(|(_, text)| text.len()).sum::<usize>())
            .sum();
        inner.buffered.len()
            + groups
            + inner.tail.stdout.len()
            + inner.tail.stderr.len()
            + inner.tail.body.len()
    }

    /// One page of this result, addressed by the selector a file read uses.
    pub fn page(&self, selector: &[String], max_bytes: usize) -> io::Result<read::Page> {
        let path = self
            .path()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "this result has no file"))?;
        let page = read::page(&self.store, &path, selector, max_bytes)?;
        self.store.touch(&path);
        Ok(page)
    }
}

impl Inner {
    fn new() -> Self {
        Self {
            folders: [
                Folder::new(FOLD_WIDTH),
                Folder::new(FOLD_WIDTH),
                Folder::new(FOLD_WIDTH),
            ],
            groups: Default::default(),
            buffered: String::new(),
            file: None,
            handle: None,
            tail: Tail::default(),
            written: 0,
            seen: 0,
            next_line: 1,
            last_line: 0,
            first_line: 1,
            head_dropped: false,
            partial_first_line: false,
            lost: 0,
            end: None,
            failed: false,
            refused: false,
        }
    }

    /// Fold one chunk of one channel, then move whatever finished into the buffer
    /// or the file.
    fn feed(
        &mut self,
        store: &StreamStore,
        agent: &Option<String>,
        max_bytes: usize,
        channel: Channel,
        bytes: &[u8],
    ) {
        let mut folder =
            std::mem::replace(&mut self.folders[channel.index()], Folder::new(FOLD_WIDTH));
        folder.push(bytes, &mut |kind, text| {
            self.segment(
                channel,
                kind == Segment::Continuation,
                text,
                max_bytes,
                store,
                agent,
            );
        });
        self.folders[channel.index()] = folder;
        // A chunk that ends on a line break ends a real line: its group is complete
        // and is written now, so a running job's output is readable without waiting
        // for the command to print another line.
        if bytes.last() == Some(&b'\n') {
            self.flush_group(channel);
        }
        // A chunk that ends on a line break ends a real line: its group is complete
        // and is written now, so a running job's output is readable without waiting
        // for the command to print another line.
        if bytes.last() == Some(&b'\n') {
            self.flush_group(channel);
        }
        self.lost = self.folders.iter().map(|folder| folder.lost_bytes()).sum();
        // A group that reached its cap is written now; the rest of the line grows
        // in the next group, under the same line number.
        if self.group_bytes(channel) > GROUP_BYTES {
            self.flush_group(channel);
        }
        // The inline budget is measured on folded bytes: a result that crossed it
        // has to exist as a file from here on.
        if self.file.is_none()
            && self.seen > max_bytes as u64
            && let Err(error) = self.spill(store, agent)
        {
            self.fail(&error);
            return;
        }
        if let Err(error) = self.compact(store) {
            // Compaction is maintenance: a failed rewrite keeps every byte the file
            // already has, and the next write tries again.
            eprintln!("weaved: stream compaction failed: {error}");
        }
    }

    /// One segment, as the folder emitted it.
    ///
    /// The inline budget is checked here, not once per chunk: a chunk of one-byte
    /// lines renders to many times its size in records, so waiting for the end of
    /// the chunk would let one `write` buffer far more than the budget.
    fn segment(
        &mut self,
        channel: Channel,
        continuation: bool,
        text: &str,
        max_bytes: usize,
        store: &StreamStore,
        agent: &Option<String>,
    ) {
        let index = channel.index();
        if !continuation {
            // A start is where the previous real line of this channel ended: its
            // group is complete and takes its number now.
            self.flush_group(channel);
        }
        self.groups[index].push((continuation, text.to_string()));
        self.seen += text.len() as u64;
        // The tail is the rendered view's suffix: a real line follows the previous
        // one after a newline, and a continuation follows its own line behind the
        // marker, exactly as a read shows them, without the line number.
        let tail = self.tail.slot(channel);
        if continuation {
            tail.push('\n');
            tail.push_str(CONTINUATION);
        } else if !tail.is_empty() {
            tail.push('\n');
        }
        tail.push_str(text);
        trim_from_the_front(tail, max_bytes);
        if self.file.is_none()
            && self.buffered.len() > max_bytes
            && let Err(error) = self.spill(store, agent)
        {
            self.fail(&error);
        }
    }

    fn group_bytes(&self, channel: Channel) -> usize {
        self.groups[channel.index()]
            .iter()
            .map(|(_, text)| text.len())
            .sum()
    }

    /// Render and append one channel's finished group.
    ///
    /// Every segment of the group takes the same line number, handed out here: the
    /// order groups reach the file is the order their numbers increase in, so the
    /// file stays monotonic even when one channel was still holding an unfinished
    /// line while another finished.
    fn flush_group(&mut self, channel: Channel) {
        let index = channel.index();
        if self.groups[index].is_empty() {
            return;
        }
        let segments = std::mem::take(&mut self.groups[index]);
        let line = self.next_line;
        self.next_line += 1;
        self.last_line = line;
        let ts = now_s();
        let mut rendered = String::new();
        for (continuation, text) in segments {
            let record = Record::R {
                l: line,
                f: continuation,
                c: channel,
                p: false,
                ts,
                d: text,
                partial: false,
            };
            match render_record(&record) {
                Ok(text) => rendered.push_str(&text),
                Err(error) => {
                    self.fail(&error);
                    return;
                }
            }
        }
        if let Some(file) = self.file.as_mut() {
            if let Err(error) = file.write_all(rendered.as_bytes()) {
                self.fail(&error);
                return;
            }
            self.written += rendered.len() as u64;
        } else {
            self.buffered.push_str(&rendered);
        }
    }

    /// Finish one channel's folder: its last partial line is a real line too.
    fn finish_channel(
        &mut self,
        channel: Channel,
        cap: usize,
        store: &StreamStore,
        agent: &Option<String>,
    ) {
        let mut folder =
            std::mem::replace(&mut self.folders[channel.index()], Folder::new(FOLD_WIDTH));
        folder.finish(&mut |kind, text| {
            self.segment(
                channel,
                kind == Segment::Continuation,
                text,
                cap,
                store,
                agent,
            );
        });
        self.folders[channel.index()] = folder;
        self.lost = self.folders.iter().map(|folder| folder.lost_bytes()).sum();
        self.flush_group(channel);
    }

    /// Create the file and move the buffered records into it.
    fn spill(&mut self, store: &StreamStore, agent: &Option<String>) -> io::Result<()> {
        if self.file.is_some() {
            return Ok(());
        }
        let handle = match self.handle.clone() {
            Some(handle) => handle,
            None => {
                let handle = store.create(agent.as_deref())?;
                store.bump_generation(&handle.path);
                self.handle = Some(handle.clone());
                handle
            }
        };
        let mut file = store.open_append(&handle.path)?;
        let buffered = std::mem::take(&mut self.buffered);
        if !buffered.is_empty() {
            file.write_all(buffered.as_bytes())?;
            self.written += buffered.len() as u64;
        }
        self.file = Some(file);
        Ok(())
    }

    /// Close the file with an `end` record.
    fn close(&mut self) -> io::Result<()> {
        // A foreground result that never crossed its inline budget has no file:
        // its buffer is the whole result, and there is nothing to close.
        let Some(file) = self.file.as_mut() else {
            return Ok(());
        };
        let record = Record::End {
            t: now_s(),
            reason: self.end.unwrap_or(EndReason::SourceEnd),
        };
        let text = render_record(&record)?;
        file.write_all(text.as_bytes())?;
        self.written += text.len() as u64;
        Ok(())
    }

    fn fail(&mut self, error: &io::Error) {
        if !self.failed {
            eprintln!("weaved: stream write failed: {error}");
        }
        self.failed = true;
        self.file = None;
    }

    fn facts(&self, reason: EndReason) -> Facts {
        let complete = self.end == Some(EndReason::SourceEnd) && !self.failed;
        let incomplete = if complete {
            None
        } else if self.failed {
            Some(IncompleteReason::Disconnect)
        } else {
            Some(match reason {
                EndReason::Ceiling => IncompleteReason::Ceiling,
                EndReason::Disconnect => IncompleteReason::Disconnect,
                EndReason::Decode => IncompleteReason::Decode,
                EndReason::NodeShutdown => IncompleteReason::NodeShutdown,
                EndReason::SourceEnd => IncompleteReason::Decode,
            })
        };
        Facts {
            bytes_seen: self.seen,
            bytes_kept: if self.file.is_some() {
                self.written
            } else {
                self.buffered.len() as u64
            },
            total_lines: self.last_line,
            head_dropped: self.head_dropped,
            partial_first_line: self.partial_first_line,
            source_complete: complete,
            incomplete_reason: incomplete,
            exit_code: None,
            signal: None,
            duration_ms: None,
            parts: Vec::new(),
        }
    }

    /// Rewrite the file when it outgrew `Yp`, keeping its tail within `Y`.
    ///
    /// Two streaming passes: the first finds where the retained part begins, the
    /// second copies from there. Nothing larger than one line is ever held in
    /// memory, and the temporary file is bounded by `Y` plus one line.
    fn compact(&mut self, store: &StreamStore) -> io::Result<()> {
        let limits = store.limits();
        if self.file.is_none() || self.written <= limits.compact_at {
            return Ok(());
        }
        let Some(handle) = self.handle.clone() else {
            return Ok(());
        };
        let threshold = self.written.saturating_sub(limits.retain);
        let start = retained_start(&handle.path, threshold)?;
        let temporary = temporary_path(&handle.path);
        let kept = {
            let source = File::open(&handle.path)?;
            let mut reader = BufReader::new(source);
            let mut writer = BufWriter::new(File::create(&temporary)?);
            // The meta record is the file's identity: it is always kept.
            let mut meta = String::new();
            reader.read_line(&mut meta)?;
            writer.write_all(meta.as_bytes())?;
            let kept = match start {
                Start::Group { offset, line } => {
                    copy_from(&mut reader, &mut writer, offset, false)?;
                    Some((line, false))
                }
                Start::Segments { line } => {
                    copy_from(&mut reader, &mut writer, threshold, true)?;
                    Some((line, true))
                }
                // Nothing is worth keeping whole: the last segment survives as a
                // partial line rather than an empty file.
                Start::Nothing => match last_segment(&handle.path)? {
                    Some(last) => {
                        if let Some(Record::R { l, c, p, ts, d, .. }) =
                            parse_record(last.trim_end_matches(['\n', '\r']))
                        {
                            let first = Record::R {
                                l,
                                f: false,
                                c,
                                p,
                                ts,
                                d,
                                partial: true,
                            };
                            writer.write_all(render_record(&first)?.as_bytes())?;
                            Some((l, true))
                        } else {
                            None
                        }
                    }
                    None => None,
                },
            };
            if kept.is_some() && self.end.is_some() {
                let record = Record::End {
                    t: now_s(),
                    reason: self.end.unwrap_or(EndReason::SourceEnd),
                };
                writer.write_all(render_record(&record)?.as_bytes())?;
            }
            writer.flush()?;
            kept
        };
        let Some((line, partial)) = kept else {
            let _ = std::fs::remove_file(&temporary);
            return Ok(());
        };
        std::fs::rename(&temporary, &handle.path)?;
        self.written = std::fs::metadata(&handle.path).map_or(0, |meta| meta.len());
        self.head_dropped = true;
        self.first_line = line;
        self.partial_first_line = partial;
        // The bytes moved, so every checkpoint of this file is stale from here on.
        store.bump_generation(&handle.path);
        self.file = Some(store.open_append(&handle.path)?);
        Ok(())
    }
}

/// Where the retained part of a rewritten file begins.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Start {
    /// A whole real line begins at `offset`.
    Group { offset: u64, line: u64 },
    /// Only the segments of the last real line fit, so the first one kept is
    /// marked `partial`.
    Segments { line: u64 },
    /// Nothing is worth keeping whole: the caller keeps the last segment instead.
    Nothing,
}

/// Find the first real-line boundary at or after `threshold`.
fn retained_start(path: &Path, threshold: u64) -> io::Result<Start> {
    let file = File::open(path)?;
    let mut reader = BufReader::new(file);
    let mut offset = 0u64;
    let mut line = String::new();
    let mut current: Option<u64> = None;
    let mut last: Option<u64> = None;
    loop {
        line.clear();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            break;
        }
        if let Some(Record::R { l, .. }) = parse_record(line.trim_end_matches(['\n', '\r']))
            && current != Some(l)
        {
            if offset >= threshold {
                return Ok(Start::Group { offset, line: l });
            }
            current = Some(l);
            last = Some(l);
        }
        offset += read as u64;
    }
    Ok(match last {
        // Every boundary is before the threshold: the file is one long real line
        // (or many tiny ones) whose tail is all that can be kept.
        Some(line) => Start::Segments { line },
        None => Start::Nothing,
    })
}

/// Copy one file from `offset`, rewriting the first kept segment when `partial`
/// says the kept part starts inside a real line.
fn copy_from<R: BufRead, W: Write>(
    reader: &mut R,
    writer: &mut W,
    offset: u64,
    partial: bool,
) -> io::Result<()> {
    let mut consumed = 0u64;
    let mut line = String::new();
    let mut marked = false;
    loop {
        line.clear();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            return Ok(());
        }
        if consumed < offset {
            consumed += read as u64;
            continue;
        }
        if partial && !marked {
            marked = true;
            if let Some(Record::R { l, c, p, ts, d, .. }) =
                parse_record(line.trim_end_matches(['\n', '\r']))
            {
                // The first kept segment becomes the first segment of its line, and
                // says so: a continuation whose beginning is gone must be marked,
                // and the prefix is not readable by any selector this round.
                let first = Record::R {
                    l,
                    f: false,
                    c,
                    p,
                    ts,
                    d,
                    partial: true,
                };
                writer.write_all(render_record(&first)?.as_bytes())?;
                consumed += read as u64;
                continue;
            }
        }
        writer.write_all(line.as_bytes())?;
        consumed += read as u64;
    }
}

/// The last `r` record of one file, exactly as it was written.
fn last_segment(path: &Path) -> io::Result<Option<String>> {
    let file = File::open(path)?;
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    let mut last: Option<String> = None;
    loop {
        line.clear();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            break;
        }
        if let Some(Record::R { .. }) = parse_record(line.trim_end_matches(['\n', '\r'])) {
            last = Some(line.clone());
        }
    }
    Ok(last)
}

fn temporary_path(path: &Path) -> PathBuf {
    let mut name = path
        .file_name()
        .map(|name| name.to_owned())
        .unwrap_or_default();
    name.push(".tmp");
    path.with_file_name(name)
}

fn budget(max_bytes: u64) -> usize {
    usize::try_from(max_bytes).unwrap_or(usize::MAX)
}

/// Cut a rendered tail down to `cap` bytes, on a real-line boundary.
fn trim_from_the_front(text: &mut String, cap: usize) {
    if text.len() <= cap {
        return;
    }
    let mut cut = text.len() - cap;
    while cut < text.len() && !text.is_char_boundary(cut) {
        cut += 1;
    }
    // A suffix has to start at a real line, not in the middle of a folded one: the
    // first line break at or after the cut is that boundary.
    match text[cut..].find('\n') {
        Some(index) => {
            cut += index + 1;
            text.drain(..cut);
        }
        // One line bigger than the whole budget: keep its tail as it is.
        None => {
            text.drain(..cut);
        }
    }
}

/// A poisoned lock still holds a valid stream; recovering it is better than
/// dropping a result because one reader panicked.
fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn now_s() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::stream::store::Limits;
    use crate::test_support::temp_dir;

    fn store(label: &str, limits: Limits) -> Arc<StreamStore> {
        StreamStore::open(temp_dir(label), limits).expect("open store")
    }

    fn narrow(label: &str) -> Arc<StreamStore> {
        store(
            label,
            Limits {
                retain: 1024,
                compact_at: 2048,
                discard: 8192,
                ..Limits::default()
            },
        )
    }

    fn page(stream: &Stream, selector: &[&str], max_bytes: usize) -> read::Page {
        let tokens: Vec<String> = selector.iter().map(|token| token.to_string()).collect();
        stream.page(&tokens, max_bytes).expect("page")
    }

    /// Every record of one file, in order.
    fn records(path: &std::path::Path) -> Vec<Record> {
        std::fs::read_to_string(path)
            .expect("read")
            .lines()
            .filter_map(parse_record)
            .collect()
    }

    #[test]
    fn a_result_inside_its_budget_never_becomes_a_file() {
        let store = store("writer-small", Limits::default());
        let stream = Stream::foreground(Arc::clone(&store), None, 4096);
        stream.write(Channel::Stdout, b"one\ntwo\n");
        stream.write(Channel::Stderr, b"warn\n");
        assert_eq!(stream.id(), None, "no id before the file exists");
        assert_eq!(stream.path(), None);
        let facts = stream.finish(EndReason::SourceEnd);
        assert!(facts.source_complete, "a small result is complete");
        assert_eq!(facts.incomplete_reason, None);
        assert_eq!(facts.total_lines, 3);
        assert!(facts.bytes_kept > 0, "the buffered records are the result");
        assert!(store.list(None).expect("list").is_empty(), "no file at all");
        let tail = stream.tail();
        assert_eq!(tail.stdout, "one\ntwo");
        assert_eq!(tail.stderr, "warn");
    }

    #[test]
    fn crossing_the_budget_creates_one_file_and_an_id() {
        let store = store("writer-spill", Limits::default());
        let stream = Stream::foreground(Arc::clone(&store), None, 256);
        let line = "x".repeat(99);
        for _ in 0..4 {
            stream.write(Channel::Stdout, format!("{line}\n").as_bytes());
        }
        let id = stream.id().expect("the file exists past the budget");
        let path = stream.path().expect("path");
        assert_eq!(store.list(None).expect("list").len(), 1);
        let facts = stream.finish(EndReason::SourceEnd);
        assert_eq!(facts.bytes_seen, 396, "the four line ends are separators");
        assert!(!facts.head_dropped);
        let file = std::fs::read_to_string(&path).expect("read");
        assert!(file.starts_with("{\"k\":\"meta\""), "{file}");
        assert!(
            file.trim_end().ends_with("\"reason\":\"source-end\"}"),
            "{file}"
        );
        let expected = [line.as_str(); 4].join("\n");
        assert_eq!(page(&stream, &["1-10", "raw"], 0).text, expected);
        assert_eq!(page(&stream, &["1-10"], 0).total_lines, 4);
        assert_eq!(store.resolve(None, &id).expect("resolves"), path);
    }

    #[test]
    fn interleaved_channels_share_one_monotonic_line_sequence() {
        let store = store("writer-interleave", Limits::default());
        let stream = Stream::create(Arc::clone(&store), None, 4096).expect("create");
        stream.write(Channel::Stdout, b"a\nb");
        stream.write(Channel::Stderr, b"c\nd\n");
        stream.write(Channel::Stdout, b"e\n");
        stream.finish(EndReason::SourceEnd);
        // Each channel folds its own bytes; the merged order is the order the real
        // lines finished in, and every one of them took the next number.
        let numbers: Vec<u64> = records(&stream.path().expect("path"))
            .iter()
            .filter_map(|record| match record {
                Record::R { l, .. } => Some(*l),
                _ => None,
            })
            .collect();
        assert_eq!(numbers, vec![1, 2, 3, 4], "monotonic, gap-free");
        // A line takes its number when it is written, so the merged order is the
        // completion order: the two stderr lines are complete at once, `a` waits for
        // stdout's next line, and `be` closes that line last.
        assert_eq!(page(&stream, &["1-10", "raw"], 0).text, "c\nd\na\nbe");
        assert_eq!(page(&stream, &["1-10"], 0).total_lines, 4);
    }

    #[test]
    fn a_cut_never_lands_between_the_segments_of_one_line() {
        let store = store("writer-group", Limits::default());
        let stream = Stream::create(Arc::clone(&store), None, 4096).expect("create");
        // 1200 characters is five folded segments of one real line.
        let long = "y".repeat(1200);
        stream.write(Channel::Stdout, format!("{long}\n").as_bytes());
        stream.write(Channel::Stderr, b"other\n");
        stream.finish(EndReason::SourceEnd);
        let all = records(&stream.path().expect("path"));
        let mut runs: Vec<u64> = Vec::new();
        let mut last: Option<u64> = None;
        for record in &all {
            if let Record::R { l, .. } = record
                && last != Some(*l)
            {
                runs.push(*l);
                last = Some(*l);
            }
        }
        assert_eq!(runs, vec![1, 2], "each real line is one contiguous run");
        let rendered = page(&stream, &["1-1"], 0).text;
        assert!(
            rendered.lines().count() >= 5,
            "a 1200-byte line is at least five display lines: {rendered:?}"
        );
        assert!(rendered.starts_with("1:yyy"));
        assert!(
            rendered.lines().all(|line| line.starts_with("↳")
                || line
                    .chars()
                    .next()
                    .is_some_and(|first| first.is_ascii_digit())),
            "every display line is a numbered line or a marked continuation: {rendered:?}"
        );
    }

    #[test]
    fn yes_like_output_stops_at_the_ceiling_and_says_so() {
        let store = narrow("writer-ceiling");
        let stream = Stream::create(Arc::clone(&store), None, 1024).expect("create");
        let chunk = vec![b'y'; 512];
        let mut reported = 0;
        let mut written = 0u64;
        while written < store.limits().discard + 4096 {
            if stream.write(Channel::Stdout, &chunk) == Verdict::Ceiling {
                reported += 1;
            }
            written += chunk.len() as u64;
        }
        assert_eq!(reported, 1, "the ceiling is reported once");
        let facts = stream.finish(EndReason::Ceiling);
        assert!(!facts.source_complete);
        assert_eq!(facts.incomplete_reason, Some(IncompleteReason::Ceiling));
        assert_eq!(
            store.end_reason(&stream.path().expect("path")),
            Some(EndReason::Ceiling)
        );
    }

    #[test]
    fn the_memory_high_water_stays_near_the_inline_budget() {
        let store = store("writer-high-water", Limits::default());
        let inline = 8 * 1024;
        let stream = Stream::foreground(Arc::clone(&store), None, inline as u64);
        let mut high_water = 0;
        // Four MiB of two-byte lines: the tail alone would be the whole output if it
        // were kept, so this is the case the bound exists for.
        for _ in 0..2048 {
            stream.write(Channel::Stdout, "y\n".repeat(1024).as_bytes());
            high_water = high_water.max(stream.memory_bytes());
        }
        let bound = inline + GROUP_BYTES;
        assert!(
            high_water <= bound,
            "peak memory {high_water} exceeds {bound}"
        );
        let tail = stream.tail();
        assert!(
            tail.stdout.len() <= inline + 2,
            "tail {}",
            tail.stdout.len()
        );
        let facts = stream.finish(EndReason::SourceEnd);
        assert_eq!(
            facts.bytes_seen,
            2 * 1024 * 1024,
            "folded bytes, not records"
        );
        assert!(facts.bytes_kept > 0);
    }

    #[test]
    fn a_single_line_past_the_retention_budget_keeps_its_tail_as_partial() {
        let store = narrow("writer-partial");
        let stream = Stream::create(Arc::clone(&store), None, 1024).expect("create");
        // One real line, written in pieces because it never ends: 8 KiB, well past
        // the 1 KiB retention budget.
        for _ in 0..16 {
            stream.write(Channel::Stdout, &vec![b'z'; 512]);
        }
        stream.write(Channel::Stdout, b"\n");
        stream.finish(EndReason::SourceEnd);
        let path = stream.path().expect("path");
        let all = records(&path);
        assert_eq!(all[0].kind(), "meta", "the meta record always survives");
        let first = all
            .iter()
            .find_map(|record| match record {
                Record::R { partial, .. } => Some(*partial),
                _ => None,
            })
            .expect("one kept segment");
        assert!(first, "the first kept segment is marked partial");
        let page = page(&stream, &["1-1"], 0);
        assert!(
            page.partial_first_line,
            "the page says its first line is cut"
        );
        assert_eq!(page.first_line, 1, "one real line, one number");
    }

    #[test]
    fn a_compaction_keeps_meta_and_invalidates_the_checkpoints() {
        let store = narrow("writer-compact");
        let stream = Stream::create(Arc::clone(&store), None, 1024).expect("create");
        for index in 0..200 {
            stream.write(Channel::Stdout, format!("line {index:03}\n").as_bytes());
        }
        let path = stream.path().expect("path");
        let generation = store.generation(&path);
        // A read before the compaction leaves checkpoints behind.
        let _before = page(&stream, &["1-5"], 0);
        stream.finish(EndReason::SourceEnd);
        assert!(
            generation > 0 || store.generation(&path) > 0,
            "the file was rewritten"
        );
        let after = page(&stream, &["1-5"], 0);
        assert!(after.head_dropped, "the head was dropped");
        assert!(
            after.first_line > 1,
            "first_line moved to {}",
            after.first_line
        );
        assert_eq!(after.total_lines, 200, "the numbering never resets");
        assert!(store.checkpoints(&path, generation).is_some());
        let all = records(&path);
        assert_eq!(all[0].kind(), "meta", "the rewrite keeps the meta record");
        assert_eq!(all.last().map(Record::kind), Some("end"));
    }
}
