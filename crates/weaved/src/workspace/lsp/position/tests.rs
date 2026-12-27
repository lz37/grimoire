use super::*;
use crate::test_support::temp_dir;

fn sample(label: &str, body: &str) -> PathBuf {
  let dir = temp_dir(label);
  let file = dir.join("a.txt");
  std::fs::write(&file, body).expect("write");
  file
}

#[test]
fn an_ascii_line_maps_one_to_one() {
  let file = sample("position-ascii", "first\nsecond line\nthird\n");
  assert_eq!(
    to_utf16(&file, 2, 8).expect("position"),
    json!({ "line": 1, "character": 7 })
  );
  // Past the end of the line: clamped to the line's end.
  assert_eq!(
    to_utf16(&file, 2, 900).expect("position"),
    json!({ "line": 1, "character": 11 })
  );
}

#[test]
fn a_non_ascii_line_counts_utf16_units_not_characters() {
  // `漢` is one character and one UTF-16 unit; `😀` is one character and two.
  let file = sample("position-wide", "// 漢字 😀 ok\n");
  // Column 4 is the space after `漢字`: three characters before it, three units.
  assert_eq!(
    to_utf16(&file, 1, 4).expect("position")["character"],
    json!(3)
  );
  // Column 5 is the emoji: four characters before it, but the emoji itself
  // starts at unit 4 and ends at unit 6.
  assert_eq!(
    to_utf16(&file, 1, 5).expect("position")["character"],
    json!(4)
  );
  // Column 6 is the space after the emoji: five characters before it and five
  // UTF-16 units, because only the emoji is two.
  assert_eq!(
    to_utf16(&file, 1, 6).expect("position")["character"],
    json!(5)
  );
  // And back: unit 6 starts the character after that space, 1-based.
  let mut files = Files::new();
  assert_eq!(files.point(&file, 1, 6), LspPoint { line: 1, column: 7 });
  assert_eq!(files.point(&file, 1, 4), LspPoint { line: 1, column: 5 });
}

#[test]
fn a_line_past_the_end_is_a_bad_frame_naming_the_field() {
  let file = sample("position-range", "one\ntwo\n");
  let error = to_utf16(&file, 9, 1).expect_err("out of range");
  assert_eq!(error.code, ErrorCode::BadFrame);
  assert_eq!(error.reason(), Some("invalid_params"));
  let data = error.data.expect("data");
  assert_eq!(data["field"], "line");
  assert_eq!(data["lines"], 2);

  assert_eq!(
    to_utf16(&file, 0, 1).expect_err("zero line").code,
    ErrorCode::BadFrame
  );
  assert_eq!(
    to_utf16(&file, 1, 0).expect_err("zero column").code,
    ErrorCode::BadFrame
  );
}

#[test]
fn a_binary_file_is_refused_rather_than_counted() {
  let dir = temp_dir("position-binary");
  let file = dir.join("bin");
  std::fs::write(&file, b"ok\n\xff\xfe\n").expect("write");
  let error = to_utf16(&file, 2, 1).expect_err("not text");
  assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
  let data = error.data.expect("data");
  assert_eq!(data["detail"], "not_utf8");

  // The response direction degrades instead: the line and the server's own
  // offset are still the best answer there is.
  let mut files = Files::new();
  assert_eq!(files.point(&file, 2, 3), LspPoint { line: 2, column: 4 });
}

#[test]
fn a_missing_target_keeps_the_line_and_the_servers_offset() {
  let dir = temp_dir("position-missing");
  let mut files = Files::new();
  assert_eq!(
    files.point(&dir.join("absent.rs"), 7, 0),
    LspPoint { line: 7, column: 1 }
  );
}

#[test]
fn a_file_beyond_the_cache_budget_reads_its_target_line_bounded() {
  let file = sample("position-bounded", "😀😀x\n");
  let mut files = Files::new();
  // Exhaust the whole-file budget; the bounded target-line reader still
  // converts the requested line instead of claiming the UTF-16 offset.
  files.bytes = MAX_CACHED_BYTES;
  assert_eq!(files.point(&file, 1, 4), LspPoint { line: 1, column: 3 });
}

#[test]
fn one_answer_reads_each_target_file_once() {
  let file = sample("position-cache", "alpha\nbeta\ngamma\n");
  let mut files = Files::new();
  assert_eq!(files.point(&file, 3, 2), LspPoint { line: 3, column: 3 });
  // The second lookup uses the original bytes, even after the file is gone.
  std::fs::remove_file(&file).expect("remove");
  assert_eq!(files.exact_column(&file, 2, 3), Some(4));
}

#[test]
fn forced_exhaustion_skips_an_oversized_prefix_before_a_short_line() {
  let dir = temp_dir("position-oversized-prefix");
  let file = dir.join("a.txt");
  let mut body = vec![b'a'; MAX_LINE_BYTES + 1];
  body.extend_from_slice("\n😀x\r\n".as_bytes());
  std::fs::write(&file, &body).expect("write");

  // A preceding line beyond the limit is skipped without being buffered and
  // does not stop conversion of the short emoji line after it.
  assert_eq!(
    to_utf16(&file, 2, 2).expect("position"),
    json!({ "line": 1, "character": 2 })
  );

  let mut files = Files::new();
  files.bytes = MAX_CACHED_BYTES;
  assert_eq!(files.point(&file, 2, 2), LspPoint { line: 2, column: 2 });
  // Past the line end clamps to the trimmed content, excluding `\r\n`.
  assert_eq!(
    files.point(&file, 2, u32::MAX),
    LspPoint { line: 2, column: 3 }
  );
}

#[test]
fn dense_prefix_does_not_exhaust_the_index_before_later_hits() {
  let mut body = "a\n".repeat(MAX_CHECKPOINTS_PER_FILE);
  body.push_str(&"x".repeat(2 * MAX_LINE_BYTES));
  body.push_str("\nfirst\nsecond\n");
  let file = sample("position-dense-prefix", &body);
  let mut files = Files::new();
  files.bytes = MAX_CACHED_BYTES;
  let prefix = MAX_CHECKPOINTS_PER_FILE as u32;
  for line in 1..=prefix {
    assert_eq!(files.exact_column(&file, line, 1), Some(2));
  }
  assert_eq!(files.exact_column(&file, prefix + 2, 5), Some(6));
  super::counting::reset();
  assert_eq!(files.exact_column(&file, prefix + 3, 6), Some(7));
  assert!(super::counting::bytes() <= READ_BUFFER_BYTES as u64);
}

#[test]
fn forced_exhaustion_seeks_shuffled_and_caches_duplicate_lines() {
  let dir = temp_dir("position-shuffled");
  let file = dir.join("a.txt");
  let filler = "x".repeat(1000);
  let make_line = |index: u32| format!("line {index:04} 漢😀{filler}");
  let mut body = String::new();
  for index in 0..2000u32 {
    body.push_str(&make_line(index));
    body.push_str("\r\n");
  }
  std::fs::write(&file, &body).expect("write");
  let len = body.len() as u64;

  let mut files = Files::new();
  files.bytes = MAX_CACHED_BYTES;
  let mut targets: Vec<u32> = (0..200u32)
    .map(|index| 1901 + ((index * 37) % 100))
    .collect();
  targets.extend([2000, 1901, 2000, 1950, 1901]);
  let character = 13;

  super::counting::reset();
  for &line in &targets {
    let expected = characters_before(&make_line(line - 1), character) + 1;
    assert_eq!(
      files.point(&file, line, character),
      LspPoint {
        line,
        column: expected
      }
    );
  }
  let reads = super::counting::bytes();
  let calls = targets.len() as u64;
  // One pass to reach the first near-end target plus at most two buffers per
  // location: the prefix is never read again for each reference.
  assert!(
    reads <= len + calls * 2 * READ_BUFFER_BYTES as u64,
    "read {reads} bytes for {calls} locations in a {len}-byte file"
  );

  // Duplicate locations come from the target-line cache without reopening the file.
  super::counting::reset();
  for &line in &targets {
    let expected = characters_before(&make_line(line - 1), character) + 1;
    assert_eq!(
      files.point(&file, line, character),
      LspPoint {
        line,
        column: expected
      }
    );
  }
  assert_eq!(super::counting::bytes(), 0);
}
