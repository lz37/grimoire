//! Streaming fold: turn a byte stream into segments of at most [`FOLD_WIDTH`]
//! graphemes, one real line at a time.
//!
//! The rules are the model-facing display contract, so they live at the point
//! where bytes arrive rather than in a projection on the far side:
//!
//! * **A real line is split on `\n` from any source.** The fold never guesses a
//!   line boundary from a length; a segment boundary is always inside one line.
//! * **`\r\n` loses exactly one `\r`.** Only the carriage return directly
//!   before a line feed terminates that line, even when the pair straddles two
//!   chunks; every other carriage return is content, including one that ends the
//!   stream with no line feed after it.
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
//! Memory retains at most `width + 1` pending graphemes, the undecided grapheme,
//! a bounded emitted prefix, and at most three undecoded bytes.

use unicode_segmentation::{GraphemeCursor, GraphemeIncomplete};

/// Graphemes per emitted segment.
pub const FOLD_WIDTH: usize = 240;

/// The marker that starts every continuation line of a folded result.
///
/// It is defined by the wire crate because the host unfolds with it too; this
/// alias is the name the stream code reads.
pub use sigil_protocol::rpc::shared::CONTINUATION_MARK as CONTINUATION;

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
  /// Current line text, including an emitted prefix until amortized compaction.
  line: String,
  /// Start of the unemitted grapheme within `line`.
  start: usize,
  /// Valid-text byte offset of `line[0]` within the current real line.
  line_start: usize,
  /// Incremental segmentation over the valid text of the current real line.
  graphemes: GraphemeCursor,
  /// Valid-text byte offset at the end of the fragments already pushed for this line.
  offset: usize,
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
      line: String::new(),
      start: 0,
      line_start: 0,
      graphemes: GraphemeCursor::new(0, usize::MAX, true),
      offset: 0,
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
    if let Some(tail) = self.take_tail() {
      self.pending.push(tail);
    }
    while !self.pending.is_empty() {
      self.emit_one(emit);
    }
    self.reset_line();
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
      if head.is_empty() {
        // Nothing of the line arrived in this chunk, so a carriage return the
        // previous chunk withheld sits directly before this line feed: it is
        // the CR of a CRLF split across the boundary.
        self.end_split_line(emit);
      } else {
        // Exactly the one carriage return directly before the line feed is the
        // CRLF terminator; an earlier one belongs to the line.
        self.push_fragment(head.strip_suffix('\r').unwrap_or(head), emit);
        self.end_line(emit);
      }
      rest = &after[1..];
    }
    self.push_fragment(rest, emit);
  }

  /// Add one fragment of a real line, holding back its final grapheme.
  fn push_fragment(&mut self, fragment: &str, emit: &mut impl FnMut(Segment, &str)) {
    if fragment.is_empty() {
      return;
    }
    self.compact_line();
    if self.line.is_empty() {
      self.line_start = self.offset;
      self.start = 0;
    }
    debug_assert_eq!(self.line_start + self.line.len(), self.offset);
    self.line.push_str(fragment);
    let mut cursor = std::mem::replace(
      &mut self.graphemes,
      GraphemeCursor::new(0, usize::MAX, true),
    );
    loop {
      let chunk_start = self.line_start + self.start;
      match cursor.next_boundary(&self.line[self.start..], chunk_start) {
        Ok(Some(boundary)) => {
          let end = boundary - self.line_start;
          if end > self.start {
            let grapheme = self.line[self.start..end].to_owned();
            self.start = end;
            self.push_grapheme(grapheme, emit);
          }
        }
        Err(GraphemeIncomplete::NextChunk) => {
          self.offset += fragment.len();
          break;
        }
        Err(GraphemeIncomplete::PreContext(offset)) => {
          let end = offset
            .checked_sub(self.line_start)
            .filter(|end| *end > 0)
            .expect("context requests stay inside the retained line buffer");
          cursor.provide_context(&self.line[..end], self.line_start);
        }
        Ok(None) => unreachable!("the streaming line has no known end offset"),
        Err(GraphemeIncomplete::PrevChunk | GraphemeIncomplete::InvalidOffset) => {
          unreachable!("next_boundary receives a consistent forward chunk")
        }
      }
    }
    self.graphemes = cursor;
  }

  /// Start another real line with no carried grapheme or boundary state.
  fn reset_line(&mut self) {
    self.line.clear();
    self.start = 0;
    self.line_start = 0;
    self.graphemes = GraphemeCursor::new(0, usize::MAX, true);
    self.offset = 0;
    self.started = false;
  }

  /// Discard emitted prefixes infrequently enough to keep byte-at-a-time input linear.
  fn compact_line(&mut self) {
    if self.start >= 4096 && self.start >= self.line.len() - self.start {
      let start = self.start;
      self.line.replace_range(..start, "");
      self.line_start += start;
      self.start = 0;
    }
  }

  /// Take the undecided suffix without copying when it owns the whole buffer.
  fn take_tail(&mut self) -> Option<String> {
    if self.start == self.line.len() {
      self.line.clear();
      self.start = 0;
      return None;
    }
    let tail = if self.start == 0 {
      std::mem::take(&mut self.line)
    } else {
      let tail = self.line[self.start..].to_owned();
      self.line.clear();
      tail
    };
    self.start = 0;
    Some(tail)
  }

  /// Close one real line whose line feed arrived in this chunk.
  ///
  /// The tail the folder withheld is content here: the CRLF rule already ran on
  /// the head, so a carriage return there was not the terminator.
  fn end_line(&mut self, emit: &mut impl FnMut(Segment, &str)) {
    self.close_line(emit, false);
  }

  /// Close one real line whose line feed starts the chunk.
  ///
  /// A carriage return withheld at the end of the previous chunk precedes this
  /// line feed, so it is the CR of a CRLF split across the boundary and drops
  /// exactly once. Any other withheld tail is content.
  fn end_split_line(&mut self, emit: &mut impl FnMut(Segment, &str)) {
    self.close_line(emit, true);
  }

  /// Close one real line: flush the withheld tail, and an empty line still counts.
  fn close_line(&mut self, emit: &mut impl FnMut(Segment, &str), split_crlf: bool) {
    // Only a CR that this line feed directly follows is CRLF's first half.
    if let Some(tail) = self.take_tail()
      && !(split_crlf && tail == "\r")
    {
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
    self.reset_line();
  }

  /// Append one grapheme, emitting whenever the buffer passes the width.
  fn push_grapheme(&mut self, grapheme: String, emit: &mut impl FnMut(Segment, &str)) {
    self.pending.push(grapheme);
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

/// One event of a folded stream.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FoldedEvent<'a> {
  /// One folded line of the real line being streamed. Its first segment is a
  /// [`Segment::Start`], every later one a [`Segment::Continuation`].
  Segment {
    /// Whether this is the first segment of its real line.
    kind: Segment,
    /// The segment's text, without a line number or continuation marker.
    text: &'a str,
  },
  /// The real line ended; the next segment belongs to the next line.
  EndLine,
}

/// Streams folded lines from bytes pushed in any chunking, one real line at a time.
///
/// This is the streaming half of [`fold_line`]: the same 240-grapheme widths,
/// the same preference for a whitespace cut, the same empty line, and the same
/// CRLF rule. The node's file reader uses it instead of holding a whole file;
/// it also strips a final bare CR to match that reader's logical-line view.
///
/// The consumer sees one [`FoldedEvent::Segment`] per folded line in order and
/// one [`FoldedEvent::EndLine`] after the last segment of each real line. An
/// empty real line is still one folded line and reports one empty `Start`
/// segment, so counting segments counts folded lines.
pub struct FoldedStream {
  folder: Folder,
  /// The last byte of the current line, withheld until the next byte says
  /// whether it closes a CRLF pair.
  last: Option<u8>,
  /// Whether any byte of the current real line has arrived.
  open: bool,
  /// Whether the current real line already emitted a segment.
  emitted: bool,
}

impl Default for FoldedStream {
  fn default() -> Self {
    Self::new()
  }
}

impl FoldedStream {
  /// One stream over one text.
  #[must_use]
  pub fn new() -> Self {
    Self {
      folder: Folder::display(),
      last: None,
      open: false,
      emitted: false,
    }
  }

  /// Feed bytes in any chunking; every complete line is emitted as it ends.
  ///
  /// Returns `false` as soon as `emit` asked to stop, and emits nothing more
  /// until the caller stops calling. A stop can only leave the current line
  /// half folded, never the stream's numbering.
  pub fn push(&mut self, bytes: &[u8], emit: &mut impl FnMut(FoldedEvent<'_>) -> bool) -> bool {
    for &byte in bytes {
      if byte == b'\n' {
        if !self.end_line(emit) {
          return false;
        }
        continue;
      }
      self.open = true;
      if let Some(previous) = self.last.replace(byte)
        && !self.feed(previous, emit)
      {
        return false;
      }
    }
    true
  }

  /// Finish the stream: a last line without a line feed is still a line, and a
  /// stream that ended with a line feed adds none.
  pub fn finish(&mut self, emit: &mut impl FnMut(FoldedEvent<'_>) -> bool) -> bool {
    if self.open || self.last.is_some() {
      self.end_line(emit)
    } else {
      true
    }
  }

  /// Feed one byte that is definitely line content.
  fn feed(&mut self, byte: u8, emit: &mut impl FnMut(FoldedEvent<'_>) -> bool) -> bool {
    let mut keep = true;
    let mut emitted = false;
    {
      let mut out = |kind: Segment, text: &str| {
        emitted = true;
        if keep && !emit(FoldedEvent::Segment { kind, text }) {
          keep = false;
        }
      };
      self.folder.push(&[byte], &mut out);
    }
    self.emitted |= emitted;
    keep
  }

  /// Close one file line, dropping one trailing CR just as the file reader's
  /// logical-line path does.
  ///
  /// [`Folder::finish`] leaves the folder empty and ready for the next line, so
  /// one stream folds a whole text without a fresh allocation per line.
  fn end_line(&mut self, emit: &mut impl FnMut(FoldedEvent<'_>) -> bool) -> bool {
    let last = self.last.take();
    if let Some(byte) = last.filter(|byte| *byte != b'\r')
      && !self.feed(byte, emit)
    {
      self.emitted = false;
      self.open = false;
      return false;
    }
    let mut keep = true;
    let mut emitted = false;
    {
      let mut out = |kind: Segment, text: &str| {
        emitted = true;
        if keep && !emit(FoldedEvent::Segment { kind, text }) {
          keep = false;
        }
      };
      self.folder.finish(&mut out);
    }
    let had_segment = self.emitted || emitted;
    self.emitted = false;
    self.open = false;
    if !keep {
      return false;
    }
    if !had_segment {
      // An empty line is a line: it occupies one folded line even though the
      // folder emitted nothing for it.
      keep = emit(FoldedEvent::Segment {
        kind: Segment::Start,
        text: "",
      });
    }
    keep && emit(FoldedEvent::EndLine)
  }
}

/// Visit the display segments of one real line, exactly as [`fold_line`] renders
/// them.
///
/// `line` carries no line feed. A trailing `\r` is content here: the source's
/// CRLF rule decides whether a carriage return reaches this function at all, and
/// once it does it is part of the line rather than a terminator, so it occupies
/// a segment like any other grapheme. An empty line is one empty segment.
///
/// Counting with this function and rendering with it therefore cannot disagree;
/// a stream that may be cut inside a CRLF pair is [`FoldedStream`]'s job, not
/// this one's.
///
/// Returns `false` as soon as `emit` asked to stop.
pub fn for_each_segment(line: &str, emit: &mut dyn FnMut(Segment, &str) -> bool) -> bool {
  let mut folder = Folder::display();
  let mut emitted = false;
  let mut keep = true;
  {
    let mut out = |kind: Segment, text: &str| {
      emitted = true;
      if keep {
        keep = emit(kind, text);
      }
    };
    folder.push(line.as_bytes(), &mut out);
    // A caller that asked to stop is not asked again; finishing is the folder's
    // own bookkeeping and its emissions are already ignored.
    folder.finish(&mut out);
  }
  if !keep {
    return false;
  }
  if emitted {
    return true;
  }
  emit(Segment::Start, "")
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
  let mut out = String::with_capacity(line.len());
  let mut started = false;
  let _ = for_each_segment(line, &mut |kind, text| {
    if started {
      out.push('\n');
      if kind == Segment::Continuation {
        out.push_str(CONTINUATION);
      }
    }
    out.push_str(text);
    started = true;
    true
  });
  out
}

#[cfg(test)]
mod tests {
  use unicode_segmentation::UnicodeSegmentation;

  use super::{
    CONTINUATION, FOLD_WIDTH, FoldedEvent, FoldedStream, Folder, Segment, fold_display, fold_line,
    for_each_segment,
  };

  /// The folded lines one normalized line occupies, counted through the same
  /// walk a page renders from.
  fn count(line: &str) -> u64 {
    let mut total = 0u64;
    let _ = for_each_segment(line, &mut |_, _| {
      total = total.saturating_add(1);
      true
    });
    total
  }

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
  fn one_long_combining_grapheme_survives_byte_chunks() {
    let input = format!("a{}", "\u{0301}".repeat(20_000));
    let whole = fold(&[input.as_bytes()]);
    let chunks: Vec<&[u8]> = input.as_bytes().chunks(1).collect();
    let split = fold(&chunks);
    assert_eq!(split, whole);
    assert_eq!(whole.concat_text(), input);
  }

  #[test]
  fn complex_graphemes_match_the_segmenter_at_every_byte_boundary() {
    let input = concat!(
      "a\u{0301}\u{0327}x",
      "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}y",
      "\u{1F1F7}\u{1F1F8}\u{1F1EE}\u{1F1F4}z",
      "\u{0600}A",
      "\u{0915}\u{094D}\u{0937}B",
      "\u{0031}\u{FE0F}\u{20E3}C"
    );
    let expected: Vec<String> = input.graphemes(true).map(str::to_owned).collect();
    let mut folder = Folder::new(1);
    let mut actual = Vec::new();
    let mut emit = |_: Segment, text: &str| actual.push(text.to_owned());
    for byte in input.bytes() {
      folder.push(&[byte], &mut emit);
    }
    folder.finish(&mut emit);
    assert_eq!(actual, expected);
  }

  #[test]
  fn compaction_preserves_bytewise_output_and_ri_parity() {
    let input = format!("{}🇷🇸🇮🇴x", "abc ".repeat(2048));
    let whole = fold(&[input.as_bytes()]);
    let chunks: Vec<&[u8]> = input.as_bytes().chunks(1).collect();
    let split = fold(&chunks);
    assert_eq!(split, whole);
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

  /// Count the segments one stream emits for a whole text.
  fn streamed_segments(text: &str, chunk: usize) -> Vec<(Segment, String)> {
    let mut stream = FoldedStream::new();
    let mut segments = Vec::new();
    let mut emit = |event: FoldedEvent<'_>| {
      if let FoldedEvent::Segment { kind, text } = event {
        segments.push((kind, text.to_owned()));
      }
      true
    };
    for bytes in text.as_bytes().chunks(chunk.max(1)) {
      stream.push(bytes, &mut emit);
    }
    stream.finish(&mut emit);
    segments
  }

  #[test]
  fn the_streaming_fold_matches_a_folded_line() {
    let cases = [
      String::new(),
      "a".to_string(),
      "x".repeat(FOLD_WIDTH - 1),
      "x".repeat(FOLD_WIDTH),
      "x".repeat(FOLD_WIDTH + 1),
      format!("{}{}", "word ".repeat(80), "tail"),
      "中".repeat(FOLD_WIDTH + 60),
      "a\rb".to_string(),
      "a\r".to_string(),
      "\r".to_string(),
    ];
    for line in cases {
      let normalized = line.strip_suffix('\r').unwrap_or(&line);
      let expected: Vec<String> = fold_line(normalized)
        .split('\n')
        .map(|part| part.strip_prefix(CONTINUATION).unwrap_or(part).to_string())
        .collect();
      assert_eq!(count(normalized), expected.len() as u64, "{line:?}");
      if line.is_empty() {
        // A whole text with no bytes has no lines; one empty *line* is one
        // folded line, which `count` reports.
        assert!(streamed_segments("", 7).is_empty());
        continue;
      }
      let streamed: Vec<String> = streamed_segments(&line, 7)
        .into_iter()
        .map(|(_, text)| text)
        .collect();
      assert_eq!(streamed, expected, "{line:?}");
    }
  }

  #[test]
  fn the_streaming_fold_agrees_across_chunk_boundaries() {
    let text = format!(
      "{}\n\n{}\r\nlast",
      "y".repeat(FOLD_WIDTH * 2 + 7),
      "中".repeat(300)
    );
    let whole = streamed_segments(&text, text.len().max(1));
    let split = streamed_segments(&text, 3);
    assert_eq!(split, whole);
    let counted = whole.len() as u64;
    let by_line: u64 = text
      .split('\n')
      .map(|line| count(line.strip_suffix('\r').unwrap_or(line)))
      .sum();
    assert_eq!(counted, by_line, "a trailing newline adds no line");
    assert_eq!(counted, 3 + 1 + 2 + count("last"));
  }

  #[test]
  fn the_streaming_fold_keeps_a_lone_carriage_return_as_content() {
    let (kind, text) = streamed_segments("one\rtwo\n", 4)
      .into_iter()
      .next()
      .expect("one segment");
    assert_eq!(kind, Segment::Start);
    assert_eq!(text, "one\rtwo");
    assert_eq!(count("one\rtwo"), 1);
    // A node file's unterminated last line uses its existing trailing-CR rule.
    let trailing = format!("{}\r", "x".repeat(FOLD_WIDTH));
    assert_eq!(
      streamed_texts(&trailing, 7),
      vec!["x".repeat(FOLD_WIDTH)],
      "streaming and logical file reads agree at EOF"
    );
    assert_eq!(count(&trailing), 2);
  }

  /// Fold one text pushed in chunks of `chunk` bytes.
  fn fold_chunks(text: &str, chunk: usize) -> Vec<(Segment, String)> {
    let chunks: Vec<&[u8]> = text.as_bytes().chunks(chunk.max(1)).collect();
    fold(&chunks)
  }

  /// The segment texts one stream emits for a whole text.
  fn streamed_texts(text: &str, chunk: usize) -> Vec<String> {
    streamed_segments(text, chunk)
      .into_iter()
      .map(|(_, text)| text)
      .collect()
  }

  #[test]
  fn strips_exactly_one_crlf_terminator_in_any_chunking() {
    // The CR directly before the line feed terminates the line; the CR before it
    // is content, whether or not the pair straddles two chunks.
    let input = "x\r\r\n";
    for chunk in 1..=input.len() {
      let folded = fold_chunks(input, chunk);
      assert_eq!(texts(&folded), vec!["x\r"], "folder {chunk}");
      let streamed = streamed_texts(input, chunk);
      assert_eq!(streamed, vec!["x\r".to_string()], "stream {chunk}");
    }
    // A normal pair loses only its CR; a bare final CR is content.
    assert_eq!(texts(&fold(&[b"x\r\n"])), vec!["x"]);
    assert_eq!(texts(&fold(&[b"x\r"])), vec!["x\r"]);
    assert_eq!(streamed_texts("x\r", 1), vec!["x".to_string()]);
    assert_eq!(texts(&fold(&[b"a\r\r\nb\n"])), vec!["a\r", "b"]);
    // A CR that does not precede the line feed is content even when the chunk
    // boundary falls right after it.
    assert_eq!(texts(&fold_chunks("a\rb\n", 2)), vec!["a\rb"]);
  }

  #[test]
  fn a_line_is_counted_with_the_same_fold_it_is_rendered_with() {
    let cases = vec![
      String::new(),
      "a".to_string(),
      "one\rtwo".to_string(),
      "x".repeat(FOLD_WIDTH),
      format!("{}\r", "x".repeat(FOLD_WIDTH)),
      format!("{}\r", "x".repeat(FOLD_WIDTH - 1)),
      format!("{}{}", "word ".repeat(80), "tail"),
    ];
    for line in &cases {
      let rendered = fold_line(line).split('\n').count() as u64;
      assert_eq!(count(line), rendered, "{line:?}");
    }
  }
}
