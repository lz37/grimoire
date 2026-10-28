//! One `fs.read`: scan the whole file for its exact line count and UTF-8
//! validity, then materialize only the requested window.
//!
//! The scan is bounded in memory: chunked reading, one 64 KiB buffer, and at
//! most `MAX_WINDOW` recorded byte ranges. The window itself is capped at
//! [`MAX_OUTPUT_BYTES`] of selected text, so a single enormous line cannot be
//! returned whole.
//!
//! Line text loses its terminator, including the `\r` of a CRLF pair, which is
//! what the native `read` tool shows. Everything else is byte-exact: nothing is
//! trimmed, re-wrapped, or transcoded.

use std::collections::VecDeque;
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;

use serde_json::json;
use sigil_protocol::{ErrorCode, FsReadLine, ProtocolError};

use super::path::{self, REASON_NOT_FOUND};
use super::selector::{MAX_WINDOW, Selector, Window};
use super::{not_a_file, not_utf8};

/// Hard cap on the selected text of one read.
pub const MAX_OUTPUT_BYTES: usize = 256 * 1024;

/// Read size. Large enough to amortize syscalls, small enough that the scan
/// never holds a whole file.
const CHUNK_BYTES: usize = 64 * 1024;

/// What window a caller wants, before the file's line count is known.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowRequest {
    /// The request's own `offset`/`limit`.
    Fixed(Window),
    /// A parsed selector, with the request's window as the fallback for forms
    /// that carry no range of their own.
    Selected { selector: Selector, default: Window },
}

impl WindowRequest {
    fn recording(self) -> Recording {
        match self {
            Self::Fixed(window) => Recording::Forward {
                offset: window.offset,
                limit: window.limit,
            },
            Self::Selected { selector, default } => match selector {
                Selector::Tail(lines) => Recording::Tail {
                    keep: lines.min(MAX_WINDOW) as usize,
                },
                other => {
                    let window = other.window(0, default);
                    Recording::Forward {
                        offset: window.offset,
                        limit: window.limit,
                    }
                }
            },
        }
    }

    fn window(self, total_lines: u64) -> Window {
        match self {
            Self::Fixed(window) => window,
            Self::Selected { selector, default } => selector.window(total_lines, default),
        }
    }
}

/// The window that was actually read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome {
    pub offset: u64,
    pub total_lines: u64,
    pub lines: Vec<FsReadLine>,
    pub version: String,
}

/// Read one file and return the requested window.
pub fn read_file(target: &Path, request: WindowRequest) -> Result<Outcome, ProtocolError> {
    let display = path::display(target);
    let mut file = File::open(target).map_err(|error| path::from_io(&display, "open", &error))?;
    let before = file
        .metadata()
        .map_err(|error| path::from_io(&display, "stat", &error))?;
    if before.is_dir() {
        return Err(not_a_file(&display, "directory"));
    }
    if !before.is_file() {
        return Err(not_a_file(&display, "special"));
    }

    let scan = scan(&mut file, &display, request.recording())?;
    let window = request.window(scan.total_lines);
    // Mirrors the native read tool: an offset past the end is an error, except
    // for the one sensible empty case (line 1 of an empty file).
    if window.offset > scan.total_lines && !(scan.total_lines == 0 && window.offset == 1) {
        return Err(offset_out_of_range(
            &display,
            window.offset,
            scan.total_lines,
        ));
    }

    let (offset, lines) = materialise(&mut file, &display, &scan.ranges, window)?;

    let after = file
        .metadata()
        .map_err(|error| path::from_io(&display, "stat", &error))?;
    let version = path::version(&before);
    if path::version(&after) != version {
        return Err(ProtocolError::new(
            ErrorCode::UpstreamError,
            format!("{display} changed while it was being read"),
        )
        .with_data(json!({ "reason": "file_changed", "path": display })));
    }

    Ok(Outcome {
        offset,
        total_lines: scan.total_lines,
        lines,
        version,
    })
}

/// Which lines the scan remembers while it counts the rest.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Recording {
    /// Keep the lines inside one ascending window.
    Forward { offset: u64, limit: u64 },
    /// Keep the last `keep` lines; the window is only known at end of file.
    Tail { keep: usize },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct LineRange {
    number: u64,
    /// Byte offset of the first byte of the line.
    start: u64,
    /// Byte offset just past the last content byte, before the terminator.
    end: u64,
}

impl LineRange {
    fn length(self) -> u64 {
        self.end.saturating_sub(self.start)
    }
}

#[derive(Debug)]
struct Scan {
    total_lines: u64,
    ranges: Vec<LineRange>,
}

fn scan(file: &mut File, display: &str, recording: Recording) -> Result<Scan, ProtocolError> {
    file.seek(SeekFrom::Start(0))
        .map_err(|error| path::from_io(display, "read", &error))?;

    let mut buffer = vec![0u8; CHUNK_BYTES];
    let mut consumed: u64 = 0;
    let mut line_start: u64 = 0;
    let mut line_number: u64 = 0;
    let mut pending: Vec<u8> = Vec::new();
    let mut pending_at: u64 = 0;
    let mut ranges: VecDeque<LineRange> = VecDeque::new();

    {
        let mut reader = BufReader::with_capacity(CHUNK_BYTES, &mut *file);
        loop {
            let read = reader
                .read(&mut buffer)
                .map_err(|error| path::from_io(display, "read", &error))?;
            if read == 0 {
                break;
            }
            let chunk = &buffer[..read];
            check_utf8(
                &mut pending,
                &mut pending_at,
                chunk,
                consumed,
                line_number,
                display,
            )?;
            for (index, byte) in chunk.iter().enumerate() {
                if *byte != b'\n' {
                    continue;
                }
                line_number += 1;
                let end = consumed + index as u64;
                record(
                    recording,
                    &mut ranges,
                    LineRange {
                        number: line_number,
                        start: line_start,
                        end,
                    },
                );
                line_start = end + 1;
            }
            consumed += read as u64;
        }
    }

    if !pending.is_empty() {
        return Err(not_utf8(display, pending_at, line_number + 1));
    }
    // A file that ends in a newline has no further line; anything else does.
    if line_start < consumed {
        line_number += 1;
        record(
            recording,
            &mut ranges,
            LineRange {
                number: line_number,
                start: line_start,
                end: consumed,
            },
        );
    }

    Ok(Scan {
        total_lines: line_number,
        ranges: ranges.into(),
    })
}

fn record(recording: Recording, ranges: &mut VecDeque<LineRange>, line: LineRange) {
    match recording {
        Recording::Forward { offset, limit } => {
            if line.number >= offset && line.number < offset.saturating_add(limit) {
                ranges.push_back(line);
            }
        }
        Recording::Tail { keep } => {
            ranges.push_back(line);
            while ranges.len() > keep {
                ranges.pop_front();
            }
        }
    }
}

/// Validate one chunk of UTF-8, carrying a split sequence to the next chunk.
///
/// `pending` never exceeds three bytes, so the joined buffer is one chunk plus
/// a handful of bytes and only exists when a multibyte character straddled the
/// previous boundary.
fn check_utf8(
    pending: &mut Vec<u8>,
    pending_at: &mut u64,
    chunk: &[u8],
    chunk_at: u64,
    complete_lines: u64,
    display: &str,
) -> Result<(), ProtocolError> {
    if pending.is_empty() {
        return match std::str::from_utf8(chunk) {
            Ok(_) => Ok(()),
            Err(error) if error.error_len().is_some() => Err(not_utf8(
                display,
                chunk_at + error.valid_up_to() as u64,
                line_of(chunk, error.valid_up_to(), complete_lines),
            )),
            Err(error) => {
                let rest = &chunk[error.valid_up_to()..];
                *pending_at = chunk_at + error.valid_up_to() as u64;
                pending.extend_from_slice(rest);
                Ok(())
            }
        };
    }

    let mut joined = Vec::with_capacity(pending.len() + chunk.len());
    joined.extend_from_slice(pending);
    joined.extend_from_slice(chunk);
    let base = *pending_at;
    match std::str::from_utf8(&joined) {
        Ok(_) => {
            pending.clear();
            Ok(())
        }
        Err(error) if error.error_len().is_some() => Err(not_utf8(
            display,
            base + error.valid_up_to() as u64,
            line_of(&joined, error.valid_up_to(), complete_lines),
        )),
        Err(error) => {
            let start = error.valid_up_to();
            *pending_at = base + start as u64;
            pending.clear();
            pending.extend_from_slice(&joined[start..]);
            Ok(())
        }
    }
}

/// The 1-based line an invalid byte falls on: complete lines before this data,
/// plus the newlines inside the valid prefix, plus one.
fn line_of(data: &[u8], valid_up_to: usize, complete_lines: u64) -> u64 {
    let newlines = data[..valid_up_to]
        .iter()
        .filter(|byte| **byte == b'\n')
        .count() as u64;
    complete_lines + newlines + 1
}

/// Read the recorded lines, stopping at the output cap.
fn materialise(
    file: &mut File,
    display: &str,
    ranges: &[LineRange],
    window: Window,
) -> Result<(u64, Vec<FsReadLine>), ProtocolError> {
    let mut lines: Vec<FsReadLine> = Vec::new();
    let mut used = 0usize;
    for range in ranges {
        let separator = usize::from(!lines.is_empty());
        let length = range.length() as usize;
        if used + separator + length > MAX_OUTPUT_BYTES {
            if lines.is_empty() {
                let text = read_line(file, display, *range, MAX_OUTPUT_BYTES)?;
                lines.push(FsReadLine {
                    number: range.number,
                    text,
                });
            }
            break;
        }
        let text = read_line(file, display, *range, length)?;
        used += separator + length;
        lines.push(FsReadLine {
            number: range.number,
            text,
        });
    }
    let offset = lines.first().map_or(window.offset, |line| line.number);
    Ok((offset, lines))
}

fn read_line(
    file: &mut File,
    display: &str,
    range: LineRange,
    cap: usize,
) -> Result<String, ProtocolError> {
    let length = range.length();
    let want = length.min(cap as u64) as usize;
    let mut buffer = vec![0u8; want];
    file.seek(SeekFrom::Start(range.start))
        .map_err(|error| path::from_io(display, "read", &error))?;
    file.read_exact(&mut buffer)
        .map_err(|error| path::from_io(display, "read", &error))?;

    if want as u64 == length && buffer.last() == Some(&b'\r') {
        buffer.pop();
    }
    // The file is valid UTF-8, so only a capped read can end mid-character.
    Ok(match std::str::from_utf8(&buffer) {
        Ok(text) => text.to_string(),
        Err(error) => String::from_utf8_lossy(&buffer[..error.valid_up_to()]).into_owned(),
    })
}

fn offset_out_of_range(display: &str, offset: u64, total_lines: u64) -> ProtocolError {
    path::invalid(
        format!("offset {offset} is out of range for {display} ({total_lines} lines)"),
        json!({
            "reason": REASON_NOT_FOUND,
            "detail": "offset_out_of_range",
            "path": display,
            "offset": offset,
            "totalLines": total_lines,
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::test_support::temp_dir;

    fn fixed(offset: u64, limit: u64) -> WindowRequest {
        WindowRequest::Fixed(Window::new(offset, limit))
    }

    fn selected(suffix: &str, default: Window) -> WindowRequest {
        WindowRequest::Selected {
            selector: Selector::parse(suffix).expect("valid selector"),
            default,
        }
    }

    fn write(name: &str, content: &[u8]) -> std::path::PathBuf {
        let dir = temp_dir(name);
        let path = dir.join("file.txt");
        std::fs::write(&path, content).expect("write sample");
        path
    }

    fn texts(outcome: &Outcome) -> Vec<(u64, &str)> {
        outcome
            .lines
            .iter()
            .map(|line| (line.number, line.text.as_str()))
            .collect()
    }

    #[test]
    fn a_window_reports_the_exact_line_count() {
        let path = write("read-window", b"one\ntwo\nthree\nfour\nfive\n");
        let outcome = read_file(&path, fixed(2, 2)).expect("read");
        assert_eq!(outcome.total_lines, 5);
        assert_eq!(outcome.offset, 2);
        assert_eq!(texts(&outcome), vec![(2, "two"), (3, "three")]);
    }

    #[test]
    fn a_trailing_newline_does_not_create_a_line_and_no_newline_does_not_lose_one() {
        assert_eq!(
            read_file(&write("read-eof-newline", b"a\nb\n"), fixed(1, 10))
                .expect("read")
                .total_lines,
            2
        );
        assert_eq!(
            read_file(&write("read-eof-plain", b"a\nb"), fixed(1, 10))
                .expect("read")
                .total_lines,
            2
        );
        let empty = read_file(&write("read-empty", b""), fixed(1, 10)).expect("read");
        assert_eq!(empty.total_lines, 0);
        assert_eq!(empty.offset, 1);
        assert!(empty.lines.is_empty());
        assert!(empty.version.starts_with("v1-"));
    }

    #[test]
    fn crlf_terminators_are_stripped_but_content_is_not_touched() {
        let path = write("read-crlf", b"one\r\ntwo\r\nthree\r\n");
        let outcome = read_file(&path, fixed(1, 3)).expect("read");
        assert_eq!(texts(&outcome), vec![(1, "one"), (2, "two"), (3, "three")]);
    }

    #[test]
    fn a_lone_carriage_return_is_content() {
        let path = write("read-cr", b"one\rtwo\n");
        let outcome = read_file(&path, fixed(1, 1)).expect("read");
        assert_eq!(texts(&outcome), vec![(1, "one\rtwo")]);
    }

    #[test]
    fn selectors_resolve_against_the_real_line_count() {
        let path = write("read-select", b"1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n");
        let default = Window::new(1, MAX_WINDOW);

        assert_eq!(
            texts(&read_file(&path, selected(":2-4", default)).expect("read")),
            vec![(2, "2"), (3, "3"), (4, "4")]
        );
        assert_eq!(
            texts(&read_file(&path, selected(":5", default)).expect("read")),
            vec![(5, "5")]
        );
        assert_eq!(
            texts(&read_file(&path, selected(":8-", default)).expect("read")),
            vec![(8, "8"), (9, "9"), (10, "10")]
        );
        assert_eq!(
            texts(&read_file(&path, selected(":2+3", default)).expect("read")),
            vec![(2, "2"), (3, "3"), (4, "4")]
        );

        let tail = read_file(&path, selected(":-3", default)).expect("read");
        assert_eq!(tail.offset, 8);
        assert_eq!(texts(&tail), vec![(8, "8"), (9, "9"), (10, "10")]);

        let whole = read_file(&path, selected(":raw", Window::new(3, 2))).expect("read");
        assert_eq!(texts(&whole), vec![(3, "3"), (4, "4")]);
    }

    #[test]
    fn the_tail_form_survives_a_short_file() {
        let path = write("read-tail-short", b"a\nb\n");
        let outcome = read_file(&path, selected(":-60", Window::new(1, MAX_WINDOW))).expect("read");
        assert_eq!(outcome.offset, 1);
        assert_eq!(texts(&outcome), vec![(1, "a"), (2, "b")]);
    }

    #[test]
    fn the_selected_text_is_capped_at_256_kib() {
        let mut content = String::new();
        for index in 0..5000 {
            content.push_str(&format!("{index:0>500}\n"));
        }
        let path = write("read-cap", content.as_bytes());
        let outcome = read_file(&path, fixed(1, MAX_WINDOW)).expect("read");
        assert_eq!(outcome.total_lines, 5000);
        let bytes: usize = outcome.lines.iter().map(|line| line.text.len() + 1).sum();
        assert!(bytes <= MAX_OUTPUT_BYTES, "{bytes} bytes exceeds the cap");
        assert!(
            outcome.lines.len() < MAX_WINDOW as usize,
            "the cap must stop the window before the line limit"
        );
    }

    #[test]
    fn one_giant_line_is_truncated_at_a_character_boundary() {
        let mut content = "中".repeat(MAX_OUTPUT_BYTES);
        content.push('\n');
        let path = write("read-giant-line", content.as_bytes());
        let outcome = read_file(&path, fixed(1, 10)).expect("read");
        assert_eq!(outcome.lines.len(), 1);
        let text = &outcome.lines[0].text;
        assert!(text.len() <= MAX_OUTPUT_BYTES);
        assert!(text.chars().all(|character| character == '中'));
    }

    #[test]
    fn an_offset_past_the_end_is_an_error_but_line_one_of_an_empty_file_is_not() {
        let path = write("read-offset", b"a\nb\n");
        let error = read_file(&path, fixed(3, 10)).expect_err("past EOF");
        assert_eq!(error.code.as_str(), "path_invalid");
        assert_eq!(
            error.data.as_ref().and_then(|data| data["detail"].as_str()),
            Some("offset_out_of_range")
        );

        let empty = write("read-empty-offset", b"");
        assert!(
            read_file(&empty, fixed(1, 10))
                .expect("line 1 of an empty file")
                .lines
                .is_empty()
        );
        assert!(read_file(&empty, fixed(2, 10)).is_err());
    }

    #[test]
    fn invalid_utf8_is_rejected_with_its_offset() {
        let path = write("read-utf8", b"ok\n\xff\xfe\n");
        let error = read_file(&path, fixed(1, 10)).expect_err("not text");
        assert_eq!(error.code.as_str(), "path_invalid");
        let data = error.data.expect("structured data");
        assert_eq!(data["reason"], "illegal_on_target");
        assert_eq!(data["detail"], "not_utf8");
        assert_eq!(data["byte_offset"], 3);
        assert_eq!(data["line"], 2);
    }

    #[test]
    fn a_multibyte_character_split_across_chunks_is_still_valid() {
        let mut content = "a".repeat(CHUNK_BYTES - 1);
        content.push('中');
        content.push('\n');
        let path = write("read-split-char", content.as_bytes());
        let outcome = read_file(&path, fixed(1, 1)).expect("read");
        assert_eq!(outcome.total_lines, 1);
        assert!(outcome.lines[0].text.ends_with('中'));
    }

    #[test]
    fn a_directory_is_not_a_readable_file() {
        let dir = temp_dir("read-directory");
        let error = read_file(&dir, fixed(1, 1)).expect_err("directory");
        assert_eq!(error.code.as_str(), "path_invalid");
        assert_eq!(
            error.data.as_ref().and_then(|data| data["kind"].as_str()),
            Some("directory")
        );
    }

    #[test]
    fn the_version_changes_when_the_file_changes() {
        let dir = temp_dir("read-version");
        let path = dir.join("file.txt");
        std::fs::write(&path, b"a\n").expect("write");
        let first = read_file(&path, fixed(1, 10)).expect("read").version;
        std::fs::write(&path, b"a\nb\n").expect("rewrite");
        let second = read_file(&path, fixed(1, 10)).expect("read").version;
        assert_ne!(first, second);
        assert!(first.starts_with("v1-"));
    }
}
