//! The write half of a result: memory first, then a file, then a truncated head.
//!
//! One result is one [`Stream`], shared by every producer of that result — both
//! pipes of a foreground command, both pipes of a background job, later the
//! content blocks of an MCP call. The state behind one mutex gives the properties
//! the rest of the node relies on:
//!
//! * **Memory first.** A result whose folded output stays within its inline
//!   budget (`X`) never touches the disk and never gets an id: the buffer *is* the
//!   result. The first folded byte past `X` creates the file, writes the buffer to
//!   it, and from then on only a tail of at most `X` stays in memory.
//! * **A background job always has a file.** Its result must be readable after the
//!   answer, so [`Stream::attach`] starts it spilled even when it prints one byte.
//! * **One real line is one group.** A line's segments are collected until the line
//!   ends and are written together under one `l`, so no other channel's record can
//!   land between them and `total_lines` counts the line once. While one channel is
//!   inside a line, another channel's finished lines wait in a queue instead of
//!   taking a number in between — the file stays a monotonic sequence of complete
//!   lines.
//! * **Bounded by construction.** Past `X`, memory is the shared tail of at most `X`
//!   plus whatever a single still-open line holds. That is the one case the inline
//!   budget cannot bound: a line is folded into segments only as it completes, so a
//!   producer that never prints a newline is bounded by the stop threshold (`D`),
//!   which cancels it.
//!
//! The stop threshold (`D`) is reported to the caller of [`Stream::write`]; the
//! owner of the process cancels it. A stream never kills anything, because the
//! process is not its to own.
//!
//! Compaction keeps the last `Y` **folded bytes** of the file and drops whole real
//! lines from the head; the physical size only decides *when* that rewrite happens
//! (`Yp`). A single real line larger than the whole retention budget cannot be
//! dropped that way: its tail is kept and its first segment is marked `partial`.

use std::collections::VecDeque;
use std::fs::File;
use std::io::{self, BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use sigil_protocol::{DEFAULT_RESULT_BYTES, Facts, IncompleteReason};

use crate::stream::fold::{CONTINUATION, FOLD_WIDTH, Folder, Segment};
use crate::stream::now_s;
#[cfg(test)]
use crate::stream::read;
use crate::stream::store::{
    Channel, EndReason, Handle, Limits, Record, StreamStore, parse_record, render_record,
};
use crate::sync::lock;

/// Bytes one chunk may carry, mirrored from the readers.
///
/// The memory bound is stated in terms of it: a chunk of bytes can fold into more
/// segments, but never into more than this many bytes of text.
pub const GROUP_BYTES: usize = 8 * 1024;

/// What a write decided.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Verdict {
    /// Keep going.
    Continue,
    /// The result crossed the stop threshold (`D`): cancel the command.
    Ceiling,
}

/// Whether a caller-supplied inline budget is usable.
///
/// The node owns the retention rules, so the budget has to sit inside them: wide
/// enough for two folded segments (a smaller budget would cut inside the first
/// line of almost every result) and narrower than the retention budget, so a result
/// that crossed it can still be stored whole. A caller that asks for a gigabyte is
/// not obeyed: it would cancel nothing and store nothing.
pub fn valid_budget(requested: u64, limits: &Limits) -> bool {
    let floor = (4 * FOLD_WIDTH) as u64;
    requested > floor && requested < limits.retain
}

/// The budget this stream actually enforces.
fn budget(requested: u64, limits: &Limits) -> usize {
    if valid_budget(requested, limits) {
        return usize::try_from(requested).unwrap_or(usize::MAX);
    }
    let fallback = DEFAULT_RESULT_BYTES
        .min(limits.retain.saturating_sub(1))
        .max((4 * FOLD_WIDTH) as u64 + 1);
    usize::try_from(fallback).unwrap_or(usize::MAX)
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

    fn total(&self) -> usize {
        self.stdout.len() + self.stderr.len() + self.body.len()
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
    /// One folder per channel: each source folds its own bytes.
    folders: [Folder; 3],
    /// Segments of each channel's still-open real line.
    groups: [Vec<(bool, String)>; 3],
    /// The channel whose real line is open, if one is.
    open: Option<usize>,
    /// Finished lines of other channels, waiting for the open line to end so they
    /// can take the numbers that follow it.
    queue: VecDeque<(Channel, Vec<(bool, String)>)>,
    /// Everything written before the file existed, already rendered as JSONL.
    buffered: String,
    file: Option<File>,
    handle: Option<Handle>,
    tail: Tail,
    /// Bytes in the file: what triggers a rewrite.
    written: u64,
    /// Folded bytes the producers wrote.
    seen: u64,
    /// Folded bytes the file still holds, which is what `Y` bounds.
    logical: u64,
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
            .field("logical", &inner.logical)
            .field("written", &inner.written)
            .field("lines", &inner.last_line)
            .field("closed", &inner.end.is_some())
            .finish_non_exhaustive()
    }
}

impl Stream {
    /// A foreground result: buffered in memory until it crosses the budget.
    pub fn foreground(store: Arc<StreamStore>, agent: Option<String>, max_bytes: u64) -> Arc<Self> {
        let max_bytes = budget(max_bytes, store.limits());
        Arc::new(Self {
            inner: Mutex::new(Inner::new()),
            store,
            agent,
            max_bytes,
        })
    }

    /// A background result: the file exists before the first byte does.
    pub fn attach(
        store: Arc<StreamStore>,
        handle: Handle,
        max_bytes: u64,
    ) -> io::Result<Arc<Self>> {
        let max_bytes = budget(max_bytes, store.limits());
        let written = std::fs::metadata(&handle.path).map_or(0, |meta| meta.len());
        let mut inner = Inner::new();
        inner.written = written;
        inner.file = Some(store.open_append(&handle.path)?);
        inner.handle = Some(handle.clone());
        Ok(Arc::new(Self {
            inner: Mutex::new(inner),
            store,
            agent: handle.agent,
            max_bytes,
        }))
    }

    /// Allocate a result and start it spilled, which is what a background job and
    /// any result that must be addressable before it ends both need.
    #[cfg(test)]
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
    /// The bytes are folded here, so a caller hands over exactly what it read. A
    /// write past the stop threshold answers [`Verdict::Ceiling`] once, and nothing
    /// is absorbed after that: the result is already incomplete, and the owner of
    /// the process is cancelling it.
    pub fn write(&self, channel: Channel, bytes: &[u8]) -> Verdict {
        let mut inner = lock(&self.inner);
        if inner.end.is_some() || inner.failed || inner.refused {
            return Verdict::Continue;
        }
        inner.feed(&self.store, &self.agent, self.max_bytes, channel, bytes);
        if inner.seen > self.store.limits().discard {
            inner.refused = true;
            return Verdict::Ceiling;
        }
        Verdict::Continue
    }

    /// Close the stream: finish every folder, write the `end` record, and report
    /// what a caller needs to describe the result.
    ///
    /// Idempotent: a second call reports the same facts and writes nothing. The
    /// `end` record is committed only after it reached the file, so a stream whose
    /// close failed stays open — [`Stream::closed`] then answers `false` and the
    /// job that owns it announces nothing.
    pub fn finish(&self, reason: EndReason) -> Facts {
        let mut inner = lock(&self.inner);
        if inner.end.is_none() {
            for channel in Channel::ALL {
                inner.feed(&self.store, &self.agent, self.max_bytes, channel, &[]);
                inner.finish_channel(channel, self.max_bytes, &self.store, &self.agent);
            }
            inner.close_stream();
            let reason = if inner.lost > 0 && reason == EndReason::SourceEnd {
                EndReason::Decode
            } else {
                reason
            };
            // The last group may have pushed the file past `Yp`: a closed result is
            // still compacted, so a reader never pays for a head nobody can use.
            if let Err(error) = inner.compact(&self.store) {
                eprintln!("weaved: stream compaction failed: {error}");
            }
            match inner.close(reason) {
                Ok(()) => inner.end = Some(reason),
                Err(error) => inner.fail(&error),
            }
        }
        let reason = inner.end.unwrap_or(reason);
        inner.facts(reason)
    }

    /// Whether the result is closed: an `end` record reached the file.
    pub fn closed(&self) -> bool {
        lock(&self.inner).end.is_some()
    }

    /// The tail of every channel: the suffix of each channel's part of the file.
    pub fn tail(&self) -> Tail {
        let mut inner = lock(&self.inner);
        inner.trim_tails(self.max_bytes);
        inner.tail.clone()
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

    /// Folded bytes this result has accepted, for a test that watches the ceiling.
    #[cfg(test)]
    pub fn seen(&self) -> u64 {
        lock(&self.inner).seen
    }

    /// Make the file unwritable without removing it, so a test can watch a close
    /// fail: the result must stay open rather than announce a completeness it does
    /// not have.
    #[cfg(test)]
    pub fn poison(&self) {
        let mut inner = lock(&self.inner);
        inner.file = None;
        inner.failed = true;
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
        let queued: usize = inner
            .queue
            .iter()
            .flat_map(|(_, segments)| segments.iter())
            .map(|(_, text)| text.len())
            .sum();
        inner.buffered.len() + groups + queued + inner.tail.total()
    }

    /// One page of this result, addressed by the selector a file read uses.
    #[cfg(test)]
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
            open: None,
            queue: VecDeque::new(),
            buffered: String::new(),
            file: None,
            handle: None,
            tail: Tail::default(),
            written: 0,
            seen: 0,
            logical: 0,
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
        self.lost = self.folders.iter().map(|folder| folder.lost_bytes()).sum();
        // A chunk that ends on a line break ends a real line: its group is complete
        // and is written now, so a running job's output is readable without waiting
        // for the command to print another line.
        if bytes.last() == Some(&b'\n') {
            self.close_group(channel);
        }
        // The inline budget is measured on folded bytes: a result that crossed it
        // has to exist as a file from here on. The buffer length is checked too,
        // because a chunk of one-byte lines renders to several times its size in
        // records and the budget must still bound what is held.
        if self.file.is_none()
            && (self.seen > max_bytes as u64 || self.buffered.len() > max_bytes)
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
    /// A `Start` is where the previous real line of this channel ended, so that is
    /// where the group takes its number. Every later segment of the same line is
    /// collected into the same group, so the line's records stay together.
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
            self.close_group(channel);
        }
        // The number of a line is decided only when it is written, so an open line
        // can simply hold the slot: another channel's finished lines wait for it.
        if self.open.is_none() {
            self.open = Some(index);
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
        // The tail is trimmed the moment it exceeds the budget: the excess is one
        // segment, so the memmove is a line, not a budget, and the memory bound is
        // the budget rather than the budget plus a slack.
        if self.tail.total() > max_bytes {
            self.trim_tails(max_bytes);
        }
        if self.file.is_none()
            && (self.seen > max_bytes as u64 || self.buffered.len() > max_bytes)
            && let Err(error) = self.spill(store, agent)
        {
            self.fail(&error);
        }
    }

    /// Keep the tails within one shared budget.
    ///
    /// The budget is one number for the whole result, not one per channel: a command
    /// that prints a full budget on both pipes has still produced one result, and
    /// the memory it costs has to be the same as for one channel. The longest tail
    /// gives up one line at a time until the total fits.
    fn trim_tails(&mut self, cap: usize) {
        for channel in Channel::ALL {
            trim_from_the_front(self.tail.slot(channel), cap);
        }
        let mut total = self.tail.total();
        while total > cap {
            let mut longest = Channel::Stdout;
            let mut length = 0;
            for channel in Channel::ALL {
                let candidate = self.tail.slot(channel).len();
                if candidate > length {
                    length = candidate;
                    longest = channel;
                }
            }
            if length == 0 {
                break;
            }
            let cut = trim_one_line(self.tail.slot(longest));
            if cut == 0 {
                break;
            }
            total = total.saturating_sub(cut);
        }
    }

    /// Close one channel's real line: write it now, or hold it until the open line
    /// of another channel is done.
    fn close_group(&mut self, channel: Channel) {
        let index = channel.index();
        if self.groups[index].is_empty() {
            return;
        }
        let segments = std::mem::take(&mut self.groups[index]);
        if self.open == Some(index) {
            self.open = None;
            self.write_group(channel, segments);
            self.drain_queue();
        } else {
            // Another channel is inside a line: this one takes the numbers after it.
            self.queue.push_back((channel, segments));
        }
    }

    /// Write every line that was waiting for the open one.
    fn drain_queue(&mut self) {
        while let Some((channel, segments)) = self.queue.pop_front() {
            self.write_group(channel, segments);
        }
    }

    /// Render and append one complete real line.
    ///
    /// Every segment takes the same line number, handed out here: the order groups
    /// reach the file is the order their numbers increase in, so the file is a
    /// monotonic sequence of whole lines.
    fn write_group(&mut self, channel: Channel, segments: Vec<(bool, String)>) {
        if segments.is_empty() {
            return;
        }
        let line = self.next_line;
        self.next_line += 1;
        self.last_line = line;
        let ts = now_s();
        let mut rendered = String::new();
        for (continuation, text) in segments {
            self.logical += text.len() as u64;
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
    }

    /// Close whatever line is still open, then everything that waited behind it.
    fn close_stream(&mut self) {
        for channel in Channel::ALL {
            self.close_group(channel);
        }
        self.open = None;
        self.drain_queue();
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

    /// Append the `end` record.
    ///
    /// The caller commits the reason only when this succeeds: a result whose close
    /// failed is open, not complete.
    fn close(&mut self, reason: EndReason) -> io::Result<()> {
        if self.failed {
            return Err(io::Error::other("the result is no longer writable"));
        }
        // A foreground result that never crossed its inline budget has no file: its
        // buffer is the whole result, and there is nothing to close.
        let Some(file) = self.file.as_mut() else {
            return Ok(());
        };
        let record = Record::End { t: now_s(), reason };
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

    /// Rewrite the file when it outgrew `Yp`, keeping its last `Y` folded bytes.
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
        let drop = self.logical.saturating_sub(limits.retain);
        let start = retained_start(&handle.path, drop)?;
        let temporary = temporary_path(&handle.path);
        let kept = {
            let source = File::open(&handle.path)?;
            let mut reader = BufReader::new(source);
            let mut writer = BufWriter::new(File::create(&temporary)?);
            // The meta record is the file's identity: it is always kept.
            let mut meta = String::new();
            reader.read_line(&mut meta)?;
            writer.write_all(meta.as_bytes())?;
            let meta_len = meta.len() as u64;
            let kept = match start {
                Start::Group { offset, line } => {
                    let (retained, _) =
                        copy_from(&mut reader, &mut writer, offset, meta_len, false)?;
                    Some((line, false, retained))
                }
                Start::Segments { offset, line } => {
                    let (retained, _) =
                        copy_from(&mut reader, &mut writer, offset, meta_len, true)?;
                    Some((line, true, retained))
                }
                Start::Nothing => None,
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
        let Some((line, partial, retained)) = kept else {
            let _ = std::fs::remove_file(&temporary);
            return Ok(());
        };
        std::fs::rename(&temporary, &handle.path)?;
        self.written = std::fs::metadata(&handle.path).map_or(0, |meta| meta.len());
        self.logical = retained;
        self.first_line = line;
        // Only whole lines make a head loss: a single line that was cut is reported
        // as `partial_first_line`, not as a dropped head.
        self.head_dropped = line > 1;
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
    /// Only the tail of one real line fits, so the first segment kept is marked
    /// `partial`.
    Segments { offset: u64, line: u64 },
    /// The file holds no whole line at all.
    Nothing,
}

/// Find where the last `retain` folded bytes begin.
///
/// `drop` is how many folded bytes have to go. The walk counts whole lines first;
/// only when one line alone holds more than `drop` does it fall back to segment
/// offsets inside that line.
fn retained_start(path: &Path, drop: u64) -> io::Result<Start> {
    let file = File::open(path)?;
    let mut reader = BufReader::new(file);
    let mut offset = 0u64;
    let mut line = String::new();
    let mut current: Option<u64> = None;
    let mut dropped = 0u64;
    let mut last: Option<(u64, u64, u64)> = None;
    loop {
        line.clear();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            break;
        }
        if let Some(Record::R { l, d, .. }) = parse_record(line.trim_end_matches(['\n', '\r'])) {
            if current != Some(l) {
                if let Some((_, _, size)) = last.take() {
                    dropped += size;
                    if dropped >= drop {
                        return Ok(Start::Group { offset, line: l });
                    }
                }
                last = Some((offset, l, d.len() as u64));
                current = Some(l);
            } else if let Some(group) = last.as_mut() {
                group.2 += d.len() as u64;
            }
        }
        offset += read as u64;
    }
    let Some((start, group_line, _)) = last else {
        return Ok(Start::Nothing);
    };
    // One line holds everything that is left: keep its tail, segment by segment.
    let remaining = drop.saturating_sub(dropped);
    Ok(Start::Segments {
        offset: segment_at(path, start, remaining)?,
        line: group_line,
    })
}

/// The offset of the first segment in the group at `start` whose tail is within
/// `keep` bytes.
fn segment_at(path: &Path, start: u64, keep: u64) -> io::Result<u64> {
    let file = File::open(path)?;
    let mut reader = BufReader::new(file);
    let mut offset = 0u64;
    let mut line = String::new();
    let mut accumulated = 0u64;
    loop {
        line.clear();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            return Ok(start);
        }
        if offset < start {
            offset += read as u64;
            continue;
        }
        if let Some(Record::R { d, .. }) = parse_record(line.trim_end_matches(['\n', '\r'])) {
            // Stop at the first segment whose suffix fits: the one before it would
            // still hold more than the budget.
            if accumulated >= keep {
                return Ok(offset);
            }
            accumulated += d.len() as u64;
        }
        offset += read as u64;
    }
}

/// Copy one file from `offset`, keeping the record that straddles it.
///
/// `consumed` starts after the `meta` line, because `offset` is an absolute file
/// position: starting at zero would silently shift every comparison by the meta
/// record's length. A record that starts before `offset` and ends after it is kept
/// (not skipped) and rewritten as the first segment of a partial line.
fn copy_from<R: BufRead, W: Write>(
    reader: &mut R,
    writer: &mut W,
    offset: u64,
    meta_len: u64,
    force_partial: bool,
) -> io::Result<(u64, bool)> {
    let mut consumed = meta_len;
    let mut retained = 0u64;
    let mut first = true;
    let mut line = String::new();
    loop {
        line.clear();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            return Ok((retained, false));
        }
        if consumed + read as u64 <= offset {
            consumed += read as u64;
            continue;
        }
        // A group boundary keeps its first record as it is; a segment boundary means
        // the line began before the kept part, so its first record must say so.
        let straddles = force_partial || consumed < offset;
        match parse_record(line.trim_end_matches(['\n', '\r'])) {
            Some(Record::R { l, c, p, ts, d, .. }) => {
                if first && straddles {
                    let record = Record::R {
                        l,
                        f: false,
                        c,
                        p,
                        ts,
                        d: d.clone(),
                        partial: true,
                    };
                    writer.write_all(render_record(&record)?.as_bytes())?;
                    retained += d.len() as u64;
                    first = false;
                } else {
                    writer.write_all(line.as_bytes())?;
                    retained += d.len() as u64;
                    first = false;
                }
            }
            _ => writer.write_all(line.as_bytes())?,
        }
        consumed += read as u64;
    }
}

fn temporary_path(path: &Path) -> PathBuf {
    let mut name = path
        .file_name()
        .map(|name| name.to_owned())
        .unwrap_or_default();
    name.push(".tmp");
    path.with_file_name(name)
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

/// Drop the oldest line of one tail, and report how many bytes that freed.
fn trim_one_line(text: &mut String) -> usize {
    match text.find('\n') {
        Some(index) => {
            text.drain(..index + 1);
            index + 1
        }
        None => {
            let mut cut = text.len() / 2;
            while cut > 0 && !text.is_char_boundary(cut) {
                cut -= 1;
            }
            text.drain(..cut);
            cut
        }
    }
}

#[cfg(test)]
mod tests;
