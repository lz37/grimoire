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

use crate::selection::{LineError, RESULT_READ, Span, read_lines};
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
    // A compaction can rename the file between the scan and the seek, which would
    // make every checkpoint an offset into bytes that are no longer there. The
    // generation is re-checked after the scan; a mismatch rescans once.
    let mut attempt = 0;
    let checkpoints = loop {
        let checkpoints = scan(store, path)?;
        if store.generation(path) == checkpoints.generation || attempt > 0 {
            break checkpoints;
        }
        attempt += 1;
    };
    let mut source = ResultLines {
        path: path.to_path_buf(),
        checkpoints: checkpoints.clone(),
    };
    let line_page =
        read_lines(&mut source, selector, RESULT_READ, budget).map_err(|error| match error {
            LineError::Selector(error) => {
                io::Error::new(io::ErrorKind::InvalidInput, error.to_string())
            }
            LineError::Source(error) => io::Error::other(error.message),
        })?;
    Ok(Page {
        text: line_page.text,
        first_line: line_page.first_line,
        last_line: line_page.last_line,
        total_lines: line_page.total_lines,
        bytes: std::fs::metadata(path).map_or(0, |meta| meta.len()),
        next_selector: line_page.next_selector,
        truncated: line_page.truncated,
        head_dropped: checkpoints.first_line > 1,
        partial_first_line: checkpoints.partial_first_line,
        closed: checkpoints.closed,
        end_reason: checkpoints.end,
    })
}

/// A stored result's records as a line source for the shared driver.
struct ResultLines {
    path: std::path::PathBuf,
    checkpoints: Checkpoints,
}

impl crate::selection::LineSource for ResultLines {
    fn normalize_cr(&self) -> bool {
        false
    }

    fn first_line(&self) -> u64 {
        self.checkpoints.first_line
    }

    fn total_lines(&self) -> u64 {
        self.checkpoints.total_lines
    }

    fn read_range(
        &mut self,
        span: Span,
        sink: &mut dyn FnMut(u64, &[u8], bool) -> bool,
    ) -> Result<(), sigil_protocol::ProtocolError> {
        use sigil_protocol::{ErrorCode, ProtocolError};

        let mut reader = open_at(&self.path, &self.checkpoints, span.start)
            .map_err(|error| ProtocolError::new(ErrorCode::UpstreamError, error.to_string()))?;
        let mut line = String::new();
        let mut current: Option<u64> = None;
        let mut content = String::new();
        loop {
            line.clear();
            let read = reader
                .read_line(&mut line)
                .map_err(|error| ProtocolError::new(ErrorCode::UpstreamError, error.to_string()))?;
            if read == 0 {
                if let Some(number) = current
                    && span.holds(number)
                    && !sink(number, content.as_bytes(), false)
                {
                    return Ok(());
                }
                return Ok(());
            }
            if let Some(Record::R { l, d, .. }) = parse_record(line.trim_end_matches(['\n', '\r']))
            {
                if current != Some(l) {
                    if let Some(previous) = current {
                        if span.holds(previous) && !sink(previous, content.as_bytes(), false) {
                            return Ok(());
                        }
                        if previous >= span.end {
                            return Ok(());
                        }
                    }
                    current = Some(l);
                    content.clear();
                }
                content.push_str(&d);
            }
        }
    }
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

    use crate::fold::CONTINUATION;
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
    fn a_bare_carriage_return_is_content_not_a_crlf_terminator() {
        let store = StreamStore::open(temp_dir("read-bare-cr"), Limits::default()).expect("open");
        let stream = Stream::create(Arc::clone(&store), None, 1024).expect("create");
        stream.write(Channel::Stdout, b"a\r");
        stream.finish(EndReason::SourceEnd);
        let page = read(&store, &stream, &["1-1", "raw"], 0);
        assert_eq!(page.text, "a\r");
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
