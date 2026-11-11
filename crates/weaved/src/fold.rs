//! Streaming fold: turn a byte stream into segments of at most [`FOLD_WIDTH`]
//! graphemes, one real line at a time.
//!
//! The rules are the model-facing display contract, so they live at the point
//! where bytes arrive rather than in a projection on the far side:
//!
//! * **A real line is split on `\n` from any source.** The fold never guesses a
//!   line boundary from a length; a segment boundary is always inside one line.
//! * **`\r\n` loses the `\r`.** A terminal line is the text between the two
//!   control characters, and a carriage return is not part of it.
//! * **A break prefers whitespace.** Within the next `width` graphemes the last
//!   whitespace is the cut, and the whitespace stays at the end of the earlier
//!   segment; a run with no whitespace (CJK, base64, a hash) is cut exactly at
//!   `width`.
//! * **The last grapheme waits.** A chunk can end in the middle of a grapheme
//!   cluster (base + combining mark, a ZWJ sequence, a flag pair), so the final
//!   cluster of every chunk is held until the next bytes arrive. Without that,
//!   two clusters that belong together would be emitted as two.
//! * **An empty line is a line.** A blank line emits one empty segment, because
//!   dropping it would shift every later line number.
//! * **Invalid bytes are counted, never absorbed.** A byte that cannot start or
//!   continue UTF-8 increments [`Folder::lost_bytes`] and is skipped, so a broken
//!   stream still ends instead of retrying the same byte forever.
//!
//! Memory is bounded by construction: `pending` holds at most `width + 1`
//! graphemes, `carry` at most three undecoded bytes, and `tail` one grapheme.

use unicode_segmentation::UnicodeSegmentation;

/// Graphemes per emitted segment.
pub const FOLD_WIDTH: usize = 240;

/// The marker that starts every continuation line of a folded result.
///
/// It is defined by the wire crate because the host unfolds with it too; this
/// alias is the name the stream code reads.
pub use sigil_protocol::CONTINUATION_MARK as CONTINUATION;

/// What one emitted segment means.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Segment {
    /// First segment of a real line.
    Start,
    /// Continuation of the line whose earlier segments were just emitted.
    Continuation,
}

/// One folder per result, driven by whoever reads the pipes.
pub struct Folder {
    width: usize,
    /// Undecoded bytes at the end of the last chunk (0..=3 of an incomplete character).
    carry: Vec<u8>,
    /// Graphemes waiting for a segment boundary; never more than `width + 1`.
    pending: Vec<String>,
    /// The last grapheme of the current chunk, held for possible recombination.
    tail: Option<String>,
    /// Whether the current real line already emitted a segment.
    started: bool,
    /// Bytes skipped because they were not valid UTF-8.
    lost_bytes: u64,
}

impl Folder {
    /// A folder that emits segments of at most `width` graphemes.
    ///
    /// # Panics
    ///
    /// Panics when `width` is zero: a zero-width segment could never make
    /// progress.
    #[must_use]
    pub fn new(width: usize) -> Self {
        assert!(width > 0, "fold width must be positive");
        Self {
            width,
            carry: Vec::with_capacity(3),
            pending: Vec::with_capacity(width + 1),
            tail: None,
            started: false,
            lost_bytes: 0,
        }
    }

    /// A folder with the display width.
    #[must_use]
    pub fn display() -> Self {
        Self::new(FOLD_WIDTH)
    }

    /// Append bytes that arrived; incomplete trailing characters are kept.
    pub fn push(&mut self, bytes: &[u8], emit: &mut impl FnMut(Segment, &str)) {
        if bytes.is_empty() {
            return;
        }
        self.carry.extend_from_slice(bytes);
        self.decode(true, emit);
    }

    /// Finish the stream: flush an incomplete tail, then whatever is pending.
    pub fn finish(&mut self, emit: &mut impl FnMut(Segment, &str)) {
        self.decode(false, emit);
        if let Some(tail) = self.tail.take() {
            self.pending.push(tail);
        }
        while !self.pending.is_empty() {
            self.emit_one(emit);
        }
        self.started = false;
    }

    /// Bytes skipped as invalid UTF-8 so far.
    #[must_use]
    pub fn lost_bytes(&self) -> u64 {
        self.lost_bytes
    }

    /// Decode the carry buffer, keeping an incomplete tail when `more` may come.
    fn decode(&mut self, more: bool, emit: &mut impl FnMut(Segment, &str)) {
        let buf = std::mem::take(&mut self.carry);
        let mut offset = 0;
        while offset < buf.len() {
            match std::str::from_utf8(&buf[offset..]) {
                Ok(text) => {
                    self.consume(text, emit);
                    offset = buf.len();
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    if valid > 0 {
                        // The prefix is known good by construction of `valid_up_to`.
                        if let Ok(text) = std::str::from_utf8(&buf[offset..offset + valid]) {
                            self.consume(text, emit);
                        }
                        offset += valid;
                    }
                    match error.error_len() {
                        // The chunk ends inside a character: it may still complete.
                        None if more => break,
                        // The stream ended inside a character: those bytes are lost.
                        None => {
                            self.lost_bytes += (buf.len() - offset) as u64;
                            offset = buf.len();
                        }
                        // Genuinely invalid: skip exactly the bad sequence.
                        Some(bad) => {
                            self.lost_bytes += bad as u64;
                            offset += bad;
                        }
                    }
                }
            }
        }
        if offset < buf.len() {
            self.carry = buf[offset..].to_vec();
        }
    }

    /// Split one decoded chunk into real lines.
    fn consume(&mut self, text: &str, emit: &mut impl FnMut(Segment, &str)) {
        let mut rest = text;
        while let Some(index) = rest.find('\n') {
            let (head, after) = rest.split_at(index);
            let line = head.strip_suffix('\r').unwrap_or(head);
            self.push_fragment(line, emit);
            self.end_line(emit);
            rest = &after[1..];
        }
        self.push_fragment(rest, emit);
    }

    /// Add one fragment of a real line, holding back its final grapheme.
    fn push_fragment(&mut self, fragment: &str, emit: &mut impl FnMut(Segment, &str)) {
        let joined = match self.tail.take() {
            None => fragment.to_owned(),
            Some(tail) => format!("{tail}{fragment}"),
        };
        // Stream the clusters with one grapheme of lookbehind: collecting them
        // first would hold the whole chunk, defeating the memory bound.
        let mut graphemes = joined.graphemes(true);
        let mut previous = graphemes.next();
        for next in graphemes {
            if let Some(grapheme) = previous {
                self.push_grapheme(grapheme, emit);
            }
            previous = Some(next);
        }
        self.tail = previous.map(str::to_owned);
    }

    /// Close one real line: its held grapheme is final, and an empty line still counts.
    fn end_line(&mut self, emit: &mut impl FnMut(Segment, &str)) {
        // A CR held from the previous chunk is CRLF's first half, not content.
        if self.tail.as_deref() == Some("\r") {
            self.tail = None;
        }
        if let Some(tail) = self.tail.take() {
            self.pending.push(tail);
        }
        if self.pending.is_empty() {
            if !self.started {
                emit(Segment::Start, "");
            }
        } else {
            while !self.pending.is_empty() {
                self.emit_one(emit);
            }
        }
        self.started = false;
    }

    /// Append one grapheme, emitting whenever the buffer passes the width.
    fn push_grapheme(&mut self, grapheme: &str, emit: &mut impl FnMut(Segment, &str)) {
        self.pending.push(grapheme.to_owned());
        while self.pending.len() > self.width {
            self.emit_one(emit);
        }
    }

    /// Emit one segment: prefer the last whitespace inside the width, else cut at it.
    fn emit_one(&mut self, emit: &mut impl FnMut(Segment, &str)) {
        let limit = self.width.min(self.pending.len());
        // A run that already fits is one segment: the whitespace preference only
        // chooses where to break a run that does not fit, so a short line with a
        // space in it never becomes two.
        let cut = if self.pending.len() <= self.width {
            limit
        } else {
            self.pending[..limit]
                .iter()
                .rposition(|grapheme| grapheme.chars().all(char::is_whitespace))
                .map_or(limit, |index| index + 1)
        };
        let text: String = self.pending.drain(..cut).collect();
        emit(
            if self.started {
                Segment::Continuation
            } else {
                Segment::Start
            },
            &text,
        );
        self.started = true;
    }
}

/// Fold one complete text for display, preserving its line terminators.
///
/// This is the projection a text result carries today: every real line keeps its
/// terminator, a long line becomes several lines whose continuations start with
/// [`CONTINUATION`], and CRLF becomes LF because the carriage return is not part
/// of the line.
#[cfg(test)]
#[must_use]
pub fn fold_display(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(index) = rest.find('\n') {
        let (head, after) = rest.split_at(index);
        out.push_str(&fold_line(head.strip_suffix('\r').unwrap_or(head)));
        out.push('\n');
        rest = &after[1..];
    }
    out.push_str(&fold_line(rest));
    out
}

/// Fold one real line; its continuations are joined with a newline and the marker.
#[must_use]
pub fn fold_line(line: &str) -> String {
    let mut folder = Folder::display();
    let mut out = String::with_capacity(line.len());
    let mut started = false;
    let mut emit = |kind: Segment, text: &str| {
        if started {
            out.push('\n');
            if kind == Segment::Continuation {
                out.push_str(CONTINUATION);
            }
        }
        out.push_str(text);
        started = true;
    };
    folder.push(line.as_bytes(), &mut emit);
    folder.finish(&mut emit);
    out
}

#[cfg(test)]
mod tests {
    use super::{CONTINUATION, FOLD_WIDTH, Folder, Segment, fold_display, fold_line};

    /// Collect what a folder emits, keeping the segment kind.
    fn fold(chunks: &[&[u8]]) -> Vec<(Segment, String)> {
        let mut folder = Folder::display();
        let mut segments = Vec::new();
        let mut emit = |kind: Segment, text: &str| segments.push((kind, text.to_owned()));
        for chunk in chunks {
            folder.push(chunk, &mut emit);
        }
        folder.finish(&mut emit);
        segments
    }

    fn texts(segments: &[(Segment, String)]) -> Vec<&str> {
        segments.iter().map(|(_, text)| text.as_str()).collect()
    }

    #[test]
    fn cuts_a_space_free_run_at_the_width() {
        let line = "a".repeat(FOLD_WIDTH * 2);
        let segments = fold(&[line.as_bytes()]);
        assert_eq!(
            texts(&segments),
            vec!["a".repeat(FOLD_WIDTH), "a".repeat(FOLD_WIDTH)]
        );
        assert_eq!(segments[0].0, Segment::Start);
        assert_eq!(segments[1].0, Segment::Continuation);
    }

    #[test]
    fn prefers_the_last_whitespace_and_keeps_it() {
        // 100 "x", a space, then 300 "y": the first cut is at the space, not at 240.
        let line = format!("{}{}{}", "x".repeat(100), " ", "y".repeat(300));
        let segments = fold(&[line.as_bytes()]);
        assert_eq!(segments[0].1, format!("{} ", "x".repeat(100)));
        assert_eq!(segments.concat_text().len(), line.len());
    }

    #[test]
    fn cuts_cjk_at_the_width() {
        let line = "中".repeat(FOLD_WIDTH + 60);
        let segments = fold(&[line.as_bytes()]);
        assert_eq!(segments[0].1, "中".repeat(FOLD_WIDTH));
        assert_eq!(segments[1].1, "中".repeat(60));
    }

    #[test]
    fn keeps_a_zwj_cluster_whole_across_chunks() {
        let head = "a".repeat(FOLD_WIDTH - 1);
        let family = "\u{1F468}\u{200D}\u{1F469}";
        let tail = "b".repeat(10);
        let input = format!("{head}{family}{tail}");
        let first = format!("{head}\u{1F468}");
        let second = format!("\u{200D}\u{1F469}{tail}");
        let segments = fold(&[first.as_bytes(), second.as_bytes()]);

        assert_eq!(segments.concat_text(), input);
        // The cluster is never split: no segment ends with a bare ZWJ.
        assert!(segments.iter().all(|(_, text)| !text.ends_with('\u{200D}')));
        assert!(segments.iter().any(|(_, text)| text.contains(family)));
    }

    #[test]
    fn keeps_a_combining_mark_with_its_base() {
        let first = "e";
        let second = "\u{0301}x";
        let segments = fold(&[first.as_bytes(), second.as_bytes()]);
        assert_eq!(segments.concat_text(), "e\u{0301}x");
        assert!(
            segments
                .iter()
                .all(|(_, text)| !text.starts_with('\u{0301}'))
        );
    }

    #[test]
    fn keeps_an_empty_line() {
        let segments = fold(&[b"a\n\nb\n"]);
        assert_eq!(texts(&segments), vec!["a", "", "b"]);
        assert!(segments.iter().all(|(kind, _)| *kind == Segment::Start));
    }

    #[test]
    fn drops_the_carriage_return_of_crlf() {
        let segments = fold(&[b"a\r\nb\r\n"]);
        assert_eq!(texts(&segments), vec!["a", "b"]);
    }

    #[test]
    fn counts_and_skips_invalid_bytes() {
        let mut folder = Folder::display();
        let mut segments = Vec::new();
        let mut emit = |kind: Segment, text: &str| segments.push((kind, text.to_owned()));
        folder.push(b"a\xFFb", &mut emit);
        folder.finish(&mut emit);

        assert_eq!(folder.lost_bytes(), 1);
        assert_eq!(texts(&segments), vec!["ab"]);
    }

    #[test]
    fn counts_an_unfinished_character_at_the_end() {
        let mut folder = Folder::display();
        let mut segments = Vec::new();
        let mut emit = |kind: Segment, text: &str| segments.push((kind, text.to_owned()));
        folder.push(b"ab\xE4\xB8", &mut emit);
        folder.finish(&mut emit);

        assert_eq!(folder.lost_bytes(), 2);
        assert_eq!(texts(&segments), vec!["ab"]);
    }

    #[test]
    fn every_segment_respects_the_width() {
        let line = "z".repeat(FOLD_WIDTH * 3 + 7);
        let segments = fold(&[line.as_bytes()]);
        for (_, text) in &segments {
            assert!(
                text.chars().count() <= FOLD_WIDTH,
                "segment of {} chars",
                text.chars().count()
            );
        }
    }

    #[test]
    fn a_line_that_fits_is_one_segment_even_with_spaces() {
        let segments = fold(&[b"literal only"]);
        assert_eq!(texts(&segments), vec!["literal only"]);
        assert_eq!(fold_line("const answer = 42"), "const answer = 42");
    }

    #[test]
    fn display_keeps_short_text_and_its_terminators() {
        assert_eq!(fold_display("a\nb\n"), "a\nb\n");
        assert_eq!(fold_display(""), "");
        assert_eq!(fold_display("a\r\nb"), "a\nb");
    }

    #[test]
    fn display_wraps_a_long_line_with_the_continuation_marker() {
        let line = "q".repeat(FOLD_WIDTH + 60);
        let folded = fold_display(&line);
        let lines: Vec<&str> = folded.split('\n').collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0], "q".repeat(FOLD_WIDTH));
        assert_eq!(lines[1], format!("{CONTINUATION}{}", "q".repeat(60)));
        assert_eq!(fold_line(&line), folded);
    }

    /// Test-only convenience: concatenate the segment texts.
    trait Concat {
        fn concat_text(&self) -> String;
    }

    impl Concat for Vec<(Segment, String)> {
        fn concat_text(&self) -> String {
            self.iter().map(|(_, text)| text.as_str()).collect()
        }
    }
}
