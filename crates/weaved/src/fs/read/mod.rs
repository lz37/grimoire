//! One `fs.read`: count the file's lines, then render the selected page.
//!
//! Two passes keep memory bounded without an index. The first counts the lines
//! and rejects a file whose bytes are not UTF-8; the second walks the lines the
//! selector picked and renders them exactly the way a stored result is rendered —
//! `N:` before each real line unless the selector carried `raw`, every folded
//! continuation of a line on its own line behind `↳`, and a cut only at a whole
//! real line.
//!
//! The page is bounded twice: by the caller's byte budget (the shared default
//! when it names none) and by one line's own accumulation, which stops at the
//! budget, so a single enormous line is never held whole. A page that stopped at
//! its budget reports `truncated` and the selector for the lines it did not
//! reach.
//!
//! Line text loses its terminator, including the `\r` of a CRLF pair, which is
//! what the native `read` tool shows. Everything else is byte-exact: nothing is
//! trimmed or transcoded. The one re-wrap is the fold, which is the model-facing
//! display contract and is shared with `result`.

use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;

use serde_json::json;
use sigil_protocol::{ErrorCode, ProtocolError, REASON_FILE_CHANGED, REASON_INVALID_SELECTOR};

use super::path;
use super::{not_a_file, not_utf8};

use crate::selection::{FS_READ, Selector, SelectorError, Span};
use crate::stream::fold::fold_line;
use crate::stream::read::DEFAULT_PAGE_BYTES;

/// Read size. Large enough to amortize syscalls, small enough that neither pass
/// ever holds a whole file.
const CHUNK_BYTES: usize = 64 * 1024;

/// One page of one file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome {
    /// The rendered page: `N:` per real line unless `raw`, continuations behind
    /// `↳`.
    pub text: String,
    /// The first line the file holds. A real file never drops its head, so this
    /// is always 1; the field exists so a file page and a result page read the
    /// same way.
    pub first_line: u64,
    /// Last line this page returned, or 0 when it returned none.
    pub last_line: u64,
    /// Lines in the file, not lines returned.
    pub total_lines: u64,
    /// What to read next, when whole lines remain unread.
    pub next_selector: Option<Vec<String>>,
    /// The page stopped at its byte budget.
    pub truncated: bool,
    pub version: String,
}

/// Read one file and render the page `selector` asks for.
pub fn read_file(
    target: &Path,
    selector: &[String],
    max_bytes: usize,
) -> Result<Outcome, ProtocolError> {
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

    let selector = Selector::parse(selector.iter().map(String::as_str), FS_READ)
        .map_err(|error| invalid_selector(selector, &error))?;
    let total_lines = count_lines(&mut file, &display)?;
    let spans = selector.normalize(total_lines);
    let budget = if max_bytes == 0 {
        DEFAULT_PAGE_BYTES
    } else {
        max_bytes
    };
    let page = render(&mut file, &display, &spans, selector.raw(), budget)?;
    let next_selector = selector.next_selector(total_lines, 1, &page.served);
    let truncated = page.truncated || next_selector.is_some();

    let after = file
        .metadata()
        .map_err(|error| path::from_io(&display, "stat", &error))?;
    let version = path::version(&before);
    if path::version(&after) != version {
        return Err(ProtocolError::new(
            ErrorCode::UpstreamError,
            format!("{display} changed while it was being read"),
        )
        .with_data(json!({ "reason": REASON_FILE_CHANGED, "path": display })));
    }

    Ok(Outcome {
        text: page.text,
        first_line: 1,
        last_line: page.last_line,
        total_lines,
        next_selector,
        truncated,
        version,
    })
}

/// Count the file's lines and reject bytes that are not UTF-8.
fn count_lines(file: &mut File, display: &str) -> Result<u64, ProtocolError> {
    file.seek(SeekFrom::Start(0))
        .map_err(|error| path::from_io(display, "read", &error))?;

    let mut buffer = vec![0u8; CHUNK_BYTES];
    let mut consumed: u64 = 0;
    let mut newlines: u64 = 0;
    let mut last: Option<u8> = None;
    let mut pending: Vec<u8> = Vec::new();
    let mut pending_at: u64 = 0;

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
                newlines,
                display,
            )?;
            newlines += chunk.iter().filter(|byte| **byte == b'\n').count() as u64;
            last = chunk.last().copied();
            consumed += read as u64;
        }
    }

    if !pending.is_empty() {
        return Err(not_utf8(display, pending_at, newlines + 1));
    }
    // A file that ends in a newline has no further line; anything else does.
    Ok(match last {
        Some(b'\n') | None => newlines,
        Some(_) => newlines + 1,
    })
}

/// The page one read rendered.
#[derive(Debug, Default)]
struct Page {
    text: String,
    last_line: u64,
    truncated: bool,
    /// The spans this page served, for the continuation selector.
    served: Vec<Span>,
}

/// Render the selected lines of one file, stopping at the byte budget.
fn render(
    file: &mut File,
    display: &str,
    spans: &[Span],
    raw: bool,
    budget: usize,
) -> Result<Page, ProtocolError> {
    let mut page = Page::default();
    if spans.is_empty() {
        return Ok(page);
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|error| path::from_io(display, "read", &error))?;

    let mut buffer = vec![0u8; CHUNK_BYTES];
    let mut content: Vec<u8> = Vec::new();
    let mut line: u64 = 0;
    let mut index = 0usize;
    let mut open: Option<u64> = None;
    let mut selected = start_line(&mut page, spans, &mut index, &mut open, 1);
    let mut overflowed = false;

    {
        let mut reader = BufReader::with_capacity(CHUNK_BYTES, &mut *file);
        'read: loop {
            let read = reader
                .read(&mut buffer)
                .map_err(|error| path::from_io(display, "read", &error))?;
            if read == 0 {
                break;
            }
            for byte in &buffer[..read] {
                if *byte == b'\n' {
                    if selected && !push(&mut page, line, &content, overflowed, raw, budget) {
                        close_open(&mut page, &mut open);
                        return Ok(page);
                    }
                    line += 1;
                    content.clear();
                    overflowed = false;
                    selected = start_line(&mut page, spans, &mut index, &mut open, line + 1);
                    if index >= spans.len() {
                        break 'read;
                    }
                    continue;
                }
                if selected && !overflowed {
                    if content.len() < budget {
                        content.push(*byte);
                    } else {
                        overflowed = true;
                    }
                }
            }
        }
    }

    // The last line has no terminator, so its newline branch never ran.
    if selected && !push(&mut page, line, &content, overflowed, raw, budget) {
        close_open(&mut page, &mut open);
        return Ok(page);
    }
    if let (Some(start), Some(span)) = (open.take(), spans.get(index)) {
        page.served.push(Span {
            start,
            end: span.end,
        });
    }
    Ok(page)
}

/// Decide whether a line belongs to the page, closing the spans it has passed.
///
/// Answers `false` when the line is not selected; a line past the last span also
/// advances `index` to the end so the caller can stop reading.
fn start_line(
    page: &mut Page,
    spans: &[Span],
    index: &mut usize,
    open: &mut Option<u64>,
    number: u64,
) -> bool {
    loop {
        let Some(span) = spans.get(*index) else {
            return false;
        };
        if span.holds(number) {
            open.get_or_insert(span.start);
            return true;
        }
        if number <= span.start {
            return false;
        }
        if let Some(start) = open.take() {
            page.served.push(Span {
                start,
                end: span.end,
            });
        }
        *index += 1;
    }
}

/// Mark the span being filled as served up to the last line the page returned.
///
/// A span whose first line already did not fit served nothing, so it stays out of
/// `served` and the continuation selector offers it again.
fn close_open(page: &mut Page, open: &mut Option<u64>) {
    if let Some(start) = open.take()
        && page.last_line >= start
    {
        page.served.push(Span {
            start,
            end: page.last_line,
        });
    }
}

/// Append one rendered line. Answers `false` when the page is full.
fn push(
    page: &mut Page,
    line: u64,
    content: &[u8],
    overflowed: bool,
    raw: bool,
    budget: usize,
) -> bool {
    let number = line + 1;
    let rendered = render_line(number, content, overflowed, raw);
    if page.text.is_empty() {
        if rendered.len() > budget {
            // The first line alone is larger than the whole page: its prefix is
            // all this round can show, and the rest of the line has no selector.
            let mut cut = budget;
            while cut > 0 && !rendered.is_char_boundary(cut) {
                cut -= 1;
            }
            page.text.push_str(&rendered[..cut]);
            page.last_line = number;
            page.truncated = true;
            return false;
        }
        page.text.push_str(&rendered);
        page.last_line = number;
        return true;
    }
    if page.text.len() + 1 + rendered.len() > budget {
        page.truncated = true;
        return false;
    }
    page.text.push('\n');
    page.text.push_str(&rendered);
    page.last_line = number;
    true
}

/// Render one real line: its number and a colon unless `raw`, then the folded
/// segments with `↳` before every continuation.
fn render_line(number: u64, content: &[u8], overflowed: bool, raw: bool) -> String {
    // A capped line may end anywhere, so only a whole line loses its `\r`.
    let bytes = if overflowed {
        content
    } else {
        match content.split_last() {
            Some((&b'\r', head)) => head,
            _ => content,
        }
    };
    // The file is valid UTF-8, so only the byte-budget cap can end mid-character.
    let lossy;
    let text = match std::str::from_utf8(bytes) {
        Ok(text) => text,
        Err(error) => {
            lossy = String::from_utf8_lossy(&bytes[..error.valid_up_to()]).into_owned();
            &lossy
        }
    };
    let folded = fold_line(text);
    if raw {
        folded
    } else {
        format!("{number}:{folded}")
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

/// `bad_frame` for a token list that is not part of the shared grammar.
fn invalid_selector(tokens: &[String], error: &SelectorError) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::BadFrame,
        format!("invalid fs.read selector: {error}"),
    )
    .with_data(json!({ "reason": REASON_INVALID_SELECTOR, "selector": tokens }))
}

#[cfg(test)]
mod tests;
