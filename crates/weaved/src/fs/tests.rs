use std::path::Path;

use super::*;
use crate::exec::Backend;
use crate::test_support::temp_dir;

fn stat_params(path: &Path) -> FsStatParams {
  FsStatParams {
    path: path.to_string_lossy().into_owned(),
    workspace: None,
  }
}

fn read_params(path: &str, selector: &[&str]) -> FsReadParams {
  FsReadParams {
    path: path.to_string(),
    selector_fallback: None,
    selector: tokens(selector),
    workspace: None,
    program_bytes: None,
  }
}

fn with_selector(path: &str, suffix: &str, selector: &[&str]) -> FsReadParams {
  FsReadParams {
    path: path.to_string(),
    selector_fallback: Some(suffix.to_string()),
    selector: tokens(selector),
    workspace: None,
    program_bytes: None,
  }
}

/// `None` is the default page, which is what an absent selector means.
fn tokens(selector: &[&str]) -> Option<Vec<String>> {
  (!selector.is_empty()).then(|| selector.iter().map(|token| (*token).to_string()).collect())
}

fn file(name: &str, content: &[u8]) -> PathBuf {
  let dir = temp_dir(name);
  let path = dir.join("a.ts");
  std::fs::write(&path, content).expect("write sample");
  path
}

fn text(path: impl AsRef<Path>) -> String {
  path.as_ref().to_string_lossy().into_owned()
}

#[test]
fn stat_reports_file_directory_and_other_kinds() {
  let dir = temp_dir("stat-kinds");
  let path = dir.join("a.ts");
  std::fs::write(&path, "hello\n").expect("write");

  let file = stat(&stat_params(&path)).expect("stat file");
  assert_eq!(file.kind, EntryKind::File);
  assert_eq!(file.size, 6);
  assert_eq!(file.path, path.to_string_lossy());
  assert!(file.mtime_ms.is_some());
  assert!(file.version.starts_with("v1-"));

  let directory = stat(&stat_params(&dir)).expect("stat dir");
  assert_eq!(directory.kind, EntryKind::Directory);
  assert_eq!(directory.size, 0);
}

#[test]
fn stat_of_a_missing_path_is_path_invalid() {
  let dir = temp_dir("stat-missing");
  let error = stat(&stat_params(&dir.join("nope"))).expect_err("missing");
  assert_eq!(error.code.as_str(), "path_invalid");
  assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));
}

#[test]
fn stat_follows_a_symlink_and_reports_the_canonical_path() {
  #[cfg(unix)]
  {
    let dir = temp_dir("stat-symlink");
    let real = dir.join("real.ts");
    std::fs::write(&real, "x\n").expect("write");
    let link = dir.join("link.ts");
    std::os::unix::fs::symlink(&real, &link).expect("symlink");

    let observed = stat(&stat_params(&link)).expect("stat");
    assert_eq!(observed.path, real.to_string_lossy());
    assert_eq!(observed.kind, EntryKind::File);
  }
}

#[test]
fn a_read_records_the_version_a_later_write_is_compared_against() {
  let path = file("read-watch", b"one\ntwo\n");
  let watch = crate::observe::Watch::default();
  let result = read(&read_params(&text(&path), &[]), &watch).expect("read");
  let canonical = std::fs::canonicalize(&path).expect("canonical");
  assert_eq!(
    watch.fresh(&canonical).expect("the read is an observation"),
    result.version
  );
}

#[test]
fn read_returns_the_selected_lines_of_the_literal_path() {
  let path = file("read-literal", b"one\ntwo\nthree\n");
  let result = read(
    &read_params(&text(&path), &["2-2"]),
    &crate::observe::Watch::default(),
  )
  .expect("read");
  assert_eq!(result.resolved_as, ReadResolution::Literal);
  assert_eq!(result.text, "2:two");
  assert_eq!(result.first_line, 1);
  assert_eq!(result.last_line, 2);
  assert_eq!(result.total_lines, 3);
  assert!(result.truncated, "the document continues after line 2");
  assert_eq!(result.next_selector, Some(vec!["3-3".to_string()]));
}

#[test]
fn a_literal_file_named_like_a_selector_wins_when_supported() {
  let dir = temp_dir("read-literal-wins");
  let base = dir.join("a.ts");
  std::fs::write(&base, "base one\nbase two\n").expect("write base");
  let literal = dir.join("a.ts:1-1");
  #[cfg(not(windows))]
  let (resolution, expected_path, expected_text) = {
    std::fs::write(&literal, "literal only\nsecond\n").expect("write literal");
    (
      ReadResolution::Literal,
      &literal,
      "1:literal only\n2:second",
    )
  };
  // A colon on Windows denotes an alternate stream, not a literal name.
  #[cfg(windows)]
  let (resolution, expected_path, expected_text) = (ReadResolution::Lines, &base, "1:base one");

  let watch = crate::observe::Watch::default();
  for requested in [&base, &literal] {
    let result = read(&with_selector(&text(requested), ":1-1", &[]), &watch).expect("read");
    assert_eq!(result.resolved_as, resolution);
    assert_eq!(result.path, expected_path.to_string_lossy());
    assert_eq!(result.text, expected_text);
  }

  #[cfg(windows)]
  {
    let error = read(&read_params(&text(&literal), &[]), &watch).expect_err("direct stream path");
    assert_eq!(error.code.as_str(), "path_invalid");
    assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
  }
}

#[test]
fn the_suffix_applies_only_after_the_literal_path_is_missing() {
  let path = file("read-fallback", b"one\ntwo\nthree\nfour\n");
  let result = read(
    &with_selector(&text(&path), ":2-3", &[]),
    &crate::observe::Watch::default(),
  )
  .expect("read");
  assert_eq!(result.resolved_as, ReadResolution::Lines);
  assert_eq!(result.path, path.to_string_lossy());
  assert_eq!(result.text, "2:two\n3:three");
  assert_eq!(result.last_line, 3);
  assert_eq!(result.total_lines, 4);
}

#[test]
fn a_suffix_range_replaces_the_request_selector() {
  let path = file("read-selector-wins", b"1\n2\n3\n4\n5\n");
  let result = read(
    &with_selector(&text(&path), ":4-5", &["1"]),
    &crate::observe::Watch::default(),
  )
  .expect("read");
  assert_eq!(result.resolved_as, ReadResolution::Lines);
  assert_eq!(result.text, "4:4\n5:5");
  assert_eq!(result.last_line, 5);
}

#[test]
fn a_range_less_suffix_only_adds_raw() {
  let path = file("read-raw", b"1\n2\n3\n4\n5\n");
  let result = read(
    &with_selector(&text(&path), ":raw", &["2-3"]),
    &crate::observe::Watch::default(),
  )
  .expect("read");
  assert_eq!(result.resolved_as, ReadResolution::Lines);
  assert_eq!(result.text, "2\n3");
  assert_eq!(result.last_line, 3);
}

#[test]
fn when_both_candidates_are_missing_the_error_names_both() {
  let dir = temp_dir("read-both-missing");
  let base = dir.join("nope.ts");
  let error = read(
    &with_selector(&text(&base), ":1-2", &[]),
    &crate::observe::Watch::default(),
  )
  .expect_err("missing");
  assert_eq!(error.code.as_str(), "path_invalid");
  assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));
  let attempted = error.data.as_ref().expect("data")["attempted"]
    .as_array()
    .expect("attempted array")
    .clone();
  assert_eq!(attempted.len(), 2);
  assert_eq!(attempted[0], format!("{}:1-2", base.to_string_lossy()));
  assert_eq!(attempted[1].as_str(), Some(base.to_string_lossy().as_ref()));
}

#[test]
fn a_missing_path_without_a_selector_is_just_missing() {
  let dir = temp_dir("read-missing");
  let error = read(
    &read_params(&text(dir.join("nope")), &[]),
    &crate::observe::Watch::default(),
  )
  .expect_err("missing");
  assert_eq!(error.code.as_str(), "path_invalid");
  assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));
  let attempted = error.data.as_ref().expect("data")["attempted"]
    .as_array()
    .expect("array");
  assert_eq!(attempted.len(), 1);
}

#[test]
fn a_directory_where_a_file_was_expected_fails_before_reading() {
  let dir = temp_dir("read-dir");
  let target = dir.join("sub");
  std::fs::create_dir_all(&target).expect("mkdir");
  let error = read(
    &read_params(&text(&target), &[]),
    &crate::observe::Watch::default(),
  )
  .expect_err("directory");
  assert_eq!(error.code.as_str(), "path_invalid");
  assert_eq!(
    error.data.as_ref().and_then(|data| data["detail"].as_str()),
    Some("not_a_regular_file")
  );
}

#[test]
fn illegal_paths_never_reach_the_filesystem() {
  for raw in ["", "relative/a.ts", "/tmp/a\0b", r"\\?\C:\a.ts"] {
    let error =
      read(&read_params(raw, &[]), &crate::observe::Watch::default()).expect_err("illegal path");
    assert_eq!(error.code.as_str(), "path_invalid", "{raw}");
    assert_eq!(
      error.reason(),
      Some(path::REASON_ILLEGAL_ON_TARGET),
      "{raw}"
    );
  }
}

#[test]
fn a_percent_sequence_is_a_literal_file_name() {
  let dir = temp_dir("read-percent");
  let path = dir.join("a%20b.ts");
  std::fs::write(&path, "percent\n").expect("write");
  let result = read(
    &read_params(&text(&path), &[]),
    &crate::observe::Watch::default(),
  )
  .expect("read");
  assert_eq!(result.text, "1:percent");
}

#[test]
fn a_unicode_name_round_trips() {
  let dir = temp_dir("read-unicode");
  let path = dir.join("说明 文件.ts");
  std::fs::write(&path, "unicode\n").expect("write");
  let result = read(
    &read_params(&text(&path), &[]),
    &crate::observe::Watch::default(),
  )
  .expect("read");
  assert_eq!(result.path, path.to_string_lossy());
  assert_eq!(result.text, "1:unicode");
}

#[test]
fn an_unusable_selector_is_a_malformed_request() {
  let path = file("read-bad-params", b"a\n");
  for selector in [&["0"][..], &["3-1"][..], &["1+"][..]] {
    let error = read(
      &read_params(&text(&path), selector),
      &crate::observe::Watch::default(),
    )
    .expect_err("bad selector");
    assert_eq!(error.code.as_str(), "bad_frame", "{selector:?}");
    assert_eq!(error.reason(), Some("invalid_selector"), "{selector:?}");
  }
}

#[test]
fn an_invalid_suffix_is_only_an_error_when_it_is_needed() {
  let dir = temp_dir("read-bad-selector");
  let base = dir.join("a.ts");
  std::fs::write(&base, "one\n").expect("write");
  let watch = crate::observe::Watch::default();
  let error =
    read(&with_selector(&text(&base), ":nope", &[]), &watch).expect_err("needed and malformed");
  assert_eq!(error.code.as_str(), "bad_frame");
  assert_eq!(error.reason(), Some("invalid_selector"));

  // A literal file takes precedence where colons can be part of its name.
  let literal = dir.join("a.ts:nope");
  #[cfg(not(windows))]
  std::fs::write(&literal, "literal\n").expect("write");
  let result = read(&with_selector(&text(&literal), ":nope", &[]), &watch);
  #[cfg(not(windows))]
  assert_eq!(
    result.expect("literal wins").resolved_as,
    ReadResolution::Literal
  );
  #[cfg(windows)]
  {
    let error = result.expect_err("invalid selector with retained suffix");
    assert_eq!(error.code.as_str(), "bad_frame");
    assert_eq!(error.reason(), Some("invalid_selector"));
  }

  // A suffix without its colon is never a selector.
  let error = read(&with_selector(&text(&base), "1-2", &[]), &watch).expect_err("malformed suffix");
  assert_eq!(error.reason(), Some("invalid_selector"));
}

#[test]
fn the_default_page_is_folded_1_to_2000() {
  let mut content = String::new();
  for index in 0..3000 {
    content.push_str(&format!("{index}\n"));
  }
  let path = file("read-default-page", content.as_bytes());
  let result = read(
    &read_params(&text(&path), &[]),
    &crate::observe::Watch::default(),
  )
  .expect("read");
  assert_eq!(result.total_lines, 3000);
  assert_eq!(result.last_line, 2000);
  assert_eq!(result.text.lines().count(), 2000);
  assert!(result.truncated);
  assert_eq!(
    result.next_selector,
    Some(vec!["folded:2001-3000".to_string()]),
    "a folded default window leaves the rest addressable"
  );
}

#[test]
fn an_explicit_range_returns_every_selected_line_whole() {
  let mut content = String::new();
  for index in 0..3000 {
    content.push_str(&format!("{index}\n"));
  }
  let path = file("read-whole-range", content.as_bytes());
  let result = read(
    &read_params(&text(&path), &["1-20"]),
    &crate::observe::Watch::default(),
  )
  .expect("read");
  assert!(
    result.truncated,
    "the explicit range continues the document"
  );
  assert_eq!(result.last_line, 20);
  assert_eq!(result.text.lines().count(), 20);
  assert_eq!(result.next_selector, Some(vec!["21-40".to_string()]));
  assert_eq!(result.text.lines().next(), Some("1:0"));
  assert!(result.text.ends_with("\n20:19"));
}

#[test]
fn program_read_returns_the_complete_raw_text_before_folding_or_selection() {
  use sigil_protocol::rpc::shared::ProgramStatus;

  let mut content = String::new();
  content.push_str("中文\r\n");
  content.push_str("↳literal\r\n");
  content.push_str(&format!("{}\n", "x".repeat(300)));
  for index in 0..2_100 {
    content.push_str(&format!("line {index}\n"));
  }
  let path = file("read-program-full", content.as_bytes());

  let mut params = read_params(&text(&path), &["1-2"]);
  params.program_bytes = Some(content.len() as u64);
  let result = read(&params, &crate::observe::Watch::default()).expect("read");
  // The display page stays numbered, folded and selector-limited.
  assert_eq!(result.text, "1:中文\n2:↳literal");
  assert!(result.truncated);
  let program = result.program.expect("program data");
  assert_eq!(program.status, ProgramStatus::Complete);
  assert_eq!(program.value, Some(serde_json::Value::String(content)));
  assert_eq!(program.reason, None);

  // No program opt-in leaves the result byte-compatible with before.
  let plain = read(
    &read_params(&text(&path), &["1-2"]),
    &crate::observe::Watch::default(),
  )
  .expect("read");
  assert!(plain.program.is_none());

  // An empty file is a complete empty string when the budget allows it.
  let empty = file("read-program-empty", b"");
  let mut params = read_params(&text(&empty), &[]);
  params.program_bytes = Some(1);
  let result = read(&params, &crate::observe::Watch::default()).expect("read empty");
  assert_eq!(
    result.program.and_then(|program| program.value),
    Some(serde_json::Value::String(String::new()))
  );

  // A file with no trailing newline keeps its exact final line.
  let tail = file("read-program-tail", b"one\r\ntwo");
  let mut params = read_params(&text(&tail), &[]);
  params.program_bytes = Some(8);
  let result = read(&params, &crate::observe::Watch::default()).expect("read tail");
  assert_eq!(
    result.program.and_then(|program| program.value),
    Some(serde_json::Value::String("one\r\ntwo".to_string()))
  );
}

#[test]
fn program_read_limit_keeps_the_page_and_observes_only_a_complete_read() {
  use sigil_protocol::rpc::shared::ProgramStatus;

  use crate::observe::Observation;

  let path = file("read-program-limit", b"0123456789");
  let watch = crate::observe::Watch::default();
  let mut params = read_params(&text(&path), &["1-1"]);
  params.program_bytes = Some(9);
  let result = read(&params, &watch).expect("read");
  assert_eq!(result.text, "1:0123456789");
  let program = result.program.expect("program data");
  assert_eq!(program.status, ProgramStatus::Limit);
  assert!(program.value.is_none());
  assert_eq!(program.reason.as_deref(), Some("program_bytes"));
  let canonical = std::fs::canonicalize(&path).expect("canonical");
  assert_eq!(watch.probe(&canonical), Observation::Never);
  assert!(watch.confirm(&canonical, &result.version).is_err());

  // Zero budget always answers limit, even for an empty file.
  let empty = file("read-program-zero", b"");
  let mut params = read_params(&text(&empty), &[]);
  params.program_bytes = Some(0);
  let result = read(&params, &crate::observe::Watch::default()).expect("read");
  let program = result.program.expect("program data");
  assert_eq!(program.status, ProgramStatus::Limit);
  assert!(program.value.is_none());

  // Multibyte strings are measured by raw UTF-8 bytes, not characters.
  let multibyte = file("read-program-multibyte", "中文".as_bytes());
  let mut params = read_params(&text(&multibyte), &[]);
  params.program_bytes = Some(5);
  let result = read(&params, &crate::observe::Watch::default()).expect("read");
  assert_eq!(
    result.program.expect("program").status,
    ProgramStatus::Limit
  );
  params.program_bytes = Some(6);
  let result = read(&params, &crate::observe::Watch::default()).expect("read");
  assert_eq!(
    result.program.and_then(|program| program.value),
    Some(serde_json::Value::String("中文".to_string()))
  );

  // A complete program read proves only the explicit version: it never
  // publishes ordinary Observed evidence.
  let complete = file("read-program-complete", b"hello");
  let complete_canonical = std::fs::canonicalize(&complete).expect("canonical");
  let watcher = crate::observe::Watch::default();
  let mut params = read_params(&text(&complete), &[]);
  params.program_bytes = Some(5);
  let result = read(&params, &watcher).expect("complete read");
  assert_eq!(
    result.program.expect("program").status,
    ProgramStatus::Complete
  );
  assert_eq!(watcher.probe(&complete_canonical), Observation::Never);
  watcher
    .confirm(&complete_canonical, &result.version)
    .expect("complete program proof confirms the explicit version");

  // An ordinary paged read still publishes ordinary evidence.
  let ordinary = crate::observe::Watch::default();
  let result = read(&read_params(&text(&complete), &[]), &ordinary).expect("ordinary read");
  assert_eq!(
    ordinary
      .fresh(&complete_canonical)
      .expect("the ordinary page observes"),
    result.version
  );

  // A failed read never creates an observation for a later write.
  for bytes in [&b"\xff\n"[..], &b"ok\n\xe4"[..]] {
    let bad = file("read-program-invalid", bytes);
    let watch = crate::observe::Watch::default();
    let mut params = read_params(&text(&bad), &[]);
    params.program_bytes = Some(64);
    let error = read(&params, &watch).expect_err("invalid UTF-8");
    assert_eq!(error.code.as_str(), "path_invalid");
    let canonical = std::fs::canonicalize(&bad).expect("canonical");
    assert!(watch.fresh(&canonical).is_err());
  }
}

#[test]
fn quoted_program_read_that_drops_its_value_lends_no_write_evidence() {
  use sigil_protocol::rpc::methods::{METHOD_FS_READ, METHOD_FS_WRITE};
  use sigil_protocol::rpc::shared::ProgramStatus;

  use crate::exec::Terminal;
  use crate::observe::Observation;

  // 600 lines of 1000 quotes: display and program each escape to ~1.2 MiB, so
  // only the program value can be dropped to fit one frame.
  let line = "\"".repeat(1000);
  let content = (0..600)
    .map(|_| line.as_str())
    .collect::<Vec<_>>()
    .join("\n");
  let path = file("read-program-quoted", content.as_bytes());
  let canonical = std::fs::canonicalize(&path).expect("canonical");
  let served = text(&path);
  let backend = crate::exec::NodeBackend::new(std::sync::Arc::new(crate::shell::Shells::detect()));
  let watch = crate::observe::Watch::default();

  let Terminal::Ok(value) = backend.execute(
    &crate::test_support::request(
      "r1",
      METHOD_FS_READ,
      serde_json::json!({
          "path": &served,
          "selector": ["1-600"],
          "program_bytes": content.len() as u64,
      }),
      10_000,
    ),
    &watch,
  ) else {
    panic!("the fitted read answer must still succeed");
  };
  let read: FsReadResult = serde_json::from_value(value).expect("read shape");
  assert!(read.text.contains("\"\"\"\""));
  let program = read.program.expect("program field");
  assert_eq!(program.status, ProgramStatus::Limit);
  assert!(program.value.is_none());
  assert_eq!(program.reason.as_deref(), Some("frame_bytes"));
  assert_eq!(watch.probe(&canonical), Observation::Never);
  assert!(watch.confirm(&canonical, &read.version).is_err());

  // Neither an Observed write nor an explicit-version program write may borrow
  // authority from a program answer that could not deliver its complete value.
  for precondition in [
    serde_json::json!({ "kind": "observed" }),
    serde_json::json!({ "kind": "version", "version": &read.version }),
  ] {
    let Terminal::Err(error) = backend.execute(
      &crate::test_support::request(
        "w1",
        METHOD_FS_WRITE,
        serde_json::json!({
            "path": &served,
            "content": "done\n",
            "precondition": precondition,
        }),
        10_000,
      ),
      &watch,
    ) else {
      panic!("a dropped program value must not authorize a write");
    };
    assert_eq!(error.code.as_str(), "precondition_failed");
    assert_eq!(error.reason(), Some("not_observed"));
  }
  assert_eq!(std::fs::read_to_string(&path).expect("unchanged"), content);
}

#[test]
fn complete_program_read_proves_only_an_explicit_version_write() {
  use sigil_protocol::rpc::methods::{METHOD_FS_READ, METHOD_FS_WRITE};
  use sigil_protocol::rpc::shared::ProgramStatus;

  use crate::exec::Terminal;
  use crate::observe::Observation;

  let path = file("read-program-complete-write", b"hello\n");
  let canonical = std::fs::canonicalize(&path).expect("canonical");
  let served = text(&path);
  let backend = crate::exec::NodeBackend::new(std::sync::Arc::new(crate::shell::Shells::detect()));
  let watch = crate::observe::Watch::default();

  let Terminal::Ok(value) = backend.execute(
    &crate::test_support::request(
      "r1",
      METHOD_FS_READ,
      serde_json::json!({ "path": &served, "program_bytes": 6 }),
      10_000,
    ),
    &watch,
  ) else {
    panic!("a small complete program read must succeed");
  };
  let read: FsReadResult = serde_json::from_value(value).expect("read shape");
  let program = read.program.expect("program field");
  assert_eq!(program.status, ProgramStatus::Complete);
  assert_eq!(watch.probe(&canonical), Observation::Never);
  watch
    .confirm(&canonical, &read.version)
    .expect("complete program proof");

  let Terminal::Err(observed) = backend.execute(
    &crate::test_support::request(
      "w1",
      METHOD_FS_WRITE,
      serde_json::json!({
          "path": &served,
          "content": "observed\n",
          "precondition": { "kind": "observed" },
      }),
      10_000,
    ),
    &watch,
  ) else {
    panic!("a program read must not satisfy an Observed write");
  };
  assert_eq!(observed.reason(), Some("not_observed"));
  assert_eq!(
    std::fs::read_to_string(&path).expect("unchanged"),
    "hello\n"
  );

  let Terminal::Ok(value) = backend.execute(
    &crate::test_support::request(
      "w2",
      METHOD_FS_WRITE,
      serde_json::json!({
          "path": &served,
          "content": "world\n",
          "precondition": { "kind": "version", "version": &read.version },
      }),
      10_000,
    ),
    &watch,
  ) else {
    panic!("the explicit program version guards the program write");
  };
  let written: sigil_protocol::rpc::fs::FsWriteResult =
    serde_json::from_value(value).expect("write shape");
  assert_eq!(written.after, "world\n");
  assert_eq!(std::fs::read_to_string(&path).expect("written"), "world\n");
}

#[test]
fn an_unrepresentable_read_page_is_refused_before_observing_the_file() {
  use sigil_protocol::rpc::methods::{METHOD_FS_READ, METHOD_FS_WRITE};

  use crate::exec::Terminal;
  use crate::observe::Observation;

  // One line of control characters escapes sixfold on the wire, past one frame
  // even though the file is only 400 KB on disk.
  let content = "\u{0001}".repeat(400_000);
  let path = file("read-unrepresentable", content.as_bytes());
  let canonical = std::fs::canonicalize(&path).expect("canonical");
  let served = text(&path);
  let backend = crate::exec::NodeBackend::new(std::sync::Arc::new(crate::shell::Shells::detect()));
  let watch = crate::observe::Watch::default();

  let Terminal::Err(error) = backend.execute(
    &crate::test_support::request(
      "r1",
      METHOD_FS_READ,
      serde_json::json!({ "path": &served }),
      10_000,
    ),
    &watch,
  ) else {
    panic!("an answer whose display alone cannot fit must be refused");
  };
  assert_eq!(error.code.as_str(), "overloaded");
  assert_eq!(error.reason(), Some(crate::run::REASON_RESPONSE_TOO_LARGE));
  assert_eq!(watch.probe(&canonical), Observation::Never);

  let Terminal::Err(write) = backend.execute(
    &crate::test_support::request(
      "w1",
      METHOD_FS_WRITE,
      serde_json::json!({
          "path": &served,
          "content": "changed",
          "precondition": { "kind": "observed" },
      }),
      10_000,
    ),
    &watch,
  ) else {
    panic!("a refused read must not authorize an Observed write");
  };
  assert_eq!(write.reason(), Some("not_observed"));
  assert_eq!(std::fs::read_to_string(&path).expect("unchanged"), content);
}
