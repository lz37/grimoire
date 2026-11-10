//! The read half of a result: one page of a virtual file, by line range.
//!
//! A read never trusts an index and never keeps one on disk. The first read of a
//! file scans it and remembers a checkpoint every [`CHECKPOINT_LINES`] real lines;
//! a later read seeks to the checkpoint at or before the first requested line and
//! scans from there. The checkpoints live in memory, carry the generation of the
//! file they describe, and are dropped the moment a compaction moves the bytes
//! ([`StreamStore::bump_generation`]): an offset that survived a rewrite would
//! page a reader into the middle of another line.
//!
//! A page is rendered the way the model reads it: the line number and a colon,
//! then the folded segments of that real line, every continuation after the first
//! on its own line behind [`CONTINUATION`]. `raw` suppresses only the number; the
//! marker stays, because without it two folded parts of one line would be
//! indistinguishable from two lines.
//!
//! The one cut allowed inside a real line is the first line of the page being
//! larger than the whole byte budget. That page returns the line's prefix and says
//! `truncated`; it does **not** offer a selector for the rest of that line,
//! because the unit of continuation is a whole real line.

use std::fs::File;
use std::io::{self, BufRead, BufReader, Seek, SeekFrom};
use std::path::Path;

use crate::stream::fold::CONTINUATION;
use crate::stream::selector::{Selector, Span};
use crate::stream::store::{
    CHECKPOINT_LINES, Checkpoints, EndReason, Record, StreamStore, parse_record,
};

/// Bytes one page returns when the caller names no budget.
pub const DEFAULT_PAGE_BYTES: usize = 256 * 1024;

/// One page of a virtual file.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Page {
    /// The rendered lines, joined by newlines; line numbers are suppressed under
    /// `raw`.
    pub text: String,
    /// `l` of the first record the file still holds.
    pub first_line: u64,
    /// `l` of the last line this page returned, or 0 when it returned none.
    pub last_line: u64,
    /// The highest `l` the file has ever held, dropped lines included.
    pub total_lines: u64,
    /// Bytes the file holds.
    pub bytes: u64,
    /// What to read next, when whole lines remain unread.
    pub next_selector: Option<Vec<String>>,
    /// The page stopped at the byte budget.
    pub truncated: bool,
    /// Lines were dropped from the head of this result.
    pub head_dropped: bool,
    /// The first line the file holds is only the tail of a larger line.
    pub partial_first_line: bool,
    /// The result has an `end` record, so no producer can append to it any more.
    pub closed: bool,
    /// Why it ended, when it is closed.
    pub end_reason: Option<EndReason>,
}

impl Page {
    /// The facts this page implies.
    ///
    /// A page is not the producer's terminal frame: it reports what the file holds
    /// now, which is what a caller needs to decide whether to read the rest. The
    /// byte count is the file's, because a compaction that dropped the head did not
    /// leave the original total behind.
    pub fn facts(&self) -> sigil_protocol::Facts {
        let complete = self.closed && self.end_reason == Some(EndReason::SourceEnd);
        sigil_protocol::Facts {
            bytes_seen: self.bytes,
            bytes_kept: self.bytes,
            total_lines: self.total_lines,
            head_dropped: self.head_dropped,
            partial_first_line: self.partial_first_line,
            source_complete: complete,
            incomplete_reason: if complete {
                None
            } else {
                self.end_reason.map(|reason| match reason {
                    EndReason::SourceEnd => sigil_protocol::IncompleteReason::Decode,
                    EndReason::Ceiling => sigil_protocol::IncompleteReason::Ceiling,
                    EndReason::Disconnect => sigil_protocol::IncompleteReason::Disconnect,
                    EndReason::Decode => sigil_protocol::IncompleteReason::Decode,
                    EndReason::NodeShutdown => sigil_protocol::IncompleteReason::NodeShutdown,
                })
            },
            exit_code: None,
            signal: None,
            duration_ms: None,
            parts: Vec::new(),
        }
    }
}

/// Read one page of one result.
///
/// The selector follows the shared grammar; an unusable token is an
/// `InvalidInput` error rather than a silently different page.
pub fn page(
    store: &StreamStore,
    path: &Path,
    selector: &[String],
    max_bytes: usize,
) -> io::Result<Page> {
    let budget = if max_bytes == 0 {
        DEFAULT_PAGE_BYTES
    } else {
        max_bytes
    };
    let selector = Selector::parse(selector.iter().map(String::as_str))
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error.to_string()))?;
    // A compaction can rename the file between the scan and the seek, which would
    // make every checkpoint an offset into bytes that are no longer there. The
    // generation is re-checked after the file is open; a mismatch rescans once.
    let mut attempt = 0;
    let (checkpoints, mut reader) = loop {
        let checkpoints = scan(store, path)?;
        let reader = open_at(path, &checkpoints, 0)?;
        if store.generation(path) == checkpoints.generation || attempt > 0 {
            break (checkpoints, reader);
        }
        attempt += 1;
    };
    let total = checkpoints.total_lines;
    let first = checkpoints.first_line;
    let mut ranges = selector.normalize(total);
    // A result whose head was dropped cannot serve the missing lines: the ranges are
    // clamped to what the file still holds, so a page never claims to have read
    // lines that are gone.
    for span in &mut ranges {
        span.start = span.start.max(first);
    }
    ranges.retain(|span| span.start <= span.end);

    let mut page = Page {
        first_line: first,
        total_lines: total,
        bytes: std::fs::metadata(path).map_or(0, |meta| meta.len()),
        head_dropped: first > 1,
        partial_first_line: checkpoints.partial_first_line,
        closed: checkpoints.closed,
        end_reason: checkpoints.end,
        ..Page::default()
    };
    if ranges.is_empty() {
        return Ok(page);
    }

    // Seek to the checkpoint at or before the first requested line.
    seek_to(&mut reader, &checkpoints, ranges[0].start)?;
    let mut view = View {
        page: &mut page,
        budget,
        raw: selector.raw(),
        served: Vec::new(),
        open: None,
        stopped: false,
    };
    let mut line = String::new();
    let mut current: Option<u64> = None;
    let mut segments: Vec<(bool, String)> = Vec::new();
    let mut index = 0usize;

    loop {
        line.clear();
        let read = reader.read_line(&mut line)?;
        let done = read == 0;
        let record = if done {
            None
        } else {
            parse_record(line.trim_end_matches(['\n', '\r']))
        };
        let started = match &record {
            Some(Record::R { l, .. }) => current != Some(*l),
            _ => false,
        };
        if started {
            if let Some(previous) = current {
                while index < ranges.len() && previous > ranges[index].end {
                    view.close(ranges[index]);
                    index += 1;
                }
                if index >= ranges.len() {
                    break;
                }
                if previous >= ranges[index].start
                    && !view.group(previous, &segments, ranges[index].start)
                {
                    break;
                }
            }
            segments.clear();
        }
        if done {
            break;
        }
        if let Some(Record::R { l, f, d, .. }) = record {
            current = Some(l);
            segments.push((f, d));
        }
    }
    // The last group is closed here, at EOF: the loop only closes a group when the
    // next one starts. It still has to be inside the selection, exactly like every
    // group closed inside the loop.
    if !view.stopped
        && let (Some(previous), Some(span)) = (current, ranges.get(index))
        && span.holds(previous)
    {
        let start = span.start;
        let _ = view.group(previous, &segments, start);
    }

    let served = std::mem::take(&mut view.served);
    drop(view);
    let truncated = page.truncated;
    page.next_selector = if truncated {
        next_selector(&selector, total, first, &served)
    } else {
        None
    };
    Ok(page)
}

/// What to read next, with everything before the first retained line removed.
///
/// The selector grammar knows about the file's line count, not about a head that a
/// compaction dropped: a token that still names lines 1..`first-1` would send the
/// next read to lines that no longer exist.
fn next_selector(
    selector: &Selector,
    total: u64,
    first: u64,
    served: &[Span],
) -> Option<Vec<String>> {
    let mut remaining: Vec<Span> = selector
        .normalize(total)
        .into_iter()
        .filter_map(|span| {
            let start = span.start.max(first);
            (start <= span.end).then_some(Span {
                start,
                end: span.end,
            })
        })
        .collect();
    for served in served {
        let mut kept = Vec::with_capacity(remaining.len());
        for span in remaining {
            if served.end < span.start || served.start > span.end {
                kept.push(span);
                continue;
            }
            if span.start < served.start {
                kept.push(Span {
                    start: span.start,
                    end: served.start - 1,
                });
            }
            if served.end < span.end {
                kept.push(Span {
                    start: served.end + 1,
                    end: span.end,
                });
            }
        }
        remaining = kept;
    }
    if remaining.is_empty() {
        return None;
    }
    let mut tokens: Vec<String> = remaining
        .iter()
        .map(|span| format!("{}-{}", span.start, span.end))
        .collect();
    if selector.raw() {
        tokens.push("raw".to_string());
    }
    Some(tokens)
}

/// The rendering state of one page.
///
/// It exists so the scan loop can stay a loop: the budget, the served spans and
/// the "am I inside a served span" flag move together, and a group that does not
/// fit ends the page exactly once.
struct View<'a> {
    page: &'a mut Page,
    budget: usize,
    raw: bool,
    /// The spans this page served, for the continuation selector.
    served: Vec<Span>,
    /// Start of the span being filled, when one is open.
    open: Option<u64>,
    stopped: bool,
}

impl View<'_> {
    /// Render one group. Answers `false` when the page is full.
    fn group(&mut self, line: u64, segments: &[(bool, String)], span_start: u64) -> bool {
        if self.open.is_none() {
            self.open = Some(span_start);
        }
        let rendered = render(line, segments, self.raw);
        if self.page.text.is_empty() {
            if rendered.len() > self.budget {
                // The first line alone is larger than the whole page: its prefix is
                // all this round can show, and the rest of the line has no selector.
                let mut cut = self.budget;
                while cut > 0 && !rendered.is_char_boundary(cut) {
                    cut -= 1;
                }
                self.page.text.push_str(&rendered[..cut]);
                self.page.last_line = line;
                self.page.truncated = true;
                self.stopped = true;
                self.close_open(line);
                return false;
            }
            self.page.text.push_str(&rendered);
            self.page.last_line = line;
            return true;
        }
        if self.page.text.len() + 1 + rendered.len() > self.budget {
            self.page.truncated = true;
            self.stopped = true;
            self.close_open(self.page.last_line);
            return false;
        }
        self.page.text.push('\n');
        self.page.text.push_str(&rendered);
        self.page.last_line = line;
        true
    }

    /// Mark a whole span as served.
    fn close(&mut self, span: Span) {
        self.served.push(span);
        self.open = None;
    }

    /// Close the span being filled at `last`.
    fn close_open(&mut self, last: u64) {
        if let Some(start) = self.open.take()
            && last >= start
        {
            self.served.push(Span { start, end: last });
        }
    }
}

/// Render one real line: `N:` (unless `raw`), its first segment, then every
/// continuation on its own line behind the marker.
fn render(line: u64, segments: &[(bool, String)], raw: bool) -> String {
    let mut text = String::new();
    if !raw {
        text.push_str(&line.to_string());
        text.push(':');
    }
    for (position, (_, segment)) in segments.iter().enumerate() {
        if position > 0 {
            text.push('\n');
            text.push_str(CONTINUATION);
        }
        text.push_str(segment);
    }
    text
}

/// Open one file for reading.
fn open_at(path: &Path, checkpoints: &Checkpoints, line: u64) -> io::Result<BufReader<File>> {
    let mut file = File::open(path)?;
    let offset = checkpoint_offset(checkpoints, line);
    if offset > 0 {
        file.seek(SeekFrom::Start(offset))?;
    }
    Ok(BufReader::new(file))
}

/// Move an open reader to the checkpoint at or before `line`.
fn seek_to(reader: &mut BufReader<File>, checkpoints: &Checkpoints, line: u64) -> io::Result<()> {
    let offset = checkpoint_offset(checkpoints, line);
    if offset > 0 {
        reader.seek(SeekFrom::Start(offset))?;
    }
    Ok(())
}

fn checkpoint_offset(checkpoints: &Checkpoints, line: u64) -> u64 {
    checkpoints
        .points
        .iter()
        .rev()
        .find(|(_, at)| *at <= line)
        .map(|(offset, _)| *offset)
        .unwrap_or(0)
}

/// Scan one file once, or reuse the checkpoints of an unchanged generation.
fn scan(store: &StreamStore, path: &Path) -> io::Result<Checkpoints> {
    let generation = store.generation(path);
    let bytes = std::fs::metadata(path).map_or(0, |meta| meta.len());
    if let Some(cached) = store.checkpoints(path, generation)
        && cached.bytes == bytes
    {
        return Ok(cached);
    }
    let mut reader = BufReader::new(File::open(path)?);
    let mut offset = 0u64;
    let mut points: Vec<(u64, u64)> = Vec::new();
    let mut groups = 0u64;
    let mut current: Option<u64> = None;
    let mut first_line = 0u64;
    let mut total_lines = 0u64;
    let mut partial_first_line = false;
    let mut closed = false;
    let mut end: Option<EndReason> = None;
    let mut line = String::new();
    loop {
        line.clear();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            break;
        }
        match parse_record(line.trim_end_matches(['\n', '\r'])) {
            Some(Record::End { reason, .. }) => {
                closed = true;
                end = Some(reason);
            }
            Some(Record::R { l, partial, .. }) if current != Some(l) => {
                if groups.is_multiple_of(CHECKPOINT_LINES) {
                    points.push((offset, l));
                }
                groups += 1;
                current = Some(l);
                total_lines = total_lines.max(l);
                if first_line == 0 {
                    first_line = l;
                    partial_first_line = partial;
                }
            }
            _ => {}
        }
        offset += read as u64;
    }
    let checkpoints = Checkpoints {
        generation,
        points,
        total_lines,
        first_line,
        partial_first_line,
        bytes,
        closed,
        end,
    };
    store.remember(path, checkpoints.clone());
    Ok(checkpoints)
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::sync::Arc;

    use crate::stream::store::{Channel, EndReason, Limits};
    use crate::stream::writer::Stream;
    use crate::test_support::temp_dir;

    /// One stored result whose content is exactly `lines` lines of `width` bytes.
    fn stored(label: &str, lines: usize, width: usize) -> (Arc<StreamStore>, Arc<Stream>) {
        let store = StreamStore::open(temp_dir(label), Limits::default()).expect("open store");
        let stream = Stream::create(Arc::clone(&store), None, 1024).expect("create");
        for _ in 0..lines {
            stream.write(
                Channel::Stdout,
                format!("{}\n", "x".repeat(width)).as_bytes(),
            );
        }
        stream.finish(EndReason::SourceEnd);
        (store, stream)
    }

    fn read(store: &StreamStore, stream: &Stream, selector: &[&str], max_bytes: usize) -> Page {
        let tokens: Vec<String> = selector.iter().map(|token| token.to_string()).collect();
        page(
            store,
            &stream.path().expect("a stored result"),
            &tokens,
            max_bytes,
        )
        .expect("page")
    }

    #[test]
    fn a_page_cut_lands_on_a_real_line_boundary() {
        let (store, stream) = stored("read-budget", 10, 99);
        // 100 bytes per rendered line with the number and the newline; a 350-byte
        // budget fits three of them and no more.
        let page = read(&store, &stream, &["1-10"], 350);
        assert!(page.truncated, "the page stopped at the budget");
        assert_eq!(page.last_line, 3);
        assert_eq!(page.text.lines().count(), 3);
        assert_eq!(
            page.next_selector,
            Some(vec!["4-10".to_string()]),
            "the rest is a whole-line selector"
        );
        // Every rendered line is complete: no prefix of a wider line sneaked in.
        for line in page.text.lines() {
            assert_eq!(line.len(), 101, "`N:` plus 99 bytes: {line:?}");
        }
    }

    #[test]
    fn a_first_line_larger_than_the_budget_returns_its_prefix_without_a_continuation() {
        let (store, stream) = stored("read-oversize", 1, 1000);
        let page = read(&store, &stream, &["1-1"], 100);
        assert!(page.truncated);
        assert_eq!(page.text.len(), 100, "the prefix is the whole page");
        assert_eq!(page.last_line, 1);
        assert_eq!(
            page.next_selector, None,
            "the rest of a line has no selector: a cut is never inside one"
        );
        assert!(page.text.starts_with("1:xxx"));
    }

    #[test]
    fn raw_suppresses_the_number_and_keeps_the_continuation_marker() {
        let store = StreamStore::open(temp_dir("read-raw"), Limits::default()).expect("open store");
        let stream = Stream::create(Arc::clone(&store), None, 1024).expect("create");
        // 480 characters: two folded segments of one real line.
        stream.write(Channel::Stdout, format!("{}\n", "y".repeat(480)).as_bytes());
        stream.finish(EndReason::SourceEnd);
        let numbered = read(&store, &stream, &["1-1"], 0);
        assert!(numbered.text.starts_with("1:yyy"));
        assert!(numbered.text.contains(&format!("\n{CONTINUATION}")));
        let raw = read(&store, &stream, &["1-1", "raw"], 0);
        assert!(!raw.text.starts_with("1:"), "raw suppresses the number");
        assert!(raw.text.starts_with("yyy"));
        assert!(
            raw.text.contains(&format!("\n{CONTINUATION}")),
            "the marker stays under raw"
        );
    }

    #[test]
    fn a_dropped_head_is_clamped_and_reported() {
        let store = StreamStore::open(
            temp_dir("read-head"),
            Limits {
                retain: 512,
                compact_at: 1024,
                discard: 8192,
                ..Limits::default()
            },
        )
        .expect("open store");
        let stream = Stream::create(Arc::clone(&store), None, 1024).expect("create");
        for index in 0..300 {
            stream.write(Channel::Stdout, format!("line {index:03}\n").as_bytes());
        }
        stream.finish(EndReason::SourceEnd);
        let page = read(&store, &stream, &["1-5"], 0);
        assert!(page.head_dropped);
        assert!(page.first_line > 1);
        assert_eq!(page.total_lines, 300);
        assert!(
            page.text.is_empty(),
            "a range before the first retained line serves nothing"
        );
        let page = read(&store, &stream, &["-3"], 0);
        assert_eq!(page.last_line, 300);
        for number in ["298:", "299:", "300:"] {
            assert!(page.text.contains(number), "{number} missing: {page:?}");
        }
    }

    #[test]
    fn a_closed_result_reports_its_facts_and_a_running_one_does_not() {
        let store =
            StreamStore::open(temp_dir("read-facts"), Limits::default()).expect("open store");
        let stream = Stream::create(Arc::clone(&store), None, 1024).expect("create");
        stream.write(Channel::Stdout, b"one\n");
        let running = read(&store, &stream, &["1-10"], 0);
        assert!(!running.closed);
        assert!(!running.facts().source_complete);
        assert_eq!(running.facts().incomplete_reason, None);
        stream.finish(EndReason::SourceEnd);
        let closed = read(&store, &stream, &["1-10"], 0);
        assert!(closed.closed);
        assert!(closed.facts().source_complete);
    }

    #[test]
    fn an_invalid_token_is_a_broken_request_not_a_different_page() {
        let (store, stream) = stored("read-invalid", 1, 10);
        let tokens = vec!["nonsense".to_string()];
        let error = page(&store, &stream.path().expect("path"), &tokens, 0)
            .expect_err("an invalid selector is refused");
        assert_eq!(error.kind(), io::ErrorKind::InvalidInput);
    }
}
