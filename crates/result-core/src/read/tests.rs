use std::io::{BufRead, Write};
use std::sync::Arc;

use vfs_core::fold::CONTINUATION;

use super::*;
use crate::Key;
use crate::limits::{CHECKPOINT_LINES, Limits};
use crate::port::Storage;
use crate::record::{Channel, EndReason, FORMAT_VERSION, Record, parse_record, render_record};
use crate::test_support::{Harness, MemStorage};
use crate::writer::Stream;

/// One stored result whose content is exactly `lines` lines of `width` bytes.
fn stored(lines: usize, width: usize) -> (Harness, Arc<Stream<MemStorage>>) {
  let harness = Harness::open(Limits::default());
  let stream = Stream::create(Arc::clone(&harness.store), None, 1024).expect("create");
  for _ in 0..lines {
    stream.write(
      Channel::Stdout,
      format!("{}\n", "x".repeat(width)).as_bytes(),
    );
  }
  stream.finish(EndReason::SourceEnd);
  (harness, stream)
}

fn read(harness: &Harness, stream: &Stream<MemStorage>, selector: &[&str]) -> Page {
  let tokens: Vec<String> = selector.iter().map(|token| token.to_string()).collect();
  read_tokens(harness, stream, &tokens)
}

/// One page by owned tokens, so a computed `next_selector` can be replayed.
fn read_tokens(harness: &Harness, stream: &Stream<MemStorage>, selector: &[String]) -> Page {
  let key = stream.key().expect("a stored result");
  harness.store.page(&key, selector).expect("page")
}

/// Every `r` record the file holds, in file order: `(l, continuation, text)`.
fn stored_segments(harness: &Harness, stream: &Stream<MemStorage>) -> Vec<(u64, bool, String)> {
  let key = stream.key().expect("a stored result");
  let mut reader = harness.store.open_source(&key).expect("open");
  let mut segments = Vec::new();
  let mut line = String::new();
  loop {
    line.clear();
    if reader.read_line(&mut line).expect("read") == 0 {
      return segments;
    }
    if let Some(Record::R { l, f, d, .. }) = parse_record(line.trim_end_matches(['\n', '\r'])) {
      segments.push((l, f, d));
    }
  }
}

/// The served folded lines without their number or continuation marker.
fn unmarked(text: &str) -> Vec<String> {
  text
    .lines()
    .map(|line| match line.strip_prefix(CONTINUATION) {
      Some(rest) => rest.to_string(),
      None => line
        .split_once(':')
        .expect("a numbered folded line")
        .1
        .to_string(),
    })
    .collect()
}

/// The text one folded page served, with numbers and markers removed.
fn served_text(text: &str) -> String {
  let mut out = String::new();
  for (index, line) in text.lines().enumerate() {
    if let Some(rest) = line.strip_prefix(CONTINUATION) {
      out.push_str(rest);
      continue;
    }
    if index == 0
      && let Some((number, rest)) = line.split_once(':')
      && !number.is_empty()
      && number.bytes().all(|byte| byte.is_ascii_digit())
    {
      out.push_str(rest);
      continue;
    }
    out.push_str(line);
  }
  out
}

#[test]
fn an_explicit_range_returns_every_selected_line_whole() {
  let (harness, stream) = stored(10, 99);
  // 100 bytes per rendered line with the number and the newline; the old
  // 350-byte page budget no longer cuts the request.
  let page = read(&harness, &stream, &["1-10"]);
  assert!(
    !page.truncated,
    "the selector ends the page, not a byte budget"
  );
  assert_eq!(page.last_line, 10);
  assert_eq!(page.text.lines().count(), 10);
  assert_eq!(page.next_selector, None);
  // Every rendered line is complete: the whole 99-byte line arrived.
  for line in page.text.lines() {
    let content = line.split_once(':').expect("numbered line").1;
    assert_eq!(content.len(), 99, "the whole line: {line:?}");
    assert!(content.bytes().all(|byte| byte == b'x'));
  }
}

#[test]
fn a_first_line_larger_than_the_old_page_limit_is_returned_whole() {
  let body = "x".repeat(256 * 1024 + 1);
  let limits = Limits::default();
  let retain = limits.retain;
  let harness = Harness::open(limits);
  let stream = Stream::create(Arc::clone(&harness.store), None, retain).expect("create");
  stream.write(Channel::Stdout, body.as_bytes());
  stream.finish(EndReason::SourceEnd);
  let page = read(&harness, &stream, &["1-1"]);
  assert!(!page.truncated);
  assert_eq!(page.last_line, 1);
  assert_eq!(
    page.next_selector, None,
    "the whole selected line is one page"
  );
  let unfolded = page.text.replace(&format!("\n{CONTINUATION}"), "");
  assert_eq!(unfolded.strip_prefix("1:"), Some(body.as_str()));
}

#[test]
fn raw_suppresses_the_number_and_keeps_the_continuation_marker() {
  let harness = Harness::open(Limits::default());
  let stream = Stream::create(Arc::clone(&harness.store), None, 1024).expect("create");
  // 480 characters: two folded segments of one real line.
  stream.write(Channel::Stdout, format!("{}\n", "y".repeat(480)).as_bytes());
  stream.finish(EndReason::SourceEnd);
  let numbered = read(&harness, &stream, &["1-1"]);
  assert!(numbered.text.starts_with("1:yyy"));
  assert!(numbered.text.contains(&format!("\n{CONTINUATION}")));
  let raw = read(&harness, &stream, &["1-1", "raw"]);
  assert!(!raw.text.starts_with("1:"), "raw suppresses the number");
  assert!(raw.text.starts_with("yyy"));
  assert!(
    raw.text.contains(&format!("\n{CONTINUATION}")),
    "the marker stays under raw"
  );
}

#[test]
fn a_dropped_head_is_clamped_and_reported() {
  let harness = Harness::open(Limits {
    retain: 512,
    compact_at: 1024,
    discard: 8192,
    ..Limits::default()
  });
  let stream = Stream::create(Arc::clone(&harness.store), None, 1024).expect("create");
  for index in 0..300 {
    stream.write(Channel::Stdout, format!("line {index:03}\n").as_bytes());
  }
  stream.finish(EndReason::SourceEnd);
  let page = read(&harness, &stream, &["1-5"]);
  assert!(page.head_dropped);
  assert!(page.first_line > 1);
  assert_eq!(page.total_lines, 300);
  assert!(
    page.text.is_empty(),
    "a range before the first retained line serves nothing"
  );
  let page = read(&harness, &stream, &["-3"]);
  assert_eq!(page.last_line, 300);
  for number in ["298:", "299:", "300:"] {
    assert!(page.text.contains(number), "{number} missing: {page:?}");
  }
}

#[test]
fn a_bare_carriage_return_is_content_not_a_crlf_terminator() {
  let harness = Harness::open(Limits::default());
  let stream = Stream::create(Arc::clone(&harness.store), None, 1024).expect("create");
  stream.write(Channel::Stdout, b"a\r");
  stream.finish(EndReason::SourceEnd);
  let page = read(&harness, &stream, &["1-1", "raw"]);
  assert_eq!(page.text, "a\r");
}

#[test]
fn a_closed_result_reports_its_facts_and_a_running_one_does_not() {
  let harness = Harness::open(Limits::default());
  let stream = Stream::create(Arc::clone(&harness.store), None, 1024).expect("create");
  stream.write(Channel::Stdout, b"one\n");
  let running = read(&harness, &stream, &["1-10"]);
  assert!(!running.closed);
  assert!(!running.facts().source_complete);
  assert_eq!(running.facts().incomplete_reason, None);
  stream.finish(EndReason::SourceEnd);
  let closed = read(&harness, &stream, &["1-10"]);
  assert!(closed.closed);
  assert!(closed.facts().source_complete);
}

#[test]
fn an_invalid_token_is_a_broken_request_not_a_different_page() {
  let (harness, stream) = stored(1, 10);
  let tokens = vec!["nonsense".to_string()];
  let key = stream.key().expect("path");
  let error = harness
    .store
    .page(&key, &tokens)
    .expect_err("an invalid selector is refused");
  assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
}

#[test]
fn a_rescan_after_a_rewrite_pages_the_new_bytes() {
  let harness = Harness::open(Limits::default());
  let stream = Stream::create(Arc::clone(&harness.store), None, 1024).expect("create");
  for index in 0..8 {
    stream.write(Channel::Stdout, format!("line {index}\n").as_bytes());
  }
  let key = stream.key().expect("path");
  // A read leaves checkpoints behind, and a rewrite must invalidate them.
  assert_eq!(read(&harness, &stream, &["1-2"]).total_lines, 8);
  harness.store.bump_generation(&key);
  assert_eq!(read(&harness, &stream, &["1-2"]).total_lines, 8);
}

#[test]
fn a_folded_page_serves_the_stored_segments_in_order() {
  let (harness, stream) = stored(1, 600);
  let stored = stored_segments(&harness, &stream);
  assert_eq!(stored.len(), 3, "600 bytes are three stored segments");
  assert!(!stored[0].1, "the first segment starts the line");
  assert!(stored[1].1, "the second segment continues it");

  let page = read(&harness, &stream, &["folded:1-2"]);
  assert_eq!(page.total_lines, 1, "folded pages keep the logical total");
  assert_eq!(page.last_line, 1);
  assert!(page.truncated);
  assert_eq!(page.next_selector, Some(vec!["folded:3-3".to_string()]));
  assert_eq!(page.text.lines().count(), 2);
  assert!(page.text.starts_with("1:"), "{}", page.text);
  assert!(
    page
      .text
      .lines()
      .nth(1)
      .is_some_and(|line| line.starts_with(CONTINUATION)),
    "{}",
    page.text
  );
  assert_eq!(
    unmarked(&page.text),
    vec![stored[0].2.clone(), stored[1].2.clone()],
    "the page is the stored presentation, not a second fold"
  );
}

#[test]
fn the_default_page_serves_every_folded_line_of_a_short_result() {
  let (harness, stream) = stored(2, 10);
  let page = read(&harness, &stream, &[]);
  assert_eq!(page.text, "1:xxxxxxxxxx\n2:xxxxxxxxxx");
  assert_eq!(page.total_lines, 2);
  assert_eq!(page.last_line, 2);
  assert!(!page.truncated);
  assert_eq!(page.next_selector, None);
}

#[test]
fn a_folded_continuation_carries_the_marker_and_no_number() {
  let (harness, stream) = stored(1, 1000);
  let page = read(&harness, &stream, &["folded:2-2"]);
  let content = unmarked(&page.text);
  assert_eq!(content.len(), 1);
  assert_eq!(content[0].len(), 240);
  let line = page.text.lines().next().expect("one folded line");
  assert!(line.starts_with(CONTINUATION), "{line:?}");
  assert_eq!(
    page.last_line, 1,
    "a continuation stays on its logical line"
  );
}

#[test]
fn folded_pages_of_one_long_line_lose_nothing() {
  let width = 240 * 2500;
  let (harness, stream) = stored(1, width);
  let first = read(&harness, &stream, &[]);
  assert_eq!(
    first.text.lines().count(),
    2000,
    "the default page is folded:1-2000"
  );
  assert_eq!(
    first.next_selector,
    Some(vec!["folded:2001-2500".to_string()])
  );

  let mut selector: Vec<String> = Vec::new();
  let mut text = String::new();
  let mut pages = 0;
  loop {
    let page = read_tokens(&harness, &stream, &selector);
    pages += 1;
    assert_eq!(page.total_lines, 1, "one stored logical line");
    assert_eq!(page.last_line, 1);
    text.push_str(&served_text(&page.text));
    match page.next_selector {
      Some(next) => {
        assert!(page.truncated);
        selector = next;
      }
      None => break,
    }
  }
  assert_eq!(pages, 2, "2500 folded lines are two default pages");
  assert_eq!(text, "x".repeat(width), "the pages are lossless");
}

#[test]
fn a_deep_folded_page_seeks_through_its_checkpoints() {
  let (harness, stream) = stored(3, 240 * 400);
  let key = stream.key().expect("path");
  assert_eq!(read(&harness, &stream, &["folded:1-1"]).total_lines, 3);
  let generation = harness.store.generation(&key);
  let checkpoints = harness
    .store
    .checkpoints(&key, generation)
    .expect("the scan is remembered");
  assert_eq!(checkpoints.total_folded, 1200);
  assert!(
    checkpoints.folded.len() >= 2,
    "one checkpoint per {CHECKPOINT_LINES} folded lines: {:?}",
    checkpoints.folded
  );
  assert_eq!(checkpoints.folded[0].1, 1);
  assert_eq!(checkpoints.folded[1].1, CHECKPOINT_LINES + 1);

  // The 1025th folded line is inside the third logical line, past the checkpoint
  // that names it, so the read starts there instead of at the head.
  let page = read(&harness, &stream, &["folded:1025-1025"]);
  assert_eq!(page.last_line, 3);
  assert_eq!(page.text, format!("{CONTINUATION}{}", "x".repeat(240)));
  assert_eq!(page.total_lines, 3);
}

#[test]
fn a_folded_range_continues_inside_a_single_stored_line() {
  let (harness, stream) = stored(1, 1000);
  let first = read(&harness, &stream, &["folded:2-3"]);
  assert_eq!(first.next_selector, Some(vec!["folded:4-5".to_string()]));
  assert!(
    first
      .text
      .lines()
      .all(|line| line.starts_with(CONTINUATION)),
    "a slice after the first segment is all continuation: {}",
    first.text
  );
  let next = first.next_selector.clone().expect("a second page");
  let second = read_tokens(&harness, &stream, &next);
  assert_eq!(second.last_line, 1);
  assert_eq!(second.next_selector, None);
  assert_eq!(served_text(&first.text).len(), 480);
  assert_eq!(served_text(&second.text).len(), 280);
}

#[test]
fn a_line_cut_by_compaction_keeps_its_stored_folded_presentation() {
  let harness = Harness::open(Limits {
    retain: 512,
    compact_at: 1024,
    discard: 8192,
    ..Limits::default()
  });
  let stream = Stream::create(Arc::clone(&harness.store), None, 1024).expect("create");
  stream.write(
    Channel::Stdout,
    format!("{}\n", "x".repeat(2000)).as_bytes(),
  );
  stream.finish(EndReason::SourceEnd);

  let stored = stored_segments(&harness, &stream);
  assert!(stored.len() >= 2, "the tail of the line survived");
  assert!(
    !stored[0].1,
    "the first retained segment is rewritten as the line's start"
  );
  let page = read(&harness, &stream, &[]);
  assert_eq!(page.total_lines, 1);
  assert!(page.facts().partial_first_line);
  assert!(!page.facts().head_dropped);
  assert!(page.text.starts_with("1:"));
  assert_eq!(
    unmarked(&page.text),
    stored
      .iter()
      .map(|(_, _, text)| text.clone())
      .collect::<Vec<_>>()
  );

  // The logical coordinate serves the same cuts: the dropped head made the first
  // retained segment shorter than the fold width, so re-folding the joined text
  // would cut somewhere else and lose where the producer's page boundary was.
  let logical = read(&harness, &stream, &["1-1"]);
  assert_eq!(logical.text, page.text);
  assert_eq!(logical.last_line, 1);
  // `raw` removes the number and nothing else.
  let raw = read(&harness, &stream, &["1-1", "raw"]);
  assert_eq!(
    raw.text,
    logical
      .text
      .strip_prefix("1:")
      .expect("a numbered first line")
  );
}

#[test]
fn an_empty_result_serves_an_empty_folded_page() {
  let harness = Harness::open(Limits::default());
  let stream = Stream::create(Arc::clone(&harness.store), None, 1024).expect("create");
  stream.finish(EndReason::SourceEnd);
  let page = read(&harness, &stream, &[]);
  assert_eq!(page.text, "");
  assert_eq!(page.total_lines, 0);
  assert_eq!(page.next_selector, None);
  assert!(!page.truncated);
}

#[test]
fn raw_and_mixed_coordinates_are_refused_for_a_result_page() {
  let (harness, stream) = stored(1, 10);
  let key = stream.key().expect("path");
  for tokens in [
    vec!["folded:1-1".to_string(), "raw".to_string()],
    vec!["folded:1-1".to_string(), "1-1".to_string()],
  ] {
    let error = harness
      .store
      .page(&key, &tokens)
      .expect_err("the selector is refused");
    assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
  }
}

/// One `r` record, so a hand-written file is built from the crate's own record
/// type rather than from a second copy of the format.
fn segment(l: u64, f: bool, d: &str) -> Record {
  Record::R {
    l,
    f,
    c: Channel::Stdout,
    p: false,
    ts: 0,
    d: d.to_string(),
    partial: false,
  }
}

#[test]
fn a_stored_continuation_is_served_as_stored_not_refolded() {
  let harness = Harness::open(Limits::default());
  let key = Key::new("hand-written.jsonl");
  // Segments no folder would emit for this text: the two halves of line 1 add up
  // to `AAAABB`, which folds into one segment, not two. Both coordinates must
  // hand the stored segments back, so this file pages as three folded lines and
  // line 1 is two display lines whichever coordinate names it.
  {
    let mut file = harness.storage.replace(&key).expect("write");
    for record in [
      Record::Meta {
        v: FORMAT_VERSION,
        t: 0,
      },
      segment(1, false, "AAAA"),
      segment(1, true, "BB"),
      segment(2, false, "only"),
      Record::End {
        t: 0,
        reason: EndReason::SourceEnd,
        submission: None,
      },
    ] {
      file
        .write_all(render_record(&record).expect("render").as_bytes())
        .expect("write");
    }
  }

  let page = |selector: &[&str]| {
    let tokens: Vec<String> = selector.iter().map(|token| token.to_string()).collect();
    harness.store.page(&key, &tokens).expect("page")
  };

  let folded = page(&[]);
  assert_eq!(folded.text, "1:AAAA\n↳BB\n2:only");
  assert_eq!(
    folded.total_lines, 2,
    "the logical total is still two lines"
  );
  assert_eq!(folded.last_line, 2);
  assert!(!folded.truncated);
  assert_eq!(page(&["folded:2-2"]).text, "↳BB");
  assert_eq!(page(&["folded:-1"]).text, "2:only");
  assert_eq!(
    page(&["folded:1-2"]).next_selector,
    Some(vec!["folded:3-3".to_string()])
  );

  // The logical coordinate selects whole `l` groups and serves the same stored
  // segments: the number belongs to the line's first segment, the marker to
  // every later one.
  let logical = page(&["1-1"]);
  assert_eq!(logical.text, "1:AAAA\n↳BB");
  assert_eq!(logical.last_line, 1);
  assert!(logical.truncated);
  assert_eq!(logical.next_selector, Some(vec!["2-2".to_string()]));
  assert_eq!(page(&["2-2"]).text, "2:only");
  assert_eq!(page(&["1-2"]).text, "1:AAAA\n↳BB\n2:only");

  // `raw` removes the number and nothing else: the marker and the stored cut
  // stay exactly where the producer put them.
  assert_eq!(page(&["1-1", "raw"]).text, "AAAA\n↳BB");
  assert_eq!(page(&["1-2", "raw"]).text, "AAAA\n↳BB\nonly");
}
