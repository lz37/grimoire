use std::sync::Arc;

use sigil_protocol::rpc::result::{Facts, IncompleteReason};
use vfs_core::fold::{CONTINUATION, FOLD_WIDTH};

use super::*;
use crate::limits::Limits;
use crate::record::{Channel, EndReason, Record};
use crate::test_support::{Harness, MemStorage};
use crate::{Verdict, lock, valid_budget};

fn narrow() -> Harness {
  // A store whose retention rules a test can actually cross: a 2 KiB budget is
  // legal here (it is above the fold floor and below `retain`), and 12 KiB of
  // output passes `compact_at`.
  Harness::open(Limits {
    retain: 4096,
    compact_at: 8192,
    discard: 16384,
    ..Limits::default()
  })
}

fn page(harness: &Harness, stream: &Stream<MemStorage>, selector: &[&str]) -> crate::Page {
  let tokens: Vec<String> = selector.iter().map(|token| token.to_string()).collect();
  let key = stream.key().expect("a written result");
  harness.store.page(&key, &tokens).expect("page")
}

fn text(harness: &Harness, stream: &Stream<MemStorage>) -> String {
  harness
    .storage
    .text(&stream.key().expect("a written result"))
}

fn records(harness: &Harness, stream: &Stream<MemStorage>) -> Vec<Record> {
  harness
    .storage
    .records(&stream.key().expect("a written result"))
}

#[test]
fn a_result_inside_its_budget_never_becomes_a_file() {
  let harness = Harness::open(Limits::default());
  let store = Arc::clone(&harness.store);
  let stream = Stream::foreground_submitted(
    Arc::clone(&store),
    Some("owner".to_string()),
    4096,
    Some("0123456789abcdef0123456789abcdef".to_string()),
  );
  stream.write(Channel::Stdout, b"one\ntwo\n");
  stream.write(Channel::Stderr, b"warn\n");
  assert_eq!(stream.id(), None, "no id before the file exists");
  assert_eq!(stream.key(), None);
  let facts = stream.finish(EndReason::SourceEnd);
  assert!(facts.source_complete, "a small result is complete");
  assert_eq!(facts.incomplete_reason, None);
  assert_eq!(facts.total_lines, 3);
  assert!(facts.bytes_kept > 0, "the buffered records are the result");
  assert!(store.scan().expect("scan").is_empty(), "no file at all");
  let tail = stream.tail();
  assert_eq!(tail.stdout, "one\ntwo");
  assert_eq!(tail.stderr, "warn");
}

#[test]
fn interrupted_inline_output_is_readable_only_by_its_original_owner() {
  let harness = Harness::open(Limits::default());
  let stream = Stream::foreground_submitted(
    Arc::clone(&harness.store),
    Some("owner".to_string()),
    4096,
    Some("0123456789abcdef0123456789abcdef".to_string()),
  );
  stream.write(Channel::Stdout, b"ready\n");
  stream.write(Channel::Stderr, b"unfinished diagnostic");
  let facts = stream.finish_retained(EndReason::Disconnect);
  assert!(!facts.source_complete);
  assert_eq!(facts.incomplete_reason, Some(IncompleteReason::Disconnect));
  let id = stream
    .id()
    .expect("partial output gets an id even below the inline limit");
  assert!(harness.store.resolve(Some("other-agent"), &id).is_err());
  let key = harness.store.resolve(Some("owner"), &id).unwrap();
  let page = harness.store.page(&key, &["raw".to_string()]).unwrap();
  assert!(page.closed);
  assert_eq!(page.text, "ready\nunfinished diagnostic");
  stream.finish_retained(EndReason::Disconnect);
  let reopened = harness.reopen();
  let files = reopened.list(Some("owner")).unwrap();
  assert_eq!(files.len(), 1);
  assert_eq!(files[0].id, id);
  assert_eq!(
    files[0].submission.as_deref(),
    Some("0123456789abcdef0123456789abcdef")
  );
  assert!(reopened.list(Some("other-agent")).unwrap().is_empty());
}

#[test]
fn failed_submitted_spills_never_leave_a_recoverable_file() {
  for spilled in [false, true] {
    let harness = Harness::open(Limits::default());
    let stream = Stream::foreground_submitted(
      Arc::clone(&harness.store),
      Some("owner".to_string()),
      4096,
      Some("0123456789abcdef0123456789abcdef".to_string()),
    );
    if spilled {
      stream.write(
        Channel::Stdout,
        format!("{}\n", "x".repeat(8192)).as_bytes(),
      );
      assert!(stream.id().is_some());
    }
    harness.storage.deny_write(true);
    stream.write(
      Channel::Stderr,
      format!("{}\n", "y".repeat(8192)).as_bytes(),
    );
    harness.storage.deny_write(false);
    let facts = stream.finish_retained(EndReason::Disconnect);
    assert!(!stream.closed());
    assert_eq!(facts.incomplete_reason, Some(IncompleteReason::Disconnect));
    assert!(harness.reopen().list(Some("owner")).unwrap().is_empty());
  }
}

#[test]
fn crossing_the_budget_creates_one_file_and_an_id() {
  let harness = Harness::open(Limits::default());
  let store = Arc::clone(&harness.store);
  let budget = 1024;
  let stream = Stream::foreground(Arc::clone(&store), None, budget);
  // 200-byte lines: they fit one folded segment each, and the sixth crosses
  // the budget.
  let line = "x".repeat(200);
  for _ in 0..8 {
    stream.write(Channel::Stdout, format!("{line}\n").as_bytes());
  }
  let id = stream.id().expect("the file exists past the budget");
  let key = stream.key().expect("key");
  assert_eq!(store.list(None).expect("list").len(), 1);
  let facts = stream.finish(EndReason::SourceEnd);
  assert_eq!(facts.bytes_seen, 8 * 200, "the line ends are separators");
  assert!(!facts.head_dropped);
  let file = harness.storage.text(&key);
  assert!(file.starts_with("{\"k\":\"meta\""), "{file}");
  assert!(
    file.trim_end().ends_with("\"reason\":\"source-end\"}"),
    "{file}"
  );
  let expected = [line.as_str(); 8].join("\n");
  assert_eq!(page(&harness, &stream, &["1-10", "raw"]).text, expected);
  assert_eq!(page(&harness, &stream, &["1-10"]).total_lines, 8);
  assert_eq!(store.resolve(None, &id).expect("resolves"), key);
}

#[test]
fn interleaved_channels_share_one_monotonic_line_sequence() {
  let harness = Harness::open(Limits::default());
  let store = Arc::clone(&harness.store);
  let stream = Stream::create(Arc::clone(&store), None, 4096).expect("create");
  stream.write(Channel::Stdout, b"a\nb");
  stream.write(Channel::Stderr, b"c\nd\n");
  stream.write(Channel::Stdout, b"e\n");
  stream.finish(EndReason::SourceEnd);
  // Each channel folds its own bytes; the merged order is the order the real
  // lines finished in, and every one of them took the next number.
  let numbers: Vec<u64> = records(&harness, &stream)
    .iter()
    .filter_map(|record| match record {
      Record::R { l, .. } => Some(*l),
      _ => None,
    })
    .collect();
  assert_eq!(numbers, vec![1, 2, 3, 4], "monotonic, gap-free");
  // `a` is written when stdout's next line completes it, so the two complete
  // stderr lines wait behind it and take the numbers that follow.
  assert_eq!(
    page(&harness, &stream, &["1-10", "raw"]).text,
    "a\nc\nd\nbe"
  );
  assert_eq!(page(&harness, &stream, &["1-10"]).total_lines, 4);
}

#[test]
fn a_cut_never_lands_between_the_segments_of_one_line() {
  let harness = Harness::open(Limits::default());
  let store = Arc::clone(&harness.store);
  let stream = Stream::create(Arc::clone(&store), None, 4096).expect("create");
  // 1200 characters is five folded segments of one real line.
  let long = "y".repeat(1200);
  stream.write(Channel::Stdout, format!("{long}\n").as_bytes());
  stream.write(Channel::Stderr, b"other\n");
  stream.finish(EndReason::SourceEnd);
  let all = records(&harness, &stream);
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
  let rendered = page(&harness, &stream, &["1-1"]).text;
  assert!(
    rendered.lines().count() >= 5,
    "a 1200-byte line is at least five display lines: {rendered:?}"
  );
  assert!(rendered.starts_with("1:yyy"));
  assert!(
    rendered.lines().all(|line| line.starts_with(CONTINUATION)
      || line
        .chars()
        .next()
        .is_some_and(|first| first.is_ascii_digit())),
    "every display line is a numbered line or a marked continuation: {rendered:?}"
  );
}

#[test]
fn yes_like_output_stops_at_the_ceiling_and_says_so() {
  let harness = narrow();
  let store = Arc::clone(&harness.store);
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
    store.end_reason(&stream.key().expect("path")),
    Some(EndReason::Ceiling)
  );
}

#[test]
fn the_memory_high_water_stays_near_the_inline_budget() {
  let harness = Harness::open(Limits::default());
  let store = Arc::clone(&harness.store);
  let inline = 8 * 1024;
  let stream = Stream::foreground(Arc::clone(&store), None, inline as u64);
  let mut high_water = 0;
  // 64 KiB of two-byte lines, eight times the budget: the tail alone would be
  // the whole output if it were kept, so this is the case the bound covers.
  for _ in 0..64 {
    stream.write(Channel::Stdout, "y\n".repeat(1024).as_bytes());
    high_water = high_water.max(stream.memory_bytes());
  }
  // The tail is trimmed at the budget, so the only headroom is the group a
  // write is assembling when it crosses.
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
  assert_eq!(facts.bytes_seen, 64 * 1024, "folded bytes, not records");
  assert!(facts.bytes_kept > 0);
}

/// A real line longer than the chunk size is still one line: its segments stay
/// together, one other channel cannot take a number between them, and
/// `total_lines` counts it once.
#[test]
fn a_long_real_line_stays_one_group_even_with_another_channel_writing() {
  let harness = Harness::open(Limits::default());
  let store = Arc::clone(&harness.store);
  let stream = Stream::create(Arc::clone(&store), None, 2048).expect("create");
  for _ in 0..24 {
    // 12 KiB, written in 512-byte pieces, so the line spans many chunks.
    stream.write(Channel::Stdout, &vec![b'a'; 512]);
    stream.write(Channel::Stderr, b"tick\n");
  }
  stream.write(Channel::Stdout, b"\n");
  stream.finish(EndReason::SourceEnd);
  let all = records(&harness, &stream);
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
  // The long line is one contiguous run under one number; each `tick` is its
  // own line after it, in the order they were queued.
  assert_eq!(runs.first(), Some(&1));
  assert_eq!(runs.len(), 25, "one long line plus 24 stderr lines");
  assert!(runs.windows(2).all(|pair| pair[1] == pair[0] + 1));
  let long = all
    .iter()
    .filter(|record| matches!(record, Record::R { l: 1, .. }))
    .count();
  assert!(long >= 24 * 512 / FOLD_WIDTH, "one line's segments: {long}");
  assert_eq!(
    all
      .iter()
      .filter(|record| matches!(record, Record::R { .. }))
      .count(),
    long + 24,
    "nothing else was written"
  );
  let first = page(&harness, &stream, &["1-1"]);
  assert_eq!(first.first_line, 1);
  assert!(first.text.starts_with("1:aaa"));
  assert_eq!(stream.size().1, 25, "the long line plus every tick");
}

/// A page returns only the lines its selector names, including the last one.
#[test]
fn a_page_returns_only_the_selected_line() {
  let harness = Harness::open(Limits::default());
  let store = Arc::clone(&harness.store);
  let stream = Stream::create(Arc::clone(&store), None, 2048).expect("create");
  stream.write(Channel::Stdout, b"one\ntwo\n");
  stream.finish(EndReason::SourceEnd);
  let first = page(&harness, &stream, &["1-1"]);
  assert_eq!(first.total_lines, 2);
  assert_eq!(first.text, "1:one");
  assert_eq!(first.last_line, 1);
  assert!(!first.text.contains("two"), "line 2 was not selected");
  // A selected range returns both whole lines; no byte budget cuts the page.
  let whole = page(&harness, &stream, &["1-2"]);
  assert!(!whole.truncated);
  assert_eq!(whole.text, "1:one\n2:two");
  assert_eq!(whole.next_selector, None);
}

/// A budget outside the retention rules is not obeyed, and it never raises the
/// stop threshold.
#[test]
fn a_budget_outside_the_rules_falls_back_to_the_node_default() {
  let limits = Limits::default();
  assert!(
    !valid_budget(1 << 30, &limits),
    "a gigabyte is not a budget"
  );
  assert!(!valid_budget(240, &limits), "below the fold floor");
  assert!(!valid_budget(limits.retain, &limits), "not below retention");
  assert!(valid_budget(2048, &limits));
  let harness = Harness::open(Limits::default());
  let store = Arc::clone(&harness.store);
  let stream = Stream::foreground(Arc::clone(&store), None, 1 << 30);
  assert!(
    stream.retention.inline() < limits.retain as usize,
    "the fallback is inside the rules, got {}",
    stream.retention.inline()
  );
  let chunk = vec![b'x'; 512 * 1024];
  let mut verdicts = 0;
  for _ in 0..(limits.discard / chunk.len() as u64 + 2) {
    if stream.write(Channel::Stdout, &chunk) == Verdict::Ceiling {
      verdicts += 1;
    }
  }
  assert_eq!(verdicts, 1, "the store's stop threshold still applies");
}

/// One budget for the whole result: both tails together stay inside it.
#[test]
fn both_channels_share_one_tail_budget() {
  let harness = Harness::open(Limits::default());
  let store = Arc::clone(&harness.store);
  let budget = 2048usize;
  let stream = Stream::foreground(Arc::clone(&store), None, budget as u64);
  for index in 0..32 {
    stream.write(Channel::Stdout, format!("out {index:02}\n").as_bytes());
    stream.write(Channel::Stderr, format!("err {index:02}\n").as_bytes());
  }
  let tail = stream.tail();
  assert!(
    tail.total() <= budget,
    "stdout {} + stderr {} exceeds {budget}",
    tail.stdout.len(),
    tail.stderr.len()
  );
  assert!(
    !tail.stdout.is_empty() && !tail.stderr.is_empty(),
    "both kept"
  );
}

/// Once the stop threshold is reported, nothing more is absorbed.
#[test]
fn a_write_after_the_ceiling_is_ignored() {
  let harness = narrow();
  let store = Arc::clone(&harness.store);
  let stream = Stream::create(Arc::clone(&store), None, 2048).expect("create");
  let chunk = vec![b'q'; 1024];
  let mut reported = false;
  for _ in 0..(store.limits().discard / chunk.len() as u64 + 2) {
    reported |= stream.write(Channel::Stdout, &chunk) == Verdict::Ceiling;
  }
  assert!(reported, "the ceiling was reached");
  let seen = stream.seen();
  stream.write(Channel::Stdout, &chunk);
  assert_eq!(stream.seen(), seen, "a write after the ceiling is ignored");
}

/// A close that cannot write its `end` record leaves the result open: nothing
/// may announce a completeness the file does not have.
#[test]
fn a_failed_close_leaves_the_result_open() {
  let harness = Harness::open(Limits::default());
  let store = Arc::clone(&harness.store);
  let stream = Stream::create(Arc::clone(&store), None, 2048).expect("create");
  stream.write(Channel::Stdout, b"one\n");
  stream.poison();
  let facts = stream.finish(EndReason::SourceEnd);
  assert!(!stream.closed(), "the end record never reached the file");
  assert!(!facts.source_complete);
  assert_eq!(facts.incomplete_reason, Some(IncompleteReason::Disconnect));
  assert_eq!(
    store.end_reason(&stream.key().expect("path")),
    None,
    "the file is still open"
  );
}

/// A storage append that fails poisons the result, is reported through the
/// injected diagnostics, and never lets the close announce completeness.
#[test]
fn a_storage_write_failure_poisons_the_result_and_is_reported() {
  let harness = Harness::open(Limits::default());
  let store = Arc::clone(&harness.store);
  let stream = Stream::create(Arc::clone(&store), None, 2048).expect("create");
  stream.write(Channel::Stdout, b"one\n");
  harness.storage.deny_write(true);
  stream.write(Channel::Stdout, b"two\n");
  let facts = stream.finish(EndReason::SourceEnd);
  assert!(!stream.closed(), "a poisoned result is never closed");
  assert!(!facts.source_complete);
  assert_eq!(facts.incomplete_reason, Some(IncompleteReason::Disconnect));
  assert!(
    harness
      .warnings()
      .iter()
      .any(|warning| warning.contains("stream write failed")),
    "the failed append reported a diagnostic: {:?}",
    harness.warnings()
  );
}

#[test]
fn a_single_line_past_the_retention_budget_keeps_its_tail_as_partial() {
  let harness = narrow();
  let store = Arc::clone(&harness.store);
  let stream = Stream::create(Arc::clone(&store), None, 2048).expect("create");
  // One real line, written in pieces because it never ends: 12 KiB, well past
  // the 4 KiB retention budget.
  for _ in 0..24 {
    stream.write(Channel::Stdout, &vec![b'z'; 512]);
  }
  stream.write(Channel::Stdout, b"\n");
  stream.finish(EndReason::SourceEnd);
  let all = records(&harness, &stream);
  assert_eq!(all[0].kind(), "meta", "the meta record always survives");
  let first = all
    .iter()
    .find_map(|record| match record {
      Record::R { partial, .. } => Some(*partial),
      _ => None,
    })
    .expect("one kept segment");
  assert!(first, "the first kept segment is marked partial");
  let page = page(&harness, &stream, &["1-1"]);
  assert!(
    page.partial_first_line,
    "the page says its first line is cut"
  );
  assert_eq!(page.first_line, 1, "one real line, one number");
}

#[test]
fn a_compaction_keeps_meta_and_invalidates_the_checkpoints() {
  let harness = narrow();
  let store = Arc::clone(&harness.store);
  let stream = Stream::create(Arc::clone(&store), None, 2048).expect("create");
  // 1200 lines is past the 1024-line checkpoint and past `compact_at`.
  for index in 0..1200 {
    stream.write(Channel::Stdout, format!("line {index:04}\n").as_bytes());
  }
  let key = stream.key().expect("path");
  // A read leaves a checkpoint set behind, which the rewrite must invalidate.
  let _before = page(&harness, &stream, &["1-5"]);
  let generation = store.generation(&key);
  // One line past `Y` is what makes a rewrite due: `Yp` alone has nothing to
  // drop while the folded bytes still fit.
  stream.write(Channel::Stdout, b"line 1200\n");
  stream.finish(EndReason::SourceEnd);
  assert!(
    store.generation(&key) > generation,
    "the file was rewritten"
  );
  let after = page(&harness, &stream, &["1-5"]);
  assert!(after.head_dropped, "the head was dropped");
  assert!(
    after.first_line > 1,
    "first_line moved to {}",
    after.first_line
  );
  assert_eq!(after.total_lines, 1201, "the numbering never resets");
  let all = records(&harness, &stream);
  assert_eq!(all[0].kind(), "meta", "the rewrite keeps the meta record");
  assert_eq!(all.last().map(Record::kind), Some("end"));
  // The first kept record is the first segment of a whole line: a rewrite never
  // leaves a continuation whose beginning is missing.
  let first = all
    .iter()
    .find_map(|record| match record {
      Record::R { f, partial, l, .. } => Some((*f, *partial, *l)),
      _ => None,
    })
    .expect("one kept line");
  assert!(!first.0, "the first kept record starts its line");
  assert_eq!(first.2, after.first_line, "and it is `first_line`");
  assert!(!first.1, "a whole line was kept, not a partial one");
}

/// Each record costs more than the folded text it carries, so a file can pass
/// `Yp` while every folded byte still fits `Y`. Nothing is excess then: no
/// rewrite, no dropped head, and a read returns the whole text unchanged.
#[test]
fn jsonl_overhead_past_compact_at_keeps_every_line() {
  // A 2 KiB retention with a rewrite trigger barely above it: one short line
  // renders to a record dozens of times its folded byte, so `written` crosses
  // `Yp` long before `logical` can reach `Y`.
  let harness = Harness::open(Limits {
    retain: 2048,
    compact_at: 2304,
    discard: 4096,
    ..Limits::default()
  });
  let store = Arc::clone(&harness.store);
  let stream = Stream::create(Arc::clone(&store), None, 1024).expect("create");
  let key = stream.key().expect("path");
  let generation = store.generation(&key);
  const LINES: u64 = 400;
  for _ in 0..LINES {
    stream.write(Channel::Stdout, b"x\n");
  }
  let facts = stream.finish(EndReason::SourceEnd);
  // The precondition this test is about: the file is past `Yp` on record
  // overhead alone, while the folded bytes it holds are still inside `Y`.
  assert!(
    facts.bytes_kept > harness.limits.compact_at,
    "the file outgrew the rewrite threshold: {} bytes",
    facts.bytes_kept
  );
  assert!(
    facts.bytes_seen <= harness.limits.retain,
    "the folded text never reached `Y`: {} bytes",
    facts.bytes_seen
  );
  assert_eq!(
    store.generation(&key),
    generation,
    "with nothing to drop the file is not rewritten"
  );
  assert!(!facts.head_dropped, "no line was dropped");
  assert!(!facts.partial_first_line, "no line was cut");
  assert_eq!(facts.bytes_seen, LINES, "one folded byte per short line");
  assert_eq!(facts.total_lines, LINES, "every line was numbered");
  let stored = text(&harness, &stream);
  assert_eq!(facts.bytes_kept as usize, stored.len());
  // The stored file is the meta record, one whole record per line, and `end`:
  // an unnecessary rewrite would have marked the first kept record `partial`.
  let all = records(&harness, &stream);
  assert_eq!(all.first().map(Record::kind), Some("meta"));
  assert_eq!(all.last().map(Record::kind), Some("end"));
  let kept = all.iter().filter(|record| record.kind() == "r").count();
  assert_eq!(kept as u64, LINES, "one record per short line");
  assert!(
    !stored.contains("\"partial\":true"),
    "no kept record was marked as a cut line"
  );
  // A read returns the complete text from line 1, without truncation.
  let whole = format!("1-{LINES}");
  let numbered = page(&harness, &stream, &[whole.as_str()]);
  assert_eq!(numbered.first_line, 1);
  assert_eq!(numbered.total_lines, LINES);
  assert!(!numbered.head_dropped, "the head is intact");
  assert!(!numbered.partial_first_line);
  assert!(!numbered.truncated);
  let expected: Vec<String> = (1..=LINES).map(|line| format!("{line}:x")).collect();
  assert_eq!(numbered.text, expected.join("\n"));
  // `raw` shows the exact producer text: one `x` per line, nothing missing.
  let raw = page(&harness, &stream, &[whole.as_str(), "raw"]);
  assert_eq!(raw.text, vec!["x"; LINES as usize].join("\n"));
}

// ---------------------------------------------------------------------------
// Byte-level goldens.
//
// The one part of a result file a test cannot predict is the wall-clock stamp
// (`t` in `meta`/`end`, `ts` in `r`). `stamped` replaces that one number with
// `STAMP`, so the rest of every line is compared byte for byte. The templates
// below spell the expectation out themselves: nothing here re-renders a record
// through `render_record`, so a wire-format change cannot move a golden with it.
// ---------------------------------------------------------------------------

/// The seconds value every golden carries where the writer stamped the clock.
const STAMP: &str = "1762761601";

/// Replace each record's wall-clock stamp with [`STAMP`].
fn stamped(text: &str) -> String {
  let mut out = String::with_capacity(text.len());
  let mut rest = text;
  while let Some(at) = [rest.find("\"t\":"), rest.find("\"ts\":")]
    .into_iter()
    .flatten()
    .min()
  {
    // `"t":` is `meta`/`end`, `"ts":` is `r`; the two never prefix each other.
    let key = if rest[at..].starts_with("\"ts\":") {
      5
    } else {
      4
    };
    out.push_str(&rest[..at + key]);
    out.push_str(STAMP);
    rest = rest[at + key..].trim_start_matches(|c: char| c == '-' || c.is_ascii_digit());
  }
  out.push_str(rest);
  out
}

/// The `meta` record every file begins with.
fn meta_record() -> String {
  format!("{{\"k\":\"meta\",\"v\":1,\"t\":{STAMP}}}")
}

/// One `r` record: a folded segment of one real line.
fn segment_record(line: u64, continuation: bool, channel: &str, text: &str) -> String {
  format!(
    "{{\"k\":\"r\",\"l\":{line},\"f\":{continuation},\"c\":\"{channel}\",\"p\":false,\"ts\":{STAMP},\"d\":\"{text}\"}}"
  )
}

/// The first `r` record a rewrite kept of a line larger than the whole budget.
fn partial_record(line: u64, channel: &str, text: &str) -> String {
  format!(
    "{{\"k\":\"r\",\"l\":{line},\"f\":false,\"c\":\"{channel}\",\"p\":false,\"ts\":{STAMP},\"d\":\"{text}\",\"partial\":true}}"
  )
}

/// The `end` record a closed file ends with.
fn end_record(reason: &str) -> String {
  format!("{{\"k\":\"end\",\"t\":{STAMP},\"reason\":\"{reason}\"}}")
}

/// The whole file those lines describe, each record carrying its newline.
fn file_of(lines: &[String]) -> String {
  let mut text = lines.join("\n");
  text.push('\n');
  text
}

/// A foreground result that stays inside its budget is one buffer of records and
/// nothing else: no file, no id, and exactly the bytes a spill would have moved.
///
/// The buffer is only observable as a length, so the goldens' stamp width is
/// checked first: with it pinned, the length is an exact statement about bytes.
#[test]
fn a_buffered_result_is_one_exact_sequence_of_records() {
  let harness = Harness::open(Limits::default());
  let store = Arc::clone(&harness.store);
  let stream = Stream::foreground(Arc::clone(&store), None, 4096);
  stream.write(Channel::Stdout, b"one\ntwo\n");
  stream.write(Channel::Stderr, b"warn\n");
  assert_eq!(stream.id(), None, "no file, so no id");
  assert_eq!(stream.key(), None);
  let facts = stream.finish(EndReason::SourceEnd);
  assert_eq!(
    store.now_s().to_string().len(),
    STAMP.len(),
    "the golden's stamp width"
  );
  // Neither a `meta` nor an `end` record: this result never became a file.
  let golden = file_of(&[
    segment_record(1, false, "stdout", "one"),
    segment_record(2, false, "stdout", "two"),
    segment_record(3, false, "stderr", "warn"),
  ]);
  assert_eq!(stamped(&lock(&stream.parts).sink.buffered), golden);
  assert_eq!(facts.bytes_kept as usize, golden.len(), "{golden}");
  assert_eq!(
    facts,
    Facts {
      created_s: None,
      bytes_seen: 10,
      bytes_kept: golden.len() as u64,
      total_lines: 3,
      head_dropped: false,
      partial_first_line: false,
      source_complete: true,
      incomplete_reason: None,
      exit_code: None,
      signal: None,
      duration_ms: None,
      parts: Vec::new(),
    }
  );
  assert!(store.list(None).expect("list").is_empty(), "no file at all");
}

/// Crossing the inline budget turns the buffer into a file whose bytes are the
/// same records, with the `meta` record in front and the `end` record behind.
#[test]
fn a_spilled_result_is_exact_jsonl_from_meta_to_end() {
  let harness = Harness::open(Limits::default());
  let store = Arc::clone(&harness.store);
  // 961 is the narrowest legal budget, and six 100-byte lines render to 1032
  // bytes of records, so the sixth line is the one that spills.
  let stream = Stream::foreground(Arc::clone(&store), None, 961);
  let body = "x".repeat(100);
  for _ in 0..6 {
    stream.write(Channel::Stdout, format!("{body}\n").as_bytes());
  }
  let facts = stream.finish(EndReason::SourceEnd);
  let text = text(&harness, &stream);
  let golden = file_of(&[
    meta_record(),
    segment_record(1, false, "stdout", &body),
    segment_record(2, false, "stdout", &body),
    segment_record(3, false, "stdout", &body),
    segment_record(4, false, "stdout", &body),
    segment_record(5, false, "stdout", &body),
    segment_record(6, false, "stdout", &body),
    end_record("source-end"),
  ]);
  assert_eq!(stamped(&text), golden);
  assert_eq!(facts.bytes_seen, 600, "six 100-byte lines, no terminators");
  assert_eq!(
    facts.bytes_kept as usize + meta_record().len() + 1,
    text.len(),
    "a foreground spill's written count starts after the meta record"
  );
  assert_eq!(facts.total_lines, 6);
  assert!(facts.source_complete);
  assert!(!facts.head_dropped);
  assert!(!facts.partial_first_line);
}

#[test]
fn a_foreground_result_reports_the_meta_time_when_it_spills_not_finish() {
  let harness = Harness::open(Limits::default());
  let store = Arc::clone(&harness.store);
  let stream = Stream::foreground(Arc::clone(&store), None, 961);
  assert_eq!(stream.created_s(), None, "nothing is persisted yet");
  stream.write(Channel::Stdout, b"before\n");
  assert_eq!(stream.created_s(), None, "still only in memory");
  harness.advance(5_000);
  let spilled_at = harness.store.now_s();
  let line = format!("{}\n", "x".repeat(200));
  for _ in 0..8 {
    stream.write(Channel::Stdout, line.as_bytes());
  }
  assert_eq!(
    stream.created_s(),
    Some(spilled_at),
    "the persisted meta timestamp"
  );
  harness.advance(7_000);
  let facts = stream.finish(EndReason::SourceEnd);
  assert_eq!(
    stream.created_s(),
    Some(spilled_at),
    "finish does not move creation time"
  );
  assert_eq!(facts.created_s, Some(spilled_at));
  let listed = store.list(None).expect("list");
  assert_eq!(listed.len(), 1);
  assert_eq!(listed[0].created_s, spilled_at);
}

#[test]
fn a_created_result_reports_its_persisted_creation_time_before_and_after_finish() {
  let harness = Harness::open(Limits::default());
  let store = Arc::clone(&harness.store);
  let created_at = harness.store.now_s();
  let stream = Stream::create(Arc::clone(&store), Some("a".to_string()), 4096).expect("create");
  assert_eq!(stream.created_s(), Some(created_at));
  harness.advance(3_000);
  stream.write(Channel::Stdout, b"one\n");
  harness.advance(3_000);
  let facts = stream.finish(EndReason::SourceEnd);
  assert_eq!(
    facts.created_s,
    Some(created_at),
    "creation time is not the finish time"
  );
  assert_eq!(stream.created_s(), Some(created_at));
  let key = stream.key().expect("key");
  match harness.storage.records(&key).first() {
    Some(Record::Meta { t, .. }) => assert_eq!(*t, created_at),
    other => panic!("unexpected first record: {other:?}"),
  }

  // Reattaching to the persisted file recovers the same meta timestamp.
  let id = stream.id().expect("id");
  let reopened = harness.reopen();
  let resolved = reopened.resolve(Some("a"), &id).expect("resolve");
  let attached = Stream::attach(
    Arc::clone(&reopened),
    crate::Handle {
      id,
      agent: Some("a".to_string()),
      key: resolved,
    },
    4096,
  )
  .expect("attach");
  assert_eq!(attached.created_s(), Some(created_at));
}

#[test]
fn a_compacted_result_lists_its_creation_time_and_highest_line() {
  let harness = narrow();
  let store = Arc::clone(&harness.store);
  let created_at = harness.store.now_s();
  let stream = Stream::create(Arc::clone(&store), Some("a".to_string()), 2048).expect("create");
  for index in 0..1200 {
    stream.write(Channel::Stdout, format!("line {index}\n").as_bytes());
  }
  harness.advance(11_000);
  stream.finish(EndReason::SourceEnd);
  let key = stream.key().expect("key");
  let bytes = harness.storage.bytes(&key).len() as u64;
  let listed = store.list(Some("a")).expect("list");
  assert_eq!(listed.len(), 1);
  assert_eq!(listed[0].created_s, created_at, "compaction keeps meta");
  assert_eq!(
    listed[0].lines, 1200,
    "the highest line survives the head drop"
  );
  assert_eq!(listed[0].bytes, bytes);
  assert!(listed[0].closed);
}

/// Two channels writing at once still produce one monotonic sequence of whole
/// lines: a line that finishes while another is open waits for its number, and
/// the open line's last segment keeps the byte it was holding.
#[test]
fn cross_channel_lines_are_numbered_in_the_order_they_complete() {
  let harness = Harness::open(Limits::default());
  let store = Arc::clone(&harness.store);
  let stream = Stream::create(Arc::clone(&store), None, 4096).expect("create");
  stream.write(Channel::Stdout, b"a\nb");
  stream.write(Channel::Stderr, b"c\nd\n");
  stream.write(Channel::Stdout, b"e\n");
  stream.finish(EndReason::SourceEnd);
  let text = text(&harness, &stream);
  // `a` takes 1 when `b` starts; the two finished stderr lines then take 2 and
  // 3; `b` is still holding its last byte, so it joins `e` as one segment of
  // line 4 rather than opening a line of its own.
  let golden = file_of(&[
    meta_record(),
    segment_record(1, false, "stdout", "a"),
    segment_record(2, false, "stderr", "c"),
    segment_record(3, false, "stderr", "d"),
    segment_record(4, false, "stdout", "be"),
    end_record("source-end"),
  ]);
  assert_eq!(stamped(&text), golden);
  assert_eq!(
    page(&harness, &stream, &["1-10", "raw"]).text,
    "a\nc\nd\nbe"
  );
  assert_eq!(page(&harness, &stream, &["1-10"]).total_lines, 4);
}

/// Folding does not number anything: every continuation of one real line carries
/// that line's `l` and differs only in `f`.
#[test]
fn a_folded_line_keeps_one_number_for_every_continuation() {
  let harness = Harness::open(Limits::default());
  let store = Arc::clone(&harness.store);
  let stream = Stream::create(Arc::clone(&store), None, 4096).expect("create");
  let long = "y".repeat(500);
  stream.write(Channel::Stdout, long.as_bytes());
  stream.write(Channel::Stderr, b"z\n");
  stream.write(Channel::Stdout, b"\n");
  stream.finish(EndReason::SourceEnd);
  let text = text(&harness, &stream);
  let full = "y".repeat(FOLD_WIDTH);
  let rest = "y".repeat(500 - 2 * FOLD_WIDTH);
  let golden = file_of(&[
    meta_record(),
    segment_record(1, false, "stdout", &full),
    segment_record(1, true, "stdout", &full),
    segment_record(1, true, "stdout", &rest),
    segment_record(2, false, "stderr", "z"),
    end_record("source-end"),
  ]);
  assert_eq!(stamped(&text), golden);
  let shown = page(&harness, &stream, &["1-2"]);
  assert_eq!(shown.first_line, 1);
  assert_eq!(shown.last_line, 2, "the 500-byte line is one number");
  assert_eq!(shown.total_lines, 2);
}

/// `Y` is folded bytes: a rewrite keeps the last `Y` of them and drops whole
/// lines from the head. Twelve hundred nine-byte lines therefore settle on the
/// last 455 lines, 746..=1200, with the `meta` record in front. The physical file
/// stays above `Yp` on record overhead alone, which is why the next line rewrites
/// again rather than the tail growing past `Y`.
#[test]
fn a_compaction_drops_whole_lines_and_keeps_an_exact_tail() {
  let harness = narrow();
  let store = Arc::clone(&harness.store);
  let stream = Stream::create(Arc::clone(&store), None, 2048).expect("create");
  for index in 0..1200 {
    stream.write(Channel::Stdout, format!("line {index:04}\n").as_bytes());
  }
  let facts = stream.finish(EndReason::SourceEnd);
  let text = text(&harness, &stream);
  let mut expected = vec![meta_record()];
  for line in 746..=1200 {
    expected.push(segment_record(
      line,
      false,
      "stdout",
      &format!("line {:04}", line - 1),
    ));
  }
  expected.push(end_record("source-end"));
  assert_eq!(stamped(&text), file_of(&expected));
  assert!(facts.head_dropped, "whole lines were dropped");
  assert!(!facts.partial_first_line, "no line was cut");
  assert_eq!(facts.bytes_seen, 10_800);
  assert_eq!(facts.bytes_kept as usize, text.len());
  assert_eq!(facts.total_lines, 1200, "the numbering never resets");
  let page = page(&harness, &stream, &["746-750"]);
  assert_eq!(page.first_line, 746);
  assert_eq!(page.total_lines, 1200);
  assert!(page.head_dropped);
  assert!(page.text.starts_with("746:line 0745\n"), "{:?}", page.text);
}

/// A single line larger than the whole retention budget cannot be dropped as a
/// whole: its tail is kept and its first kept segment says it is the remainder.
#[test]
fn one_line_past_the_retention_budget_keeps_an_exact_partial_tail() {
  let harness = narrow();
  let store = Arc::clone(&harness.store);
  let stream = Stream::create(Arc::clone(&store), None, 2048).expect("create");
  let chunk = vec![b'z'; 512];
  for _ in 0..24 {
    stream.write(Channel::Stdout, &chunk);
  }
  stream.write(Channel::Stdout, b"\n");
  let facts = stream.finish(EndReason::SourceEnd);
  let text = text(&harness, &stream);
  let full = "z".repeat(FOLD_WIDTH);
  let rest = "z".repeat(12_288 - 51 * FOLD_WIDTH);
  let mut expected = vec![meta_record(), partial_record(1, "stdout", &full)];
  for _ in 0..15 {
    expected.push(segment_record(1, true, "stdout", &full));
  }
  expected.push(segment_record(1, true, "stdout", &rest));
  expected.push(end_record("source-end"));
  assert_eq!(stamped(&text), file_of(&expected));
  assert!(facts.partial_first_line);
  assert!(!facts.head_dropped, "a cut line is not a dropped head");
  assert_eq!(facts.bytes_seen, 12_288);
  assert_eq!(facts.total_lines, 1, "one real line, one number");
  assert_eq!(facts.bytes_kept as usize, text.len());
  let page = page(&harness, &stream, &["1-1"]);
  assert!(page.partial_first_line);
  assert_eq!(page.first_line, 1);
  assert!(!page.head_dropped);
}

/// The stop threshold is reported by the one write that crosses it, and the
/// chunk that crossed is absorbed whole; afterwards the result is frozen and the
/// file says why.
#[test]
fn the_ceiling_is_reported_once_and_the_file_says_why() {
  let harness = narrow();
  let store = Arc::clone(&harness.store);
  let stream = Stream::create(Arc::clone(&store), None, 2048).expect("create");
  let chunk = vec![b'y'; 512];
  for _ in 0..32 {
    assert_eq!(
      stream.write(Channel::Stdout, &chunk),
      Verdict::Continue,
      "32 chunks are 16320 folded bytes, still below the 16384 threshold"
    );
  }
  assert_eq!(stream.write(Channel::Stdout, &chunk), Verdict::Ceiling);
  // The chunk that crossed was absorbed whole, but `seen` counts only folded
  // segments: of 33 * 512 bytes the folder has emitted 70 segments (16800) and
  // still holds the rest as pending graphemes until the line ends.
  assert_eq!(stream.seen(), 16_800);
  assert_eq!(
    stream.write(Channel::Stdout, &chunk),
    Verdict::Continue,
    "the ceiling is reported once, and nothing follows it"
  );
  assert_eq!(
    stream.seen(),
    16_800,
    "nothing after the ceiling is absorbed"
  );
  let facts = stream.finish(EndReason::Ceiling);
  let text = text(&harness, &stream);
  let full = "y".repeat(FOLD_WIDTH);
  let rest = "y".repeat(16_896 - 70 * FOLD_WIDTH);
  let mut expected = vec![meta_record(), partial_record(1, "stdout", &full)];
  for _ in 0..15 {
    expected.push(segment_record(1, true, "stdout", &full));
  }
  expected.push(segment_record(1, true, "stdout", &rest));
  expected.push(end_record("ceiling"));
  assert_eq!(stamped(&text), file_of(&expected));
  assert!(!facts.source_complete);
  assert_eq!(facts.incomplete_reason, Some(IncompleteReason::Ceiling));
  assert_eq!(facts.bytes_seen, 16_896);
  assert_eq!(facts.bytes_kept as usize, text.len());
  assert_eq!(facts.total_lines, 1);
  assert!(facts.partial_first_line);
  assert!(!facts.head_dropped);

  let harness = narrow();
  let store = Arc::clone(&harness.store);
  let stream = Stream::create(Arc::clone(&store), None, 2048).expect("create");
  for _ in 0..32 {
    assert_eq!(stream.write(Channel::Stdout, &chunk), Verdict::Continue);
  }
  assert_eq!(stream.write(Channel::Stdout, b"y"), Verdict::Continue);
  stream.finish(EndReason::SourceEnd);
  assert!(stream.closed());
  assert!(stream.seen() > store.limits().discard);
  assert_eq!(stream.write(Channel::Stdout, &chunk), Verdict::Continue);
}

/// Bytes that arrive split across chunks still form one grapheme, one real line,
/// and one faithful copy — and an undecodable byte makes the result say so.
///
/// This is the boundary the storage port introduces: the core sees exactly the
/// chunks the platform handed it, so a multi-byte character may straddle two
/// writes, `\r\n` may straddle two writes, and a broken sequence must be counted
/// rather than absorbed.
#[test]
fn cross_chunk_text_survives_the_storage_boundary() {
  let harness = Harness::open(Limits::default());
  let store = Arc::clone(&harness.store);
  let stream = Stream::create(Arc::clone(&store), None, 4096).expect("create");
  let emoji = "😀".as_bytes();
  // The four bytes of one emoji split across two chunks.
  stream.write(Channel::Stdout, &emoji[..2]);
  stream.write(Channel::Stdout, &emoji[2..]);
  stream.write(Channel::Stdout, b"\r");
  stream.write(Channel::Stdout, b"\n");
  // One invalid byte, then a complete line.
  stream.write(Channel::Stdout, &[0xff]);
  stream.write(Channel::Stdout, "fin\n".as_bytes());
  let facts = stream.finish(EndReason::SourceEnd);
  let raw = page(&harness, &stream, &["1-10", "raw"]);
  assert_eq!(
    raw.text, "😀\nfin",
    "CRLF loses the `\\r`, the emoji is whole"
  );
  assert_eq!(raw.total_lines, 2);
  assert_eq!(
    facts.incomplete_reason,
    Some(IncompleteReason::Decode),
    "an undecodable byte is reported, not silently absorbed"
  );
  assert!(!facts.source_complete);
}
