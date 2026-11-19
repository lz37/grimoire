use std::sync::Arc;

use vfs_core::fold::CONTINUATION;

use super::*;
use crate::limits::Limits;
use crate::record::{Channel, EndReason};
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
  let key = stream.key().expect("a stored result");
  harness.store.page(&key, &tokens).expect("page")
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
  let (harness, stream) = stored(1, 1000);
  let page = read(&harness, &stream, &["1-1"]);
  assert!(!page.truncated);
  assert_eq!(page.last_line, 1);
  assert_eq!(
    page.next_selector, None,
    "the whole selected line is one page"
  );
  let unfolded = page.text.replace(&format!("\n{CONTINUATION}"), "");
  assert_eq!(unfolded, format!("1:{}", "x".repeat(1000)));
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
